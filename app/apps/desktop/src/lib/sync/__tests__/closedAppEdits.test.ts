import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { applyDiff, computeDiff } from "../../bridge/diff";
import {
  EMPTY_SHA256,
  runClosedAppEdits,
  runUntilAnswered,
  type ClosedAppEditsDeps,
  type DiskDrift,
} from "../closedAppEdits";
import { reconcileReport } from "../reconcileReport";

/**
 * A fake vault: `files` is the indexed sha256 per path, `bases` the recorded
 * disk base per doc. `listDrift` mirrors the Rust `list_disk_drift` contract.
 * The drain "pushes" what it was handed and records the new base + an ack, the
 * way the live ingest + push path does.
 */
type Note = {
  docId: string;
  relPath: string;
  sha: string;
  base: string | null;
  /** Local CRDT text (default "doc text"); null = no local CRDT. */
  doc?: string | null;
  /** File text (default "file text"). */
  file?: string;
  /** The server's resolver says view-only. */
  viewOnly?: boolean;
  /** Under a padlock in the editor's lock view. */
  locked?: boolean;
};

function harness(opts: { notes: Note[]; live?: boolean; open?: string | null; permanent?: string[] }) {
  const files = new Map(opts.notes.map((n) => [n.relPath, n.sha]));
  const bases = new Map(opts.notes.filter((n) => n.base != null).map((n) => [n.docId, n.base!]));
  const paths = new Map(opts.notes.map((n) => [n.docId, n.relPath]));
  const acked = new Set<string>();
  const chunks: string[][] = [];
  let live = opts.live ?? true;
  let queued: Array<{ docId: string; relPath: string }> = [];
  let listCalls = 0;
  const trash: string[] = [];
  const minted: string[] = [];
  const byId = new Map(opts.notes.map((n) => [n.docId, n]));
  const byPath = new Map(opts.notes.map((n) => [n.relPath, n]));
  const deps: ClosedAppEditsDeps = {
    isLive: () => live,
    isCurrent: () => true,
    mappedNotes: () => opts.notes.map((n) => ({ docId: n.docId, relPath: n.relPath })),
    listDrift: async (entries) => {
      listCalls++;
      const out: DiskDrift[] = [];
      for (const e of entries) {
        const base = bases.get(e.docId);
        const sha = files.get(e.path);
        if (base != null && sha != null && base !== sha) out.push({ docId: e.docId, path: e.path, sha256: sha });
      }
      return out;
    },
    openDocId: () => opts.open ?? null,
    isPermanentFailure: (d) => (opts.permanent ?? []).includes(d),
    pathForDocId: (d) => paths.get(d) ?? null,
    readOnlyPaths: async () => (p) => byPath.get(p)?.locked === true,
    canEdit: async (d) => {
      minted.push(d);
      return byId.get(d)?.viewOnly !== true;
    },
    docText: async (d) => {
      const n = byId.get(d)!;
      return n.doc === undefined ? "doc text" : n.doc;
    },
    fileText: async (p) => byPath.get(p)?.file ?? "file text",
    recordBase: async (d, sha) => {
      bases.set(d, sha);
    },
    enqueue: (chunk) => {
      chunks.push(chunk.map((c) => c.docId));
      queued = chunk;
    },
    waitForDrain: async () => {
      for (const n of queued) {
        bases.set(n.docId, files.get(n.relPath)!); // diskBase after the ingest
        acked.add(n.docId); // ackedSv after the push
      }
      queued = [];
    },
  };
  return { deps, chunks, acked, bases, trash, minted, setLive: (v: boolean) => (live = v), listCalls: () => listCalls };
}

describe("closed-app edits pass (#284)", () => {
  beforeEach(() => reconcileReport.clear());

  it("hands a read-only note whose file differs to the uploader, which puts the team's text back", async () => {
    // It used to be left alone: an edit made while closed then stayed on disk
    // for good, a copy nobody else had. The uploader's read-only branch never
    // merges or pushes it; it writes the doc's text back and reports it.
    const h = harness({
      notes: [
        { docId: "ro", relPath: "ro.md", sha: "new", base: "old", viewOnly: true },
        { docId: "lk", relPath: "locked/lk.md", sha: "new", base: "old", locked: true },
      ],
    });
    const r = await runClosedAppEdits(h.deps);
    expect(r).toMatchObject({ drifted: 2, queued: 2, readOnly: 2, chunks: 1 });
    expect(h.chunks).toEqual([["ro", "lk"]]);
    // The pass itself writes nothing and reports nothing.
    expect(h.trash).toEqual([]);
    expect(reconcileReport.items()).toEqual([]);
    // The padlocked note never even cost a permission request.
    expect(h.minted).toEqual(["ro"]);
  });

  it("never queues a read-only note it holds no text for, or one already equal", async () => {
    const h = harness({
      notes: [
        { docId: "none", relPath: "none.md", sha: "new", base: "old", viewOnly: true, doc: null },
        { docId: "empty", relPath: "empty.md", sha: "new", base: "old", viewOnly: true, doc: "" },
        { docId: "same", relPath: "same.md", sha: "new", base: "old", viewOnly: true, doc: "x", file: "x" },
      ],
    });
    const r = await runClosedAppEdits(h.deps);
    expect(r).toMatchObject({ drifted: 3, queued: 0, readOnly: 3 });
    expect(h.chunks).toEqual([]);
  });

  it("treats an unanswered permission check as read-only", async () => {
    const h = harness({ notes: [{ docId: "a", relPath: "a.md", sha: "new", base: "old" }] });
    h.deps.canEdit = async () => {
      throw new Error("403");
    };
    // Counted read-only and handed to the uploader, which asks the server again
    // with its own token before it merges or replaces anything.
    const r = await runClosedAppEdits(h.deps);
    expect(r).toMatchObject({ queued: 1, readOnly: 1 });
    expect(h.chunks).toEqual([["a"]]);
  });

  it("asks once for many notes, and per note only when that got no answer", async () => {
    const make = () =>
      harness({
        notes: Array.from({ length: 30 }, (_, i) => ({
          docId: `n${i}`,
          relPath: `n${i}.md`,
          sha: "new",
          base: "old",
          viewOnly: i === 3,
          locked: i === 4,
        })),
      });
    const one = make();
    const many = vi.fn(async (ids: string[]) => new Set(ids.filter((d) => d !== "n3")));
    one.deps.canEditMany = many;
    const r = await runClosedAppEdits(one.deps);
    expect(many).toHaveBeenCalledTimes(1);
    expect(many.mock.calls[0][0]).not.toContain("n4");
    expect(one.minted).toEqual([]);

    // The same verdicts as asking note by note, on an older server or a blip.
    for (const answer of [async () => null, async () => Promise.reject(new Error("busy"))]) {
      const each = make();
      each.deps.canEditMany = answer;
      expect(await runClosedAppEdits(each.deps)).toEqual(r);
      expect(each.minted).toHaveLength(29);
      expect(each.chunks).toEqual(one.chunks);
    }
  });

  it("pushes nothing when the lock view cannot be read", async () => {
    const h = harness({ notes: [{ docId: "a", relPath: "a.md", sha: "new", base: "old" }] });
    h.deps.readOnlyPaths = async () => {
      throw new Error("offline");
    };
    expect(await runClosedAppEdits(h.deps)).toBeNull();
    expect(h.chunks).toEqual([]);
  });

  it("does not push when the file already equals the doc; re-records the base instead", async () => {
    const h = harness({
      notes: [{ docId: "a", relPath: "a.md", sha: "new", base: "stale", doc: "same", file: "same" }],
    });
    const r = await runClosedAppEdits(h.deps);
    expect(r).toMatchObject({ drifted: 1, queued: 0, converged: 1 });
    expect(h.chunks).toEqual([]);
    expect(h.bases.get("a")).toBe("new");
    expect(await runClosedAppEdits(h.deps)).toMatchObject({ drifted: 0 });
  });

  it("does not push a note with no local CRDT to merge into", async () => {
    const h = harness({ notes: [{ docId: "a", relPath: "a.md", sha: "new", base: "old", doc: null }] });
    const r = await runClosedAppEdits(h.deps);
    expect(r).toMatchObject({ queued: 0, converged: 1 });
    expect(h.chunks).toEqual([]);
  });

  it("pushes a mapped closed note whose file changed and records its base and ack", async () => {
    const h = harness({
      notes: [
        { docId: "a", relPath: "a.md", sha: "new", base: "old" },
        { docId: "b", relPath: "b.md", sha: "same", base: "same" },
      ],
    });
    const r = await runClosedAppEdits(h.deps);
    expect(r).toMatchObject({ drifted: 1, queued: 1, chunks: 1 });
    expect(h.chunks).toEqual([["a"]]);
    expect(h.bases.get("a")).toBe("new");
    expect(h.acked.has("a")).toBe(true);
    // A second launch finds nothing: the base now matches the file.
    const again = await runClosedAppEdits(h.deps);
    expect(again).toMatchObject({ drifted: 0, queued: 0 });
    expect(h.chunks).toHaveLength(1);
  });

  it("leaves an unchanged note and a note with no recorded base alone", async () => {
    const h = harness({
      notes: [
        { docId: "b", relPath: "b.md", sha: "same", base: "same" },
        { docId: "c", relPath: "c.md", sha: "x", base: null },
      ],
    });
    const r = await runClosedAppEdits(h.deps);
    expect(r).toMatchObject({ drifted: 0, queued: 0 });
    expect(h.chunks).toEqual([]);
    expect(h.acked.size).toBe(0);
  });

  it("never queues a 0-byte file, so it cannot clear a populated doc", async () => {
    const h = harness({ notes: [{ docId: "a", relPath: "a.md", sha: EMPTY_SHA256, base: "full" }] });
    const r = await runClosedAppEdits(h.deps);
    expect(r).toMatchObject({ drifted: 1, queued: 0, skipped: 1 });
    expect(h.chunks).toEqual([]);
    expect(h.bases.get("a")).toBe("full");
  });

  it("writes the local text back over a 0-byte file instead of merging it", async () => {
    const h = harness({
      notes: [
        { docId: "a", relPath: "a.md", sha: EMPTY_SHA256, base: "full" },
        { docId: "open", relPath: "o.md", sha: EMPTY_SHA256, base: "full" },
      ],
      open: "open",
    });
    const asked: string[] = [];
    h.deps.refillEmpty = async (docId) => {
      asked.push(docId);
      return true;
    };
    const r = await runClosedAppEdits(h.deps);
    expect(asked).toEqual(["a"]);
    expect(r).toMatchObject({ drifted: 2, queued: 0, refilled: 1 });
    expect(h.chunks).toEqual([]);
  });

  it("skips the open note and permanent failures", async () => {
    const h = harness({
      notes: [
        { docId: "open", relPath: "o.md", sha: "n", base: "o" },
        { docId: "big", relPath: "big.md", sha: "n", base: "o" },
        { docId: "a", relPath: "a.md", sha: "n", base: "o" },
      ],
      open: "open",
      permanent: ["big"],
    });
    const r = await runClosedAppEdits(h.deps);
    expect(r).toMatchObject({ drifted: 3, queued: 1, skipped: 2 });
    expect(h.chunks).toEqual([["a"]]);
  });

  it("does nothing before the session is live", async () => {
    const h = harness({ notes: [{ docId: "a", relPath: "a.md", sha: "n", base: "o" }], live: false });
    expect(await runClosedAppEdits(h.deps)).toBeNull();
    expect(h.listCalls()).toBe(0);
    expect(h.chunks).toEqual([]);
  });

  it("processes 200 changed notes in chunks, one drain at a time", async () => {
    const notes = Array.from({ length: 200 }, (_, i) => ({
      docId: `d${i}`,
      relPath: `n${i}.md`,
      sha: "new",
      base: "old",
    }));
    const h = harness({ notes });
    let inFlight = 0;
    let maxInFlight = 0;
    const wait = h.deps.waitForDrain;
    h.deps.waitForDrain = async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      await wait();
      inFlight--;
    };
    const r = await runClosedAppEdits({ ...h.deps, chunkSize: 50 });
    expect(r).toMatchObject({ drifted: 200, queued: 200, chunks: 4 });
    expect(h.chunks.every((c) => c.length === 50)).toBe(true);
    expect(new Set(h.chunks.flat()).size).toBe(200);
    expect(maxInFlight).toBe(1);
    expect(h.acked.size).toBe(200);
  });
});

describe("closed-app edit ingest merges with server edits (#284)", () => {
  it("keeps the disk edit and the server edit once each", () => {
    // The last state this device and the server agreed on.
    const base = new Y.Doc();
    base.getText("content").insert(0, "# Note\n\nfirst line\n");
    const seed = Y.encodeStateAsUpdate(base);

    const local = new Y.Doc();
    Y.applyUpdate(local, seed);
    const server = new Y.Doc();
    Y.applyUpdate(server, seed);

    // A teammate appended on the server while this app was closed.
    const st = server.getText("content");
    st.insert(st.length, "server line\n");

    // A script appended to the file while this app was closed; the ingest
    // diff-merges the file into the local CRDT, which still holds the base.
    const file = "# Note\n\nfirst line\nlocal line\n";
    const lt = local.getText("content");
    applyDiff(lt, computeDiff(lt.toString(), file));

    // Push + pull.
    Y.applyUpdate(server, Y.encodeStateAsUpdate(local, Y.encodeStateVector(server)));
    Y.applyUpdate(local, Y.encodeStateAsUpdate(server, Y.encodeStateVector(local)));

    const merged = local.getText("content").toString();
    expect(server.getText("content").toString()).toBe(merged);
    expect(merged.split("local line").length - 1).toBe(1);
    expect(merged.split("server line").length - 1).toBe(1);
    expect(merged.split("first line").length - 1).toBe(1);
  });
});

describe("runUntilAnswered", () => {
  it("runs the pass again after an unanswered try, backing off, and stops once answered", async () => {
    const waits: number[] = [];
    let calls = 0;
    const done = await runUntilAnswered(
      async () => {
        calls++;
        if (calls === 2) throw new Error("listing failed");
        return calls >= 4;
      },
      { isCurrent: () => true, wait: async (attempt) => void waits.push(attempt) },
    );
    expect(done).toBe(true);
    expect(calls).toBe(4);
    expect(waits).toEqual([0, 1, 2]);
  });

  it("an answered first try waits for nothing", async () => {
    const waits: number[] = [];
    expect(await runUntilAnswered(async () => true, { isCurrent: () => true, wait: async (a) => void waits.push(a) })).toBe(true);
    expect(waits).toEqual([]);
  });

  it("gives up after the cap, and at once when the vault was left", async () => {
    let calls = 0;
    expect(await runUntilAnswered(async () => (calls++, false), { isCurrent: () => true, wait: async () => {}, maxRetries: 3 })).toBe(false);
    expect(calls).toBe(4);
    calls = 0;
    expect(await runUntilAnswered(async () => (calls++, false), { isCurrent: () => false, wait: async () => {} })).toBe(false);
    expect(calls).toBe(1);
  });

  it("the pass says so when the lock view could not be read", async () => {
    let unanswered = 0;
    const out = await runClosedAppEdits({
      isLive: () => true,
      isCurrent: () => true,
      mappedNotes: () => [{ docId: "d1", relPath: "a.md" }],
      listDrift: async () => [{ docId: "d1", path: "a.md", sha256: "changed" }],
      openDocId: () => null,
      isPermanentFailure: () => false,
      pathForDocId: () => "a.md",
      readOnlyPaths: async () => {
        throw new Error("503");
      },
      canEdit: async () => true,
      docText: async () => "doc",
      fileText: async () => "file",
      recordBase: async () => {},
      enqueue: () => {},
      waitForDrain: async () => {},
      onUnanswered: () => unanswered++,
    });
    expect(out).toBeNull();
    expect(unanswered).toBe(1);
  });
});
