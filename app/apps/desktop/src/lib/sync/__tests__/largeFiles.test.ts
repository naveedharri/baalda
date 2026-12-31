import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AttachmentSync,
  planBinarySync,
  type AttachmentSyncDeps,
  type LocalAttachment,
  type LocalListing,
  type ServerBlob,
} from "../attachments";
import { uploadStateKey } from "../largeFiles";

/**
 * Big files against a made-up disk, server and bucket. A file's content is a
 * short word; its size is a number next to it. "Big" starts at 100 here, a part
 * is 10 and a download piece 25.
 */
const sha = (content: string) => `sha-${content}`;
interface F {
  content: string;
  size: number;
}

class World {
  disk = new Map<string, F>();
  read = new Map<string, string>(); // content already read, by path
  localIds = new Map<string, string>();
  blobs: Array<ServerBlob & { ready: boolean; uploadId?: string }> = [];
  store = new Map<string, Map<number, string>>(); // uploadId → parts
  states = new Map<string, string>();
  partials = new Map<string, number>();
  bases = new Map<string, string>();
  puts: string[] = [];
  smallPuts: string[] = [];
  reads: string[] = [];
  notices: string[] = [];
  cancelled: string[] = [];
  free: number | null = 1e9;
  maxVideo: number | null = 5000;
  quota = Infinity;
  links = 0;
  denied = false;
  onPart: ((path: string, n: number) => void | Promise<void>) | null = null;
  onPiece: ((shaOf: string, have: number) => void) | null = null;
  id = 0;

  put(path: string, content: string, size: number) {
    this.disk.set(path, { content, size });
    this.read.delete(path);
    if (!this.localIds.has(path)) this.localIds.set(path, `f${++this.id}`);
  }
  move(from: string, to: string) {
    this.disk.set(to, this.disk.get(from)!);
    this.disk.delete(from);
    if (this.read.has(from)) this.read.set(to, this.read.get(from)!);
    this.read.delete(from);
    this.localIds.set(to, this.localIds.get(from)!);
    this.localIds.delete(from);
  }
  serve(path: string, content: string, size: number) {
    const id = `b${++this.id}`;
    this.blobs.push({ id, sha256: sha(content), relPath: path, size, docId: `d-${path}`, ready: true });
    return id;
  }
  listing(): LocalListing[] {
    return [...this.disk].map(([relPath, f]) => ({
      relPath,
      size: f.size,
      sha256: f.size >= 100 && this.read.get(relPath) !== f.content ? null : sha(f.content),
    }));
  }
  sums(relPath: string, partBytes: number) {
    const f = this.disk.get(relPath);
    if (!f) throw new Error("not found");
    this.read.set(relPath, f.content);
    const n = Math.ceil(f.size / partBytes);
    return {
      sha256: sha(f.content),
      size: f.size,
      partBytes,
      partSha256: Array.from({ length: n }, (_, i) => `${f.content}#${i + 1}`),
    };
  }
  get listed() {
    return this.blobs.filter((b) => b.ready);
  }

  deps(over: Partial<AttachmentSyncDeps> = {}): AttachmentSyncDeps {
    const status = (s: number, code?: string) => Object.assign(new Error(code ?? `HTTP ${s}`), { status: s, code });
    return {
      listLocal: async () => this.listing(),
      listServer: async () => this.listed.map((b) => ({ ...b })),
      readLocal: async () => new Uint8Array(),
      writeLocal: async () => undefined,
      uploadServer: async () => undefined,
      downloadServer: async () => new Uint8Array(),
      localFileIds: async () => new Map(this.localIds),
      filesWithBytes: async () => true,
      registerFile: async ({ id }) => id,
      fileBase: (id) => this.bases.get(id) ?? null,
      setFileBase: (id, s) => void this.bases.set(id, s),
      notify: (t) => void this.notices.push(t),
      isCurrent: () => true,
      createIntent: async (i) => {
        const same = this.listed.find((b) => b.sha256 === i.sha256);
        if (same) {
          const own = this.listed.find((b) => b.sha256 === i.sha256 && b.relPath === i.relPath);
          if (!own) {
            // Another file with these bytes: the bucket copies them, and the
            // row waits for `complete` like any other (the real server's answer).
            const id = `b${++this.id}`;
            const docId = i.register?.docId ?? i.docId;
            this.blobs.push({ id, sha256: i.sha256, relPath: i.relPath, size: i.size, docId, ready: false });
            return { copied: true, blobId: id, completeUrl: `c/${id}` } as never;
          }
          return {
            deduped: true,
            blob: { id: own.id },
            file: { id: own.docId!, docId: own.docId!, folderId: null, path: i.relPath, status: "adopted" },
          } as never;
        }
        const used = this.listed.reduce((n, b) => n + (b.size ?? 0), 0);
        if (used + i.size > this.quota) throw status(402, "storage_limit_reached");
        if (i.size < 100) {
          const id = `b${++this.id}`;
          this.blobs.push({ id, sha256: i.sha256, relPath: i.relPath, size: i.size, docId: i.register?.docId ?? i.docId, ready: false });
          return {
            deduped: false, blobId: id, completeUrl: `c/${id}`,
            upload: { kind: "single", method: "PUT", url: `s/${i.relPath}`, headers: {}, expiresAt: 0, direct: true },
          } as never;
        }
        let row = this.blobs.find((b) => !b.ready && b.id === i.blobId && b.uploadId === i.uploadId);
        if (row) Object.assign(row, { relPath: i.relPath, docId: i.register?.docId ?? i.docId });
        else {
          row = {
            id: `b${++this.id}`, sha256: i.sha256, relPath: i.relPath, size: i.size,
            docId: i.register?.docId ?? i.docId, ready: false, uploadId: `u${this.id}`,
          };
          this.blobs.push(row);
          this.store.set(row.uploadId!, new Map());
        }
        const have = this.store.get(row.uploadId!)!;
        const n = Math.ceil(i.size / 10);
        const missing = Array.from({ length: n }, (_, k) => k + 1).filter((k) => !have.has(k));
        return {
          deduped: false, blobId: row.id, completeUrl: `c/${row.id}`,
          upload: {
            kind: "multipart", method: "PUT", uploadId: row.uploadId, partBytes: 10, headers: {}, expiresAt: 0,
            direct: true, partsUrl: "p",
            parts: missing.slice(0, 16).map((k) => ({ partNumber: k, url: `${row!.uploadId}/${k}` })),
            uploaded: [...have].map(([partNumber, v]) => ({ partNumber, etag: `"${v}"` })),
          },
        } as never;
      },
      putFile: async (p) => {
        if (!p.range) {
          this.smallPuts.push(p.relPath);
          return { status: 200, etag: "x", verified: true } as never;
        }
        const [up, k] = p.url.split("/");
        const n = Number(k);
        await this.onPart?.(p.relPath, n);
        const now = this.disk.get(p.relPath);
        if (!now) throw new Error("not found");
        if (`${now.content}#${n}` !== p.range.sha256) throw new Error("file changed during upload");
        this.puts.push(`${now.content}#${n}`);
        this.store.get(up)!.set(n, p.range.sha256!);
        return { status: 200, etag: `"${p.range.sha256}"`, verified: true } as never;
      },
      putBytes: async () => ({ status: 200 }) as never,
      completeUpload: async (url, body) => {
        const row = this.blobs.find((b) => `c/${b.id}` === url)!;
        if (row.uploadId) {
          const parts = [...this.store.get(row.uploadId)!].sort((a, b) => a[0] - b[0]);
          expect(body?.parts?.map((x) => x.etag.replace(/"/g, ""))).toEqual(parts.map((x) => x[1]));
          expect(new Set(parts.map((x) => `sha-${x[1].split("#")[0]}`))).toEqual(new Set([row.sha256]));
          expect(parts.length).toBe(Math.ceil(row.size! / 10));
        }
        // The newest version of a file is the only one listed.
        this.blobs = this.blobs.filter((b) => b === row || !b.ready || b.relPath !== row.relPath);
        row.ready = true;
        return { file: { id: row.docId!, docId: row.docId!, folderId: null, path: row.relPath!, status: "created" } } as never;
      },
      downloadUrl: async (id) => {
        this.links++;
        if (this.denied) throw status(403, "no_access");
        if (!this.listed.some((b) => b.id === id)) throw status(404, "not_found");
        return { url: `g/${id}`, direct: true } as never;
      },
      fetchToFile: async (i) => {
        const row = this.listed.find((b) => `g/${b.id}` === i.url)!;
        this.disk.set(i.relPath, { content: row.sha256.slice(4), size: row.size ?? 0 });
        return { status: 200, bytes: row.size } as never;
      },
      large: {
        fromBytes: 100,
        pieceBytes: 25,
        keepFreeBytes: 1000,
        readSums: async (p, n) => {
          this.reads.push(p);
          return this.sums(p, n);
        },
        fetchPiece: async (i) => {
          const have = this.partials.get(i.sha256) ?? 0;
          this.onPiece?.(i.sha256, have);
          const bytes = Math.min(i.size, have + i.pieceBytes);
          this.partials.set(i.sha256, bytes);
          return { status: 206, bytes };
        },
        finishDownload: async (i) => {
          expect(this.partials.get(i.sha256)).toBe(i.size);
          const at = this.disk.get(i.relPath);
          if ((at ? sha(at.content) : "") !== i.onlyOver) throw new Error("file changed meanwhile");
          this.partials.delete(i.sha256);
          this.disk.set(i.relPath, { content: i.sha256.slice(4), size: i.size });
          this.read.set(i.relPath, i.sha256.slice(4));
          if (!this.localIds.has(i.relPath)) this.localIds.set(i.relPath, `f${++this.id}`);
        },
        partials: async () => [...this.partials].map(([s, bytes]) => ({ sha256: s, bytes })),
        dropPartial: async (s) => void this.partials.delete(s),
        freeSpace: async () => this.free,
        states: async () => [...this.states],
        setState: async (k, v) => void (v === null ? this.states.delete(k) : this.states.set(k, v)),
        resumable: async () => true,
        maxVideoBytes: async () => this.maxVideo,
        partLinks: async (_b, up, ns) => {
          if (!this.store.has(up)) throw status(404, "upload_gone");
          return { parts: ns.map((partNumber) => ({ partNumber, url: `${up}/${partNumber}` })) };
        },
        cancelUpload: async (id) => {
          this.cancelled.push(id);
          this.blobs = this.blobs.filter((b) => b.id !== id || b.ready);
        },
        sleep: async () => undefined,
      },
      ...over,
    };
  }
}

const syncs: AttachmentSync[] = [];
const start = (w: World, over: Partial<AttachmentSyncDeps> = {}) => {
  const s = new AttachmentSync(w.deps(over), 10);
  syncs.push(s);
  return s;
};
/** Until the engine says it owes nothing (what the command line waits for). */
async function settle(s: AttachmentSync, rounds = 400) {
  await s.reconcile();
  for (let i = 0; i < rounds && s.isBusy(); i++) await vi.advanceTimersByTimeAsync(1000);
  expect(s.isBusy()).toBe(false);
}
const contents = (w: World) => w.listed.map((b) => `${b.relPath}=${b.sha256}`).sort();

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  for (const s of syncs.splice(0)) s.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("big files going up", () => {
  it("reads and sends each once, small files first", async () => {
    const w = new World();
    w.put("V/a.mp4", "a", 205);
    w.put("V/b.mp4", "b", 100);
    w.put("V/note.pdf", "p", 5);
    const s = start(w);
    await s.reconcile();
    expect(w.smallPuts).toEqual(["V/note.pdf"]);
    await settle(s);
    expect(contents(w)).toEqual(["V/a.mp4=sha-a", "V/b.mp4=sha-b", "V/note.pdf=sha-p"]);
    expect(w.puts.length).toBe(21 + 10);
    expect(w.states.size).toBe(0);
    expect(s.bigFileCounts().up).toEqual({ done: 0, total: 0 });
  });

  it("not in the local index yet: goes once it is, with no other change to wake it", async () => {
    const w = new World();
    w.put("V/a.mp4", "a", 110);
    const id = w.localIds.get("V/a.mp4")!;
    w.localIds.delete("V/a.mp4");
    const s = start(w);
    await s.reconcile();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(contents(w)).toEqual([]);
    w.localIds.set("V/a.mp4", id);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(contents(w)).toEqual(["V/a.mp4=sha-a"]);
  });

  it("a new video where another one moved away from goes up as its own file", async () => {
    // Left by an app that moved the folder and kept the old path's id too.
    const w = new World();
    w.serve("New/clip.mp4", "old", 110);
    const row = w.blobs[0]!;
    w.put("New/clip.mp4", "old", 110);
    w.put("Old/clip.mp4", "fresh", 120);
    w.bases.set(row.docId!, row.sha256);
    const ids = new Map([["New/clip.mp4", row.docId!], ["Old/clip.mp4", row.docId!]]);
    await settle(start(w, {
      knownFileId: (p) => ids.get(p) ?? null,
      rememberFileId: (p, id) => void ids.set(p, id),
      forgetStaleFileId: (p) => void ids.delete(p),
    }));
    expect(contents(w)).toEqual(["New/clip.mp4=sha-old", "Old/clip.mp4=sha-fresh"]);
    expect(new Set(w.listed.map((b) => b.docId)).size).toBe(2);
  });

  it("the same video twice is sent once", async () => {
    const w = new World();
    w.put("V/a.mp4", "a", 150);
    w.put("V/copy.mp4", "a", 150);
    await settle(start(w));
    expect(contents(w)).toEqual(["V/a.mp4=sha-a", "V/copy.mp4=sha-a"]);
    expect(w.puts.length).toBe(15);
  });

  it("goes on after a restart with only the parts still missing", async () => {
    const w = new World();
    w.put("V/a.mp4", "a", 300);
    let stopped = false;
    const first = start(w, { isCurrent: () => !stopped });
    w.onPart = () => {
      if (w.puts.length >= 12) stopped = true;
    };
    await first.reconcile();
    await vi.advanceTimersByTimeAsync(20_000);
    first.stop();
    const before = w.puts.length;
    expect(before).toBeGreaterThanOrEqual(12);
    expect(before).toBeLessThan(30);
    w.onPart = null;
    await settle(start(w));
    expect(contents(w)).toEqual(["V/a.mp4=sha-a"]);
    // At most the parts in flight at the stop went twice.
    expect(w.puts.length).toBeLessThanOrEqual(30 + 8);
    expect(w.cancelled).toEqual([]);
  });

  it("a part that fails is sent again by itself", async () => {
    const w = new World();
    w.put("V/a.mp4", "a", 200);
    const failed = new Set<number>();
    w.onPart = (_p, n) => {
      if (n % 3 === 0 && !failed.has(n)) {
        failed.add(n);
        throw new Error("connection reset");
      }
    };
    await settle(start(w));
    expect(contents(w)).toEqual(["V/a.mp4=sha-a"]);
    expect(w.puts.length).toBe(20);
  });

  it("edited on the way: the old upload is given up, the new version goes", async () => {
    const w = new World();
    w.put("V/a.mp4", "a", 200);
    w.onPart = (_p, n) => {
      if (n === 9 && w.disk.get("V/a.mp4")!.content === "a") w.put("V/a.mp4", "a2", 210);
    };
    await settle(start(w));
    expect(contents(w)).toEqual(["V/a.mp4=sha-a2"]);
    expect(w.cancelled.length).toBeGreaterThanOrEqual(1);
    expect(w.states.size).toBe(0);
  });

  it("deleted on the way: nothing is listed and the parts are given up", async () => {
    const w = new World();
    w.put("V/a.mp4", "a", 300);
    const s = start(w);
    w.onPart = (_p, n) => {
      if (n !== 9) return;
      w.disk.delete("V/a.mp4");
      s.scheduleReconcile();
    };
    await settle(s);
    expect(contents(w)).toEqual([]);
    expect(w.cancelled.length).toBe(1);
    expect(w.states.size).toBe(0);
  });

  it("renamed on the way: goes on under the new name", async () => {
    const w = new World();
    w.put("V/a.mp4", "a", 300);
    const s = start(w);
    w.onPart = (p, n) => {
      if (n !== 9 || !w.disk.has(p) || p !== "V/a.mp4") return;
      w.move("V/a.mp4", "V/z.mp4");
      s.scheduleReconcile();
    };
    await settle(s);
    expect(contents(w)).toEqual(["V/z.mp4=sha-a"]);
    expect(w.cancelled).toEqual([]);
    expect(w.puts.length).toBeLessThanOrEqual(30 + 8);
  });

  it("storage full: that one waits, a smaller one still goes, small files too", async () => {
    const w = new World();
    w.quota = 260;
    w.put("V/big.mp4", "big", 300);
    w.put("V/fits.mp4", "fits", 150);
    const s = start(w);
    await settle(s);
    expect(contents(w)).toEqual(["V/fits.mp4=sha-fits"]);
    w.put("V/x.pdf", "x", 5);
    await settle(s);
    expect(contents(w)).toContain("V/x.pdf=sha-x");
    w.quota = Infinity;
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    await settle(s);
    expect(contents(w)).toContain("V/big.mp4=sha-big");
  });

  it("over the limit: never read, said once, and sent when the limit grows", async () => {
    const w = new World();
    w.maxVideo = 200;
    w.put("V/huge.mp4", "h", 201);
    w.put("V/edge.mp4", "e", 200);
    const s = start(w);
    await settle(s);
    await settle(s);
    expect(contents(w)).toEqual(["V/edge.mp4=sha-e"]);
    expect(w.reads).not.toContain("V/huge.mp4");
    expect(w.notices.length).toBe(1);
    expect(w.notices[0]).toContain("It stays on this computer.");
    expect(s.bigFileNote("V/huge.mp4")).toContain("It stays on this computer.");
    w.maxVideo = 500;
    await settle(start(w));
    expect(contents(w)).toContain("V/huge.mp4=sha-h");
  });
});

describe("big files coming down", () => {
  it("in pieces, with a new link for each", async () => {
    const w = new World();
    w.serve("V/a.mp4", "a", 110);
    await settle(start(w));
    expect(w.disk.get("V/a.mp4")).toEqual({ content: "a", size: 110 });
    expect(w.links).toBeGreaterThanOrEqual(6); // 5 pieces and one before it appears
    expect(w.partials.size).toBe(0);
  });

  it("goes on after a restart", async () => {
    const w = new World();
    w.serve("V/a.mp4", "a", 200);
    let stopped = false;
    const pieces: number[] = [];
    w.onPiece = (_s, have) => {
      pieces.push(have);
      if (have >= 75) stopped = true;
    };
    const first = start(w, { isCurrent: () => !stopped });
    await first.reconcile();
    await vi.advanceTimersByTimeAsync(5_000);
    first.stop();
    expect(w.disk.size).toBe(0);
    w.onPiece = (_s, have) => void pieces.push(have);
    await settle(start(w));
    expect(w.disk.get("V/a.mp4")!.content).toBe("a");
    expect(pieces).toEqual([0, 25, 50, 75, 100, 125, 150, 175]);
  });

  it("a damaged download is fetched once more from the start, then blamed on the server", async () => {
    for (const bad of [1, 9]) {
      const w = new World();
      w.serve("V/a.mp4", "a", 110);
      let finishes = 0;
      const deps = w.deps();
      const finish = deps.large!.finishDownload;
      deps.large!.finishDownload = async (i) => {
        if (++finishes > bad) return finish(i);
        w.partials.delete(i.sha256);
        throw new Error("downloaded bytes hash to 00, expected 11");
      };
      const s = new AttachmentSync(deps, 10);
      syncs.push(s);
      await settle(s);
      expect(w.disk.get("V/a.mp4")?.content).toBe(bad === 1 ? "a" : undefined);
      expect(finishes).toBe(2);
    }
  });

  it("one that lands while the disk is being listed is not fetched again", async () => {
    const w = new World();
    w.serve("V/a.mp4", "a", 100);
    w.serve("V/b.mp4", "b", 100);
    let pieces = 0;
    w.onPiece = () => void pieces++;
    let slow = false;
    const s = start(w, {
      listLocal: async () => {
        const seen = w.listing();
        // Slow enough for both to land meanwhile.
        if (slow) for (let i = 0; i < 200 && w.disk.size < 2; i++) await Promise.resolve();
        return seen;
      },
    });
    await s.reconcile();
    slow = true;
    await settle(s);
    expect(w.disk.size).toBe(2);
    expect(pieces).toBe(8);
    expect(w.partials.size).toBe(0);
  });

  it("access ends halfway: it stops and nothing of it stays", async () => {
    const w = new World();
    w.serve("V/a.mp4", "a", 200);
    const s = start(w);
    w.onPiece = (_s, have) => {
      if (have !== 50) return;
      w.denied = true;
      w.blobs = [];
      s.scheduleReconcile();
    };
    await settle(s);
    expect(w.disk.size).toBe(0);
    expect(w.partials.size).toBe(0);
  });

  it("no room: says so once, takes nothing, and goes on when there is", async () => {
    const w = new World();
    w.free = 1100;
    w.serve("V/a.mp4", "a", 200);
    const s = start(w);
    await settle(s);
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    expect(w.disk.size).toBe(0);
    expect(w.notices.filter((n) => n.startsWith("Not enough space"))).toHaveLength(1);
    w.free = 1e9;
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    await settle(s);
    expect(w.disk.has("V/a.mp4")).toBe(true);
  });

  it("a teammate's file already here under the same name is read, not fetched", async () => {
    const w = new World();
    w.serve("V/a.mp4", "a", 200);
    w.put("V/a.mp4", "a", 200);
    await settle(start(w));
    expect(w.links).toBe(0);
    expect(w.puts).toEqual([]);
    expect(contents(w)).toEqual(["V/a.mp4=sha-a"]);
  });
});

describe("a big file nothing has read yet", () => {
  // Many small random vaults: whatever the plan says, it never names one.
  it("is never the subject of a decision", () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let round = 0; round < 20_000; round++) {
      const local: LocalAttachment[] = [];
      const unread: Array<{ relPath: string; size: number }> = [];
      const ids = new Map<string, string>();
      const bases = new Map<string, string>();
      const server: ServerBlob[] = [];
      for (let i = 0; i < 4; i++) {
        const relPath = `V/${i}.mp4`;
        const size = 100 + rnd(3);
        if (rnd(3)) ids.set(relPath, `d${rnd(5)}`);
        const kind = rnd(3);
        if (kind === 0) local.push({ relPath, size, sha256: `s${rnd(4)}` });
        else if (kind === 1) unread.push({ relPath, size });
        if (rnd(2)) {
          server.push({ id: `b${i}`, relPath: `V/${rnd(6)}.mp4`, sha256: `s${rnd(4)}`, size: 100 + rnd(3), docId: `d${i}` });
        }
        if (rnd(2)) bases.set(`d${i}`, `s${rnd(4)}`);
      }
      const plan = planBinarySync(local, server, {
        docIdFor: (p) => ids.get(p) ?? null,
        baseFor: (id) => bases.get(id) ?? null,
        isTombstoned: rnd(4) ? undefined : (id) => id === "d1",
        unread,
      });
      const paths = new Set(unread.map((u) => u.relPath));
      const unreadIds = new Set(unread.map((u) => ids.get(u.relPath)).filter(Boolean));
      const named = [
        ...plan.toUpload.map((a) => a.relPath),
        ...plan.toDownload.map((b) => b.relPath),
        ...plan.toReplace.map((r) => r.local.relPath),
        ...plan.toTrash.map((t) => t.local.relPath),
        ...plan.toFollow.flatMap((f) => [f.from, f.to]),
      ];
      for (const n of named) expect(paths.has(n as string), JSON.stringify({ local, unread, server, plan })).toBe(false);
      for (const b of plan.toDownload) expect(unreadIds.has(b.docId as string)).toBe(false);
    }
  });
});

// Random runs: files added, edited, renamed and deleted while others move, the
// app stopped and started, parts failing. Every file still here ends up on the
// server as it is, nothing here is ever changed, nothing unfinished is left.
it("ends the same whatever happens on the way", async () => {
  let happened = 0;
  for (let seed0 = 1; seed0 <= 150; seed0++) {
    let seed = seed0;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const w = new World();
    let word = 0;
    let runNo = 0;
    const gone = new Set<string>();
    const name = () => `V/${rnd(5)}-${++word}.mp4`;
    const content = () => (rnd(4) === 0 ? "same" : `c${++word}`);
    const sizeOf = (c: string) => (c === "same" ? 170 : 100 + rnd(150));
    const add = () => {
      const c = content();
      w.put(name(), c, sizeOf(c));
    };
    for (let i = 0; i < 1 + rnd(4); i++) add();
    let s!: AttachmentSync;
    const boot = () => {
      s?.stop();
      const mine = ++runNo;
      s = start(w, { isCurrent: () => mine === runNo });
      void s.reconcile();
    };
    let ops = 12;
    w.onPart = () => {
      if (ops > 0 && rnd(5) === 0) {
        ops--;
        const paths = [...w.disk.keys()];
        const p = paths[rnd(Math.max(1, paths.length))];
        const op = rnd(6);
        const sent = p && w.listed.some((b) => b.relPath === p);
        if (op === 0) add();
        else if (op === 1 && p) {
          const c = `c${++word}`;
          w.put(p, c, sizeOf(c));
        } else if (op === 2 && p && !sent) {
          gone.add(p);
          w.disk.delete(p);
        } else if (op === 3 && p && !sent) w.move(p, name());
        else if (op === 4) boot();
        else throw new Error("connection reset");
        s.scheduleReconcile();
      }
    };
    boot();
    for (let i = 0; i < 1500 && (i < 3 || s.isBusy()); i++) await vi.advanceTimersByTimeAsync(1000);
    const before = new Map([...w.disk].map(([p, f]) => [p, f.content]));
    await settle(s);
    expect(ops, `seed ${seed0}`).toBeLessThanOrEqual(12);
    for (const [p, c] of before) {
      expect(w.disk.get(p)?.content, `seed ${seed0} ${p}`).toBe(c);
      expect(w.listed.filter((b) => b.relPath === p && b.sha256 === sha(c)).length, `seed ${seed0} ${p}`).toBe(1);
    }
    for (const p of gone) expect(w.disk.has(p), `seed ${seed0} ${p} came back`).toBe(false);
    expect(w.states.size, `seed ${seed0}`).toBe(0);
    s.stop();
    happened += 12 - ops;
  }
  expect(happened).toBeGreaterThan(300);
}, 120_000);

it("an unfinished upload of a file nobody read since is kept", async () => {
  const w = new World();
  w.put("V/a.mp4", "a", 200);
  w.states.set(uploadStateKey("sha-a"), JSON.stringify({ blobId: "bx", uploadId: "ux", partBytes: 10, size: 200, etags: {} }));
  const s = start(w);
  await s.reconcile();
  expect(w.cancelled).toEqual([]);
});
