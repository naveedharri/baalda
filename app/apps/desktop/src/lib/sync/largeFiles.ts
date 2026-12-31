// Big files (videos): sent in parts and fetched in pieces, so a restart, a bad
// connection or a slow one never means starting again.
//
// Pure: every step that touches the disk or the network is handed in. What is
// here decides the order, what is tried again and when to stop. The two lines
// that run beside the normal pass live in `attachments.ts`.

import type { BlobUploadPart } from "../api";

/** From this size a file goes through its own line, in parts. */
export const LARGE_FILE_BYTES = 100 * 1024 * 1024;
/** The part size the first read notes checksums for (the server's own). */
export const UPLOAD_PART_BYTES = 16 * 1024 * 1024;
/** One download piece. Each needs a new link, so access is asked again. */
export const DOWNLOAD_PIECE_BYTES = 64 * 1024 * 1024;
/** Room always left on the disk. */
export const KEEP_FREE_BYTES = 5 * 1024 * 1024 * 1024;

const FIRST_PARTS_AT_ONCE = 4;
const MOST_PARTS_AT_ONCE = 8;
/** A part slower than this means the connection is shared by too many. */
const SLOW_PART_MS = 45_000;
const QUICK_PART_MS = 10_000;
const LINKS_AT_ONCE = 16;
const TRIES = 5;

/** What one read of a big file told (Rust `hash_large_file`). */
export interface LargeFileSums {
  sha256: string;
  size: number;
  partBytes: number;
  partSha256: string[];
}

/** The disk and server steps a big file needs beyond the ordinary ones. */
export interface LargeFileDeps {
  /** Files from this size take the line. */
  fromBytes: number;
  pieceBytes: number;
  keepFreeBytes: number;
  readSums(relPath: string, partBytes: number): Promise<LargeFileSums>;
  fetchPiece(input: {
    url: string;
    headers: Record<string, string>;
    sha256: string;
    size: number;
    pieceBytes: number;
  }): Promise<{ status: number; bytes: number; error?: string | null }>;
  finishDownload(input: {
    relPath: string;
    sha256: string;
    size: number;
    tree: boolean;
    onlyOver: string;
  }): Promise<unknown>;
  partials(): Promise<Array<{ sha256: string; bytes: number }>>;
  dropPartial(sha256: string): Promise<void>;
  /** Bytes free on the vault's disk; null = the system won't say. */
  freeSpace(): Promise<number | null>;
  states(): Promise<Array<[key: string, value: string]>>;
  setState(key: string, value: string | null): Promise<void>;
  /** Does the server let an upload be picked up again (`resumable-files`)? */
  resumable(): Promise<boolean>;
  /** The biggest video the server takes; null = it does not say. */
  maxVideoBytes(): Promise<number | null>;
  partLinks(blobId: string, uploadId: string, partNumbers: number[]): Promise<{ parts: BlobUploadPart[] }>;
  cancelUpload(blobId: string): Promise<void>;
  sleep?(ms: number): Promise<void>;
}

/** An unfinished upload as it is saved between runs. */
export interface SavedUpload {
  blobId: string;
  uploadId: string;
  partBytes: number;
  size: number;
  etags: Record<string, string>;
}

export const uploadStateKey = (sha256: string): string => `up:${sha256}`;

export function parseSavedUpload(value: string | undefined): SavedUpload | null {
  if (!value) return null;
  try {
    const v = JSON.parse(value) as SavedUpload;
    return typeof v.blobId === "string" && typeof v.uploadId === "string" && typeof v.size === "number" && v.etags
      ? v
      : null;
  } catch {
    return null;
  }
}

/** The file is not the one this transfer is for any more (deleted, renamed,
 *  edited, the vault closed). Not a failure: what is true now is planned again. */
export class NoLongerWanted extends Error {}
/** The store or the server no longer knows this upload: it starts afresh. */
export class UploadGone extends Error {}

const statusOf = (e: unknown): number | null => {
  const s = (e as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : null;
};
const withStatus = (message: string, status: number): Error => Object.assign(new Error(message), { status });
const bare = (etag: string): string => etag.replace(/^W\//, "").replace(/"/g, "");

/**
 * Parts that need no sending: confirmed by the store AND in our own saved list
 * with the same receipt. Ours alone may be lost; the store's alone may be bytes
 * from before an edit.
 */
export function partsAlreadyThere(
  saved: SavedUpload | null,
  uploadId: string,
  uploaded: ReadonlyArray<{ partNumber: number; etag: string }> | undefined,
): Map<number, string> {
  const out = new Map<number, string>();
  if (!saved || saved.uploadId !== uploadId) return out;
  for (const p of uploaded ?? []) {
    const mine = saved.etags[String(p.partNumber)];
    if (mine && bare(mine) === bare(p.etag)) out.set(p.partNumber, p.etag);
  }
  return out;
}

/** Send every part not there yet. Resolves with all receipts, in order. */
export async function sendParts(o: {
  size: number;
  partBytes: number;
  done: Map<number, string>;
  links: ReadonlyArray<BlobUploadPart>;
  put(partNumber: number, url: string, range: { start: number; end: number }): Promise<{ status: number; etag?: string | null }>;
  moreLinks(partNumbers: number[]): Promise<{ parts: BlobUploadPart[] }>;
  /** A part arrived: remember it before going on. */
  save(etags: ReadonlyMap<number, string>): Promise<void>;
  wanted(): boolean;
  /** Trying again changes nothing (the file changed, access ended). */
  final(e: unknown): boolean;
  progress?(bytesDone: number): void;
  sleep(ms: number): Promise<void>;
  now?(): number;
}): Promise<Array<{ partNumber: number; etag: string }>> {
  const now = o.now ?? Date.now;
  const count = Math.max(1, Math.ceil(o.size / o.partBytes));
  const etags = new Map([...o.done].filter(([n]) => n >= 1 && n <= count));
  const todo: number[] = [];
  for (let n = 1; n <= count; n++) if (!etags.has(n)) todo.push(n);
  const links = new Map(o.links.map((p) => [p.partNumber, p.url]));
  const range = (n: number) => ({ start: (n - 1) * o.partBytes, end: Math.min(n * o.partBytes, o.size) });
  const tell = () => {
    let bytes = 0;
    for (const n of etags.keys()) bytes += range(n).end - range(n).start;
    o.progress?.(bytes);
  };
  tell();

  let asking: Promise<void> | null = null;
  const linkFor = async (n: number): Promise<string> => {
    // One request at a time, for this part and the ones after it.
    while (!links.has(n)) {
      if (asking) {
        await asking.catch(() => undefined);
        continue;
      }
      const want = [n, ...todo.filter((m) => m !== n && !links.has(m))].slice(0, LINKS_AT_ONCE);
      asking = o.moreLinks(want).then(({ parts }) => {
        for (const p of parts) links.set(p.partNumber, p.url);
        if (!links.has(n)) throw new Error(`no link for part ${n}`);
      });
      try {
        await asking;
      } finally {
        asking = null;
      }
    }
    return links.get(n) as string;
  };

  const sendOne = async (n: number): Promise<number> => {
    for (let tries = 1; ; tries++) {
      if (!o.wanted()) throw new NoLongerWanted("no longer wanted");
      try {
        const url = await linkFor(n);
        const began = now();
        const res = await o.put(n, url, range(n));
        if (res.status >= 200 && res.status < 300) {
          if (!res.etag) throw new Error(`part ${n} came back without a receipt`);
          etags.set(n, res.etag);
          await o.save(etags);
          tell();
          return now() - began;
        }
        // The link ran out, or belongs to an upload the store dropped.
        links.delete(n);
        if (res.status === 404) throw new UploadGone("the store no longer knows this upload");
        throw withStatus(`part ${n} was refused: HTTP ${res.status}`, res.status);
      } catch (e) {
        if (e instanceof NoLongerWanted || e instanceof UploadGone || o.final(e)) throw e;
        if (!o.wanted()) throw new NoLongerWanted("no longer wanted");
        if (tries >= TRIES) throw e;
        await o.sleep(1000 * 2 ** tries);
      }
    }
  };

  let limit = FIRST_PARTS_AT_ONCE;
  let active = 0;
  let failure: unknown = null;
  await new Promise<void>((resolve) => {
    const pump = () => {
      while (!failure && active < limit && todo.length > 0) {
        const n = todo.shift() as number;
        active++;
        void sendOne(n)
          .then(
            (ms) => {
              if (ms > SLOW_PART_MS) limit = Math.max(1, limit - 1);
              else if (ms < QUICK_PART_MS) limit = Math.min(MOST_PARTS_AT_ONCE, limit + 1);
            },
            (e) => {
              failure ??= e;
            },
          )
          .finally(() => {
            active--;
            pump();
          });
      }
      if (active === 0) resolve();
    };
    pump();
  });
  if (failure) throw failure;
  return Array.from({ length: count }, (_, i) => {
    const etag = etags.get(i + 1);
    if (!etag) throw new Error(`only ${etags.size} of ${count} parts`);
    return { partNumber: i + 1, etag };
  });
}

/** Bring a file down piece by piece. Resolves once all of it is in the partial. */
export async function fetchPieces(o: {
  size: number;
  have: number;
  /** A new link for the next piece: the server checks access each time. */
  link(): Promise<{ url: string; headers: Record<string, string> }>;
  piece(url: string, headers: Record<string, string>): Promise<{ status: number; bytes: number; error?: string | null }>;
  wanted(): boolean;
  progress?(bytesDone: number): void;
  sleep(ms: number): Promise<void>;
}): Promise<void> {
  let have = o.have;
  let misses = 0;
  o.progress?.(have);
  while (have < o.size) {
    if (!o.wanted()) throw new NoLongerWanted("no longer wanted");
    const { url, headers } = await o.link();
    try {
      const res = await o.piece(url, headers);
      if (res.status !== 206 && res.status !== 200) {
        throw withStatus(`download failed: HTTP ${res.status} ${res.error ?? ""}`.trim(), res.status);
      }
      have = res.bytes;
      misses = 0;
      o.progress?.(have);
    } catch (e) {
      // Not in the store at all: asking again changes nothing.
      if (statusOf(e) === 404) throw e;
      if (++misses >= TRIES) throw e;
      if (!o.wanted()) throw new NoLongerWanted("no longer wanted");
      await o.sleep(1000 * 2 ** misses);
    }
  }
}

/** Sizes as people read them: "6.2 GB", "640 GB", "480 MB". */
export function readableSize(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb >= 10 ? Math.ceil(gb) : Math.round(gb * 10) / 10} GB`;
  return `${Math.max(1, Math.ceil(bytes / 1024 ** 2))} MB`;
}
