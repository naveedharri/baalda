import { describe, expect, it, vi } from "vitest";
import {
  AttachmentSync,
  planBinarySync,
  type AttachmentSyncDeps,
  type BinaryPlanContext,
  type LocalAttachment,
  type ServerBlob,
} from "../attachments";

// The server keeps ONE version per `files` row, so a mirror that uploads
// whatever the listing lacks turns two devices holding different bytes into a
// fight: each uploads its own and retires the other's, forever. These pin the
// three-way that replaced it (local vs server vs the base this device last
// agreed on) and the 409 `stale_base` guard behind it.

const ctx = (ids: Record<string, string>, bases: Record<string, string>): BinaryPlanContext => ({
  docIdFor: (p) => ids[p] ?? null,
  baseFor: (d) => bases[d] ?? null,
});
const L = (relPath: string, sha256: string): LocalAttachment => ({ relPath, sha256 });
const S = (id: string, relPath: string, sha256: string, docId: string | null): ServerBlob => ({
  id,
  relPath,
  sha256,
  docId,
});

describe("planBinarySync — the decision table", () => {
  const P = "Team/r.docx";

  it("local == server → agreed, nothing moves", () => {
    const plan = planBinarySync([L(P, "v1")], [S("b1", P, "v1", "D")], ctx({ [P]: "D" }, {}));
    expect(plan.agreed).toEqual([{ relPath: P, docId: "D", sha256: "v1" }]);
    expect(plan.toUpload).toEqual([]);
    expect(plan.toDownload).toEqual([]);
    expect(plan.toReplace).toEqual([]);
  });

  it("local == base, server moved → a teammate's edit: download over local, no trash copy", () => {
    const plan = planBinarySync(
      [L(P, "v1")],
      [S("b2", P, "v2", "D")],
      ctx({ [P]: "D" }, { D: "v1" }),
    );
    expect(plan.toUpload).toEqual([]);
    expect(plan.toReplace).toHaveLength(1);
    expect(plan.toReplace[0]).toMatchObject({ keepCopy: false, reason: "teammate-edit" });
    expect(plan.toReplace[0].blob).toMatchObject({ id: "b2", sha256: "v2", relPath: P });
  });

  it("server == base, local moved → a local edit: upload with baseSha", () => {
    const plan = planBinarySync(
      [L(P, "v3")],
      [S("b1", P, "v1", "D")],
      ctx({ [P]: "D" }, { D: "v1" }),
    );
    expect(plan.toUpload).toEqual([
      {
        relPath: P,
        sha256: "v3",
        baseSha: "v1",
        // What a view-only refusal puts back (the server's current version).
        serverVersion: { id: "b1", relPath: P, sha256: "v1", docId: "D" },
      },
    ]);
    expect(plan.toReplace).toEqual([]);
  });

  it("no base and the server differs → server canonical, local kept in trash", () => {
    const plan = planBinarySync([L(P, "v1")], [S("b2", P, "v2", "D")], ctx({ [P]: "D" }, {}));
    expect(plan.toUpload).toEqual([]);
    expect(plan.toReplace[0]).toMatchObject({ keepCopy: true, reason: "no-base" });
  });

  it("all three differ → conflict: server canonical, local kept in trash", () => {
    const plan = planBinarySync(
      [L(P, "v4")],
      [S("b3", P, "v3", "D")],
      ctx({ [P]: "D" }, { D: "v1" }),
    );
    expect(plan.toUpload).toEqual([]);
    expect(plan.toReplace[0]).toMatchObject({ keepCopy: true, reason: "conflict" });
  });

  it("an unmapped local file at a doc's path is matched by path (a fresh device)", () => {
    const plan = planBinarySync([L("team/R.docx", "old")], [S("b", P, "new", "D")], ctx({}, {}));
    expect(plan.toUpload).toEqual([]);
    expect(plan.toReplace[0]).toMatchObject({ keepCopy: true, reason: "no-base" });
    // The bytes land where the file is on THIS disk.
    expect(plan.toReplace[0].blob.relPath).toBe("team/R.docx");
  });

  it("a NEW file here under a teammate's name steps aside; a known one, or an equal one, never does", () => {
    const known = { ...ctx({ [P]: "D" }, {}), newFilesKept: true };
    const fresh = { ...ctx({}, {}), newFilesKept: true };
    const server = [S("b", P, "theirs", "D")];
    const plan = planBinarySync([L(P, "mine")], server, fresh);
    expect(plan.toSetAside).toEqual([L(P, "mine")]);
    expect([plan.toReplace, plan.toUpload, plan.toDownload]).toEqual([[], [], []]);
    expect(planBinarySync([L(P, "mine")], server, known).toReplace).toHaveLength(1);
    expect(planBinarySync([L(P, "theirs")], server, fresh)).toMatchObject({ toSetAside: [], agreed: [{ docId: "D" }] });
    // A first sync takes the team's versions, and is not over until it did.
    expect(planBinarySync([L(P, "mine")], server, ctx({}, {}))).toMatchObject({ adopting: true, toSetAside: [] });
    expect(planBinarySync([], server, { ...ctx({}, {}), unread: [{ relPath: P, size: 9 }] }).adopting).toBe(true);
    expect(planBinarySync([L(P, "theirs")], server, ctx({}, {})).adopting).toBe(false);
  });

  it("a doc with no server row, a doc-less row, and attachments/ keep the content-hash diff", () => {
    const plan = planBinarySync(
      [L("Team/new.pdf", "n"), L("Team/legacy.pdf", "l2"), L("attachments/a.png", "a2")],
      [S("x", "Team/legacy.pdf", "l1", null), S("y", "attachments/a.png", "a1", null)],
      ctx({ "Team/new.pdf": "N" }, {}),
    );
    expect(plan.toUpload.map((a) => a.relPath).sort()).toEqual([
      "Team/legacy.pdf",
      "Team/new.pdf",
      "attachments/a.png",
    ]);
    expect(plan.toReplace).toEqual([]);
    expect(plan.toDownload).toEqual([]);
  });

  it("an attachment copied into a folder registers; a true attachments/ duplicate does not (#343)", () => {
    const plan = planBinarySync(
      [
        L("attachments/pic.png", "p"),
        L("Team/pic.png", "p"), // the copy: same bytes, no `files` id yet
        L("attachments/pic-2.png", "p"), // another drop of the same bytes
        L("Team/known.png", "p"), // same bytes, already known by an id
      ],
      [S("a", "attachments/pic.png", "p", null)],
      ctx({ "Team/known.png": "K" }, {}),
    );
    expect(plan.toUpload.map((a) => a.relPath)).toEqual(["Team/pic.png"]);
    expect(plan.toDownload).toEqual([]);
  });

  it("a consumed doc row is never also a plain download at its server path", () => {
    // The server row was renamed elsewhere; the local file is known by id.
    const plan = planBinarySync(
      [L("Old/r.docx", "v1")],
      [S("b2", "New/r.docx", "v2", "D")],
      ctx({ "Old/r.docx": "D" }, { D: "v1" }),
    );
    expect(plan.toDownload).toEqual([]);
    expect(plan.toReplace[0].blob.relPath).toBe("Old/r.docx");
  });
});

// ── A server that keeps one version per doc, and two devices on it ─────────

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const shaOf = (b: Uint8Array) => `sha:${dec(b)}`;

class FakeServer {
  /** docId → the one ready version. */
  rows = new Map<string, { id: string; relPath: string; bytes: Uint8Array }>();
  pending = new Map<string, { docId: string; relPath: string; bytes?: Uint8Array }>();
  uploads: Array<{ device: string; sha: string; baseSha: string | null }> = [];
  /** Docs whose edits the server refuses (403): view-only for every device. */
  viewOnly = new Set<string>();
  /** Docs whose new version the server refuses: the vault's storage is full. */
  storageFull = new Set<string>();
  private next = 1;

  seed(docId: string, relPath: string, content: string) {
    this.rows.set(docId, { id: `blob-${this.next++}`, relPath, bytes: enc(content) });
  }
  current(docId: string): string | null {
    const r = this.rows.get(docId);
    return r ? dec(r.bytes) : null;
  }
  list(): ServerBlob[] {
    return [...this.rows.entries()].map(([docId, r]) => ({
      id: r.id,
      relPath: r.relPath,
      sha256: shaOf(r.bytes),
      docId,
      size: r.bytes.byteLength,
    }));
  }
  meta(docId: string): ServerBlob {
    return this.list().find((b) => b.docId === docId)!;
  }
  byId(id: string): Uint8Array {
    for (const r of this.rows.values()) if (r.id === id) return r.bytes;
    throw new Error(`no blob ${id}`);
  }
}

interface Device {
  name: string;
  files: Map<string, Uint8Array>;
  ids: Map<string, string>;
  /** The persisted half of the base (what `.context/config.json` holds). */
  bases: Map<string, string>;
  trash: Array<{ relPath: string; content: string }>;
  notices: string[];
  /** Serve this listing instead of the live one on the next pass (a stale read). */
  staleListing: ServerBlob[] | null;
  /** Runs while the next server listing is being read (once). */
  onList: (() => void) | null;
  failTrash: boolean;
  /** Files here were matched with the server's once (`registry.filesAdopted`). */
  adopted: boolean;
  /** The local index id a file added here goes up under. */
  newId: string;
  /** Renames this disk refuses (a file held open). */
  locked: Set<string>;
  sync: AttachmentSync;
  /** A fresh AttachmentSync over the same persisted state — an app restart. */
  restart: () => void;
}

function device(name: string, server: FakeServer, seed: Record<string, string>, ids: Record<string, string>): Device {
  const d = {
    name,
    files: new Map(Object.entries(seed).map(([p, c]) => [p, enc(c)])),
    ids: new Map(Object.entries(ids)),
    bases: new Map<string, string>(),
    trash: [],
    notices: [],
    staleListing: null,
    onList: null,
    failTrash: false,
    adopted: false,
    newId: `new-${name}`,
    locked: new Set<string>(),
  } as unknown as Device;
  const deps = (): AttachmentSyncDeps => ({
    listLocal: async () =>
      [...d.files.entries()].map(([relPath, b]) => ({ relPath, sha256: shaOf(b), size: b.byteLength })),
    readLocal: async (p) => d.files.get(p)!,
    writeLocal: async (p, b) => void d.files.set(p, b),
    writeTreeLocal: async (p, b) => void d.files.set(p, b),
    listServer: async () => {
      const during = d.onList;
      d.onList = null;
      during?.();
      const stale = d.staleListing;
      d.staleListing = null;
      return stale ?? server.list();
    },
    uploadServer: async () => {
      throw new Error("legacy route not expected");
    },
    downloadServer: async (id) => server.byId(id),
    createIntent: async (input) => {
      const docId = input.docId as string;
      const cur = server.rows.get(docId);
      if (server.viewOnly.has(docId)) {
        throw Object.assign(new Error("read-only"), {
          status: 403,
          code: "no_write_access",
          body: { error: "This vault is read-only for you", code: "no_write_access" },
        });
      }
      if (cur && shaOf(cur.bytes) === input.sha256) {
        return { deduped: true as const, blob: { ...server.meta(docId) } as never };
      }
      if (server.storageFull.has(docId)) {
        throw Object.assign(new Error("full"), {
          status: 402,
          code: "storage_limit_reached",
          body: { code: "storage_limit_reached" },
        });
      }
      const taken = !cur && server.list().find((b) => b.relPath === input.relPath);
      if (taken) {
        throw Object.assign(new Error("stale"), {
          status: 409,
          code: "stale_base",
          body: { code: "stale_base", current: taken },
        });
      }
      if (cur && input.baseSha && shaOf(cur.bytes) !== input.baseSha) {
        throw Object.assign(new Error("stale"), {
          status: 409,
          code: "stale_base",
          body: { code: "stale_base", current: server.meta(docId) },
        });
      }
      const blobId = `pending-${input.sha256}`;
      server.pending.set(blobId, { docId, relPath: input.relPath });
      server.uploads.push({ device: name, sha: input.sha256, baseSha: input.baseSha ?? null });
      return {
        blobId,
        completeUrl: `complete:${blobId}`,
        upload: {
          kind: "single" as const,
          method: "PUT",
          url: `put:${blobId}`,
          headers: {},
          expiresAt: Date.now() + 60_000,
          direct: true,
        },
      };
    },
    putBytes: async ({ url, bytes }) => {
      server.pending.get(url.slice(4))!.bytes = bytes;
      return { status: 204, etag: null };
    },
    completeUpload: async (url) => {
      const id = url.slice(9);
      const p = server.pending.get(id)!;
      server.pending.delete(id);
      // One version per doc: the new row retires the old one. The `files` row
      // keeps its own path (a teammate's rename stands), as on the real server.
      const at = server.rows.get(p.docId)?.relPath ?? p.relPath;
      server.rows.set(p.docId, { id: `blob-${id}`, relPath: at, bytes: p.bytes! });
    },
    knownFileId: (p) => d.ids.get(p) ?? null,
    registerFile: async ({ id }) => id,
    localFileIds: async () => new Map([...d.files.keys()].map((p) => [p, d.newId])),
    rememberFileId: (p, id) => void d.ids.set(p, id),
    fileBase: (docId) => d.bases.get(docId) ?? null,
    setFileBase: (docId, sha) => void d.bases.set(docId, sha),
    notify: (text) => void d.notices.push(text),
    filesAdopted: () => d.adopted,
    markFilesAdopted: () => void (d.adopted = true),
    setAsideFile: async (from, to) => {
      if (d.files.has(to)) throw new Error("destination already exists");
      if (d.locked.has(from)) throw new Error("os error 32");
      d.files.set(to, d.files.get(from)!);
      d.files.delete(from);
    },
    followFileMove: async (from, to) => {
      const b = d.files.get(from);
      if (!b || d.files.has(to)) return false;
      d.files.delete(from);
      d.files.set(to, b);
      const id = d.ids.get(from);
      d.ids.delete(from);
      if (id) d.ids.set(to, id);
      // As production: `registry.moveFileId` tells the mirror (`noteFileMoved`).
      if (id) d.sync.noteFileMoved(from, to, id);
      return true;
    },
  });
  d.sync = new AttachmentSync(deps());
  d.restart = () => {
    d.sync = new AttachmentSync(deps());
  };
  return d;
}

const P = "Team/report.docx";
const read = (d: Device) => dec(d.files.get(P)!);

describe("AttachmentSync three-way, two devices on one server", () => {
  it("an edit uploaded after a teammate renamed the file follows the rename in the same reconcile", async () => {
    const server = new FakeServer();
    server.seed("D", "Old/r.docx", "V1");
    const a = device("A", server, { "Old/r.docx": "V1" }, { "Old/r.docx": "D" });
    await a.sync.reconcile();

    // A teammate renames it while A edits it under the old name.
    server.rows.get("D")!.relPath = "New/r.docx";
    a.files.set("Old/r.docx", enc("V2"));
    await a.sync.reconcile();

    expect(server.uploads).toEqual([{ device: "A", sha: "sha:V2", baseSha: "sha:V1" }]);
    expect(server.current("D")).toBe("V2");
    expect(server.meta("D").relPath).toBe("New/r.docx");
    // Followed without waiting for some unrelated pass, the id kept.
    expect(a.files.has("Old/r.docx")).toBe(false);
    expect(dec(a.files.get("New/r.docx")!)).toBe("V2");
    expect(a.ids.get("New/r.docx")).toBe("D");
  });

  it("never follows a listing read before this computer's own move back to the old place", async () => {
    // The person moves a file into a new folder. The pass starts while the
    // rename's server move is still in flight: its listing names the OLD path,
    // and the move lands (the row moves, the mirror hears it) before the plan.
    // Following that listing put the file back and re-created the folder the
    // person had just emptied (five-app test, 2026-12-04).
    const server = new FakeServer();
    server.seed("D", "Old/r.docx", "V1");
    const a = device("A", server, { "Old/r.docx": "V1" }, { "Old/r.docx": "D" });
    await a.sync.reconcile();

    a.files.set("New/r.docx", a.files.get("Old/r.docx")!);
    a.files.delete("Old/r.docx");
    a.onList = () => {
      a.staleListing = server.list();
      server.rows.get("D")!.relPath = "New/r.docx";
      a.ids.delete("Old/r.docx");
      a.ids.set("New/r.docx", "D");
      a.sync.noteFileMoved("Old/r.docx", "New/r.docx", "D");
    };
    await a.sync.reconcile();
    expect(a.files.has("Old/r.docx")).toBe(false);
    expect(dec(a.files.get("New/r.docx")!)).toBe("V1");

    // The next pass reads the moved row and simply agrees.
    await a.sync.reconcile();
    expect([...a.files.keys()]).toEqual(["New/r.docx"]);
    expect(server.meta("D").relPath).toBe("New/r.docx");
    expect(server.uploads).toEqual([]);
  });

  it("a teammate's swap of two same-named files finishes in one pass (two legs per id)", async () => {
    const server = new FakeServer();
    server.seed("FA", "A/pic.png", "VA");
    server.seed("FB", "B/pic.png", "VB");
    const a = device("A", server, { "A/pic.png": "VA", "B/pic.png": "VB" }, { "A/pic.png": "FA", "B/pic.png": "FB" });
    await a.sync.reconcile();
    server.rows.get("FA")!.relPath = "B/pic.png";
    server.rows.get("FB")!.relPath = "A/pic.png";
    await a.sync.reconcile();
    expect(dec(a.files.get("B/pic.png")!)).toBe("VA");
    expect(dec(a.files.get("A/pic.png")!)).toBe("VB");
    expect([...a.files.keys()].sort()).toEqual(["A/pic.png", "B/pic.png"]);
    expect(a.ids.get("B/pic.png")).toBe("FA");
    expect(a.ids.get("A/pic.png")).toBe("FB");
    expect(server.uploads).toEqual([]);
  });

  it("still follows a teammate's move read AFTER an earlier move made here", async () => {
    const server = new FakeServer();
    server.seed("D", "Old/r.docx", "V1");
    const a = device("A", server, { "Old/r.docx": "V1" }, { "Old/r.docx": "D" });
    await a.sync.reconcile();
    // A move made here, long settled…
    a.sync.noteFileMoved("Old/r.docx", "Old/r.docx", "D");
    // …then a teammate moves it; this listing is fresh.
    server.rows.get("D")!.relPath = "Elsewhere/r.docx";
    await a.sync.reconcile();
    expect([...a.files.keys()]).toEqual(["Elsewhere/r.docx"]);
  });

  it("the production flip converges: an upgraded pair with no bases settles on the server's version", async () => {
    // A holds V1, B holds V2, and the server holds whichever uploaded last.
    const server = new FakeServer();
    server.seed("D", P, "V2");
    const a = device("A", server, { [P]: "V1" }, { [P]: "D" });
    const b = device("B", server, { [P]: "V2" }, { [P]: "D" });

    for (let round = 0; round < 3; round++) {
      await a.sync.reconcile();
      await b.sync.reconcile();
    }

    // Nobody uploaded: with no base, the server is canonical.
    expect(server.uploads).toEqual([]);
    expect(server.current("D")).toBe("V2");
    expect(read(a)).toBe("V2");
    expect(read(b)).toBe("V2");
    // A's divergent bytes are replaced with no copy kept, and A was told.
    expect(a.trash).toEqual([]);
    expect(a.notices).toHaveLength(1);
    expect(b.trash).toEqual([]);
    expect(a.bases.get("D")).toBe("sha:V2");
    expect(b.bases.get("D")).toBe("sha:V2");
  });

  it("a teammate's edit reaches the other device instead of being reverted", async () => {
    const server = new FakeServer();
    server.seed("D", P, "V1");
    const a = device("A", server, { [P]: "V1" }, { [P]: "D" });
    const b = device("B", server, { [P]: "V1" }, { [P]: "D" });
    await a.sync.reconcile();
    await b.sync.reconcile();

    // B edits; B uploads with its base.
    b.files.set(P, enc("V2"));
    await b.sync.reconcile();
    expect(server.uploads).toEqual([{ device: "B", sha: "sha:V2", baseSha: "sha:V1" }]);

    // A still holds V1 (== its base): it downloads, never uploads, keeps no copy.
    await a.sync.reconcile();
    await a.sync.reconcile();
    await b.sync.reconcile();
    expect(read(a)).toBe("V2");
    expect(server.current("D")).toBe("V2");
    expect(server.uploads).toHaveLength(1);
    expect(a.trash).toEqual([]);
  });

  it("the base survives a restart (persisted), so a restarted stale device still downloads", async () => {
    const server = new FakeServer();
    server.seed("D", P, "V1");
    const a = device("A", server, { [P]: "V1" }, { [P]: "D" });
    await a.sync.reconcile();
    expect(a.bases.get("D")).toBe("sha:V1");

    server.seed("D", P, "V2"); // a teammate's upload while A was closed
    a.restart();
    await a.sync.reconcile();
    expect(read(a)).toBe("V2");
    expect(a.trash).toEqual([]);
    expect(server.uploads).toEqual([]);
  });

  it("a concurrent edit that loses the race gets 409 stale_base, keeps its copy, and downloads the winner", async () => {
    const server = new FakeServer();
    server.seed("D", P, "V1");
    const a = device("A", server, { [P]: "V1" }, { [P]: "D" });
    const b = device("B", server, { [P]: "V1" }, { [P]: "D" });
    await a.sync.reconcile();
    await b.sync.reconcile();

    a.files.set(P, enc("V3"));
    b.files.set(P, enc("V4"));
    // B lists the server before A's upload lands…
    b.staleListing = server.list();
    await a.sync.reconcile();
    expect(server.current("D")).toBe("V3");
    // …so B plans an upload from base V1, and the server refuses it.
    await b.sync.reconcile();
    expect(server.current("D")).toBe("V3");
    expect(read(b)).toBe("V3");
    expect(b.trash).toEqual([]);
    expect(b.bases.get("D")).toBe("sha:V3");
    // Settled: another round moves nothing.
    const before = server.uploads.length;
    await a.sync.reconcile();
    await b.sync.reconcile();
    expect(server.uploads.length).toBe(before);
  });

  it("a view-only edit is put back to the team's version, with a notice, and settles", async () => {
    const server = new FakeServer();
    server.seed("D", P, "V1");
    const a = device("A", server, { [P]: "V1" }, { [P]: "D" });
    await a.sync.reconcile();
    server.viewOnly.add("D");
    a.files.set(P, enc("mine"));
    await a.sync.reconcile();
    expect(server.current("D")).toBe("V1");
    expect(read(a)).toBe("V1");
    expect(a.bases.get("D")).toBe("sha:V1");
    expect(a.notices).toEqual([
      "You can only view report.docx, so your changes were replaced with your team's version.",
    ]);
    // Settled: another round neither uploads nor notifies.
    await a.sync.reconcile();
    expect(server.uploads).toEqual([]);
    expect(a.notices.length).toBe(1);
  });

  it("a NEW file refused for want of write access stays on this computer", async () => {
    const server = new FakeServer();
    const a = device("A", server, { "Team/new.docx": "fresh" }, { "Team/new.docx": "N" });
    server.viewOnly.add("N");
    await a.sync.reconcile();
    expect(dec(a.files.get("Team/new.docx")!)).toBe("fresh");
    expect(a.notices).toEqual([]);
  });

  it("an offline-rename move that fails asks for another pass (a teammate's move still landing)", async () => {
    vi.useFakeTimers();
    try {
      const server = new FakeServer();
      server.seed("D", "Old/r.docx", "V1");
      const a = device("A", server, { "Old/r.docx": "V1" }, { "Old/r.docx": "D" });
      await a.sync.reconcile();
      // Renamed here while the row is being moved elsewhere: the first move
      // names a folder that just went.
      a.files.delete("Old/r.docx");
      a.files.set("Old/renamed.docx", enc("V1"));
      const sync = a.sync as unknown as { deps: AttachmentSyncDeps; reconcile: () => Promise<unknown> };
      let calls = 0;
      sync.deps.registerFile = async () => {
        calls++;
        throw new Error('No folder at "Old". Create it first');
      };
      const again = vi.spyOn(sync, "reconcile");
      await a.sync.reconcile();
      again.mockClear();
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(3_500);
      expect(again).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an offline-rename move postponed by a pending rename asks for another pass", async () => {
    vi.useFakeTimers();
    try {
      const server = new FakeServer();
      server.seed("D", "Old/r.docx", "V1");
      const a = device("A", server, { "Old/r.docx": "V1" }, { "Old/r.docx": "D" });
      await a.sync.reconcile();
      a.files.delete("Old/r.docx");
      a.files.set("Old/renamed.docx", enc("V1"));
      const sync = a.sync as unknown as { deps: AttachmentSyncDeps; reconcile: () => Promise<unknown> };
      sync.deps.isRenamePending = () => true;
      const again = vi.spyOn(sync, "reconcile");
      await a.sync.reconcile();
      again.mockClear();
      expect(server.meta("D").relPath).toBe("Old/r.docx");
      await vi.advanceTimersByTimeAsync(3_500);
      expect(again).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  const V = "Team/video.mp4";
  const names = (d: Device) => Object.fromEntries([...d.files].map(([p, b]) => [p, dec(b)]).sort());

  it("three people add another file under one name: all three keep all three, numbered", async () => {
    const server = new FakeServer();
    const people = ["A", "B", "C"].map((n) => device(n, server, {}, {}));
    for (const p of people) await p.sync.reconcile(); // matched with the server once
    for (const [i, p] of people.entries()) p.files.set(V, enc(`v${i}`));
    for (let round = 0; round < 3; round++) for (const p of people) await p.sync.reconcile();
    const all = { [V]: "v0", "Team/video (1).mp4": "v1", "Team/video (2).mp4": "v2" };
    for (const p of people) expect(names(p)).toEqual(all);
    expect(server.uploads).toHaveLength(3);
    for (const p of people) expect(p.notices).toEqual([]);
  });

  it("a name taken while the file was on its way: both are kept, nobody's is replaced", async () => {
    const server = new FakeServer();
    const [a, b] = ["A", "B"].map((n) => device(n, server, {}, {}));
    for (const p of [a, b]) await p.sync.reconcile();
    a.files.set(V, enc("va"));
    b.files.set(V, enc("vb"));
    b.staleListing = server.list();
    await a.sync.reconcile();
    await b.sync.reconcile();
    await a.sync.reconcile();
    for (const p of [a, b]) expect(names(p)).toEqual({ [V]: "va", "Team/video (1).mp4": "vb" });
  });

  it("the same bytes under one name stay one file", async () => {
    const server = new FakeServer();
    const [a, b] = ["A", "B"].map((n) => device(n, server, {}, {}));
    for (const p of [a, b]) await p.sync.reconcile();
    for (const p of [a, b]) p.files.set(V, enc("same"));
    for (let round = 0; round < 2; round++) for (const p of [a, b]) await p.sync.reconcile();
    for (const p of [a, b]) expect(names(p)).toEqual({ [V]: "same" });
    expect(server.uploads).toHaveLength(1);
  });

  it("a first sync over an old copy of the folder sends nothing to the team", async () => {
    const server = new FakeServer();
    const old: Record<string, string> = {};
    for (let i = 0; i < 30; i++) {
      server.seed(`D${i}`, `Team/f${i}.docx`, `new${i}`);
      old[`Team/f${i}.docx`] = `old${i}`;
    }
    const a = device("A", server, old, {});
    await a.sync.reconcile();
    await a.sync.reconcile();
    expect(server.uploads).toEqual([]);
    expect(a.files.size).toBe(30);
    expect(dec(a.files.get("Team/f7.docx")!)).toBe("new7");
    expect(a.adopted).toBe(true);
  });

  it("a file that can't be renamed now is left alone, never replaced", async () => {
    const server = new FakeServer();
    const a = device("A", server, {}, {});
    await a.sync.reconcile();
    server.seed("D", V, "theirs");
    a.files.set(V, enc("mine"));
    a.locked.add(V);
    await a.sync.reconcile();
    expect(names(a)).toEqual({ [V]: "mine" });
    a.locked.clear();
    await a.sync.reconcile();
    expect(names(a)).toEqual({ [V]: "theirs", "Team/video (1).mp4": "mine" });
  });

  it("a genuine local edit still uploads, carrying its base", async () => {
    const server = new FakeServer();
    server.seed("D", P, "V1");
    const a = device("A", server, { [P]: "V1" }, { [P]: "D" });
    await a.sync.reconcile();
    a.files.set(P, enc("V5"));
    await a.sync.reconcile();
    expect(server.current("D")).toBe("V5");
    expect(server.uploads).toEqual([{ device: "A", sha: "sha:V5", baseSha: "sha:V1" }]);
    expect(a.bases.get("D")).toBe("sha:V5");
  });
});

describe("identical bytes in two folders", () => {
  it("downloads a teammate's file whose bytes equal a separate file this device already holds", () => {
    // mix1/data.json is bound to its own server row; mix2/data.json is a
    // different file with the same content. It must still land.
    const plan = planBinarySync(
      [L("mix1/data.json", "same")],
      [S("b1", "mix1/data.json", "same", "D1"), S("b2", "mix2/data.json", "same", "D2")],
      ctx({ "mix1/data.json": "D1" }, { D1: "same" }),
    );
    expect(plan.toDownload.map((b) => b.relPath)).toEqual(["mix2/data.json"]);
  });

  it("a teammate's file this device never had comes down beside an equal one of ours, and ours goes up", () => {
    const plan = planBinarySync(
      [L("renamed/data.json", "same")],
      [S("b2", "old/data.json", "same", "D2")],
      ctx({}, {}),
    );
    // Held back both ways before: two people adding one video to two folders
    // each kept only their own, for good.
    expect(plan.toDownload.map((b) => b.relPath)).toEqual(["old/data.json"]);
    expect(plan.toUpload.map((a) => a.relPath)).toEqual(["renamed/data.json"]);
    expect(plan.toMove).toEqual([]);
  });
});


describe("a file version refused for storage", () => {
  it("waits on its own: the vault's other files still come down", async () => {
    const server = new FakeServer();
    server.seed("D", "Team/mine.docx", "V1");
    server.seed("E", "Team/theirs.docx", "T1");
    const a = device("A", server, { "Team/mine.docx": "V1", "Team/theirs.docx": "T1" }, {
      "Team/mine.docx": "D",
      "Team/theirs.docx": "E",
    });
    await a.sync.reconcile();

    // A teammate's edit of one file lands on the server while this computer's
    // edit of the other grows past the vault's storage.
    server.rows.get("E")!.bytes = enc("T2");
    a.files.set("Team/mine.docx", enc("V1 and a lot more"));
    server.storageFull.add("D");
    await a.sync.reconcile();

    expect(dec(a.files.get("Team/theirs.docx")!)).toBe("T2");
    expect(server.current("D")).toBe("V1");
    expect(dec(a.files.get("Team/mine.docx")!)).toBe("V1 and a lot more");
    expect(a.notices.filter((n) => /storage/.test(n))).toHaveLength(1);

    // Room again: the edit goes up by itself on a later pass.
    server.storageFull.delete("D");
    await a.sync.reconcile();
    expect(server.current("D")).toBe("V1 and a lot more");
  });

  it("shows as not on the server yet, and asks again by itself with no further edit", async () => {
    vi.useFakeTimers();
    try {
      const server = new FakeServer();
      server.seed("D", "Team/mine.docx", "V1");
      const a = device("A", server, { "Team/mine.docx": "V1" }, { "Team/mine.docx": "D" });
      await a.sync.reconcile();
      a.files.set("Team/mine.docx", enc("V1 and a lot more"));
      server.storageFull.add("D");
      const sync = a.sync as unknown as { scheduleReconcile: () => void };
      const again = vi.spyOn(sync, "scheduleReconcile").mockImplementation(() => {});
      await a.sync.reconcile();
      expect(server.current("D")).toBe("V1");
      // Hollow, never the green of a file the server has.
      expect(a.sync.localOnlyPaths()).toContainEqual(["Team/mine.docx", "unsynced"]);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(again).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
