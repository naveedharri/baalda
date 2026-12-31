import { describe, expect, it } from "vitest";
import { AttachmentSync, planBinarySync, type AttachmentOrigin, type AttachmentSyncDeps, type LocalAttachment, type ServerBlob } from "../attachments";

// A picture in `attachments/` is its path. The server keeps every version of it
// and says which one is current; a computer that had the old one used to keep
// showing it, because a path already on disk was never downloaded (#480).

const P = "attachments/logo.png";
const L = (sha256: string, relPath = P): LocalAttachment => ({ relPath, sha256, size: 1 });
const V = (sha256: string, current: boolean | undefined, relPath = P): ServerBlob => ({
  id: `${relPath}#${sha256}`,
  relPath,
  sha256,
  docId: null,
  size: 1,
  ...(current === undefined ? {} : { current }),
});
const plan = (local: LocalAttachment[], server: ServerBlob[], base: string | null, newFilesKept = true) =>
  planBinarySync(local, server, { docIdFor: () => null, baseFor: () => null, attachmentBaseFor: () => base, newFilesKept });

describe("planBinarySync: a picture that was replaced", () => {
  it("takes a teammate's newer one", () => {
    const p = plan([L("a")], [V("a", false), V("b", true)], "a");
    expect(p.toReplace).toMatchObject([{ keepCopy: false, reason: "teammate-edit", blob: { sha256: "b", docId: null } }]);
    expect(p.toUpload).toEqual([]);
    expect(p.toDownload).toEqual([]);
  });

  it("sends ours, also when it goes back to an earlier one", () => {
    expect(plan([L("c")], [V("a", false), V("b", true)], "b").toUpload).toMatchObject([{ sha256: "c", baseSha: "b" }]);
    expect(plan([L("a")], [V("a", false), V("b", true)], "b").toUpload).toMatchObject([{ sha256: "a", baseSha: "b" }]);
  });

  it("both replaced it: the team's wins, and it is said", () => {
    expect(plan([L("c")], [V("a", false), V("b", true)], "a").toReplace).toMatchObject([{ keepCopy: true, reason: "conflict" }]);
  });

  it("nothing agreed: an older version is just old, anything else is another file", () => {
    expect(plan([L("a")], [V("a", false), V("b", true)], null).toReplace).toMatchObject([{ keepCopy: false }]);
    expect(plan([L("x")], [V("b", true)], null).toSetAside).toMatchObject([{ sha256: "x" }]);
    expect(plan([L("x")], [V("b", true)], null, false).toReplace).toMatchObject([{ keepCopy: true, reason: "no-base" }]);
  });

  it("a new computer gets the current one only", () => {
    expect(plan([], [V("a", false), V("b", true)], null).toDownload.map((b) => b.sha256)).toEqual(["b"]);
  });

  it("a new picture says it is new", () => {
    expect(plan([L("a")], [], null).toUpload).toMatchObject([{ baseSha: "none" }]);
  });

  it("an older server, which does not say: as before", () => {
    const p = plan([L("c")], [V("a", undefined), V("b", undefined)], "b");
    expect(p.toUpload).toEqual([L("c")]);
    expect(p.toReplace).toEqual([]);
    expect(plan([L("a")], [V("a", undefined), V("b", undefined)], "a")).toMatchObject({ toUpload: [], toReplace: [], toDownload: [] });
  });
});

/** A server that keeps versions the way blobs/versions.ts does. */
class Server {
  versions = new Map<string, Array<{ sha: string; at: number }>>();
  clock = 0;
  current(path: string) {
    return [...(this.versions.get(path) ?? [])].sort((a, b) => b.at - a.at)[0] ?? null;
  }
  list(): ServerBlob[] {
    return [...this.versions].flatMap(([path, vs]) => vs.map((v) => V(v.sha, v === this.current(path), path)));
  }
  stale(path: string, base: string | null | undefined): Error | null {
    const cur = this.current(path);
    if (!base || !cur || base === cur.sha) return null;
    return Object.assign(new Error("stale_base"), { status: 409, code: "stale_base", body: { error: "stale_base", current: V(cur.sha, true, path) }, current: V(cur.sha, true, path) });
  }
  put(path: string, sha: string) {
    const vs = this.versions.get(path) ?? [];
    this.versions.set(path, vs);
    const v = vs.find((x) => x.sha === sha);
    if (v) v.at = ++this.clock;
    else vs.push({ sha, at: ++this.clock });
  }
}

class Device {
  disk = new Map<string, string>();
  bases = new Map<string, { sha: string; origin: AttachmentOrigin }>();
  sync: AttachmentSync;
  bodies: unknown[] = [];
  /** Runs once, between an intent and its `complete`. */
  between: (() => void) | null = null;
  /** Reads part of the vault: told only of the pictures a note shows. */
  shown: string[] | null = null;
  constructor(readonly server: Server) {
    const deps: AttachmentSyncDeps = {
      listLocal: async () => [...this.disk].map(([relPath, sha256]) => ({ relPath, sha256, size: 1 })),
      readLocal: async () => new Uint8Array([1]),
      writeLocal: async () => undefined,
      listServer: async () => server.list().filter((b) => !this.shown || this.shown.includes(b.relPath!)),
      referencedAttachments: async (ps) => new Set(ps.filter((p) => p === P)),
      removeLocal: async (p) => void this.disk.delete(p),
      uploadServer: async () => undefined,
      downloadServer: async () => new Uint8Array([1]),
      createIntent: async (i) => {
        const e = server.stale(i.relPath, i.baseSha);
        if (e) throw e;
        return {
          blobId: `${i.relPath}#${i.sha256}`,
          completeUrl: `${i.relPath}#${i.sha256}`,
          upload: { kind: "single", method: "PUT", url: "https://s3.test/x", headers: {}, expiresAt: Date.now() + 60_000, direct: true },
        } as never;
      },
      putFile: async () => ({ status: 200, etag: null, verified: true }) as never,
      completeUpload: async (url, body) => {
        this.bodies.push(body);
        this.between?.();
        this.between = null;
        const [path, sha] = url.split("#");
        const e = server.stale(path, (body as { baseSha?: string }).baseSha);
        if (e) throw e;
        server.put(path, sha);
      },
      downloadUrl: async (id) => ({ url: id, expiresAt: null, direct: true }),
      fetchToFile: async (i) => {
        const [path, sha] = i.url.split("#");
        const here = this.disk.get(i.relPath);
        if (here !== undefined && here !== i.onlyOver) throw new Error("changed on disk");
        this.disk.set(path, sha);
        return { status: 200, bytes: 1 };
      },
      attachmentBase: (p) => this.bases.get(p) ?? null,
      setAttachmentBase: (p, sha, origin) => void this.bases.set(p, { sha, origin }),
      forgetAttachmentBase: (p) => void this.bases.delete(p),
      setAsideFile: async (from, to) => {
        this.disk.set(to, this.disk.get(from)!);
        this.disk.delete(from);
      },
      filesAdopted: () => true,
      isCurrent: () => true,
    } as Partial<AttachmentSyncDeps> as AttachmentSyncDeps;
    this.sync = new AttachmentSync(deps);
  }
}

describe("replacing a picture, between computers", () => {
  it("reaches a computer that has the old one, and so does putting the old one back", async () => {
    const s = new Server();
    const [a, b] = [new Device(s), new Device(s)];
    a.disk.set(P, "1");
    await a.sync.reconcile();
    await b.sync.reconcile();
    expect(b.disk.get(P)).toBe("1");
    a.disk.set(P, "2");
    await a.sync.reconcile();
    await b.sync.reconcile();
    expect(b.disk.get(P)).toBe("2");
    b.disk.set(P, "1");
    await b.sync.reconcile();
    await a.sync.reconcile();
    expect(a.disk.get(P)).toBe("1");
    expect(s.current(P)?.sha).toBe("1");
  });

  it("a teammate's version that lands during our upload stays", async () => {
    const s = new Server();
    const a = new Device(s);
    a.disk.set(P, "1");
    await a.sync.reconcile();
    a.disk.set(P, "2");
    a.between = () => s.put(P, "3");
    await a.sync.reconcile();
    await a.sync.reconcile();
    expect(a.bodies[a.bodies.length - 1]).toMatchObject({ baseSha: "1" });
    expect(s.current(P)?.sha).toBe("3");
    expect(a.disk.get(P)).toBe("3");
  });

  it("two new pictures of one name are both kept", async () => {
    const s = new Server();
    const [a, b] = [new Device(s), new Device(s)];
    a.disk.set(P, "1");
    b.disk.set(P, "2");
    await a.sync.reconcile();
    for (let i = 0; i < 3; i++) for (const d of [b, a]) await d.sync.reconcile();
    for (const d of [a, b]) expect(Object.fromEntries(d.disk)).toEqual({ [P]: "1", "attachments/logo (1).png": "2" });
  });

  it("a kept picture no note shows stays with who made it", async () => {
    const s = new Server();
    const [a, b] = [new Device(s), new Device(s)];
    b.shown = [P];
    a.disk.set(P, "1");
    b.disk.set(P, "2");
    await a.sync.reconcile();
    for (let i = 0; i < 4; i++) await b.sync.reconcile();
    expect(Object.fromEntries(b.disk)).toEqual({ [P]: "1", "attachments/logo (1).png": "2" });
    expect(s.current("attachments/logo (1).png")?.sha).toBe("2");
    b.disk.set("attachments/logo (1).png", "3");
    for (let i = 0; i < 3; i++) await b.sync.reconcile();
    expect(b.disk.get("attachments/logo (1).png")).toBe("3");
    expect(s.current("attachments/logo (1).png")?.sha).toBe("3");
  });

  it.each([1, 2, 3, 4, 5, 6])("any order of changes ends the same everywhere (seed %i)", async (seed) => {
    let x = seed * 7919;
    const rnd = (n: number) => (x = (x * 1103515245 + 12345) & 0x7fffffff) % n;
    const s = new Server();
    const ds = [new Device(s), new Device(s), new Device(s)];
    const paths = [P, "attachments/b.png"];
    for (let step = 0; step < 60; step++) {
      const d = ds[rnd(3)];
      if (rnd(2)) d.disk.set(paths[rnd(2)], String(rnd(5)));
      else await d.sync.reconcile();
    }
    for (let i = 0; i < 6; i++) for (const d of ds) await d.sync.reconcile();
    for (const d of ds) {
      expect(Object.fromEntries([...d.disk].sort())).toEqual(Object.fromEntries([...ds[0].disk].sort()));
      for (const [p, sha] of d.disk) expect(sha).toBe(s.current(p)?.sha);
    }
  });
});
