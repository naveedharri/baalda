// Binary sync (Phase 3 blob store, spec 02 §2/§5A). Diffs the vault's local
// binaries against the server's blob list BY CONTENT HASH (sha256) and moves
// the delta both ways: upload local-only files, download server-only files onto
// disk. Binaries never enter the note/CRDT pipeline — this is a plain
// content-addressed file mirror.
//
// ── Two homes, one mirror (PR3 Stage A) ────────────────────────────────────
// `attachments/` is the hidden, content-addressed store an editor drop writes
// to. A TREE binary is anything else the vault surfaces and the CRDT does not
// own — `Team/report.docx`, `Media/clip.mp4`. Both ride this mirror, and the
// difference is what happens either side of the bytes:
//
//   • a tree binary is REGISTERED as a server `files` row first, under the
//     local index's `files.id`, and its blob carries that id as `doc_id` — so
//     the permission resolver answers for the FILE (folder shares, org grants,
//     the sealed posture) instead of falling back to the blob store's path
//     heuristic. That ACL fix is the whole point of Stage A;
//   • a tree binary materializes through the TREE write guard
//     (`ipc.writeTreeBinary`), never through the `attachments/` one, which
//     stays exactly as strict as it was for server-supplied paths.
//
// Identity is still sha256 in both directions, which is Stage A's known
// limit: RENAMING a tree binary does not propagate ACROSS DEVICES (the bytes
// are unchanged, so the diff sees nothing to do and another device keeps the
// old name), and two paths holding identical bytes collapse to one blob. Stage
// B replaces the diff with a path-keyed one over `files.id`; the rename no-op
// is pinned by a test so that change is a visible one.
//
// What the hash-keyed diff CANNOT do at all is notice a deletion — a file that
// left this disk is, to it, content the server has and we don't, i.e. a
// download. That half is not the diff's to fix and lives in `binaryDeletes.ts`:
// it watches the disk, propagates the delete (and the local half of a rename,
// which moves the `files` row) and tells this mirror not to download a path
// whose window is still open (`deps.isDeletePending`).
//
// The rename is also where the two halves can FORK a file: a window the queue
// could not settle leaves the new path unregistered, and registering a path
// whose bytes are already a `files` row is how one file gets two doc_ids — with
// the blob, and so the ACL, bound to whichever came first. Two rails answer it
// here: nothing unregistered uploads while a window is unsettled
// (`deps.isRenamePending`), and a dedupe hit naming a row whose path is gone
// from this disk is adopted rather than duplicated (`reconcileDedupedRow`).
//
// The diff is pure and unit-tested in isolation; the `AttachmentSync` class
// wires it to injected I/O (ApiClient + Tauri ipc) and debounces watcher-driven
// reconciles so a burst of file events collapses into one pass.
//
// ── How bytes actually move ────────────────────────────────────────────────
// An upload is `intent → PUT → complete`, the SAME three steps whichever store
// the server keeps blobs in: the intent answers with a URL (our own route with
// a `?t=` upload token, or an S3/R2 presign) and the client never branches on
// the provider. Two things fall out of that: dedupe becomes a JSON round trip
// that moves ZERO bytes (the legacy route only said `deduped: true` AFTER a new
// device re-uploaded every attachment in full), and quota/MIME/size are
// answered before anything is sent.
//
// AUTHORIZATION IS THE POINT OF THE `direct` FLAG. An upload URL carries its
// own credential and NEVER gets our bearer — S3 rejects a request presenting
// both a presign and an `Authorization` header, and our own route's `?t=` query
// IS the auth. A download is the mirror image: `direct: true` is a presign and
// must be fetched clean; `direct: false` is our own `/api/blobs/:id`, where the
// bearer is required. That one rule lives in `downloadOne` below.
//
// A server that predates all this answers 404 on the intent; the client falls
// back to the legacy `POST /api/vaults/:id/blobs` and remembers, so exactly one
// upload pays for the probe.

import { VersionedMap } from "../versionedMap";
import { isHiddenName } from "../syncRules/folders";
import { UnmaterializablePaths } from "./windowsPaths";
import { announceAttachmentArrived } from "../attachmentArrivals";
import { formatFor, isNoteExt, isSurfacedFormat, mimeForPath as mimeForFormat } from "../formats";
import { isTransientPath, pathKey } from "../pathIdentity";
import { orderMoves, swapTempPath } from "./moveOrder";
import { numberedPath } from "./numberedPath";
import { BATCH_MAX_FILES, runPool, useBulkPath } from "./pool";
import {
  bytesRefusalKey,
  defaultRefusalStore,
  TEXT_REFUSAL_PREFIX,
  textRefusalKey,
  type RefusalStore,
} from "./blobRefusals";
import { reconcileReport } from "./reconcileReport";
import { sha256OfBytes } from "../skills/validate";
import {
  fetchPieces,
  NoLongerWanted,
  parseSavedUpload,
  partsAlreadyThere,
  readableSize,
  sendParts,
  UPLOAD_PART_BYTES,
  UploadGone,
  uploadStateKey,
  type LargeFileDeps,
  type LargeFileSums,
  type SavedUpload,
} from "./largeFiles";
import type { DocSyncState } from "./vaultScope";
import type {
  BlobCompleteBody,
  BlobDownloadTarget,
  BlobIntent,
  BlobIntentRegister,
  BlobUploadMultipart,
  BlobUploadPart,
  OneStepFileRow,
} from "../api";

/** Local attachment metadata (from `ipc.listAttachments`). */
export interface LocalAttachment {
  relPath: string;
  sha256: string;
  size?: number;
  /** Last-modified time (Unix ms), from the same walk as the hash. */
  modifiedMs?: number;
}

/**
 * A binary modified this recently is still being written (an AI agent saving
 * an image, a download in progress) and is not uploaded yet: its sha is of
 * bytes that will not last. The pass leaves it queued and asks again after the
 * quiet period.
 */
export const UPLOAD_QUIET_MS = 3_000;
/** Names tried for one file whose name is taken, before the next pass. */
const SET_ASIDE_TRIES = 50;
/** Asked a little after the quiet period ends, never a moment before. */
const SETTLE_SLACK_MS = 25;
/** At most one sidebar file-dot update per this many ms during a pass. */
export const FILE_STATES_GAP_MS = 100;
/** How many extra passes one failed offline-rename move may ask for. */
const MOVE_RETRY_MAX = 3;
/** How soon a pass held back by a failed deleted-files listing asks again. */
export const HELD_FILES_RETRY_MS = 15_000;
/** First retry after a pass whose listing or downloads failed on the network;
 *  doubles per failing pass up to {@link TRANSIENT_RETRY_MAX_MS}. */
export const TRANSIENT_RETRY_MS = 15_000;
export const TRANSIENT_RETRY_MAX_MS = 5 * 60_000;
/** A file whose folder is not on the server: first wait, and the longest. */
const PARENT_WAIT_MS = 30_000;
const PARENT_WAIT_MAX_MS = 10 * 60_000;
/** A blob the server lists without having its bytes. */
const NO_BYTES_RETRY_MS = 60 * 60_000;
/** How many quick passes (one per {@link UPLOAD_QUIET_MS}) may wait for the
 *  local index to give newly dropped files their ids. */
export const INDEX_WAIT_MAX_ROUNDS = 40;

/** Rust's `attachments.rs CHANGED_DURING_UPLOAD`: the bytes streamed were not
 *  the bytes the intent declared. Never completed; rehashed on a later pass. */
export const CHANGED_DURING_UPLOAD = "file changed during upload";

export function isChangedDuringUpload(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return msg.includes(CHANGED_DURING_UPLOAD);
}

/** Server attachment metadata (from `api.listVaultBlobs`). */
/** Who created the `files` row behind a blob, when the server says. */
function blobCreatedBy(b: object): string | null {
  const r = b as { createdBy?: string | null; created_by?: string | null };
  return r.createdBy ?? r.created_by ?? null;
}

export interface ServerBlob {
  id: string;
  sha256: string;
  relPath: string | null;
  size?: number;
  mime?: string | null;
  /**
   * The `files` row these bytes ARE (null for an `attachments/` drop).
   *
   * Recorded on download, which is the only way a teammate's binary gets a doc
   * id on this device: `ensureFileRow` runs on the UPLOAD path, so a file this
   * device merely received had no mapping at all — and an unmapped file is one
   * the vault channel's `hello` cannot announce, so the server could never name
   * it on `ready.revoked` and a revocation never reached it.
   */
  docId?: string | null;
  /**
   * An `attachments/` file only: is this the version everyone shows? The
   * server keeps the older ones too. Absent on a tree file, and on a server
   * from before it kept track.
   */
  current?: boolean;
}

/** Sent as `baseSha` for an `attachments/` file the server is not known to
 *  hold: a teammate's file that took the name meanwhile stays (409). An older
 *  server ignores it. */
const NO_BASE = "none";

export interface AttachmentDiff {
  /** Present locally, absent on the server → upload. */
  toUpload: LocalAttachment[];
  /** Present on the server, absent locally → download. */
  toDownload: ServerBlob[];
}

/**
 * Whether a server-supplied `relPath` is a safe attachment target to write to
 * disk. The server stores the uploader's `x-rel-path` header verbatim, so a
 * malicious member could set it to `.context/index.sqlite` or a note path and
 * have every teammate's client overwrite that file. We accept ONLY paths under
 * `attachments/`, with no traversal or dotfile/ignored segments — attachments
 * are the only thing this sync channel is allowed to place.
 */
export function isSafeAttachmentRelPath(relPath: string): boolean {
  if (!relPath) return false;
  // Normalize separators; reject Windows-style just in case.
  const parts = relPath.split(/[\\/]/);
  if (parts[0] !== "attachments" || parts.length < 2) return false;
  return parts.every((seg) => seg !== "" && seg !== "." && seg !== ".." && !isHiddenName(seg));
}

/** Does this vault-relative path live in the hidden `attachments/` store? */
export function isUnderAttachments(relPath: string): boolean {
  return relPath === "attachments" || relPath.startsWith("attachments/");
}

/**
 * Whether a server-supplied `relPath` is a safe TREE binary target — the
 * mirror of {@link isSafeAttachmentRelPath} for files that live in the tree.
 *
 * Same threat: the server stores the uploader's path verbatim, so this is what
 * a member could aim at every teammate's disk. Accepted is exactly what a user
 * could have dropped there themselves — no traversal, no dotfile or hidden
 * segment, and an extension the format registry surfaces as a non-note (so a
 * blob can never overwrite a `.md`, and never lands inside `.context/`).
 *
 * Rust re-decides all of it (`attachments.rs ensure_tree_binary_rel`) and is
 * the authority, including the denied build dirs this side does not enumerate;
 * this filter is what keeps the pass from queueing work Rust will refuse.
 */

/**
 * Download failures retrying cannot fix while the server row stays the same:
 * the bytes behind the row do not hash to the sha the listing names, or Rust
 * refuses the path outright. Anything else (network, 5xx, 403) retries.
 */
export function isPermanentDownloadFailure(e: unknown): boolean {
  const msg =
    e instanceof Error
      ? e.message
      : typeof e === "string"
        ? e
        : typeof (e as { message?: unknown })?.message === "string"
          ? (e as { message: string }).message
          : String(e ?? "");
  return (
    /downloaded bytes hash to [0-9a-f]+, expected/i.test(msg) ||
    /not a syncable binary file type/i.test(msg) ||
    /invalid tree binary path/i.test(msg) ||
    // A linked folder on this computer sits at that path: the file is never
    // written through it, until the bytes (sha) change.
    /refusing to go through a linked folder/i.test(msg)
  );
}

export function isSafeTreeBinaryRelPath(relPath: string): boolean {
  if (!relPath) return false;
  const parts = relPath.split(/[\\/]/);
  if (parts.length === 0) return false;
  // Dot names and build folders only when the vault switched them on, and
  // never the floor (`syncRules/folders.ts`, the twin of Rust's
  // `ensure_tree_binary_rel`): a row registered there would otherwise be
  // planned on every pass, presigned, refused by Rust and planned again.
  if (!parts.every((seg) => seg !== "" && seg !== "." && seg !== ".." && !isHiddenName(seg)))
    return false;
  if (isNoteExt(relPath)) return false;
  // Another device's Office lock file (`~$Report.docx`, #265), registered by a
  // client that predates the ignore rule: never pulled onto this disk. Its row
  // is left alone — this only declines the download.
  if (isTransientPath(relPath)) return false;
  const format = formatFor(relPath);
  return !!format && isSurfacedFormat(format) && format.syncAs === "attachment";
}

/** How an `attachments/` file and the server came to agree (`config.json attachmentBases`). */
export type AttachmentOrigin = "up" | "down" | "kept";

/**
 * Can this server blob be placed on disk at the path the server names?
 *
 * Two guards, one per home, and never a relaxation of either: a path under
 * `attachments/` must satisfy {@link isSafeAttachmentRelPath}, anything else
 * must satisfy {@link isSafeTreeBinaryRelPath}.
 */
export function isSafeBlobRelPath(relPath: string): boolean {
  return isUnderAttachments(relPath)
    ? isSafeAttachmentRelPath(relPath)
    : isSafeTreeBinaryRelPath(relPath);
}

/**
 * Is a watcher event for this path the BINARY sync's business rather than the
 * note pipeline's?
 *
 * The routing rule `App.tsx` applies to every watcher batch. It used to be
 * "does the path start with `attachments/`", which was true of every binary
 * back when the only binaries lived there — a `.docx` dropped into a folder
 * fell through to the note path, where an unmapped file means "register it as a
 * note". The format registry answers it properly: the CRDT family is `syncAs:
 * "note"`, everything else the vault surfaces is a blob.
 */
export function routesToAttachmentSync(path: string): boolean {
  if (isUnderAttachments(path)) return true;
  return formatFor(path)?.syncAs === "attachment";
}

/**
 * Pure content-hash diff. A file is "the same" iff its sha256 matches; rel_path
 * is not part of identity (dedupe is by content), so a rename with unchanged
 * bytes is a no-op for tree files — see the module header for why that is Stage A's known
 * limit rather than a decision. Server blobs without a sha or a rel_path — or
 * with a relPath neither guard accepts (see {@link isSafeBlobRelPath}) — can't
 * be placed on disk, so they're skipped from the download set.
 *
 * **Invariant: a download never lands on a path the disk already holds.** Sha
 * is identity, but the server keeps ONE ready row per content, not per path, so
 * editing a synced `Report.docx` in place leaves the server holding both the
 * old sha and the new one. Keyed on sha alone the superseded row reads as "a
 * file this device is missing", and writing it back destroys the edit — then
 * the next pass sees the old sha locally and pulls the new one, and the file
 * flip-flops between two versions forever. So a path the disk occupies is not
 * missing locally, whatever its bytes are: sha-only identity stays for paths
 * with NO local file (the genuine "this device doesn't have it" case), and a
 * disagreement at an occupied path is a conflict the uploader resolves the
 * other way (uploads run first in every pass), never an overwrite. That is the
 * two-way rule; a doc-bound tree binary gets {@link planBinarySync}'s three-way
 * instead, which CAN overwrite (after a recovery copy) because the server keeps
 * only one version per doc.
 *
 * Compared case-insensitively, like `samePath`/`planInbound` and the server's
 * `lower(path)` unique indexes — on macOS `Report.docx` and `report.docx` are
 * the same file on disk.
 */
export function diffAttachments(
  local: LocalAttachment[],
  server: ServerBlob[],
): AttachmentDiff {
  const { toUpload, toDownload } = planBinarySync(local, server);
  return { toUpload, toDownload };
}

/** A local upload, plus the base it was edited from (see {@link planBinarySync}). */
export type PlannedUpload = LocalAttachment & {
  baseSha?: string | null;
  /** The server row's own path when it differs from this one: a teammate
   *  renamed the file while it was being edited here. Once the edit is up the
   *  pass looks again, so the local file follows the rename (see the upload
   *  loop) instead of staying under the old name until some unrelated pass. */
  serverPath?: string;
  /** The server's current version of this file (an edit of a file the server
   *  already holds). Put back when the upload is refused for want of write
   *  access, as a view-only note's text is (see {@link ViewOnlyFile}). */
  serverVersion?: ServerBlob & { docId: string; relPath: string };
};

/**
 * Replace a local tree binary with the server's version of the SAME file.
 *
 * `blob.relPath` is the LOCAL path (the bytes land where the file is on this
 * disk, not wherever the server row says). `keepCopy`: the local bytes are not a
 * version this device ever agreed with the server on, so they are copied to
 * `.context/trash` before the download overwrites them.
 */
export interface BinaryReplace {
  local: LocalAttachment;
  /** No `docId` for an `attachments/` file, which is its path. */
  blob: ServerBlob & { docId: string | null; relPath: string };
  keepCopy: boolean;
  reason: "teammate-edit" | "no-base" | "conflict" | "stale-base" | "view-only";
}

export interface BinaryPlan {
  toUpload: PlannedUpload[];
  toDownload: ServerBlob[];
  /** Occupied local paths the server's version replaces (a teammate's edit). */
  toReplace: BinaryReplace[];
  /** New files added here under a name a teammate's other file has: each takes
   *  the next free number (`numberedPath`), and both files sync. */
  toSetAside: LocalAttachment[];
  /** Files with no agreed history sit at paths the server holds something else
   *  at: this device has not taken over what was in the folder yet. */
  adopting: boolean;
  /** Files whose local bytes equal the server's — the base to record. */
  agreed: Array<{ relPath: string; docId: string; sha256: string }>;
  /**
   * Local files this device knows by a `files` id the server has TOMBSTONED
   * (a teammate deleted the file). Never uploaded — that would undo the delete
   * for everyone (#215) — but moved to `.context/trash`.
   */
  toTrash: Array<{ local: LocalAttachment; docId: string }>;
  /**
   * A tree binary renamed or moved while no window could see it (the app was
   * closed, or only its folder's event arrived): the server row at `from` moves
   * to `to`, keeping its id (#215). Planned only when it is CERTAIN — see
   * {@link planBinarySync}; anything less keeps today's behaviour.
   */
  toMove: Array<{ docId: string; from: string; to: string; sha256: string }>;
  /**
   * The other direction: a teammate renamed or moved a file this device holds
   * by id, with the same bytes. The LOCAL file follows (`from` → `to`). Before
   * this it counted as agreed at its old path, so the rename never reached this
   * disk (and an old folder left holding it came back as a new folder).
   */
  toFollow: Array<{ docId: string; from: string; to: string; sha256: string }>;
  /** Known files left alone this pass because the deleted-files listing failed
   *  ({@link BinaryPlanContext.tombstonesUnknown}); the pass asks again later. */
  held: LocalAttachment[];
}

/** What the three-way needs to know about this device's history. */
export interface BinaryPlanContext {
  /** The `files` id this device knows a local path by, if any. */
  docIdFor: (relPath: string) => string | null;
  /** The sha this device last agreed with the server on for a `files` id. */
  baseFor: (docId: string) => string | null;
  /** The sha this device last agreed with the server on for an `attachments/`
   *  path. */
  attachmentBaseFor?: (relPath: string) => string | null;
  /** Did the server delete the `files` row with this id (`file_tombstones`)? */
  isTombstoned?: (docId: string) => boolean;
  /**
   * The server has the deleted-files listing but it failed this pass. A file
   * this device knows by an id the server no longer lists then waits: it may
   * be one a teammate deleted, and the server accepts a deleted id back, so
   * uploading it would undo their delete for everyone.
   */
  tombstonesUnknown?: boolean;
  /**
   * Did the server name this `files` id as revoked for this user (the
   * session's named revocations)? The registry takes such a file off this disk;
   * until it does, it is neither uploaded nor held. Uploading it was a request
   * per file the server could only refuse (403 or 409 `not_readable`), and
   * the refusals were remembered for the session.
   */
  isRevoked?: (docId: string) => boolean;
  /**
   * This device's files have been matched with the server's once
   * (`registry.filesAdopted`), so a file here it knows no id for is NEW, not an
   * old copy of the server's. Off on a first sync: a folder copied from
   * another computer or a backup would send every outdated file to the team.
   */
  newFilesKept?: boolean;
  /**
   * Big files that ARE on this disk but that nothing has read yet. No decision
   * is ever taken about one: its path is occupied, its `files` id is claimed,
   * and a server file it might be (the same size) is neither fetched again nor
   * paired with something else until it has been read.
   */
  unread?: ReadonlyArray<{ relPath: string; size: number }>;
}

/** How many of the last parts of two paths are the same, capitals aside. */
function sharedTail(a: string, b: string): number {
  const x = pathKey(a).split("/").reverse();
  const y = pathKey(b).split("/").reverse();
  let n = 0;
  while (n < x.length && x[n] === y[n]) n++;
  return n;
}

/**
 * The mirror's plan for one pass: the content-hash diff, plus a THREE-WAY
 * decision for every local tree binary the server holds a doc-bound row for.
 *
 * The server keeps ONE version per `files` row (`retireSupersededDocBlobs`), so
 * "upload whatever the listing lacks" is a fight: two devices holding different
 * bytes for one file each upload their own and retire the other's, forever, and
 * a stale device reverts a teammate's newer edit. Per such file, with `base` the
 * sha this device last agreed with the server on:
 *
 *   local == server                → agreed (record base)
 *   local == base, server differs  → a teammate changed it: download over local
 *   server == base, local differs  → a local edit: upload, sending `baseSha`
 *   no base, or all three differ   → server is canonical: download over local
 *   a NEW file here (no id, and    → two files, not two versions: ours takes the
 *   `newFilesKept`)                  next free number, theirs keeps the name
 *
 * An `attachments/` file goes the same way, by its path, once the server says
 * which of the versions it keeps is the current one (`ServerBlob.current`).
 *
 * The server row is found by the local `files` id, or — for a path this device
 * has no id for — by path. Everything else (rows with no doc, paths the server holds nothing for) keeps the content-hash diff
 * described on {@link diffAttachments}. Without `ctx` there is no three-way.
 *
 * **Offline renames (`toMove`, #215).** A file renamed while the app was closed
 * is, to the diff above, a local file the server has no row for (its bytes are
 * known, so it never uploads) beside a server row whose path is gone (its sha
 * is local, so it never downloads) — the row just stayed at the old name. It is
 * paired back only when every one of these holds, and otherwise left exactly as
 * before:
 *   · the server row is doc-bound, NOT tombstoned, and its path is absent here;
 *   · this device last AGREED with the server on exactly those bytes for that
 *     id (`baseFor(docId) === sha`) — proof it had this very file, so a
 *     teammate's new upload that happens to match a local copy is never moved;
 *   · the local file has no row of its own (by id or by path);
 * Several of them with one sha (a file renamed AND copied, two equal files
 * renamed) hold equal bytes, so any pairing is right for the bytes: the same
 * name first, then the closest path. Left undecided, neither copy went up and
 * neither old name went away, for good. Copies left over go up on the next
 * pass. A move only re-points the row; no bytes are written, deleted or replaced.
 */
export function planBinarySync(
  local: LocalAttachment[],
  server: ServerBlob[],
  ctx?: BinaryPlanContext,
): BinaryPlan {
  const localShas = new Set(local.map((a) => a.sha256));
  const unread = ctx?.unread ?? [];
  const localPaths = new Set([...local, ...unread].map((a) => pathKey(a.relPath)));
  /** Ids of files present but unread, and the sizes of those with no id. */
  const unreadIds = new Set<string>();
  const unreadSizes = new Set<number>();
  for (const u of unread) {
    const id = ctx?.docIdFor(u.relPath);
    if (id) unreadIds.add(id);
    else unreadSizes.add(u.size);
  }
  const mayBeUnread = (b: ServerBlob): boolean =>
    (!!b.docId && unreadIds.has(b.docId)) ||
    (b.size != null && unreadSizes.has(b.size) && !!b.relPath && !isUnderAttachments(b.relPath));
  /** A tree row this device never held with these bytes (no agreed base): a
   *  teammate's own file, however equal to one here. Never that file renamed, so
   *  neither side waits for the other: both files exist. Held back, two people
   *  adding one video to two folders each kept only their own. */
  const isAnothers = (b: ServerBlob): boolean => !!ctx && !!b.docId && ctx.baseFor(b.docId) !== b.sha256;
  const serverShas = new Set(server.map((b) => b.sha256));
  /** Shas the server holds as an `attachments/` drop (no `files` row). */
  const attachmentShas = new Set(
    server
      .filter((b) => !b.docId && (b.relPath == null || isUnderAttachments(b.relPath)))
      .map((b) => b.sha256),
  );
  /**
   * Shas some server TREE row holds at a path that is missing on this disk: the
   * bytes may be that file under a new name (an offline rename the pairing
   * could not prove), so an unbound local file with them is not uploaded as a
   * new one. A tree row still present at its own path proves nothing of the
   * kind: a copy beside the original is a new file and must go up. Counting
   * every tree row here left any copy of an existing file unsynced forever.
   */
  const vacatedTreeShas = new Set(
    server
      .filter((b) => !b.relPath || (!isUnderAttachments(b.relPath) && !localPaths.has(pathKey(b.relPath))))
      .filter((b) => !isAnothers(b))
      .map((b) => b.sha256),
  );
  /** "sha|path" of every server tree row: the same bytes at the same path is this very file. */
  const treeAtPath = new Set(
    server
      .filter((b) => b.relPath && !isUnderAttachments(b.relPath))
      .map((b) => `${b.sha256}|${pathKey(b.relPath as string)}`),
  );

  const toUpload: PlannedUpload[] = [];
  const toReplace: BinaryReplace[] = [];
  const toSetAside: LocalAttachment[] = [];
  let adopting = false;
  const agreed: BinaryPlan["agreed"] = [];
  const toTrash: BinaryPlan["toTrash"] = [];
  const toMove: BinaryPlan["toMove"] = [];
  const toFollow: BinaryPlan["toFollow"] = [];
  const held: LocalAttachment[] = [];
  /** Server rows the three-way consumed: never also a plain download. */
  const consumed = new Set<string>();
  /** Local paths the three-way decided: never also a plain upload. */
  const decided = new Set<string>();

  if (ctx) {
    const byDoc = new Map<string, ServerBlob[]>();
    const byPath = new Map<string, ServerBlob[]>();
    for (const b of server) {
      if (!b.docId || !b.sha256 || !b.relPath || isUnderAttachments(b.relPath)) continue;
      byDoc.set(b.docId, [...(byDoc.get(b.docId) ?? []), b]);
      const key = pathKey(b.relPath);
      byPath.set(key, [...(byPath.get(key) ?? []), b]);
    }
    /** Local files with no server row at all — the arrival half of an offline rename. */
    const orphans: LocalAttachment[] = [];
    /** Every `files` id some local path is already known by. */
    const claimedIds = new Set<string>(unreadIds);
    /** A teammate's move whose destination another local file still holds:
     *  followed only when that file is itself moving away (a folder swap). */
    const blockedFollows: Array<{ follow: BinaryPlan["toFollow"][number]; agreed: BinaryPlan["agreed"][number] }> = [];
    for (const a of local) {
      if (isUnderAttachments(a.relPath)) continue;
      const knownId = ctx.docIdFor(a.relPath);
      if (knownId) claimedIds.add(knownId);
      const rows = knownId ? byDoc.get(knownId) : byPath.get(pathKey(a.relPath));
      if (!rows || rows.length === 0) {
        // The id this device knows the file by was deleted on the server: this
        // is a stale copy of a deleted file, not a new one. An id match proves
        // it IS that file (a same-named successor carries a different id).
        if (knownId && ctx.isTombstoned?.(knownId)) {
          decided.add(a.relPath);
          toTrash.push({ local: a, docId: knownId });
          continue;
        }
        if (knownId && ctx.tombstonesUnknown) {
          decided.add(a.relPath);
          held.push(a);
          continue;
        }
        // Access was taken away: the registry is removing it. A known id the
        // server is merely missing bytes for (a row minted before its upload)
        // is never in that set, so it still uploads below.
        if (knownId && ctx.isRevoked?.(knownId)) {
          decided.add(a.relPath);
          continue;
        }
        // Nothing on the server at this path either (a known id whose row is
        // simply elsewhere would have matched `byDoc`).
        if (!byPath.has(pathKey(a.relPath))) orphans.push(a);
        continue;
      }
      decided.add(a.relPath);
      for (const r of rows) consumed.add(r.id);
      const same = rows.find((r) => r.sha256 === a.sha256);
      if (same) {
        const serverPath = same.relPath as string;
        if (knownId && pathKey(serverPath) !== pathKey(a.relPath)) {
          // Only to a name a file like this could have been downloaded under.
          if (!isSafeTreeBinaryRelPath(serverPath)) continue;
          const follow = { docId: same.docId as string, from: a.relPath, to: serverPath, sha256: a.sha256 };
          if (!localPaths.has(pathKey(serverPath))) toFollow.push(follow);
          else blockedFollows.push({ follow, agreed: { relPath: a.relPath, docId: same.docId as string, sha256: a.sha256 } });
          continue;
        }
        agreed.push({ relPath: a.relPath, docId: same.docId as string, sha256: a.sha256 });
        continue;
      }
      const current = rows[0];
      const docId = current.docId as string;
      const base = ctx.baseFor(docId);
      if (base && rows.some((r) => r.sha256 === base)) {
        // The server still holds what we last agreed on: the change is ours.
        const serverPath = current.relPath as string;
        toUpload.push({
          ...a,
          baseSha: base,
          serverVersion: { ...current, docId, relPath: a.relPath },
          ...(pathKey(serverPath) !== pathKey(a.relPath) ? { serverPath } : {}),
        });
        continue;
      }
      if (!knownId && !base) {
        if (ctx.newFilesKept) {
          toSetAside.push(a);
          continue;
        }
        adopting = true;
      }
      const blob = { ...current, docId, relPath: a.relPath };
      if (base === a.sha256) {
        toReplace.push({ local: a, blob, keepCopy: false, reason: "teammate-edit" });
      } else {
        toReplace.push({ local: a, blob, keepCopy: true, reason: base ? "conflict" : "no-base" });
      }
    }

    // Pictures in notes, by path. Before, a changed one was only ever added
    // beside the old version: a computer that had the old one kept showing it,
    // and going back to an earlier picture reached nobody.
    const versions = new Map<string, ServerBlob[]>();
    for (const b of server) {
      if (b.docId || !b.sha256 || !b.relPath || !isUnderAttachments(b.relPath)) continue;
      const key = pathKey(b.relPath);
      versions.set(key, [...(versions.get(key) ?? []), b]);
    }
    for (const a of local) {
      if (!isUnderAttachments(a.relPath)) continue;
      const base = ctx.attachmentBaseFor?.(a.relPath) ?? null;
      const rows = versions.get(pathKey(a.relPath));
      if (!rows) {
        // Nothing listed here: new, or not listed for us. Named either way, so
        // it can't land on top of a version this computer has not seen.
        if (attachmentShas.has(a.sha256)) continue;
        decided.add(a.relPath);
        toUpload.push({ ...a, baseSha: base ?? NO_BASE });
        continue;
      }
      const current = rows.find((r) => r.current);
      if (!current) continue; // an older server: the content diff below
      decided.add(a.relPath);
      if (current.sha256 === a.sha256) continue;
      const blob = { ...current, docId: null, relPath: a.relPath };
      if (base === current.sha256) {
        toUpload.push({ ...a, baseSha: base });
      } else if (base === a.sha256 || (!base && rows.some((r) => r.sha256 === a.sha256))) {
        toReplace.push({ local: a, blob, keepCopy: false, reason: "teammate-edit" });
      } else if (base) {
        toReplace.push({ local: a, blob, keepCopy: true, reason: "conflict" });
      } else if (ctx.newFilesKept) {
        toSetAside.push(a);
      } else {
        adopting = true;
        toReplace.push({ local: a, blob, keepCopy: true, reason: "no-base" });
      }
    }

    if (unread.some((u) => !ctx.docIdFor(u.relPath) && byPath.has(pathKey(u.relPath)))) adopting = true;

    // Two folders that traded names (a teammate's swap): each same-named file
    // waits on its twin. Left as `agreed` at the old path, the twin's bytes
    // were downloaded over it under the wrong `files` id, so a later edit went
    // to the other file. Kept only while what holds its destination leaves too.
    let pending = blockedFollows;
    for (;;) {
      const leaving = new Set([...toFollow, ...pending.map((b) => b.follow)].map((f) => pathKey(f.from)));
      const kept = pending.filter((b) => leaving.has(pathKey(b.follow.to)));
      if (kept.length === pending.length) break;
      for (const b of pending) if (!kept.includes(b)) agreed.push(b.agreed);
      pending = kept;
    }
    for (const b of pending) toFollow.push(b.follow);

    // Offline renames — see the doc comment. Any doubt ⇒ no move.
    if (orphans.length > 0) {
      const orphansBySha = new Map<string, LocalAttachment[]>();
      for (const a of orphans) {
        if (isTransientPath(a.relPath)) continue;
        orphansBySha.set(a.sha256, [...(orphansBySha.get(a.sha256) ?? []), a]);
      }
      const vacatedBySha = new Map<string, Array<{ docId: string; from: string }>>();
      for (const [docId, rows] of byDoc) {
        if (claimedIds.has(docId) || ctx.isTombstoned?.(docId)) continue;
        if (rows.some((r) => consumed.has(r.id) || localPaths.has(pathKey(r.relPath as string)))) {
          continue;
        }
        const base = ctx.baseFor(docId);
        const row = base ? rows.find((r) => r.sha256 === base) : undefined;
        if (!row || mayBeUnread(row)) continue;
        const list = vacatedBySha.get(row.sha256) ?? [];
        list.push({ docId, from: row.relPath as string });
        vacatedBySha.set(row.sha256, list);
      }
      for (const [sha, vacated] of vacatedBySha) {
        const arrived = orphansBySha.get(sha);
        if (!arrived) continue;
        const pairs = vacated
          .flatMap((v) => arrived.map((a) => ({ ...v, to: a.relPath, near: sharedTail(v.from, a.relPath) })))
          .sort((x, y) => y.near - x.near || (x.from + "\0" + x.to < y.from + "\0" + y.to ? -1 : 1));
        const paired = new Set<string>();
        for (const { docId, from, to } of pairs) {
          if (paired.has(docId) || decided.has(to)) continue;
          paired.add(docId);
          toMove.push({ docId, from, to, sha256: sha });
          decided.add(to);
          for (const r of byDoc.get(docId) ?? []) consumed.add(r.id);
        }
      }
    }
  }

  for (const a of local) {
    if (decided.has(a.relPath)) continue;
    // An `attachments/` drop is on the server only as an `attachments/` row:
    // a teammate gets embeds from those rows, never from a tree file's. The
    // same bytes held only by a standalone file elsewhere (a PDF in a folder,
    // and the same PDF dropped into a note) used to count as uploaded, so the
    // embed never reached anyone. The server dedupes an attachment intent onto
    // unclaimed rows only, so this registers the drop without a second copy
    // being claimed by the file.
    if (isUnderAttachments(a.relPath)) {
      if (!attachmentShas.has(a.sha256)) toUpload.push(a);
      continue;
    }
    if (!serverShas.has(a.sha256)) {
      toUpload.push(a);
      continue;
    }
    // Same bytes as something already on the server. When the server holds
    // them ONLY as `attachments/` drops, a tree file with no `files` id is a
    // file the server does not know yet: an attachment copied into a folder
    // (#343) used to be skipped here forever. It still goes up, so it
    // registers; the intent dedupes it, and no bytes move. So does a copy of
    // another tree file whose original is still here. Only a sha a VACATED
    // tree row holds (maybe this file's pre-rename path) stays skipped, and a
    // true `attachments/` duplicate too.
    if (
      ctx &&
      !isUnderAttachments(a.relPath) &&
      !ctx.docIdFor(a.relPath) &&
      !vacatedTreeShas.has(a.sha256) &&
      !treeAtPath.has(`${a.sha256}|${pathKey(a.relPath)}`)
    ) {
      toUpload.push(a);
    }
  }
  // Local bytes that may be a server file under a new name: a tree file with
  // no server row of its own (an offline rename the pairing above could not
  // prove). Such a sha holds back a download, or the old path would come back
  // beside the renamed copy. A local file already bound to its OWN server row
  // is a separate file and holds nothing back: a teammate's identical copy in
  // another folder (the same logo or CSV in two projects) must still arrive.
  // Without `ctx` nothing is bound, so every local sha holds back, as before.
  const unboundShas = ctx
    ? new Set(
        local
          .filter((a) => !decided.has(a.relPath) && !isUnderAttachments(a.relPath))
          .map((a) => a.sha256),
      )
    : localShas;
  const toDownload = server.filter(
    (b) =>
      !consumed.has(b.id) &&
      b.current !== false &&
      !mayBeUnread(b) &&
      !!b.sha256 &&
      !!b.relPath &&
      isSafeBlobRelPath(b.relPath) &&
      // An embedded image must exist at the path the note references, even
      // when another local file happens to contain identical bytes.
      (isUnderAttachments(b.relPath) || isAnothers(b) || !unboundShas.has(b.sha256)) &&
      !localPaths.has(pathKey(b.relPath)),
  );
  return { toUpload, toDownload, toReplace, toSetAside, adopting, agreed, toTrash, toMove, toFollow, held };
}

/**
 * The Content-Type an attachment uploads with.
 *
 * Delegates to the format registry (`lib/formats.ts`), which is the single
 * answer to "what IS this file?" — this used to be a second, drifting table
 * that knew `mov` as nothing and `ico` as the non-canonical
 * `image/x-icon`. Kept as an exported name because the sync layer and its
 * tests are written against it.
 */
export function mimeForPath(relPath: string): string {
  return mimeForFormat(relPath);
}

/** One byte range of a file: `[start, end)`, one multipart part. */
export interface AttachmentRange {
  start: number;
  end: number;
  /** What these bytes hash to, when the file was read before: Rust compares. */
  sha256?: string;
}

/** What a PUT answered, whether it went through Rust or the webview. */
export interface PutResult {
  status: number;
  etag?: string | null;
}

/**
 * Terminal for the whole pass, not just one file.
 *
 * The only member today is the storage quota: once the vault is full, every
 * remaining upload would fail the same way, and a hundred identical failures is
 * a hundred pointless round trips plus (without this) a hundred toasts.
 */
/**
 * This file's path already names a `files` row the user cannot see (an item set
 * to Private after it reached their disk). The upload stops before a byte moves:
 * without a row it would go as a doc-less tree blob the server refuses on every
 * pass. The file itself is never touched — it stays on disk, local-only.
 */
class HiddenFile extends Error {
  constructor() {
    super("not_readable");
    this.name = "HiddenFile";
  }
}

/**
 * The server has no folder row for this tree binary's parent yet
 * (`path_folder_mismatch`): typically the registry pass that creates it has
 * not run. The file waits, queued, for a later pass. Its bytes never go up
 * without a `files` row: the server refuses a tree path without one
 * (`invalid_rel_path`), and that refusal was remembered for 24 hours, so a file
 * dropped into a new folder stayed unsynced for a day (2026-11-02).
 */
class ParentNotRegistered extends Error {
  constructor() {
    super("path_folder_mismatch");
    this.name = "ParentNotRegistered";
  }
}

/**
 * A tree binary the local index has not given an id yet: a big folder was just
 * dropped and the watcher's index pass is still catching up. Without an id
 * there is no `files` row to register, and bytes sent without one are a
 * guaranteed `400 invalid_rel_path` that used to be remembered as permanent
 * for those bytes, so most of a cloned repo never synced (2026-11-22). The
 * file waits, queued, and the next pass registers it with its id.
 */
class NotIndexedYet extends Error {
  constructor() {
    super("not_indexed_yet");
    this.name = "NotIndexedYet";
  }
}

/**
 * The server refused an upload because this device's base is stale (409
 * `stale_base`): a teammate uploaded a newer version since. `current` is the
 * server's version, which the pass downloads instead (keeping the local bytes
 * in `.context/trash`).
 */
/** An edit of a file the server holds, refused because this person may only
 *  view it. Their bytes can never go up, so the team's version is put back
 *  (with a notice), exactly as a view-only note's text is; before this the file
 *  was skipped for the session and the two versions stayed apart for good. */
class ViewOnlyFile extends Error {
  constructor(public readonly current: ServerBlob & { docId: string; relPath: string }) {
    super("view_only");
    this.name = "ViewOnlyFile";
  }
}

class StaleBase extends Error {
  constructor(public readonly current: ServerBlob) {
    super("stale_base");
    this.name = "StaleBase";
  }
}

/** The server's current version from a 409 `stale_base`, or null. */
function staleBaseCurrent(e: unknown): ServerBlob | null {
  if (errStatus(e) !== 409 || errCode(e) !== "stale_base") return null;
  const body = (e as { body?: unknown }).body;
  const cur = body && typeof body === "object" ? (body as { current?: unknown }).current : null;
  if (!cur || typeof cur !== "object") return null;
  const c = cur as Partial<ServerBlob>;
  if (typeof c.id !== "string" || typeof c.sha256 !== "string") return null;
  return {
    id: c.id,
    sha256: c.sha256,
    relPath: typeof c.relPath === "string" ? c.relPath : null,
    size: typeof c.size === "number" ? c.size : undefined,
    mime: c.mime ?? null,
    docId: typeof c.docId === "string" ? c.docId : null,
  };
}

/**
 * The server holds this file, and its new, bigger version would take the vault
 * past its attachment storage. Only this file waits: the vault's other files,
 * and teammates' files coming down, carry on.
 */
class VersionOverStorage extends Error {
  constructor() {
    super("version over storage");
    this.name = "VersionOverStorage";
  }
}

class AbortPass extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = "AbortPass";
  }
}

/** The HTTP status a thrown API/transport error carries, when it carries one. */
/** The server's own answer for a file it has no bytes for, not a missing route. */
function isBlobNotFound(e: unknown): boolean {
  const body = e && typeof e === "object" ? (e as { body?: unknown }).body : null;
  return !!body && typeof body === "object" && (body as { error?: unknown }).error === "Blob not found";
}

function errStatus(e: unknown): number | null {
  if (!e || typeof e !== "object") return null;
  const s = (e as { status?: unknown }).status;
  return typeof s === "number" ? s : null;
}

/**
 * The server's machine-readable error code, read structurally rather than via
 * `instanceof`: this module is driven by injected deps in tests, and the shape
 * (`code`, or `error`/`code` inside `body`) is what both the real
 * `BlobTransportError` and a test's plain object have in common.
 */
/** The plan a 402 names (`requiredPlan`); a server without the field is a per-vault (Pro) one. */
function requiresTeam(e: unknown): boolean {
  const body = e && typeof e === "object" ? (e as { body?: unknown }).body : null;
  return !!body && typeof body === "object" && (body as { requiredPlan?: unknown }).requiredPlan === "team";
}

function errCode(e: unknown): string | null {
  if (!e || typeof e !== "object") return null;
  const direct = (e as { code?: unknown }).code;
  if (typeof direct === "string") return direct;
  const body = (e as { body?: unknown }).body;
  if (body && typeof body === "object") {
    const b = body as { code?: unknown; error?: unknown };
    if (typeof b.code === "string") return b.code;
    if (typeof b.error === "string") return b.error;
  }
  return null;
}

/**
 * Is this the invoke bridge saying the Rust command isn't there, rather than
 * the transfer failing?
 *
 * Only that answer justifies falling back to the webview — a real network
 * failure must NOT be retried through a path that has to load the whole file
 * into the JS heap first.
 */
function isMissingCommand(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return /command .*not (found|allowed)|unknown command|not allowed by the scope/i.test(msg);
}

/**
 * Statuses that mean "this presigned URL is no longer good", as opposed to
 * "the upload failed". S3 answers 403 on an expired signature; our own route
 * answers 401 on a dead upload token. Either way the fix is a fresh URL, not a
 * failed file.
 */
const EXPIRED_PRESIGN: readonly number[] = [401, 403];

/**
 * How many binaries move at once — uploads, downloads and the text drain alike.
 *
 * 6, `REGISTRY_CONCURRENCY`'s reasoning rather than `UPLOAD_CONCURRENCY`'s (in
 * `pool.ts`; not `{@link}`ed because this module imports neither): a unit here
 * is an HTTP request against one host,
 * not a WebSocket plus a resident `NoteBridge`, so the limit that binds is the
 * per-host connection pool, not heap. Before this every one of these loops was a
 * `for (…) await …` at width 1, and a 500-file vault paid ~2,000 strictly
 * sequential round trips (≈5 minutes of pure latency) before a byte was counted.
 *
 * Request count alone is the wrong budget for binaries, though — six 200 MB
 * videos at width 6 is 1.2 GB in flight — so {@link BYTES_IN_FLIGHT_BUDGET}
 * bounds the other axis.
 */
const BINARY_CONCURRENCY = 6;

/**
 * The same, on a server that takes the steps around the bytes many at a time
 * (`blob-batch`). A lane then waits mostly for its turn in a batch, not for a
 * connection of its own, and the bytes go through Rust, outside the webview's
 * six connections per host. {@link BYTES_IN_FLIGHT_BUDGET} still bounds memory.
 */
export const BATCHED_TRANSFER_LANES = 24;

/** A file this small finishes quickly on the server, so its last step may share
 *  a request with others'; a big one would hold their answers up. */
const SMALL_FILE_BYTES = 4 * 1024 * 1024;

/**
 * How many outstanding transfer bytes we allow across the whole mirror.
 *
 * 32 MiB, Syncthing's `pullerMaxPendingKiB` default — the most-cited precedent
 * for "how much should be in flight", and deliberately sized in BYTES: a
 * concurrency number alone cannot tell a thousand 4 KB PNGs from six 1 GB
 * videos, and only one of those two shapes threatens the heap and the link.
 *
 * A single transfer larger than the whole budget still runs (alone): the gate
 * never refuses work, it only makes it wait for room, and "wait for room that
 * can never exist" is a deadlock.
 */
const BYTES_IN_FLIGHT_BUDGET = 32 * 1024 * 1024;

/**
 * Parts of ONE multipart file in flight at once.
 *
 * 4, below {@link BINARY_CONCURRENCY} because these lanes compete with the other
 * files' lanes for the same connections and the same byte budget. A 1 GB video
 * was 64 sequential 16 MB PUTs — one TCP stream's throughput; four lanes is the
 * cheapest multiple of that without letting one file own the whole mirror.
 */
const MULTIPART_CONCURRENCY = 4;

/**
 * Bytes-in-flight backpressure: run `fn` once there is room for `bytes`.
 *
 * Deliberately tiny and local — this is a budget, not a scheduler. The claim is
 * clamped to the budget so an oversized transfer waits for an EMPTY pipe and
 * then runs alone rather than blocking forever, and every waiter is woken on
 * release (they re-check, and the ones that still do not fit queue again).
 */
class BytesInFlight {
  private used = 0;
  private waiters: Array<() => void> = [];

  constructor(private readonly budget: number) {}

  async run<T>(bytes: number, fn: () => Promise<T>): Promise<T> {
    const claim = Math.max(0, Math.min(bytes || 0, this.budget));
    while (this.used > 0 && this.used + claim > this.budget) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.used += claim;
    try {
      return await fn();
    } finally {
      this.used -= claim;
      const woken = this.waiters;
      this.waiters = [];
      for (const resolve of woken) resolve();
    }
  }
}

/**
 * Run the FIRST item alone, then the rest through {@link runPool}.
 *
 * The first item of every pass is a probe, and what it probes is the SERVER, not
 * the file: whether this server speaks the intent flow at all (404 ⇒ legacy for
 * the whole session), whether it takes extracted text (404 ⇒ stop offering),
 * whether the vault has storage left (402 ⇒ abandon the pass). Every one of
 * those answers is remembered, so learning it before the fan-out costs one round
 * trip instead of {@link BINARY_CONCURRENCY} of them — and, for the 402, means a
 * full vault still aborts after exactly one refusal the way it always has.
 *
 * `worker` owns its errors, exactly as `runPool` requires; anything it throws is
 * swallowed here for the same reason.
 */
async function runProbeFirst<T>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<void>,
  opts: { concurrency: number; shouldStop?: () => boolean },
): Promise<void> {
  if (items.length === 0) return;
  if (opts.shouldStop?.()) return;
  try {
    await worker(items[0], 0);
  } catch {
    /* the worker owns its own error reporting */
  }
  await runPool(items.slice(1), (item, i) => worker(item, i + 1), opts);
}

/**
 * A pass's transfers, smallest first (stable; an unknown size counts as 0).
 *
 * The first item is {@link runProbeFirst}'s probe and runs alone, and a file
 * over {@link BYTES_IN_FLIGHT_BUDGET} waits for an empty pipe and then runs
 * alone too. In listing order, a fresh device whose first binary was a 150 MB
 * video downloaded nothing else for 85 s; small files first keep the counter
 * moving and leave the big ones to the end of the pass.
 */
function smallestFirst<T extends { size?: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => (a.size ?? 0) - (b.size ?? 0));
}

/** How long an `attachments/` drop refused for access (403) waits before the
 *  mirror asks again on its own. */
export const EMBED_REFUSAL_RETRY_MS = 60_000;

/** How long a `files-indexed` burst collects before the text pass runs. */
const TEXT_DEBOUNCE_MS = 800;

/** Files asked about in one "do you have their text?" (server `BLOB_TEXTS_MAX`). */
const TEXTS_ASKED_AT_ONCE = 500;

/**
 * The server rejects extracted text over 1 MB (413). Characters are not bytes,
 * so this cap is the cheap half: slice at a million characters — never inside a
 * surrogate pair, which would send a lone half and land as U+FFFD — and let the
 * server's own 413 handle text that is still over the byte cap after it (marked
 * permanent for that blob, never retried).
 */
const MAX_TEXT_CHARS = 1_000_000;

function capText(text: string): string {
  if (text.length <= MAX_TEXT_CHARS) return text;
  let end = MAX_TEXT_CHARS;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1; // don't split a surrogate pair
  return text.slice(0, end);
}

/** `attachments/a/b.png` → `b.png`. */
function baseName(relPath: string): string {
  const parts = relPath.split("/");
  return parts[parts.length - 1] ?? relPath;
}

/**
 * Which of these `attachments/` paths does a local note still embed (#408)?
 *
 * Notes that are themselves leaving (`isLeaving`: named revoked by the server,
 * or at a path it answered `not_readable` for, still on disk only because
 * their removal has not run yet) are skipped, so a note on its way out never
 * keeps its images. Hash-named files, so a name match in the note text is the
 * embed. A read failure throws, which the caller reads as "cannot tell".
 */
export async function findEmbedReferences(
  paths: readonly string[],
  notes: ReadonlyArray<{ id: string; path: string }>,
  readNote: (path: string) => Promise<string>,
  isLeaving: (note: { id: string; path: string }) => boolean,
): Promise<Set<string>> {
  // Matched loosely on purpose (keeping too much is the safe direction): any
  // letter case, and the percent-encoded spelling a markdown link uses for a
  // name with spaces (`photo%201.png`), as well as the wiki form's plain one.
  const wanted = paths.map((p) => {
    const name = p.slice(p.lastIndexOf("/") + 1).toLowerCase();
    return { p, names: [...new Set([name, encodeURI(name).toLowerCase()])] };
  });
  const hit = new Set<string>();
  for (const n of notes) {
    if (hit.size === wanted.length) break;
    if (isLeaving(n)) continue;
    const text = (await readNote(n.path)).toLowerCase();
    for (const w of wanted) if (!hit.has(w.p) && w.names.some((name) => text.includes(name))) hit.add(w.p);
  }
  return hit;
}

/** Injected I/O so the sync loop is testable without Tauri or a live server. */
export interface AttachmentSyncDeps {
  /**
   * Is the vault this sync was built for still the open one? Every pass and
   * every debounced fire consults it, so a reconcile that spans a vault switch
   * stops instead of uploading the NEW vault's attachments into the OLD vault's
   * blob store (and downloading the old vault's into the new folder). Defaults
   * to always-current when omitted (unit tests).
   */
  isCurrent?: () => boolean;
  /** {@link BinaryPlanContext.isRevoked}: a `files` id the server named as
   *  revoked for this user this session (`docSession.authoritativeRevoked`). */
  isRevokedFile?: (fileId: string) => boolean;
  /**
   * The server's resolver on known `files` ids the listing stopped naming:
   * the ids this user can no longer read (`registry.noAccessIds`). Asked
   * before such a file uploads. An access change reaches the blob listing
   * before the revocation frame does, so without it the pass tried to upload
   * every file the person had just lost, one refusal each (37 in one test).
   * A throw holds those files for the pass.
   */
  noAccessFileIds?: (fileIds: string[]) => Promise<Set<string>>;
  /**
   * Is the app removing this path itself right now (a revocation, a teammate's
   * delete; `registry.isOwnRemoval`, marked BEFORE the file goes)? Such a file
   * never uploads. The removal deletes the file and then forgets its id, and a
   * pass listing the disk a moment earlier saw a file with no id: it uploaded
   * it as new and the server refused (11 in one access-loss test).
   */
  isOwnRemoval?: (relPath: string) => boolean;
  /**
   * This user's view-only paths, from the same lock view the editor and the
   * sidebar padlocks use (`docSession.setReadOnlyPathCheck`). The text pass
   * sends nothing for them: the server refuses it (403), and the device that
   * uploaded the bytes sends their text. A throw means "unknown": sent as before.
   */
  readOnlyPaths?: () => Promise<(relPath: string) => boolean>;
  /** List the vault's local binaries — `attachments/` AND the tree binaries
   *  (`ipc.listBinaries`). */
  listLocal: () => Promise<LocalListing[]>;
  /** Read a local attachment's bytes (vault-relative path). */
  readLocal: (relPath: string) => Promise<Uint8Array>;
  /** Atomically write bytes to a path under `attachments/` (creates dirs). */
  writeLocal: (relPath: string, bytes: Uint8Array) => Promise<void>;
  /** The same for a TREE binary, through the tree write guard. Absent means
   *  this host cannot materialize outside `attachments/` (unit tests), and
   *  those downloads are skipped rather than forced through the wrong guard. */
  writeTreeLocal?: (relPath: string, bytes: Uint8Array) => Promise<void>;
  /** Claim the watcher echo for a path THIS device just wrote, exactly as the
   *  registry does for a materialized note (`registry.markMaterialized`). */
  markMaterialized?: (relPath: string) => void;
  /**
   * Is this path waiting out the delete queue's grace window
   * (`binaryDeletes.ts`)?
   *
   * Asked before every download, and the reason a delete sticks. A deleted file
   * is, to this diff, content the server has and we don't — so the debounced
   * pass (400ms, well inside the 2.5s window) would put it straight back before
   * the queue had even decided. Downloads only: an upload cannot resurrect a
   * file that is no longer on disk to read.
   */
  isDeletePending?: (relPath: string) => boolean;
  /** A file the previous pass found on disk is gone: opens the same window the
   *  watcher's report of it does (see `seenLocal`). */
  fileLeftDisk?: (relPath: string) => void;
  /** Two folders may have traded names (bounded, 15 s): a pass now would send
   *  each same-named file as an edit of the other folder's. */
  foldersUndecided?: () => boolean;
  /** List the server's blobs for this vault. */
  listServer: () => Promise<ServerBlob[]>;
  /** Ids of tree files the server deleted (`GET /vaults/:id/file-tombstones`).
   *  Absent or failing: no suppression this pass (the older behaviour). */
  listFileTombstones?: () => Promise<string[]>;
  /** Remove a local tree binary outright (`ipc.deleteFile`). */
  removeLocal?: (relPath: string) => Promise<void>;
  /** Files a teammate deleted left this disk: the folders they emptied are
   *  removed by the registry's next pass, which this asks for. */
  deletedFilesRemoved?: () => void;
  /** LEGACY upload: POST the whole body in one shot. The fallback for a server
   *  with no intent route, and the reason that route stays forever. `docId` is
   *  the `files` row a tree binary belongs to — sent as `x-doc-id`. */
  uploadServer: (
    relPath: string,
    bytes: Uint8Array,
    mime: string,
    docId?: string | null,
    /** The sha this edit started from (sent as `?baseSha=`). */
    baseSha?: string | null,
  ) => Promise<void>;
  /** LEGACY download: GET `/api/blobs/:id` and hand back the bytes. */
  downloadServer: (id: string) => Promise<Uint8Array>;

  // ---- The intent → PUT → complete transport (all optional) ---------------
  // Every one of these is optional so a caller (or a test) can wire up as much
  // of the flow as it has; absent means "this server/host can't do that step",
  // and the legacy pair above is what runs instead.

  /** Announce an upload. Throws 404 on a server that predates the flow. */
  createIntent?: (input: {
    relPath: string;
    sha256: string;
    size: number;
    mime: string;
    filename: string;
    /** The `files` row these bytes belong to (tree binaries only). */
    docId?: string | null;
    /** The sha this edit started from — 409 `stale_base` if the file moved on. */
    baseSha?: string | null;
    /** One-step upload: register the `files` row WITH these bytes. */
    register?: BlobIntentRegister;
    /** This upload may be picked up again; the ids of the one already begun. */
    resumable?: boolean;
    uploadId?: string;
    blobId?: string;
  }) => Promise<BlobIntent>;
  /** POST the intent's `completeUrl` once every byte is in. Idempotent. A
   *  one-step upload answers with the `files` row it created (`file`). */
  completeUpload?: (
    completeUrl: string,
    body: BlobCompleteBody,
    /** A small file: its answer may travel with others'. */
    small?: boolean,
  ) => Promise<{ file?: OneStepFileRow } | void>;
  /** How many files may move at once here; null = the ordinary number. */
  transferLanes?: () => Promise<number | null>;
  /**
   * Does the server advertise `files-with-bytes` (one-step file upload)? A NEW
   * tree binary then registers its `files` row through the blob intent's
   * `register` instead of `POST /api/files` first. Absent or false: the old
   * register-then-upload flow, unchanged.
   */
  filesWithBytes?: () => Promise<boolean>;
  /** Does the server advertise `empty-files` (0-byte tree files sync)? */
  emptyFiles?: () => Promise<boolean>;
  /** Re-mint presigned part URLs whose own presign expired mid-upload. */
  requestParts?: (
    partsUrl: string,
    partNumbers: number[],
  ) => Promise<{ parts: BlobUploadPart[] }>;
  /** Stream a file (or one range of it) to a URL from Rust — the fast path. */
  putFile?: (input: {
    relPath: string;
    url: string;
    method: string;
    headers: Record<string, string>;
    range?: AttachmentRange;
    /** The intent's sha256 (checked on a whole-file PUT) and size. */
    expectedSha256?: string;
    expectedSize?: number;
  }) => Promise<PutResult>;
  /** What big files need (`largeFiles.ts`). Absent: every file goes the
   *  ordinary way, whatever its size. */
  large?: LargeFileDeps;
  /** How the line of big files stands, for the sync badge. */
  onBigFiles?: (counts: BigFileCounts) => void;
  /** PUT bytes from the webview — the fallback when Rust can't (tests). */
  putBytes?: (input: {
    url: string;
    method: string;
    headers: Record<string, string>;
    bytes: Uint8Array;
  }) => Promise<PutResult>;
  /** Ask where a blob's bytes are right now (presign or our own route). */
  downloadUrl?: (blobId: string) => Promise<BlobDownloadTarget>;
  /** Stream a URL to disk from Rust, hash-verified and atomic. `tree` picks
   *  the write guard Rust applies — never inferred there, always stated here. */
  fetchToFile?: (input: {
    url: string;
    relPath: string;
    headers: Record<string, string>;
    expectedSha256?: string | null;
    tree: boolean;
    /** What may be there when the bytes land: "" nothing, a sha256 only that. */
    onlyOver?: string;
  }) => Promise<{ status: number; bytes: number }>;
  /** GET bytes from a (possibly presigned) URL in the webview — fallback. */
  fetchBytes?: (url: string, headers: Record<string, string>) => Promise<Uint8Array>;
  /**
   * Headers proving who we are, for a download URL that is OUR OWN route.
   *
   * Never applied to a `direct` (presigned) URL — see the module header. Kept
   * as a dep rather than read from the api client so the rule is exercised by
   * the unit tests that assert a presign is fetched clean.
   */
  authHeaders?: () => Record<string, string>;
  // ---- Revoked embeds (#408): `attachments/` drops only hidden notes embed ----
  /** The sha + origin this device last agreed with the server on for an
   *  `attachments/` path (`registry.getAttachmentBase`). */
  attachmentBase?: (relPath: string) => { sha: string; origin: AttachmentOrigin } | null;
  /** Record that agreement: `down` = downloaded/listed, `up` = uploaded here. */
  setAttachmentBase?: (relPath: string, sha256: string, origin: AttachmentOrigin) => void;
  /** The file left this disk: forget its base. */
  forgetAttachmentBase?: (relPath: string) => void;
  /** Is a fresh ACL signal (ready.revoked / revoked frame / reauth ≤60 s) in
   *  hand on a live session (`docSession.revocationAuthority`)? Absent ⇒ never. */
  revocationAuthority?: () => boolean;
  /** Of these `attachments/` paths, which does a local note still embed?
   *  null = cannot tell, so nothing is removed. Absent ⇒ nothing is removed. */
  referencedAttachments?: (paths: string[]) => Promise<Set<string> | null>;
  /** Tell the binary delete queue this removal was ours, not the user's. */
  suppressDelete?: (relPath: string) => void;
  /** Tell the user something terminal happened (a full vault). */
  notify?: (text: string, tone?: "error" | "neutral" | "success") => void;
  /**
   * Publish where every TREE binary stands, so a `.pdf` row in the sidebar can
   * carry the same dot a note's row does (`store.fileSyncState`).
   *
   * The WHOLE map every time, never a patch: a pass is the only thing that
   * knows the full local set, so replacing it is also how a file that was
   * deleted or renamed since the last pass loses its dot. Keyed by
   * vault-relative path, because identity here is the bytes and a `files` row
   * may have been refused — there is no docId to key by. Paths under the hidden
   * `attachments/` store are left out: they have no row to badge.
   *
   * The vocabulary is the notes' own {@link DocSyncState}, not a second one —
   * `queued` while a file waits for this pass, `syncing` while its bytes move,
   * `synced` once the server holds them, `error` only for a refusal retrying
   * cannot fix. One vocabulary is what makes the two dots mean the same thing.
   */
  onFileStates?: (states: Record<string, DocSyncState>) => void;
  /**
   * Publish the server's attachment-plan verdict for this vault. This is set
   * only from the explicit 402 contract response — never inferred from a Free
   * label, because Pro status may be stale locally and billing-disabled
   * self-hosts may sync attachments without a subscription.
   */
  onEntitlementBlocked?: (blocked: boolean) => void;
  /**
   * This pass is about to pull `count` files DOWN — a teammate's drop, or a
   * file whose access just came back.
   *
   * The counted half of the sidebar's dots: it feeds the same
   * {@link import("./progress").SyncProgressSink} a note backfill reports
   * through, so the header's "Syncing n/m" covers bytes as well as documents.
   * A 50 MB `.docx` arriving after a Private → Shared flip otherwise moved in
   * total silence — no row (the tree comes from the disk, and the file is not
   * on it yet) and no counter.
   *
   * Announced once per pass, before the first byte, so the denominator is whole
   * from the first frame rather than climbing one file at a time.
   */
  onDownloadsQueued?: (count: number) => void;
  /** One of those files landed, or failed. Exactly one call per file announced
   *  by {@link onDownloadsQueued} — including the ones a pass cut short never
   *  got to, or the counter would hang at `n/m` forever. */
  onDownloadSettled?: (outcome: "ok" | "failed") => void;

  // ---- Tree binaries: `files` rows + extracted text (PR3 Stage A) ---------

  /** Local `files.id` per vault-relative path (`ipc.listFileRows`). The id the
   *  server row is created under, so both sides name one identity. */
  localFileIds?: () => Promise<Map<string, string>>;
  /** The `files` id this vault already registered for a path, from
   *  `.context/config.json` — so a reconnect costs no round trip per binary. */
  knownFileId?: (relPath: string) => string | null;
  /** Drop one path's id: the same file lives on at another path. */
  forgetStaleFileId?: (relPath: string) => void;
  /** Create (or adopt) the server `files` row and answer with its id. */
  registerFile?: (input: { relPath: string; id: string }) => Promise<string | null>;
  /**
   * The same thing for N files in ONE request (`POST /vaults/:id/files/batch`).
   *
   * Used only above {@link BULK_THRESHOLD_DOCS} files and only to PRE-FILL the
   * ids `ensureFileRow` would otherwise mint one round trip at a time — every
   * decision after that (dedupe, adoption, authorship, the refusal memo) is
   * still made per file, by the same code, in the same order. Optional: a host
   * that does not provide it keeps today's per-file path at every size.
   */
  registerFiles?: (
    inputs: Array<{
      relPath: string;
      id: string;
      sha256: string;
      size: number;
      mime: string | null;
    }>,
  ) => Promise<
    Array<{
      relPath: string;
      id: string | null;
      status: "created" | "adopted" | "conflict" | "error";
      code: string | null;
      error: string | null;
    }>
  >;
  /** Remember a registered row for the next session. */
  rememberFileId?: (
    relPath: string,
    id: string,
    opts?: { authored?: boolean; createdBy?: string | null },
  ) => void;
  /**
   * The server HOLDS this path's bytes, as a fact rather than an inference
   * (`registry.confirmFileBytes`).
   *
   * Separate from {@link rememberFileId} because a row and its bytes are
   * different claims and the gap between them is the whole point: a row is
   * minted before the upload and the upload can be refused for good. Only four
   * positions may call it — a completed upload, a download, an intent that
   * deduped onto an existing row, and a listing whose sha matches the local
   * file — and it is what lets a revocation take the file off this disk.
   */
  confirmFileBytes?: (relPath: string) => void;
  /**
   * The sha this device last agreed with the server on for a `files` id, and
   * its setter (`registry.getFileBase` / `setFileBase`, persisted in
   * `.context/config.json`). The base of {@link planBinarySync}'s three-way.
   * Absent: the mirror keeps them for the session only.
   */
  fileBase?: (docId: string) => string | null;
  setFileBase?: (docId: string, sha256: string) => void;
  /** Forget a mapping whose path is not this file's any more — the other half
   *  of an adoption, so `.context/config.json` never names two ids for one
   *  file (`registry.forgetFileId`). */
  forgetFileId?: (relPath: string) => void;
  /** A file a teammate deleted was just removed from this disk. */
  fileDeletedHere?: (relPath: string) => void;
  /** Move a known tree binary on disk to where a teammate moved it, keeping
   *  its id (`registry.followFileMove`). True when it moved. */
  followFileMove?: (from: string, to: string) => Promise<boolean>;
  /** Give a new local file another name on this disk (`registry.setAsideFile`).
   *  Rejects when it could not be renamed. */
  setAsideFile?: (from: string, to: string) => Promise<void>;
  /** See {@link BinaryPlanContext.newFilesKept}. */
  filesAdopted?: () => boolean;
  markFilesAdopted?: () => void;
  /** `DELETE /api/files/:id` — used for exactly one thing here: dropping a row
   *  THIS device created for bytes the server already knows under another id.
   *  It deletes only blobs carrying that id, and a forked row carries none. */
  deleteFile?: (id: string) => Promise<void>;
  /**
   * Is the delete queue sitting on a window it could not settle
   * (`binaryDeletes.hasUnsettled`)?
   *
   * Asked before a NEW `files` row is minted, and it is the upload side of the
   * anti-fork rail. A rename the queue is still trying to pair looks from here
   * like a brand-new path: register it and the file exists twice, under two
   * doc_ids, with the ACL on whichever one the blob happened to bind to. Such a
   * file waits out the pass entirely (`deferForRename`) rather than uploading
   * bare, and the pass after the queue settles registers or adopts it.
   */
  isRenamePending?: () => boolean;
  /**
   * Is this path inside a folder whose create the server refused for access
   * (`registry.isHeldRefusal`)? The server has no row for that folder, so every
   * file in it answers `path_folder_mismatch`, which reads as transient and was
   * asked again on every pass. Held files wait until the registry re-asks the
   * folder, exactly as the notes in it do.
   */
  isHeldCreate?: (relPath: string) => boolean;
  /** Does this device know this folder on the server ("" = the top level)? */
  isFolderKnown?: (folder: string) => boolean;
  /** The extracted text the INDEX holds for a path (`ipc.getFileText`). */
  fileText?: (
    relPath: string,
  ) => Promise<{ sha256: string; status: string; chars: number; text: string } | null>;
  /** Which of these blobs' text the server already holds, by its length in
   *  characters. Null: this server cannot say. */
  textsHeld?: (blobIds: string[]) => Promise<Map<string, number> | null>;
  /** Hand that text to the server as ranking fuel for team search. */
  uploadText?: (input: {
    blobId: string;
    docId?: string | null;
    sha256: string;
    chars: number;
    content: string;
  }) => Promise<void>;
  /**
   * Where refusals that outlive this instance are kept (see `blobRefusals.ts`).
   * Defaults to the app-wide persistent store, or a private in-memory one when
   * there is no storage (tests).
   */
  refusals?: RefusalStore;
}

export interface ReconcileResult {
  uploaded: number;
  downloaded: number;
}

/** The intent's registration refusals (`files-with-bytes`): each one means no
 *  row was written, and the old register-then-upload path decides. A 402
 *  `attachment_sync_requires_pro` is NOT here — it stops the pass exactly as
 *  the old intent's 402 does. */
const ONE_STEP_REFUSALS = new Set([
  "invalid_register",
  "path_folder_mismatch",
  "transient_file",
  "no_write_access",
  "root_frozen",
  "not_readable",
  // The Free note cap refuses the REGISTRATION, not the bytes: the old path
  // uploads without a doc_id, as it does when `POST /api/files` hits it.
  "note_limit_reached",
]);
function isOneStepRefusal(code: string | null | undefined): boolean {
  return code != null && ONE_STEP_REFUSALS.has(code);
}

/** Room is missing on this disk: this download waits. */
class NoRoom extends Error {}
/** The server is still checking a teammate's copy of these bytes. */
class CopyBeingChecked extends Error {}

/** A local file as the disk lists it; `sha256` null = a big one not read yet. */
export type LocalListing = Omit<LocalAttachment, "sha256"> & { sha256: string | null };
type UnreadFile = { relPath: string; size: number; modifiedMs?: number };
type BigDownload = { blob: ServerBlob; replace?: BinaryReplace };
export interface BigFileCounts {
  up: { done: number; total: number };
  down: { done: number; total: number };
  /** Paths still to reach the server. The same object until one changes. */
  unsent: ReadonlySet<string>;
}

const isRead = (a: LocalListing): a is LocalAttachment => a.sha256 !== null;

/** What one pass (or one turn of the big-file line) did so far. */
interface TransferTally {
  /** The big-file line: it retries by itself and counts for itself. */
  big: boolean;
  uploaded: number;
  downloaded: number;
  settled: number;
  waitingForIndex: number;
  aborted: string | null;
  /** Grows during the uploads: a 409 `stale_base` is one more. */
  replacements: BinaryReplace[];
  kept: string[];
  viewOnly: string[];
  bytes: BytesInFlight;
}
const newTally = (replacements: BinaryReplace[], big = false): TransferTally => ({
  big,
  uploaded: 0,
  downloaded: 0,
  settled: 0,
  waitingForIndex: 0,
  aborted: null,
  replacements,
  kept: [],
  viewOnly: [],
  bytes: new BytesInFlight(BYTES_IN_FLIGHT_BUDGET),
});

/** A big file that waits for room or storage is asked about this often. */
const BIG_WAIT_MS = 10 * 60_000;
/** While others go up, freshly read files are planned this often. */
const READ_PASS_GAP_MS = 30_000;
/** Answers to one part that `sendParts` judges itself. */
const BIG_PART_ANSWERS = Array.from({ length: 200 }, (_, i) => 400 + i);

export class AttachmentSync {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  /** A 402 contract response is stable for this session; do not poll it. */
  private attachmentSyncBlocked = false;
  private legacyListingBlocked = false;
  private legacyListingRetryAt = 0;
  private rerun = false;
  /** Failed offline-rename moves, per from→to: each asks for a few more passes. */
  private moveRetries = new Map<string, number>();
  /**
   * Does this server speak the intent flow? `null` = not asked, `false` = it
   * answered 404 and every later upload goes straight to the legacy route.
   * Mirrors (and is seeded by) the api client's own per-server tri-state; kept
   * here too so ONE file pays for the probe even when the deps are hand-wired.
   */
  private intentSupported: boolean | null = null;
  /** Same, for `GET /api/blobs/:id/url`. */
  private downloadUrlSupported: boolean | null = null;
  /**
   * Is the Rust streaming transport available? Flipped once, permanently, when
   * the invoke bridge says the command isn't there — never on a transfer
   * failure, which would push a 500 MB file through the JS heap for nothing.
   */
  private rustTransport = true;
  /**
   * Files the server has PERMANENTLY refused (413 too large, 415 wrong type),
   * keyed by content hash because that is what identity means here. Retrying
   * them every pass is a guaranteed failure per pass, forever. Keyed by sha rather
   * than path so a rename does not resurrect the attempt.
   */
  private readonly permanentSkips = new Set<string>();
  /** One plain notice per session for a 415: an older server that does not
   *  know a file type the app now syncs (#407: .tar/.gz/.7z). */
  private unsupportedTypeNotified = false;
  /** {@link permanentSkips} and the text refusals, beyond this instance. */
  private readonly refusals: RefusalStore;
  /**
   * `attachments/` drops the server refused with a 403 (no write access here),
   * by sha → when to ask again. NOT a permanent skip: access is a setting an
   * owner changes, and an image pasted into a note someone can edit must reach
   * the team once they may write. Re-asked after {@link EMBED_REFUSAL_RETRY_MS}
   * and at once on {@link recheckEmbedUploads} (an access change, a reconnect).
   */
  private readonly embedRefusedUntil = new Map<string, number>();
  private embedRefusalTimer: ReturnType<typeof setTimeout> | null = null;
  /** One armed retry for files held back as still being written (or that
   *  changed mid-upload). One timer for all of them, so a file that keeps
   *  changing costs one pass per quiet period, never a tight loop. */
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  /** When {@link settleTimer} fires, and the latest it may be moved to. */
  private settleDue = 0;
  private settleLatest = 0;
  /** The retry for files held by a failed deleted-files listing. */
  private heldTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * A pass whose listing failed or whose downloads failed on the network (the
   * connection dropped mid-pass) asks again on its own. Before, nothing did:
   * the reconnect's pull changed nothing, so 173 files of a group grant stayed
   * missing until some unrelated file changed on disk or the app restarted.
   */
  private transientTimer: ReturnType<typeof setTimeout> | null = null;
  private transientFailed = false;
  private transientStreak = 0;
  /** The "your image could not be shared" toast, once per sync instance. */
  private embedRefusalNotified = false;
  /** The storage-full toast is raised at most once per sync instance. */
  private storageLimitNotified = false;
  /** relPath → the state the sidebar draws for it (see `deps.onFileStates`). */
  private fileStates = new Map<string, DocSyncState>();

  // ---- Tree binaries -----------------------------------------------------

  /** relPath → server `files` id, for the paths registered this session. */
  private readonly fileIds = new Map<string, string>();
  /** Paths whose one-step registration the server refused this session: they
   *  take the old register-then-upload path, which owns those refusals. */
  private readonly oneStepDeclined = new Set<string>();
  /** Bytes refused with a 403 (no write access): about access, which changes.
   *  An access change forgets them ({@link forgetAccessRefusals}); before, a
   *  short No access left every file's bytes, an empty file's included, skipped
   *  until the next launch, so a new empty file never synced. */
  private readonly accessSkips = new Set<string>();
  /** Paths whose `files` row was refused with a 403 (no write access): asked
   *  again on an access change, with the id-less fallback refusal that follows
   *  (a 400 `invalid_rel_path`, about the missing row, never the bytes). */
  private readonly registerAccessRefused = new Set<string>();
  /** The text pass said once that it could not read the lock view. */
  private lockViewWarned = false;
  /** Per path: passes that found no id for it yet (see {@link NotIndexedYet}). */
  private readonly indexWaits = new Map<string, number>();
  /** Consecutive passes that left files waiting for the local index. */
  private indexWaitRounds = 0;
  /** The local index's path → `files.id` map, read once per pass. */
  private localIds: Map<string, string> | null = null;
  /**
   * Tree binaries the server has REFUSED a `files` row for in a way retrying
   * cannot fix — no write access, the frozen root, or a path another identity
   * already holds. Their bytes still upload (without a `doc_id`, i.e. with the
   * blob store's old path heuristic for ACL); what stops is asking again every
   * pass.
   */
  private readonly registerRefused = new Set<string>();
  /** Paths whose last `files` registration answered `path_folder_mismatch`
   *  (see {@link ParentNotRegistered}); read once by the upload that asked. */
  private readonly parentMissing = new Set<string>();
  /** Paths whose folder is not on the server → when to ask again. Every pass
   *  asked for each such file, for as long as the folder stayed off the server
   *  (refused, or hidden from this member). A folder that becomes known here
   *  ends the wait at once. */
  private readonly parentWaits = new Map<string, { until: number; delay: number; known: boolean }>();
  /** Blobs the server lists but has no bytes for (404) → when to ask again. */
  private readonly noBytesUntil = new Map<string, number>();
  /** Lower-cased paths the server answered `not_readable` for — see
   *  {@link HiddenFile}. Left alone until the path leaves the disk, the listing
   *  starts naming it (access came back), or the user retries it. */
  private readonly unreadable = new Set<string>();
  /** sha256 → the blob the server holds for it. Rebuilt from each listing and
   *  extended by each upload, so the text pass can name a blob by content. */
  private readonly blobIdBySha = new Map<string, string>();
  /** Path → the blob the server lists there. Only for asking about many texts at
   *  once without reading each one first; what is sent is decided by content. */
  private readonly blobIdByPath = new Map<string, string>();
  /** sha256 → the upload currently moving THOSE bytes. The claim that keeps
   *  same-content dedupe working now that the lanes race — see {@link uploadOne}. */
  private readonly uploadBySha = new Map<string, Promise<void>>();
  /** Every local binary path this pass saw, lowercased. What the rename
   *  adoption reads: a `files` row whose own path is NOT in here is a row this
   *  file left behind, not a second file holding the same bytes. Paths compare
   *  case-insensitively, exactly as they do everywhere else here. */
  private localPathKeys = new Set<string>();
  /** Does this server accept extracted text? `false` after one 404 (see
   *  `api.uploadBlobText`) — the whole session then stops offering it. */
  private textSupported: boolean | null = null;
  /** Blobs whose text this session has already sent (or permanently failed to
   *  send). Keyed by blob id: text describes BYTES, so one send per blob. */
  private readonly textDone = new Set<string>();
  /** Blobs whose text the server refused (403) this session — released from
   *  {@link textDone} by an access change. */
  private readonly textRefused = new Set<string>();
  /** Paths waiting for a text pass, and its own debounce — deliberately
   *  separate from the byte mirror's, so extraction never delays an upload. */
  private pendingText = new Set<string>();
  private textTimer: ReturnType<typeof setTimeout> | null = null;
  /** `files` id → last agreed sha, for the session (write-through to
   *  `deps.setFileBase`, which persists it). */
  private readonly bases = new Map<string, string>();
  /** `files` ids already reported as restored this session (one notice each). */
  private readonly restoreNoticed = new Set<string>();
  /**
   * Blob id → sha of server rows whose download failed for good
   * ({@link isPermanentDownloadFailure}). Skipped while the row still names the
   * same sha; a re-upload (new sha) is tried again. Without it such a row was
   * presigned and fetched on EVERY pass and never recorded a base.
   */
  private readonly undownloadable = new Map<string, string>();
  /** Big files whose bytes came out wrong once (see `fetchFile`). */
  private readonly damagedOnce = new Set<string>();
  /** Server paths this OS cannot hold as spelled (`windowsPaths.ts`). */
  unmaterializable = new UnmaterializablePaths();

  constructor(
    private readonly deps: AttachmentSyncDeps,
    private readonly debounceMs = 400,
    // Wrapped, not passed by reference: these are stored as fields and called as
    // `this.setTimeoutImpl(...)`, and WebKit refuses a bare `setTimeout` whose
    // receiver is not the Window ("Can only call Window.setTimeout on instances
    // of Window"). Node and jsdom do not enforce it, so only the real app broke.
    private readonly setTimeoutImpl: (fn: () => void, ms: number) => ReturnType<typeof setTimeout> = (fn, ms) =>
      setTimeout(fn, ms),
    private readonly clearTimeoutImpl: (t: ReturnType<typeof setTimeout>) => void = (t) => clearTimeout(t),
  ) {
    this.refusals = deps.refusals ?? defaultRefusalStore();
  }

  /** Has the server refused these bytes for good (this session or a recent one)? */
  private isPermanentlySkipped(sha256: string): boolean {
    if (this.permanentSkips.has(sha256)) return true;
    if (!sha256 || !this.refusals.has(bytesRefusalKey(sha256))) return false;
    this.permanentSkips.add(sha256);
    return true;
  }

  /** Inside a folder the server refused to create (see `deps.isHeldCreate`).
   *  `attachments/` drops have no folder row, so they are never held. */
  private isHeldCreate(relPath: string): boolean {
    return !isUnderAttachments(relPath) && (this.deps.isHeldCreate?.(relPath) ?? false);
  }

  /** Record a refusal retrying cannot change. Keyed by content: changed bytes
   *  are a new sha and are tried again at once. */
  private skipPermanently(sha256: string): void {
    this.permanentSkips.add(sha256);
    if (sha256) this.refusals.add(bytesRefusalKey(sha256));
  }

  /** Say once, in plain words, why a file of a refused type stays local. The
   *  skip itself is already permanent (see {@link skipPermanently}). */
  private noteUnsupportedType(a: LocalAttachment): void {
    if (this.unsupportedTypeNotified) return;
    this.unsupportedTypeNotified = true;
    this.deps.notify?.(
      `${baseName(a.relPath)} stays on this device: this server does not accept this file type. Ask whoever runs the server to update it.`,
      "error",
    );
  }

  private forgiveSkip(sha256: string): void {
    this.permanentSkips.delete(sha256);
    if (sha256) this.refusals.delete(bytesRefusalKey(sha256));
  }

  /** Refused a moment ago for want of its folder, and nothing changed since? */
  private waitsForParent(relPath: string): boolean {
    const wait = this.parentWaits.get(pathKey(relPath));
    return !!wait && Date.now() < wait.until && this.parentKnown(relPath) === wait.known;
  }

  /** Does this device know the file's folder on the server? */
  private parentKnown(relPath: string): boolean {
    return this.deps.isFolderKnown?.(relPath.slice(0, Math.max(0, relPath.lastIndexOf("/")))) ?? false;
  }

  /** Is the vault this sync belongs to still the open one? */
  private current(): boolean {
    return this.deps.isCurrent?.() ?? true;
  }

  // ---- Three-way base (see `planBinarySync`) -----------------------------

  private baseFor(docId: string): string | null {
    return this.bases.get(docId) ?? this.deps.fileBase?.(docId) ?? null;
  }

  /** This device and the server agree on these bytes for `docId`. */
  private setBase(docId: string | null | undefined, sha256: string): void {
    if (!docId || !sha256) return;
    this.bases.set(docId, sha256);
    this.deps.setFileBase?.(docId, sha256);
  }

  /** The registry moved a registration with its file: the cached id follows. */
  noteFileMoved(from: string, to: string, id: string): void {
    if (this.fileIds.get(from) === id) this.fileIds.delete(from);
    this.fileIds.set(to, id);
    this.movedAtSeq.set(id, ++this.moveSeq);
  }

  /**
   * Counts every move of a files row made on this device (a rename the delete
   * queue paired, a teammate's move followed), so a pass can tell a listing read
   * BEFORE the move from one read after it. A listing older than this device's
   * own move still names the old path, and following it put the file back
   * where the person had just moved it from (re-creating a folder they had
   * deleted; five-app test, 2026-12-04). Such a follow waits for the next pass.
   */
  private moveSeq = 0;
  private readonly movedAtSeq = new Map<string, number>();

  /**
   * One id, two paths: the file moved with its folder and the old path was
   * never forgotten (before 0.1.134). A new file made there was taken for the
   * one that had moved away, so it never went up. The path the server lists it
   * at is the one that keeps the id, when this device knows it there too.
   */
  private forgetMovedAway(local: readonly LocalListing[], server: readonly ServerBlob[]): void {
    const at = new Map(server.flatMap((b) => (b.docId && b.relPath ? [[b.docId, b.relPath] as const] : [])));
    const listed = new Set([...at.values()].map(pathKey));
    for (const { relPath } of local) {
      if (isUnderAttachments(relPath) || listed.has(pathKey(relPath))) continue;
      const id = this.docIdFor(relPath);
      const home = id ? at.get(id) : undefined;
      if (!home || !this.localPathKeys.has(pathKey(home)) || this.docIdFor(home) !== id) continue;
      this.fileIds.delete(relPath);
      this.deps.forgetStaleFileId?.(relPath);
    }
  }

  private docIdFor(relPath: string): string | null {
    return this.fileIds.get(relPath) ?? this.deps.knownFileId?.(relPath) ?? null;
  }

  // ---- The sidebar's file dots (see `deps.onFileStates`) -----------------

  /** Tree binaries on this disk the server does not hold and no pass will
   *  send: never synced (an empty file on an older server, a rule's leftovers)
   *  or kept after access ended. The sidebar flags them Local, never green. */
  private localOnlyFiles = new VersionedMap<string, "unsynced" | "kept">();

  /** See {@link localOnlyFiles}: each path with why it is local. */
  localOnlyPaths(): Array<[path: string, why: "unsynced" | "kept"]> {
    return [...this.localOnlyFiles];
  }

  /** Files this pass will not send again: the server refused their bytes. */
  refusedPaths(): string[] {
    const out: string[] = [];
    for (const [path, state] of this.fileStates) if (state === "error") out.push(path);
    return out;
  }

  /** Changes whenever {@link localOnlyPaths} may answer differently. */
  localOnlyVersion(): number {
    return this.localOnlyFiles.version;
  }

  /** A trailing publish owed during a pass (see {@link publishFileStates}). */
  private fileStatesTimer: ReturnType<typeof setTimeout> | null = null;
  private fileStatesAt = 0;

  /**
   * Hand the current map to the UI. One emission, whole map.
   *
   * During a pass at most one every {@link FILE_STATES_GAP_MS}, and once more
   * when the pass ends (`now` and the end of {@link reconcile}): each transfer
   * moves its file twice (syncing, then synced), and every emission copies the
   * map and has the sidebar re-credit every note and file up its folders, so a
   * pass over many small files repainted the tree tens of times a second.
   */
  private publishFileStates(now = false): void {
    const since = Date.now() - this.fileStatesAt;
    if (this.running && !now && since < FILE_STATES_GAP_MS) {
      // Anything that lasts past the gap still shows (a transfer you can watch
      // goes queued → syncing → synced); only states over within it are merged.
      this.fileStatesTimer ??= this.setTimeoutImpl(() => {
        this.fileStatesTimer = null;
        this.emitFileStates();
      }, FILE_STATES_GAP_MS - since);
      return;
    }
    if (this.fileStatesTimer) {
      this.clearTimeoutImpl(this.fileStatesTimer);
      this.fileStatesTimer = null;
    }
    this.emitFileStates();
  }

  private emitFileStates(): void {
    this.fileStatesAt = Date.now();
    this.deps.onFileStates?.(Object.fromEntries(this.fileStates));
  }

  /** Move ONE path. A no-op when the state is already what we'd publish, so a
   *  pass that changes nothing costs the sidebar no re-render. */
  private setFileState(relPath: string, state: DocSyncState): void {
    if (!this.deps.onFileStates) return;
    // The hidden root store has no sidebar row to badge.
    if (isUnderAttachments(relPath)) return;
    if (this.fileStates.get(relPath) === state && !this.localOnlyFiles.has(relPath)) return;
    this.localOnlyFiles.delete(relPath);
    this.fileStates.set(relPath, state);
    this.publishFileStates();
  }

  /**
   * This path is gone for good — forget everything cached about it.
   *
   * Called when a revoked tree binary is removed from disk (the inbound plan's
   * binary pass). The next pass would rebuild most of this from the two listings
   * anyway, but not all: `fileIds` and `permanentSkips` are session caches keyed
   * by path, and a path that comes back later — access restored, or a file the
   * user drops at the same name — must not adopt a `files` id it no longer has
   * any claim to. The dot goes immediately rather than at the next pass, because
   * the row it belongs to has just left the sidebar.
   */
  forgetFile(relPath: string, docId?: string): void {
    // The agreement about its bytes goes with it (the registry drops its copy
    // in `dropFileId`). Kept here, a same-bytes file added later read as this
    // one renamed while closed once access came back, and the mirror moved the
    // teammate's row onto it instead of downloading the teammate's file.
    const id = this.fileIds.get(relPath);
    if (id) this.bases.delete(id);
    if (docId) this.bases.delete(docId);
    this.fileIds.delete(relPath);
    this.registerRefused.delete(relPath);
    this.registerAccessRefused.delete(relPath);
    this.permanentSkips.delete(relPath);
    this.localIds?.delete(relPath);
    this.indexWaits.delete(relPath);
    const wasLocal = this.localOnlyFiles.delete(relPath);
    if (this.fileStates.delete(relPath) || wasLocal) this.publishFileStates();
  }

  /**
   * The user asked to retry these files (Vault Health). Forget what this session
   * decided never to try again for them — a refused registration, a permanent
   * skip for their bytes — and run a pass now. Everything else a pass decides
   * (the plan gate, the quota, the delete windows) still applies.
   */
  async retryFiles(paths: readonly string[]): Promise<ReconcileResult> {
    const wanted = new Set(paths.map((p) => pathKey(p)));
    for (const p of paths) {
      this.registerRefused.delete(p);
      this.unreadable.delete(pathKey(p));
    }
    try {
      for (const a of await this.deps.listLocal()) {
        if (a.sha256 && wanted.has(pathKey(a.relPath))) this.forgiveSkip(a.sha256);
      }
    } catch {
      // No listing, no shas to forgive; the pass below reports the same failure.
    }
    return this.reconcile();
  }

  /** Run one full reconcile pass now. Coalesces if one is already in flight. */
  async reconcile(): Promise<ReconcileResult> {
    // A server can be upgraded while this desktop stays open. Re-probe old
    // whole-list refusals occasionally so existing Free members recover too.
    if (this.legacyListingBlocked && Date.now() < this.legacyListingRetryAt) return { uploaded: 0, downloaded: 0 };
    if (!this.current()) return { uploaded: 0, downloaded: 0 };
    if (!this.running && this.deps.foldersUndecided?.()) {
      this.retryAfterSettle();
      return { uploaded: 0, downloaded: 0 };
    }
    if (this.running) {
      // Ensure the in-flight pass runs again to pick up whatever changed.
      this.rerun = true;
      return { uploaded: 0, downloaded: 0 };
    }
    this.running = true;
    let result: ReconcileResult = { uploaded: 0, downloaded: 0 };
    try {
      do {
        this.rerun = false;
        this.transientFailed = false;
        result = await this.pass();
      } while (this.rerun && this.current());
    } finally {
      this.running = false;
      // The dots as the pass left them, at once (a throttled one is owed).
      if (this.fileStatesTimer) this.publishFileStates(true);
    }
    if (this.transientFailed) this.retryTransient();
    else this.transientStreak = 0;
    return result;
  }

  /** Serialize explicit removal against downloads so a late write cannot restore it. */
  async removeMissingFile(path: string, id: string): Promise<void> {
    if (!this.current()) throw new Error("The open vault changed.");
    if (this.running) throw new Error("Files are syncing. Wait for this pass to finish, then try again.");
    if (!this.deps.deleteFile) throw new Error("Server file removal is unavailable.");
    this.running = true;
    try {
      const local = await this.deps.listLocal();
      if (!this.current()) throw new Error("The open vault changed.");
      if (local.some((file) => pathKey(file.relPath) === pathKey(path))) {
        throw new Error("This file is now on this computer. Use its normal Delete action instead.");
      }
      await this.deps.deleteFile(id);
      if (this.current()) this.forgetFile(path);
    } finally {
      this.running = false;
      if (this.rerun && this.current()) this.scheduleReconcile();
    }
  }

  /** Explicit recovery uses the same readable listing and create-only transport. */
  async downloadMissing(paths: readonly string[]): Promise<void> {
    if (!this.current()) throw new Error("The open vault changed. Reopen Health and try again.");
    if (this.running) throw new Error("Files are syncing. Wait for this pass to finish, then try again.");
    this.running = true;
    try {
      const [local, server] = await Promise.all([this.deps.listLocal(), this.deps.listServer()]);
      if (!this.current()) throw new Error("The open vault changed.");
      this.localPathKeys = new Set(local.map((a) => pathKey(a.relPath)));
      // Explicit recovery is path-based: identical bytes at another local
      // path must not suppress a requested missing file. Keep the same server
      // path validation; the occupied-path check below still prevents overwrite.
      const candidates = diffAttachments([], server).toDownload;
      const failures: string[] = [];
      for (const path of new Set(paths)) {
        if (!this.current()) throw new Error("The open vault changed.");
        if (this.localPathKeys.has(pathKey(path))) continue;
        const blob = candidates.find((b) => b.relPath === path);
        if (!blob || this.deps.isDeletePending?.(path)) {
          failures.push(`${path}: no downloadable copy is available. Check access or ask the owner to upload it again.`);
          continue;
        }
        try {
          await this.downloadOne(blob);
          if (!this.current()) throw new Error("The open vault changed.");
          if (blob.docId) {
            this.fileIds.set(path, blob.docId);
            this.deps.rememberFileId?.(path, blob.docId, { createdBy: blobCreatedBy(blob) });
            // Downloaded, so the server holds it — same reading as the pass.
            this.deps.confirmFileBytes?.(path);
          }
          this.setFileState(path, "synced");
        } catch (e) {
          if (this.handleAttachmentSyncRequired(e, false)) throw e;
          failures.push(`${path}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (failures.length) throw new Error(failures.join("\n"));
    } catch (e) {
      if (this.handleAttachmentSyncRequired(e, false)) {
        throw new Error(
          requiresTeam(e)
            ? "Standalone file sync needs the Team plan, including files uploaded before the restriction. The account owner can upgrade in Account Settings → Plan & Billing."
            : "This server requires Pro to download files in this vault, including files uploaded before the restriction. Upgrade this vault or contact its owner.",
        );
      }
      throw e;
    } finally {
      this.running = false;
      if (this.rerun && this.current()) this.scheduleReconcile();
    }
  }

  /**
   * This user's write access changed (an ACL frame, a reauth): extracted text
   * refused with a 403 may be accepted now. Forgets those refusals — here and
   * in the persistent store — so each blob is offered once more on its next
   * index batch. Deliberately NOT part of {@link recheckEmbedUploads}, which
   * also runs on every channel reconnect and would re-ask on each one.
   */
  /** This user's access changed: uploads refused for access are asked again. */
  forgetAccessRefusals(): void {
    if (this.accessSkips.size === 0 && this.registerAccessRefused.size === 0) return;
    for (const sha of this.accessSkips) this.permanentSkips.delete(sha);
    this.accessSkips.clear();
    for (const p of this.registerAccessRefused) this.registerRefused.delete(p);
    this.registerAccessRefused.clear();
    this.scheduleReconcile();
  }

  forgetTextRefusals(): void {
    this.refusals.deletePrefix(TEXT_REFUSAL_PREFIX);
    for (const id of this.textRefused) this.textDone.delete(id);
    this.textRefused.clear();
  }

  /**
   * Access may have changed (a reauth, an ACL frame, a reconnect): every
   * `attachments/` drop refused for access is asked for again on the next pass.
   */
  recheckEmbedUploads(): void {
    if (this.embedRefusedUntil.size === 0) return;
    this.embedRefusedUntil.clear();
    if (this.embedRefusalTimer) this.clearTimeoutImpl(this.embedRefusalTimer);
    this.embedRefusalTimer = null;
    this.scheduleReconcile();
  }

  private refuseEmbedForNow(a: LocalAttachment): void {
    this.embedRefusedUntil.set(a.sha256, Date.now() + EMBED_REFUSAL_RETRY_MS);
    console.warn(
      `[attachments] ${a.relPath} refused (403) — no write access here; asking again in ${EMBED_REFUSAL_RETRY_MS / 1000} s`,
    );
    if (!this.embedRefusalNotified) {
      this.embedRefusalNotified = true;
      this.deps.notify?.(
        "An image you added is only on this device: you don't have permission to add files to this vault. It will sync once an owner or admin gives you edit access.",
        "error",
      );
    }
    if (this.embedRefusalTimer) return;
    this.embedRefusalTimer = this.setTimeoutImpl(() => {
      this.embedRefusalTimer = null;
      if (this.current()) this.scheduleReconcile();
    }, EMBED_REFUSAL_RETRY_MS);
  }

  /**
   * `attachments/` drops the server's listing no longer names for this user
   * (#408): the notes embedding them were hidden from them. Returns the paths
   * the upload phase must skip — this device already agreed with the server on
   * those exact bytes, so an unlisted copy is hidden, not missing, and putting
   * it back up would only re-announce what access removal took away.
   *
   * Also the drops of DELETED notes, which the server removes once no live note
   * uses them. Removal:
   *  - only on this pass's complete listing (a failed one never reaches here);
   *  - only bytes this device agreed on with the server (a recorded base equal
   *    to the file); anything never synced, or changed since, stays;
   *  - never a path a local note still embeds (`referencedAttachments`;
   *    unanswered ⇒ nothing is removed);
   *  - capped at max(20, half the known drops) per pass, like revocations;
   *  - removed outright, edited or not: access removal keeps no local copy.
   */
  private async settleHiddenEmbeds(
    local: LocalAttachment[],
    server: ServerBlob[],
  ): Promise<Set<string>> {
    const hidden = new Set<string>();
    const baseOf = this.deps.attachmentBase;
    if (!baseOf) return hidden;
    const listed = new Set(server.flatMap((b) => (b.relPath ? [pathKey(b.relPath)] : [])));
    const candidates: Array<{ a: LocalAttachment; base: { sha: string; origin: AttachmentOrigin } }> = [];
    let known = 0;
    for (const a of local) {
      if (!isUnderAttachments(a.relPath)) continue;
      const base = baseOf(a.relPath);
      if (listed.has(pathKey(a.relPath))) {
        // Listed with the same bytes: that is agreement (repairs older installs).
        // Never with an older version, or a picture put back to an earlier one
        // would read as agreed on and be replaced by the one it replaced.
        if (
          server.some(
            (b) => b.current !== false && b.relPath && pathKey(b.relPath) === pathKey(a.relPath) && b.sha256 === a.sha256,
          )
        ) {
          this.deps.setAttachmentBase?.(a.relPath, a.sha256, "down");
        }
        if (base) known++;
        continue;
      }
      if (!base) continue;
      // Our own picture under the name we gave it: no note shows it, so someone
      // who reads part of the vault is never told of it again. It was said to be
      // kept, so it stays; only an edit of it goes up.
      if (base.origin === "kept") {
        if (base.sha === a.sha256) hidden.add(a.relPath);
        continue;
      }
      known++;
      // A copy changed here since the agreement leaves only on an access
      // change (removed outright, edited or not); a deletion takes only the
      // agreed bytes.
      if (base.sha !== a.sha256) {
        if (this.deps.revocationAuthority?.()) candidates.push({ a, base });
        continue;
      }
      hidden.add(a.relPath);
      // Unlisted, and exactly the bytes this device agreed on with the server.
      // Either access to every note embedding it was removed, or the notes were
      // deleted and the server removed it (blobs/attachment-cleanup.ts). Both
      // mean it leaves this disk too, unless a note here still embeds it
      // (checked below). Before, only a fresh access change removed one, and
      // only a downloaded one, so a deleted note's images stayed forever.
      candidates.push({ a, base });
    }
    if (candidates.length === 0) return hidden;
    if (!this.deps.referencedAttachments || !this.deps.removeLocal) return hidden;
    const cap = Math.max(20, Math.ceil(known * 0.5));
    if (candidates.length > cap) {
      console.warn(
        `[attachments] ${candidates.length} embedded files are no longer listed (cap ${cap}) — none removed`,
      );
      return hidden;
    }
    let referenced: Set<string> | null;
    try {
      referenced = await this.deps.referencedAttachments(candidates.map((c) => c.a.relPath));
    } catch {
      referenced = null;
    }
    if (!referenced || !this.current()) return hidden;
    for (const { a } of candidates) {
      if (!this.current()) break;
      if (referenced.has(a.relPath)) continue;
      this.deps.suppressDelete?.(a.relPath);
      try {
        await this.deps.removeLocal(a.relPath);
        this.deps.forgetAttachmentBase?.(a.relPath);
        this.localPathKeys.delete(pathKey(a.relPath));
        hidden.add(a.relPath);
      } catch (e) {
        console.warn(`[attachments] ${a.relPath} could not be removed after access ended — kept`, e);
      }
    }
    return hidden;
  }

  /** `attachments/` names this session gave its own pictures ({@link setAside}),
   *  until their upload records them as `kept`. */
  private keptAside = new Set<string>();

  /** Ask again for files the failed deleted-files listing held: a slower retry
   *  than the quiet period, since the server is the one failing. */
  private retryHeldFiles(): void {
    if (this.heldTimer) return;
    this.heldTimer = this.setTimeoutImpl(() => {
      this.heldTimer = null;
      if (this.current()) this.scheduleReconcile();
    }, HELD_FILES_RETRY_MS);
  }

  /** See {@link transientTimer}. */
  private retryTransient(): void {
    if (this.transientTimer || !this.current()) return;
    const delay = Math.min(TRANSIENT_RETRY_MS * 2 ** this.transientStreak, TRANSIENT_RETRY_MAX_MS);
    this.transientStreak = Math.min(this.transientStreak + 1, 10);
    this.transientTimer = this.setTimeoutImpl(() => {
      this.transientTimer = null;
      if (this.current()) this.scheduleReconcile();
    }, delay);
  }

  /**
   * Ask again once the quiet period has passed (see {@link settleTimer}).
   *
   * `wait` is what is left of it for one file: the period counts from the file's
   * last write, and counted from the pass that found it, a finished file waited
   * for longer than the rule asks. Several files wait for the last of them, never
   * past one whole period from the first.
   */
  private retryAfterSettle(wait: number = UPLOAD_QUIET_MS): void {
    const now = Date.now();
    if (!this.settleTimer) this.settleLatest = now + UPLOAD_QUIET_MS;
    const due = Math.min(now + Math.max(0, wait), this.settleLatest);
    if (this.settleTimer) {
      if (due <= this.settleDue) return;
      this.clearTimeoutImpl(this.settleTimer);
    }
    this.settleDue = due;
    this.settleTimer = this.setTimeoutImpl(() => {
      this.settleTimer = null;
      // Straight away: a burst was gathered already. One about to run does it.
      if (!this.current() || this.timer) return;
      void this.reconcile().catch((e) => console.warn("[attachments] reconcile after settling failed", e));
    }, due - now);
  }

  /** Clear a plan refusal after billing refresh has confirmed an upgrade. */
  resetEntitlement(): void {
    this.legacyListingBlocked = false;
    const wasBlocked = this.attachmentSyncBlocked;
    this.attachmentSyncBlocked = false;
    if (wasBlocked) this.deps.onEntitlementBlocked?.(false);
  }

  private async pass(): Promise<ReconcileResult> {
    // Listing is the one step outside a per-file try/catch, and it is the step
    // that fails routinely: the local read is epoch-pinned (so Rust REJECTS it the
    // moment the vault changes) and the server read fails whenever we're offline.
    // Both mean "no pass this time", not an exception for the caller — which
    // matters because every call site is fire-and-forget.
    let listing: LocalListing[];
    let server: ServerBlob[];
    const seqAtListing = this.moveSeq;
    const listedAt = ++this.bigClock;
    const localListing = this.deps.listLocal();
    try {
      [listing, server] = await Promise.all([localListing, this.deps.listServer()]);
    } catch (e) {
      if (errStatus(e) === 402 && errCode(e) === "attachment_sync_requires_pro") {
        this.legacyListingBlocked = true;
        this.legacyListingRetryAt = Date.now() + 60_000;
        let hasLocalAttachments = false;
        try {
          hasLocalAttachments = (await localListing).length > 0;
        } catch {
          // The plan verdict remains authoritative; only its announcement waits
          // for positive local evidence.
        }
        this.handleAttachmentSyncRequired(e, hasLocalAttachments);
        return { uploaded: 0, downloaded: 0 };
      }
      console.warn("[attachments] listing failed — skipping this pass", e);
      this.transientFailed = true;
      return { uploaded: 0, downloaded: 0 };
    }
    if (!this.current()) return { uploaded: 0, downloaded: 0 };
    const local = listing.filter(isRead);
    // On this disk, content not known yet: present in every decision below, and
    // the subject of none.
    const unread: UnreadFile[] = listing.flatMap((a) =>
      a.sha256 === null ? [{ relPath: a.relPath, size: a.size ?? 0, modifiedMs: a.modifiedMs }] : [],
    );
    this.legacyListingBlocked = false;
    // Re-read per pass: a file dropped a second ago has no `files` row yet, and
    // the next pass is when it does.
    this.localIds = null;
    // What the server holds, by content — the text pass names a blob this way,
    // and a file that was uploaded by ANOTHER device (so never passes through
    // `uploadOne` here) is only ever knowable from the listing.
    this.blobIdByPath.clear();
    for (const b of server) {
      if (b.sha256) this.blobIdBySha.set(b.sha256, b.id);
      if (b.relPath && b.current !== false) this.blobIdByPath.set(pathKey(b.relPath), b.id);
    }
    // Rebuilt per pass, never accumulated: an adoption decided against a disk
    // two passes old would move a row onto a path that has since changed again.
    this.localPathKeys = new Set(listing.map((a) => pathKey(a.relPath)));
    if (this.unreadable.size > 0) {
      const listed = new Set(server.flatMap((b) => (b.relPath ? [pathKey(b.relPath)] : [])));
      for (const key of [...this.unreadable]) {
        if (!this.localPathKeys.has(key) || listed.has(key)) this.unreadable.delete(key);
      }
    }
    let tombstoned: Set<string> | null = null;
    let tombstonesUnknown = false;
    if (this.deps.listFileTombstones) {
      try {
        tombstoned = new Set(await this.deps.listFileTombstones());
      } catch (e) {
        // A 404 is a server without the listing (older than #215): there is
        // nothing to wait for, so the older behaviour holds.
        tombstonesUnknown = (e as { status?: number } | null)?.status !== 404;
        console.warn(
          tombstonesUnknown
            ? "[attachments] file tombstones unavailable — known files the server no longer lists wait for the next pass"
            : "[attachments] this server has no file tombstones listing",
          e,
        );
      }
    }
    this.forgetMovedAway(listing, server);
    // Known files the server stopped listing, neither deleted nor already
    // named revoked: lost access, or a row still waiting for its bytes. Only
    // the second may upload, so ask the server which is which first.
    let noAccess: Set<string> | null = null;
    let accessUnknown = false;
    if (this.deps.noAccessFileIds && !tombstonesUnknown) {
      const listedIds = new Set(server.flatMap((b) => (b.docId ? [b.docId] : [])));
      const unlisted = new Set<string>();
      for (const a of local) {
        if (isUnderAttachments(a.relPath)) continue;
        const id = this.docIdFor(a.relPath);
        if (!id || listedIds.has(id) || tombstoned?.has(id) || this.deps.isRevokedFile?.(id)) continue;
        unlisted.add(id);
      }
      if (unlisted.size > 0) {
        try {
          noAccess = await this.deps.noAccessFileIds([...unlisted]);
        } catch (e) {
          // A 404 is a server without the access check: nothing to wait for,
          // so the older behaviour (upload) holds, as for tombstones above.
          if ((e as { status?: number } | null)?.status !== 404) {
            accessUnknown = true;
            noAccess = unlisted;
            console.warn("[attachments] could not check access for files the server stopped listing — they wait", e);
          }
        }
        if (!this.current()) return { uploaded: 0, downloaded: 0 };
      }
    }
    await this.recordFinishedUploads(server);
    const revoked = this.deps.isRevokedFile;
    const plan = planBinarySync(local, server, {
      docIdFor: (relPath) => this.docIdFor(relPath),
      baseFor: (docId) => this.baseFor(docId),
      attachmentBaseFor: (relPath) => this.deps.attachmentBase?.(relPath)?.sha ?? null,
      isTombstoned: tombstoned ? (docId) => tombstoned.has(docId) : undefined,
      tombstonesUnknown,
      unread,
      newFilesKept: !!this.deps.setAsideFile && this.deps.filesAdopted?.() === true,
      isRevoked: noAccess
        ? (docId) => noAccess.has(docId) || (revoked?.(docId) ?? false)
        : revoked,
    });
    if (accessUnknown) this.retryHeldFiles();
    await this.trashTombstoned(plan.toTrash);
    if (plan.held.length > 0) this.retryHeldFiles();
    // #408: `attachments/` drops this listing no longer names for us.
    const hiddenEmbeds = await this.settleHiddenEmbeds(local, server);
    if (!this.current()) return { uploaded: 0, downloaded: 0 };
    if (!this.attachmentSyncBlocked) await this.moveRenamedOffline(plan.toMove);
    // Ids this pass has itself moved: a follow ordered through a temporary name
    // is two legs for one id, and its own first leg is not "a move made here".
    const followedHere = new Set<string>();
    for (const f of orderMoves(plan.toFollow, (m) => swapTempPath(m.from, m.docId))) {
      if (!this.current()) break;
      // A live window owns these paths; the delete queue pairs them itself.
      if (this.deps.isDeletePending?.(f.from) || this.deps.isDeletePending?.(f.to)) {
        this.skippedForPendingDelete = true;
        continue;
      }
      // Moved here after this listing was read: the listing is what is stale.
      if (!followedHere.has(f.docId) && (this.movedAtSeq.get(f.docId) ?? 0) > seqAtListing) {
        console.info(`[attachments] ${f.from} moved on this computer after the listing — not following it back to ${f.to}`);
        if (this.current()) this.scheduleReconcile();
        continue;
      }
      if (!(await this.deps.followFileMove?.(f.from, f.to))) continue;
      followedHere.add(f.docId);
      this.fileIds.delete(f.from);
      this.fileIds.set(f.to, f.docId);
      this.setBase(f.docId, f.sha256);
    }
    if (!this.current()) return { uploaded: 0, downloaded: 0 };
    if (!plan.adopting && !tombstonesUnknown) this.deps.markFilesAdopted?.();
    const setAside = new Set<string>();
    for (const a of plan.toSetAside) {
      if (!this.current()) return { uploaded: 0, downloaded: 0 };
      if (await this.setAside(a)) setAside.add(a.relPath);
    }
    // Off its old name by our hand: never read as "gone since the last pass".
    if (setAside.size > 0) {
      listing = listing.filter((a) => !setAside.has(a.relPath));
      this.rerun = true;
    }
    const { toDownload } = plan;
    // A 0-byte file has nothing to upload: the server refuses an empty blob
    // (`invalid_size`), and before this that refusal read as a transient error,
    // so every pass registered the file, asked, failed and left it `syncing`
    // forever — an empty `__init__.py` held a `files` row with no bytes behind
    // it. The same reading `settleServerEmpty` gives an empty note: nothing to
    // push, so it is settled, never registered and never queued.
    // An Office lock file never uploads (#265). Rust's listing already leaves
    // them out; this is the same rule held on the side that talks to the server.
    // A server advertising `empty-files` takes them (no bytes move: the intent
    // answers like a dedupe hit), so an empty tree file syncs and follows
    // access like any other. Without it they stay settled and local.
    const emptyOk = await this.emptyFilesEnabled();
    const sendable = plan.toUpload.filter(
      (a) =>
        (a.size !== 0 || (emptyOk && !isUnderAttachments(a.relPath))) &&
        !isTransientPath(a.relPath) &&
        !hiddenEmbeds.has(a.relPath),
    );
    // Big files go to their own line, further down.
    const toUpload = sendable.filter((a) => !this.isBig(a.size, a.relPath));
    const bigUploads = sendable.filter((a) => this.isBig(a.size, a.relPath));
    const replacements = plan.toReplace.filter((r) => !this.isBig(r.blob.size, r.blob.relPath));
    const bigDownloads: BigDownload[] = plan.toReplace
      .filter((r) => this.isBig(r.blob.size, r.blob.relPath))
      .map((r) => ({ blob: r.blob, replace: r }));
    for (const g of plan.agreed) {
      this.fileIds.set(g.relPath, g.docId);
      this.deps.rememberFileId?.(g.relPath, g.docId);
      this.setBase(g.docId, g.sha256);
    }

    // A local file the uploader did NOT queue is one whose sha the server's
    // listing already carries, which is the listing saying it holds these
    // bytes. That is the confirmation a revocation needs before it may take the
    // file away (`registry.confirmFileBytes`), and reading it here is what
    // repairs an install that predates the flag: rows written by an older
    // client load unconfirmed and settle on the next pass, without a byte
    // moving. Under `attachments/` there are no `files` rows to confirm.
    if (this.deps.confirmFileBytes) {
      // The plan's queue, empties included: an empty file is settled, but the
      // server does not hold it, so it is never confirmed as held.
      const queued = new Set([
        ...plan.toUpload.map((a) => a.relPath),
        ...plan.toReplace.map((r) => r.local.relPath),
        ...plan.toSetAside.map((a) => a.relPath),
      ]);
      for (const a of local) {
        if (isUnderAttachments(a.relPath) || queued.has(a.relPath)) continue;
        this.deps.confirmFileBytes(a.relPath);
      }
    }

    // The downloads this pass will actually make, decided BEFORE anything is
    // reported: a file inside an open delete window is not a file this device is
    // missing, and it must not be counted or badged as one.
    const downloads: ServerBlob[] = [];
    const seenBefore = this.seenLocal;
    this.seenLocal = new Set(listing.map((a) => pathKey(a.relPath)));
    for (const b of toDownload) {
      if (this.attachmentSyncBlocked && b.relPath && !isUnderAttachments(b.relPath)) continue;
      if (this.undownloadable.get(b.id) === b.sha256) continue;
      if (Date.now() < (this.noBytesUntil.get(b.id) ?? 0)) continue;
      // A name this OS cannot hold (Windows): skipped, warned once, never retried.
      if (b.relPath && this.unmaterializable.skip(b.relPath)) continue;
      if (b.relPath && seenBefore?.has(pathKey(b.relPath)) && !this.deps.isDeletePending?.(b.relPath)) {
        this.deps.fileLeftDisk?.(b.relPath);
      }
      if (b.relPath && this.deps.isDeletePending?.(b.relPath)) {
        console.info(`[attachments] ${b.relPath} has a delete pending — not downloading it back`);
        this.skippedForPendingDelete = true;
        continue;
      }
      if (this.isBig(b.size, b.relPath)) bigDownloads.push({ blob: b });
      else downloads.push(b);
    }
    // Before the small files, whose uploads this must not wait for.
    if (!this.attachmentSyncBlocked) await this.planBig(bigUploads, bigDownloads, unread, server, local, listedAt);
    if (!this.current()) return { uploaded: 0, downloaded: 0 };

    // Where every tree binary stands, rebuilt from the two listings rather than
    // accumulated across passes: a file deleted or renamed since the last one
    // must LOSE its dot, and this is the only place that knows the full local
    // set. A sha the server already holds is synced outright — most of a
    // vault's files on most passes, and the reason the column settles to quiet
    // dots without a single byte moving.
    if (this.deps.onFileStates) {
      const queued = new Set([
        ...sendable.filter((a) => !this.isOverVideoLimit(a)).map((a) => a.relPath),
        ...plan.toReplace.map((r) => r.local.relPath),
        ...plan.toSetAside.map((a) => a.relPath),
      ]);
      // Green means the server HOLDS these bytes at this path. A file that is
      // neither held nor queued (an empty file on a server without
      // `empty-files`, a copy kept after access ended) is local only: it used
      // to read "synced" and lend its green to every folder above it.
      const held = new Set<string>();
      for (const b of server) {
        if (b.relPath && b.sha256) held.add(`${pathKey(b.relPath)}\0${b.sha256}`);
      }
      this.fileStates = new Map<string, DocSyncState>();
      this.localOnlyFiles = new VersionedMap<string, "unsynced" | "kept">();
      for (const a of local) {
        if (isUnderAttachments(a.relPath)) continue;
        if (this.unreadable.has(pathKey(a.relPath))) {
          this.localOnlyFiles.set(a.relPath, "kept");
          continue;
        }
        if (this.isPermanentlySkipped(a.sha256)) this.fileStates.set(a.relPath, "error");
        else if (queued.has(a.relPath)) this.fileStates.set(a.relPath, "queued");
        else if (held.has(`${pathKey(a.relPath)}\0${a.sha256}`)) this.fileStates.set(a.relPath, "synced");
        else this.localOnlyFiles.set(a.relPath, "unsynced");
      }
      // …plus the files this pass is about to PULL DOWN. They have no local row
      // yet — the sidebar's tree is the disk — but the roll-up credits a path to
      // its ancestors whether or not the file is there (`syncRollup.ts`), so the
      // folder a re-granted 50 MB `.docx` is arriving into reads as busy from the
      // first frame instead of settled until the file lands.
      for (const b of [...downloads, ...bigDownloads.map((d) => d.blob)]) {
        if (!b.relPath || isUnderAttachments(b.relPath)) continue;
        this.fileStates.set(b.relPath, "queued");
        this.localOnlyFiles.delete(b.relPath);
      }
      for (const u of unread) {
        if (this.isOverVideoLimit(u)) this.localOnlyFiles.set(u.relPath, "unsynced");
        else this.fileStates.set(u.relPath, "queued");
      }
      for (const key of [this.bigNow.up, this.bigNow.down]) {
        const path = key && (this.bigUp.get(key)?.relPath ?? this.bigDown.get(key)?.blob.relPath);
        if (path) this.fileStates.set(path, "syncing");
      }
      this.publishFileStates();
    }

    // Above the threshold, mint every `files` row this pass needs in one
    // request per chunk. Purely a pre-fill: `ensureFileRow` below then finds
    // each id remembered and every later decision is unchanged. Never fatal —
    // anything it could not settle falls through to the per-file path.
    //
    // A server with one-step file upload (`files-with-bytes`) registers each new
    // file WITH its bytes in the intent, so there is nothing to pre-fill.
    if (!(await this.oneStepFilesEnabled())) {
      await this.preregisterFiles(toUpload.filter((a) => !this.isHeldCreate(a.relPath) && !this.waitsForParent(a.relPath)));
    }
    if (!this.current()) return { uploaded: 0, downloaded: 0 };

    const st = newTally(replacements);
    // `st.aborted` stops the whole pass, not the one file (see {@link AbortPass}):
    // the quota refusal is the vault's answer, so every lane stops picking up
    // new work at its next checkpoint. Downloads are skipped too.
    const lanes = await this.lanes();
    if (!this.current()) return { uploaded: 0, downloaded: 0 };
    await runProbeFirst(
      smallestFirst(toUpload),
      (a) => this.sendFile(a, st),
      {
        concurrency: lanes,
        // Re-checked per file: a big vault is hundreds of awaits, and every one
        // of them is a chance for the user to switch vaults. Continuing would
        // upload the NEW vault's files into the OLD vault's blob store.
        shouldStop: () => st.aborted != null || !this.current(),
      },
    );
    if (st.aborted) return { uploaded: st.uploaded, downloaded: st.downloaded };
    // Files the index has not caught up on: ask again shortly, a bounded number
    // of times (the watcher's next batch starts a pass of its own as well).
    if (st.waitingForIndex > 0 && this.indexWaitRounds < INDEX_WAIT_MAX_ROUNDS) {
      this.indexWaitRounds++;
      console.info(`[attachments] ${st.waitingForIndex} file(s) wait for the local index before they upload`);
      this.retryAfterSettle();
    } else if (st.waitingForIndex === 0) {
      this.indexWaitRounds = 0;
    }
    const replaces = replacements.filter((r) => {
      if (this.attachmentSyncBlocked && !isUnderAttachments(r.local.relPath)) return false;
      if (this.deps.isDeletePending?.(r.local.relPath)) {
        this.skippedForPendingDelete = true;
        return false;
      }
      return true;
    });
    const total = downloads.length + replaces.length;
    // One announcement for the whole wave (see `deps.onDownloadsQueued`), and
    // then exactly one settle per file — including the tail a cut-short pass
    // never reaches, which is what keeps the header's counter from hanging.
    if (total > 0) this.deps.onDownloadsQueued?.(total);
    await runProbeFirst(
      smallestFirst(downloads),
      (b) => this.fetchFile(b, st),
      { concurrency: lanes, shouldStop: () => !this.current() },
    );
    // The server's version of a file this disk holds a different one of (see
    // `planBinarySync`). After the plain downloads, through the same budget.
    await runPool(
      replaces,
      (r) => this.replaceFile(r, st),
      { concurrency: BINARY_CONCURRENCY, shouldStop: () => !this.current() },
    );
    this.tellReplaced(st);
    // A pass the vault switch cut short still owes the counter every file it
    // announced. Reported as failures rather than silently dropped: the work was
    // queued and did not happen.
    for (let i = st.settled; i < total; i++) this.deps.onDownloadSettled?.("failed");
    return { uploaded: st.uploaded, downloaded: st.downloaded };
  }

  /**
   * Put the server's version of a file over the local one (see
   * {@link BinaryReplace}). The recovery copy comes FIRST, and a failed copy
   * stops the replacement: the local bytes are never overwritten without one.
   */
  /** Send one file a plan named, and settle what its answer means. */
  private async sendFile(a: PlannedUpload, st: TransferTally): Promise<void> {
    // A file the server has already refused for good (too large, wrong type)
    // is skipped without a round trip — see `permanentSkips`.
    if (this.attachmentSyncBlocked && !isUnderAttachments(a.relPath)) return;
    if (this.isPermanentlySkipped(a.sha256)) return;
    const refusedUntil = this.embedRefusedUntil.get(a.sha256);
    if (refusedUntil !== undefined) {
      if (Date.now() < refusedUntil) return;
      this.embedRefusedUntil.delete(a.sha256);
    }
    if (this.unreadable.has(pathKey(a.relPath))) return;
    if (this.deps.isOwnRemoval?.(a.relPath)) {
      // Asked again later: a new file saved at this path while the mark
      // lasts must still go up once the removal is over.
      this.setFileState(a.relPath, "queued");
      this.retryHeldFiles();
      return;
    }
    if (this.isHeldCreate(a.relPath)) {
      this.setFileState(a.relPath, "error");
      return;
    }
    if (this.waitsForParent(a.relPath)) {
      this.setFileState(a.relPath, "queued");
      // Its folder looks fine from here, so nothing else will start a pass.
      if (this.parentKnown(a.relPath)) this.transientFailed = true;
      return;
    }
    // An unregistered path while the delete queue is still trying to settle a
    // window is very likely the arrival half of a rename it is about to pair.
    // The WHOLE file waits, not just its registration: uploading it now would
    // put its bytes on the server under no doc_id at all, and the next pass —
    // which subtracts by sha — would never queue it again to fix that.
    if (this.deferForRename(a)) {
      this.setFileState(a.relPath, "queued");
      return;
    }
    // Still being written: its sha describes bytes that will not last.
    const quietLeft = a.modifiedMs ? a.modifiedMs + UPLOAD_QUIET_MS - Date.now() : 0;
    if (quietLeft > 0) {
      this.setFileState(a.relPath, "queued");
      this.retryAfterSettle(quietLeft + SETTLE_SLACK_MS);
      return;
    }
    this.setFileState(a.relPath, "syncing");
    const isNew = isUnderAttachments(a.relPath)
      ? a.baseSha === NO_BASE
      : !a.baseSha && !this.docIdFor(a.relPath);
    try {
      if (await st.bytes.run(a.size ?? 0, () => this.uploadOne(a))) {
        st.uploaded++;
        this.parentWaits.delete(pathKey(a.relPath));
        // A teammate renamed it meanwhile: the server keeps its row's path,
        // so one more pass finds the same bytes there and follows it.
        if (a.serverPath) this.rerun = true;
        // The bytes are THERE now — the one position an upload may say so.
        this.deps.confirmFileBytes?.(a.relPath);
        if (isUnderAttachments(a.relPath)) {
          const kept =
            this.keptAside.has(pathKey(a.relPath)) || this.deps.attachmentBase?.(a.relPath)?.origin === "kept";
          this.deps.setAttachmentBase?.(a.relPath, a.sha256, kept ? "kept" : "up");
        }
        this.setFileState(a.relPath, "synced");
      } else {
        // The only `false` is a permanent refusal (413 too large, 415 wrong
        // type), which `uploadOne` has already recorded in `permanentSkips`.
        this.setFileState(a.relPath, "error");
      }
    } catch (e) {
      if (e instanceof NoLongerWanted || e instanceof UploadGone || e instanceof CopyBeingChecked) {
        this.setFileState(a.relPath, "queued");
        return;
      }
      if (e instanceof HiddenFile) {
        if (this.fileStates.delete(a.relPath)) this.publishFileStates();
        return;
      }
      if (e instanceof ParentNotRegistered) {
        this.setFileState(a.relPath, "queued");
        const key = pathKey(a.relPath);
        const known = this.parentKnown(a.relPath);
        const before = this.parentWaits.get(key);
        const delay = before && before.known === known ? Math.min(before.delay * 2, PARENT_WAIT_MAX_MS) : PARENT_WAIT_MS;
        if (this.deps.isFolderKnown) this.parentWaits.set(key, { until: Date.now() + delay, delay, known });
        if (known) this.transientFailed = true;
        console.info(`[attachments] ${a.relPath} waits for its folder to reach the server`);
        return;
      }
      if (e instanceof NotIndexedYet) {
        const waits = (this.indexWaits.get(a.relPath) ?? 0) + 1;
        this.indexWaits.set(a.relPath, waits);
        if (waits > INDEX_WAIT_MAX_ROUNDS) {
          // Never indexed: it is only on this computer, and says so.
          this.fileStates.delete(a.relPath);
          this.localOnlyFiles.set(a.relPath, "unsynced");
          this.publishFileStates();
          return;
        }
        this.setFileState(a.relPath, "queued");
        st.waitingForIndex++;
        return;
      }
      if (e instanceof ViewOnlyFile) {
        st.replacements.push({ local: a, blob: e.current, keepCopy: true, reason: "view-only" });
        this.setFileState(a.relPath, "queued");
        console.info(`[attachments] ${a.relPath} is view-only here — putting the team's version back`);
        return;
      }
      if (e instanceof VersionOverStorage) {
        // Its newest bytes are only here: hollow, never the green of a file
        // the server has. Asked again on the slow retry, so room made by a
        // delete or an upgrade lets it go without another edit.
        if (!isUnderAttachments(a.relPath)) {
          this.fileStates.delete(a.relPath);
          this.localOnlyFiles.set(a.relPath, "unsynced");
          this.publishFileStates();
        }
        this.transientFailed = true;
        console.info(`[attachments] ${a.relPath} grew past the vault's storage — waiting`);
        return;
      }
      if (e instanceof StaleBase) {
        // A teammate's other file took the name while ours was on its way: two
        // files, so ours goes on under the next number.
        if (isNew && this.deps.setAsideFile) {
          this.setFileState(a.relPath, "queued");
          await this.setAside(a);
          this.rerun = true;
          if (!this.running) this.scheduleReconcile();
          return;
        }
        // A teammate's newer version landed first: theirs comes down — never a
        // retry that retires theirs.
        const docId = e.current.docId ?? null;
        if (docId || isUnderAttachments(a.relPath)) {
          st.replacements.push({
            local: a,
            blob: { ...e.current, docId, relPath: a.relPath },
            keepCopy: true,
            reason: "stale-base",
          });
        }
        this.setFileState(a.relPath, "queued");
        return;
      }
      if (isChangedDuringUpload(e)) {
        // The file moved between the hash and the PUT. Nothing was
        // completed, so no row or base exists for these bytes; Rust dropped
        // the cached sha, and the next pass rehashes and tries again.
        this.setFileState(a.relPath, "queued");
        console.warn(`[attachments] ${a.relPath} changed during upload — retrying later`);
        this.retryAfterSettle();
        return;
      }
      if (this.handleAttachmentSyncRequired(e)) return;
      if (e instanceof AbortPass && e.reason === "attachment_sync_requires_pro") return;
      const failed = errStatus(e);
      if (failed === 413 || failed === 415 || (failed === 400 && errCode(e) === "content_type_mismatch")) {
        // Too large / wrong type from the byte route itself (the legacy
        // POST, a PUT or `complete`), not the intent: the same answer for
        // these bytes on every pass, so the same permanent skip. An older
        // server refuses a JPEG named `.png` at the last step: read as a
        // passing failure, every such picture went up again on every pass.
        this.skipPermanently(a.sha256);
        this.setFileState(a.relPath, "error");
        if (failed === 415) this.noteUnsupportedType(a);
        console.warn(
          `[attachments] ${a.relPath} refused permanently (${failed} ${errCode(e) ?? "?"}) — skipping`,
        );
        return;
      }
      // A lapsed Team account is read-only, not a broken file: no error row.
      if (e instanceof AbortPass && e.reason === "account_read_only") {
        this.setFileState(a.relPath, "queued");
        st.aborted = e.reason;
        return;
      }
      if (e instanceof AbortPass) {
        // Nothing else in this pass can succeed either. Downloads are skipped
        // too: the vault is full, and the next pass will find the same state.
        // This file is not broken — it is waiting, like every one behind it.
        this.setFileState(a.relPath, "queued");
        if (!st.aborted) console.warn("[attachments] pass aborted:", e.reason);
        st.aborted = e.reason;
        return;
      }
      // Transient (offline, a 5xx). It stays `syncing`: the next pass runs it
      // again, and `error` is reserved for a refusal retrying cannot fix.
      // That next pass is asked for here, like a failed download's: before,
      // nothing asked, so files whose upload failed on the network stayed
      // off the server until some other file changed.
      if (!st.big && (failed === null || failed >= 500 || failed === 408 || failed === 429)) this.transientFailed = true;
      console.error("[attachments] upload failed", a.relPath, e);
    }
  }

  /** Bring one file a plan named down. */
  private async fetchFile(b: ServerBlob, st: TransferTally): Promise<void> {
    // Its bytes are moving now. The dot was already `queued` from the rebuild
    // above; this is the same queued → syncing → synced walk an upload makes.
    if (b.relPath) this.setFileState(b.relPath, "syncing");
    try {
      await st.bytes.run(b.size ?? 0, () => this.downloadOne(b));
      st.downloaded++;
      // Remember whose `files` row these bytes are. Not an optimisation: it is
      // what puts a teammate's binary into the map the `hello` announces, and
      // so what lets a later revocation of it be named and removed.
      if (b.relPath && b.docId && !isUnderAttachments(b.relPath)) {
        // This device had agreed with the server on this file before, so the
        // bytes were here and are back now: a delete made while the app was
        // closed (or one the live queue refused) was undone. Say so once
        // (#215) — deleting it again with the app open makes it stick.
        if (this.baseFor(b.docId) && !this.restoreNoticed.has(b.docId)) {
          this.restoreNoticed.add(b.docId);
          reconcileReport.record({
            kind: "restoredFromServer",
            docId: b.docId,
            path: b.relPath,
            detail: "removed on this device without reaching the team; restored from the server",
          });
        }
        this.fileIds.set(b.relPath, b.docId);
        this.deps.rememberFileId?.(b.relPath, b.docId);
        // These bytes came FROM the server, so it has them.
        this.deps.confirmFileBytes?.(b.relPath);
        this.setBase(b.docId, b.sha256);
      }
      // It came FROM the server, so the server has it — and its row appears
      // in the sidebar on the watcher echo, before the next pass would say so.
      if (b.relPath) this.setFileState(b.relPath, "synced");
      st.settled++;
      if (!st.big) this.deps.onDownloadSettled?.("ok");
    } catch (e) {
      if (e instanceof NoLongerWanted || e instanceof NoRoom) {
        if (b.relPath) this.setFileState(b.relPath, "queued");
        return;
      }
      this.handleAttachmentSyncRequired(e);
      if (st.big && /downloaded bytes hash to/i.test(String((e as Error)?.message ?? e)) && !this.damagedOnce.has(b.id)) {
        // Fetched in pieces over days, so the bad one may be a piece kept on
        // this disk. All of it is gone now: once more from the start, before
        // the server's copy is held to be the broken one.
        this.damagedOnce.add(b.id);
        console.warn(`[attachments] ${b.relPath} did not arrive whole; fetching it again`);
      } else if (isPermanentDownloadFailure(e)) {
        this.undownloadable.set(b.id, b.sha256);
        console.warn(
          `[attachments] ${b.relPath} cannot be downloaded as listed — not retrying until the server's copy changes`,
          e,
        );
      } else if (errStatus(e) === 404) {
        // Listed, but the server has no bytes for it. Asked again in an
        // hour: every five minutes, on every member's computer, changed
        // nothing, and each ask was a whole pass over every file.
        this.noBytesUntil.set(b.id, Date.now() + NO_BYTES_RETRY_MS);
        console.warn(`[attachments] the server has no bytes for ${b.relPath} — asking again in an hour`);
      } else {
        console.error("[attachments] download failed", b.relPath, e);
        if (!st.big) this.transientFailed = true;
      }
      // The dot stays `syncing` — like a failed upload, `error` is reserved
      // for a refusal retrying cannot fix, and the next pass tries again.
      st.settled++;
      if (!st.big) this.deps.onDownloadSettled?.("failed");
    }
  }

  /** Put the server's version over a local one a plan named. */
  private async replaceFile(r: BinaryReplace, st: TransferTally): Promise<void> {
    const relPath = r.local.relPath;
    this.setFileState(relPath, "syncing");
    try {
      await st.bytes.run(r.blob.size ?? 0, () => this.replaceOne(r, r.reason === "view-only" ? st.viewOnly : st.kept));
      st.downloaded++;
      // A picture in `attachments/` has no id; `downloadOne` recorded its base.
      if (r.blob.docId) {
        this.fileIds.set(relPath, r.blob.docId);
        this.deps.rememberFileId?.(relPath, r.blob.docId);
        this.deps.confirmFileBytes?.(relPath);
        this.setBase(r.blob.docId, r.blob.sha256);
      }
      this.setFileState(relPath, "synced");
      st.settled++;
      if (!st.big) this.deps.onDownloadSettled?.("ok");
    } catch (e) {
      if (e instanceof NoLongerWanted || e instanceof NoRoom) {
        this.setFileState(relPath, "queued");
        return;
      }
      this.handleAttachmentSyncRequired(e);
      console.error("[attachments] replace failed", relPath, e);
      if (!st.big) this.transientFailed = true;
      st.settled++;
      if (!st.big) this.deps.onDownloadSettled?.("failed");
    }
  }

  /** Say which local changes the team's versions replaced. */
  private tellReplaced({ viewOnly, kept }: TransferTally): void {
    if (viewOnly.length > 0 && this.current()) {
      this.deps.notify?.(
        viewOnly.length === 1
          ? `You can only view ${baseName(viewOnly[0])}, so your changes were replaced with your team's version.`
          : `You can only view ${viewOnly.length} files you changed, so your changes were replaced with your team's version.`,
        "neutral",
      );
    }
    if (kept.length > 0 && this.current()) {
      this.deps.notify?.(
        kept.length === 1
          ? `A newer version of ${baseName(kept[0])} was synced from your team and replaced your local changes.`
          : `Newer versions of ${kept.length} files were synced from your team and replaced your local changes.`,
        "neutral",
      );
    }
  }

  // ---- Big files: their own line -----------------------------------------
  //
  // Files of `large.fromBytes` and up never go through the pass itself: a
  // folder of videos would hold every small file back for days. The pass plans
  // them like any other file and hands them over; one upload and one download
  // run beside it, smallest first. Nothing about the line is saved: what is
  // still to do is what the next plan says, and how far a transfer got is in the
  // partial file, the saved receipts and the store.

  /** Big uploads and downloads the last plan named, by path key. */
  private bigUp = new Map<string, PlannedUpload>();
  private bigDown = new Map<string, BigDownload>();
  /** Big files here that nothing has read yet. */
  private unread: UnreadFile[] = [];
  private readonly bigBackoff = new Map<string, { until: number; delay: number; waiting: boolean }>();
  private readonly bigRunning = { up: false, down: false, read: false };
  /** The path each side of the line is moving right now. */
  private readonly bigNow: { up: string | null; down: string | null } = { up: null, down: null };
  private bigTimer: ReturnType<typeof setTimeout> | null = null;
  /** What was sent or fetched since the line was last empty. */
  private bigDone = { up: 0, down: 0 };
  /** Orders "listed" and "landed": which of the two came first. */
  private bigClock = 0;
  private bigLanded = new Map<string, { sha: string; at: number }>();
  private maxVideo: number | null = null;
  private lastReadPass = 0;
  private roomNotified = false;
  private readonly tooBigNotified = new Set<string>();
  /** relPath → how far its transfer is (0..1). */
  private readonly bigProgress = new Map<string, number>();
  private readonly forgivenVideos = new Set<string>();
  /** Transfers finished this session (way, path and version). */
  private readonly bigSettled = new Set<string>();

  private isBig(size: number | null | undefined, relPath: string | null | undefined): boolean {
    const large = this.deps.large;
    return !!large && this.rustTransport && !!relPath && !isUnderAttachments(relPath) && (size ?? 0) >= large.fromBytes;
  }

  /** A video over the server's limit: never read, never asked about. */
  private isOverVideoLimit(f: { relPath: string; size?: number | null }): boolean {
    return this.maxVideo !== null && (f.size ?? 0) > this.maxVideo && mimeForPath(f.relPath).startsWith("video/");
  }

  /** Why this big file is where it is, for the sidebar's hover. Null: nothing to add. */
  bigFileNote(relPath: string): string | null {
    if (!this.bigUnsent.has(relPath) && this.bigDown.size === 0) return null;
    const key = pathKey(relPath);
    const local = this.bigUp.get(key) ?? this.unread.find((u) => pathKey(u.relPath) === key);
    if (local && this.isOverVideoLimit(local)) return this.tooBigText(local);
    const share = this.bigProgress.get(relPath);
    const percent = share === undefined ? null : `${Math.floor(share * 100)}%`;
    if (this.bigNow.up === key) return percent ? `Uploading, ${percent}` : "Uploading";
    if (this.bigNow.down === key) return percent ? `Downloading, ${percent}` : "Downloading";
    if (local) return "Waiting to upload";
    if (this.bigDown.has(key)) return "Waiting to download";
    return null;
  }

  private tooBigText(f: { size?: number | null }): string {
    return `This video is ${readableSize(f.size ?? 0)}. Videos up to ${readableSize(this.maxVideo ?? 0)} sync. It stays on this computer.`;
  }

  /** Counts for the sync badge: finished and in all, each way. */
  bigFileCounts(): BigFileCounts {
    const waitingUp =
      [...this.bigUp.values()].filter((a) => !this.isOverVideoLimit(a) && !this.isPermanentlySkipped(a.sha256)).length +
      this.unread.filter((u) => !this.isOverVideoLimit(u)).length;
    return {
      up: { done: this.bigDone.up, total: this.bigDone.up + waitingUp },
      down: { done: this.bigDone.down, total: this.bigDone.down + this.bigDown.size },
      unsent: this.bigUnsent,
    };
  }

  private bigUnsent: ReadonlySet<string> = new Set();

  private publishBig(listMoved = true): void {
    if (listMoved) this.bigUnsent = new Set([...this.bigUp.values(), ...this.unread].map((f) => f.relPath));
    this.deps.onBigFiles?.(this.bigFileCounts());
  }

  /** Take over the big files of a plan. */
  private async planBig(
    up: PlannedUpload[],
    down: BigDownload[],
    unread: UnreadFile[],
    server: ServerBlob[],
    local: ReadonlyArray<{ sha256: string }>,
    listedAt: number,
  ): Promise<void> {
    const large = this.deps.large;
    if (!large) return;
    this.maxVideo = await large.maxVideoBytes().catch(() => this.maxVideo);
    // A video refused under a lower limit is asked about again.
    for (const a of up) {
      if (this.forgivenVideos.has(a.sha256) || this.maxVideo === null || this.isOverVideoLimit(a)) continue;
      if (!mimeForPath(a.relPath).startsWith("video/")) continue;
      this.forgivenVideos.add(a.sha256);
      this.forgiveSkip(a.sha256);
    }
    // Landed after these listings were made: they can't know, and a video would
    // be fetched a second time for nothing.
    const landed = (key: string, sha: string) => {
      const l = this.bigLanded.get(key);
      return l !== undefined && l.sha === sha && l.at > listedAt;
    };
    this.bigUp = new Map(
      up.map((a) => [pathKey(a.relPath), a] as const).filter(([k, a]) => !landed(`up:${k}`, a.sha256)),
    );
    this.bigDown = new Map(
      down
        .map((d) => [pathKey(d.blob.relPath as string), d] as const)
        .filter(([k, d]) => !landed(`down:${k}`, d.blob.sha256)),
    );
    for (const [k, l] of this.bigLanded) if (l.at < listedAt) this.bigLanded.delete(k);
    // Read first what other decisions wait for: a file the server already knows,
    // or one that may be a server file under a new name.
    const sizes = new Set(server.map((b) => b.size ?? -1));
    const first = (u: UnreadFile) => (this.docIdFor(u.relPath) ? 0 : sizes.has(u.size) ? 1 : 2);
    this.unread = [...unread].sort((a, b) => first(a) - first(b) || a.size - b.size);
    for (const f of [...up, ...unread]) {
      if (!this.isOverVideoLimit(f) || this.tooBigNotified.has(f.relPath)) continue;
      this.tooBigNotified.add(f.relPath);
      this.deps.notify?.(`${baseName(f.relPath)}: ${this.tooBigText(f)}`, "neutral");
    }
    this.publishBig();
    await this.tidyBig(up, unread, server, new Set(local.map((l) => l.sha256)));
    this.runBig();
  }

  /** An upload of ours the server finished while this app was closing: the file
   *  is that row, whatever it is called here by now. Unrecorded, a video renamed
   *  meanwhile read as a stranger's and came down a second time. */
  private async recordFinishedUploads(server: ServerBlob[]): Promise<void> {
    if (!this.deps.large) return;
    try {
      const byBlob = new Map(server.map((b) => [b.id, b] as const));
      for (const [key, value] of await this.deps.large.states()) {
        if (!key.startsWith("up:")) continue;
        const b = byBlob.get(parseSavedUpload(value)?.blobId ?? "");
        if (b?.docId && uploadStateKey(b.sha256) === key && !this.baseFor(b.docId)) this.setBase(b.docId, b.sha256);
      }
    } catch (e) {
      console.warn("[attachments] could not look up unfinished uploads", e);
    }
  }

  /** Forget what no file here or on the server needs any more: uploads of a
   *  version that was edited or deleted, downloads of one that is gone. */
  private async tidyBig(
    up: PlannedUpload[],
    unread: UnreadFile[],
    server: ServerBlob[],
    here: ReadonlySet<string>,
  ): Promise<void> {
    const large = this.deps.large!;
    try {
      const wanted = new Set(up.map((a) => uploadStateKey(a.sha256)));
      const unreadSizes = new Set(unread.map((u) => u.size));
      for (const [key, value] of await large.states()) {
        if (!key.startsWith("up:") || wanted.has(key) || this.uploadBySha.has(key.slice(3))) continue;
        const saved = parseSavedUpload(value);
        // It may be a file nobody has read yet: that is asked again once it is.
        if (saved && unreadSizes.has(saved.size)) continue;
        if (!this.current()) return;
        if (saved) {
          try {
            await large.cancelUpload(saved.blobId);
          } catch (e) {
            // Gone already, or finished: nothing to give up. Unreachable: later.
            const status = errStatus(e);
            if (status !== 404 && status !== 409 && status !== 403) continue;
          }
        }
        await large.setState(key, null);
      }
      const listed = new Set(server.map((b) => b.sha256.toLowerCase()));
      const owed = new Set([...this.bigDown.values()].map((d) => d.blob.sha256.toLowerCase()));
      for (const p of await large.partials()) {
        const over = !listed.has(p.sha256) || (here.has(p.sha256) && !owed.has(p.sha256));
        if (over && this.current()) await large.dropPartial(p.sha256);
      }
    } catch (e) {
      console.warn("[attachments] could not tidy up unfinished transfers", e);
    }
  }

  private runBig(): void {
    if (!this.current()) return;
    void this.bigLane("up");
    void this.bigLane("down");
    void this.readLane();
  }

  private waitsInLine(key: string): boolean {
    return Date.now() < (this.bigBackoff.get(key)?.until ?? 0);
  }

  /** Not now: other files go first, and this one is asked again. `waiting`: for
   *  room or for storage, which nothing here can hurry. */
  private putBack(key: string, opts: { first?: number; waiting?: boolean } = {}): void {
    const first = opts.first ?? TRANSIENT_RETRY_MS;
    const before = this.bigBackoff.get(key);
    const delay = opts.first !== undefined ? first : before ? Math.min(before.delay * 2, TRANSIENT_RETRY_MAX_MS) : first;
    this.bigBackoff.set(key, { until: Date.now() + delay, delay, waiting: opts.waiting ?? false });
  }

  private armBig(): void {
    if (this.bigTimer) this.clearTimeoutImpl(this.bigTimer);
    this.bigTimer = null;
    const keys = [
      ...[...this.bigUp.keys()].map((k) => `up:${k}`),
      ...[...this.bigDown.keys()].map((k) => `down:${k}`),
      ...this.unread.map((u) => `read:${pathKey(u.relPath)}`),
    ];
    for (const k of [...this.bigBackoff.keys()]) if (!keys.includes(k)) this.bigBackoff.delete(k);
    const due = Math.min(...[...this.bigBackoff.values()].map((b) => b.until));
    if (!Number.isFinite(due) || !this.current()) return;
    this.bigTimer = this.setTimeoutImpl(() => {
      this.bigTimer = null;
      this.runBig();
    }, Math.max(0, due - Date.now()) + 50);
  }

  private nextBig(kind: "up" | "down"): string | null {
    let best: { key: string; size: number } | null = null;
    const offer = (key: string, size: number) => {
      if (!this.waitsInLine(`${kind}:${key}`) && (!best || size < best.size)) best = { key, size };
    };
    if (kind === "up") {
      for (const [key, a] of this.bigUp) {
        if (!this.isOverVideoLimit(a) && !this.isPermanentlySkipped(a.sha256)) offer(key, a.size ?? 0);
      }
    } else {
      for (const [key, d] of this.bigDown) offer(key, d.blob.size ?? 0);
    }
    return (best as { key: string } | null)?.key ?? null;
  }

  private async bigLane(kind: "up" | "down"): Promise<void> {
    if (this.bigRunning[kind]) return;
    this.bigRunning[kind] = true;
    let moved = false;
    try {
      for (;;) {
        if (!this.current() || this.attachmentSyncBlocked) return;
        const key = this.nextBig(kind);
        if (key === null) break;
        this.bigNow[kind] = key;
        const st = newTally([], true);
        const sha = kind === "up" ? this.bigUp.get(key)?.sha256 : this.bigDown.get(key)?.blob.sha256;
        try {
          if (kind === "up") await this.sendBig(key, st);
          else await this.fetchBig(key, st);
        } catch (e) {
          console.error("[attachments] big file failed", key, e);
          this.putBack(`${kind}:${key}`);
        } finally {
          this.bigNow[kind] = null;
        }
        if (st.uploaded + st.downloaded > 0) {
          // The same file done a second time means a listing that never catches
          // up; asked again at once, it would go round for ever.
          const done = `${kind}:${key}:${sha}`;
          if (!this.bigSettled.has(done)) moved = true;
          this.bigSettled.add(done);
          if (sha) this.bigLanded.set(`${kind}:${key}`, { sha, at: ++this.bigClock });
          this.bigBackoff.delete(`${kind}:${key}`);
          if (kind === "up") this.bigUp.delete(key);
          else this.bigDown.delete(key);
          this.bigDone[kind]++;
        } else if ((kind === "up" ? this.bigUp.get(key)?.sha256 : this.bigDown.get(key)?.blob.sha256) !== sha) {
          // Edited, renamed or deleted on the way: the next plan says what now,
          // and gives up what was begun.
          moved = true;
        } else if (!this.waitsInLine(`${kind}:${key}`)) {
          this.putBack(`${kind}:${key}`);
        }
        this.publishBig();
      }
    } finally {
      this.bigRunning[kind] = false;
      if (this.current()) {
        this.armBig();
        // The two listings settle what the line left open (a rename meanwhile,
        // a teammate's newer version).
        if (moved) this.scheduleReconcile();
        if (this.bigUp.size === 0 && this.bigDown.size === 0 && this.unread.length === 0) {
          this.bigDone = { up: 0, down: 0 };
          this.publishBig();
        }
      }
    }
  }

  private async sendBig(key: string, st: TransferTally): Promise<void> {
    const a = this.bigUp.get(key);
    if (!a) return;
    await this.sendFile(a, st);
    // The server holds another version, or this copy is view-only here: the
    // team's version comes down through the same line.
    for (const r of st.replacements) this.bigDown.set(pathKey(r.local.relPath), { blob: r.blob, replace: r });
    if (st.replacements.length > 0) {
      this.bigUp.delete(key);
      void this.bigLane("down");
    }
    // Storage full, or the account is read-only: a smaller file may still fit,
    // so only this one waits.
    if (st.aborted) this.putBack(`up:${key}`, { first: BIG_WAIT_MS, waiting: true });
    // Not in the local index yet: the ids were read once for the pass, and the
    // next try must see the one it has by then.
    if (st.waitingForIndex > 0) this.localIds = null;
    this.bigProgress.delete(a.relPath);
  }

  private async fetchBig(key: string, st: TransferTally): Promise<void> {
    const d = this.bigDown.get(key);
    if (!d) return;
    const relPath = d.blob.relPath as string;
    if (this.deps.isDeletePending?.(relPath)) {
      this.skippedForPendingDelete = true;
      return;
    }
    if (d.replace) {
      await this.replaceFile(d.replace, st);
      this.tellReplaced(st);
    } else {
      await this.fetchFile(d.blob, st);
      // Listed without bytes, or not storable here: nothing to try again soon.
      if (this.undownloadable.has(d.blob.id) || this.noBytesUntil.has(d.blob.id)) this.bigDown.delete(key);
    }
    this.bigProgress.delete(relPath);
  }

  /** Read big files one at a time, ahead of sending them. */
  private async readLane(): Promise<void> {
    const large = this.deps.large;
    if (!large || this.bigRunning.read) return;
    this.bigRunning.read = true;
    let read = 0;
    try {
      for (;;) {
        if (!this.current()) return;
        const next = this.unread.find(
          (u) => !this.isOverVideoLimit(u) && !this.waitsInLine(`read:${pathKey(u.relPath)}`),
        );
        if (!next) break;
        const key = `read:${pathKey(next.relPath)}`;
        const quiet = next.modifiedMs ? next.modifiedMs + UPLOAD_QUIET_MS - Date.now() : 0;
        if (quiet > 0) {
          this.putBack(key, { first: quiet + SETTLE_SLACK_MS });
          continue;
        }
        try {
          await large.readSums(next.relPath, UPLOAD_PART_BYTES);
          this.unread = this.unread.filter((u) => u !== next);
          read++;
        } catch (e) {
          // Still being written, moved, or a disk that did not answer.
          console.info(`[attachments] ${next.relPath} could not be read yet`, e);
          this.putBack(key);
          continue;
        }
        // The plan needs the new sha; one pass per file would list the whole
        // vault for each.
        if (!this.bigRunning.up || Date.now() - this.lastReadPass > READ_PASS_GAP_MS) {
          this.lastReadPass = Date.now();
          read = 0;
          this.scheduleReconcile();
        }
      }
    } finally {
      this.bigRunning.read = false;
      if (this.current()) {
        if (read > 0) this.scheduleReconcile();
        this.armBig();
      }
    }
  }

  /** Send a big file in parts, going on from what is already there. */
  private async sendBigParts(
    a: PlannedUpload,
    intent: { blobId: string; upload: BlobUploadMultipart },
    saved: SavedUpload | null,
    sums: LargeFileSums,
    resumable: boolean,
  ): Promise<Array<{ partNumber: number; etag: string }>> {
    const large = this.deps.large!;
    const { upload, blobId } = intent;
    const key = uploadStateKey(a.sha256);
    const size = sums.size;
    const parts = sums.partBytes === upload.partBytes ? sums : await large.readSums(a.relPath, upload.partBytes);
    const pk = pathKey(a.relPath);
    const save = (etags: ReadonlyMap<number, string>) =>
      resumable
        ? large.setState(
            key,
            JSON.stringify({
              blobId,
              uploadId: upload.uploadId,
              partBytes: upload.partBytes,
              size,
              etags: Object.fromEntries(etags),
            } satisfies SavedUpload),
          )
        : Promise.resolve();
    const done = resumable ? partsAlreadyThere(saved, upload.uploadId, upload.uploaded) : new Map<number, string>();
    await save(done);
    try {
      return await sendParts({
        size,
        partBytes: upload.partBytes,
        done,
        links: upload.parts,
        put: (n, url, range) =>
          this.putOnce(a, {
            url,
            method: upload.method ?? "PUT",
            headers: upload.headers ?? {},
            range: { ...range, sha256: parts.partSha256[n - 1] },
            loadBytes: () => Promise.reject(new Error("a big file is never read into memory")),
            tolerate: BIG_PART_ANSWERS,
          }),
        moreLinks: (numbers) => {
          if (resumable) return large.partLinks(blobId, upload.uploadId, numbers);
          if (!this.deps.requestParts) throw new Error("no way to ask for part links");
          return this.deps.requestParts(upload.partsUrl, numbers);
        },
        save,
        wanted: () => this.current() && this.bigUp.get(pk)?.sha256 === a.sha256 && !this.deps.isOwnRemoval?.(a.relPath),
        final: (e) => {
          if (isChangedDuringUpload(e)) return true;
          const s = errStatus(e);
          return s === 401 || s === 402 || s === 409 || s === 404 || (s === 403 && errCode(e) !== null);
        },
        progress: (bytes) => this.noteBigProgress(a.relPath, bytes / size),
        sleep: (ms) => this.bigSleep(ms),
      });
    } catch (e) {
      // These parts can't be trusted, or the store let go of them: start afresh.
      if (resumable && (e instanceof UploadGone || isChangedDuringUpload(e) || errStatus(e) === 404)) {
        if (isChangedDuringUpload(e)) await large.cancelUpload(blobId).catch(() => undefined);
        await large.setState(key, null);
        if (errStatus(e) === 404) throw new UploadGone("the server no longer knows this upload");
      }
      throw e;
    }
  }

  private bigSleep(ms: number): Promise<void> {
    return this.deps.large?.sleep?.(ms) ?? new Promise((r) => this.setTimeoutImpl(r as () => void, ms));
  }

  private noteBigProgress(relPath: string, share: number): void {
    const before = this.bigProgress.get(relPath);
    this.bigProgress.set(relPath, Math.min(1, share));
    if (before === undefined || Math.floor(before * 100) !== Math.floor(share * 100)) this.publishBig(false);
  }

  /** Bring a big file down piece by piece, going on from the partial. */
  private async fetchInPieces(b: ServerBlob, onlyOver: string): Promise<void> {
    const large = this.deps.large!;
    const relPath = b.relPath as string;
    const size = b.size as number;
    const pk = pathKey(relPath);
    const sha = b.sha256.toLowerCase();
    const have = (await large.partials()).find((p) => p.sha256 === sha)?.bytes ?? 0;
    const free = await large.freeSpace().catch(() => null);
    if (free !== null && free - (size - have) < large.keepFreeBytes) {
      this.putBack(`down:${pk}`, { first: BIG_WAIT_MS, waiting: true });
      this.tellNoRoom(free);
      throw new NoRoom();
    }
    this.roomNotified = false;
    const link = async () => {
      try {
        const t = await this.deps.downloadUrl!(b.id);
        return { url: t.url, headers: t.direct ? {} : (this.deps.authHeaders?.() ?? {}) };
      } catch (e) {
        // Deleted, or access ended: what is here of it goes too.
        const status = errStatus(e);
        if (status === 403 || status === 404) await large.dropPartial(sha).catch(() => undefined);
        throw e;
      }
    };
    await fetchPieces({
      size,
      have,
      link,
      piece: (url, headers) => large.fetchPiece({ url, headers, sha256: sha, size, pieceBytes: large.pieceBytes }),
      wanted: () => {
        const now = this.bigDown.get(pk)?.blob;
        return this.current() && now?.id === b.id && now.sha256 === b.sha256;
      },
      progress: (bytes) => this.noteBigProgress(relPath, bytes / size),
      sleep: (ms) => this.bigSleep(ms),
    });
    // Asked once more before the file appears.
    await link();
    if (!this.current()) throw new NoLongerWanted("vault changed");
    this.deps.markMaterialized?.(relPath);
    await large.finishDownload({ relPath, sha256: sha, size, tree: !isUnderAttachments(relPath), onlyOver });
  }

  private tellNoRoom(free: number): void {
    if (this.roomNotified) return;
    this.roomNotified = true;
    let need = this.deps.large!.keepFreeBytes - free;
    for (const d of this.bigDown.values()) need += d.blob.size ?? 0;
    this.deps.notify?.(
      `Not enough space on this computer. ${readableSize(need)} more is needed for the remaining videos.`,
      "error",
    );
  }

  /** A file a teammate deleted leaves this disk outright: a delete keeps no
   *  local copy. */
  private async trashTombstoned(items: BinaryPlan["toTrash"]): Promise<void> {
    const remove = this.deps.removeLocal;
    let removed = 0;
    for (const { local, docId } of items) {
      if (!remove || !this.current()) {
        console.info(`[attachments] ${local.relPath} was deleted on the server — not uploading it back`);
        continue;
      }
      try {
        this.deps.suppressDelete?.(local.relPath);
        await remove(local.relPath);
        this.fileIds.delete(local.relPath);
        this.deps.forgetFileId?.(local.relPath);
        console.info(`[attachments] ${local.relPath} (file ${docId}) was deleted by a teammate — removed here`);
        this.deps.fileDeletedHere?.(local.relPath);
        removed++;
      } catch (e) {
        console.warn(`[attachments] couldn't remove deleted file ${local.relPath}; leaving it`, e);
      }
    }
    // A deleted folder still holding these files was kept pending by the pass
    // that ran before them; nothing else asks again, so it stayed on disk,
    // empty, until the next unrelated change.
    if (removed > 0 && this.current()) this.deps.deletedFilesRemoved?.();
  }

  /**
   * Re-point the server row of each file renamed while nobody was watching
   * (`BinaryPlan.toMove`, #215) — the same by-id re-registration a live rename
   * makes (`binaryDeletes.applyRename`). Fail-safe at every step: a refusal, a
   * throw or an answer naming a DIFFERENT row leaves everything as it was (the
   * old row stays, the new path stays unregistered — today's outcome), and no
   * byte on any disk is touched.
   */
  private async moveRenamedOffline(items: BinaryPlan["toMove"]): Promise<void> {
    const register = this.deps.registerFile;
    if (!register || items.length === 0) return;
    for (const m of items) {
      if (!this.current()) return;
      // A live window owns these paths; the delete queue pairs them itself.
      // Either way the move is only postponed, and nothing else would come
      // back for it (2026-11-28: a rename racing a teammate's folder move
      // waited ~90 s for an unrelated pass), so ask again once it settles.
      if (this.deps.isDeletePending?.(m.from) || this.deps.isDeletePending?.(m.to)) {
        this.retryAfterSettle();
        continue;
      }
      if (this.deps.isRenamePending?.()) {
        this.retryAfterSettle();
        return;
      }
      let id: string | null = null;
      try {
        id = await register({ relPath: m.to, id: m.docId });
      } catch (e) {
        console.warn(`[attachments] couldn't move the files row ${m.from} → ${m.to}; leaving it`, e);
        // Often a moment early, not wrong: a teammate's folder move is still
        // carrying this file (`m.to` names the folder it just left), and the
        // next pass sees it at its new place. Nothing else asks for that pass,
        // so ask, a few times per move (five-app test, 2026-11-28).
        const key = `${pathKey(m.from)}→${pathKey(m.to)}`;
        const tries = (this.moveRetries.get(key) ?? 0) + 1;
        this.moveRetries.set(key, tries);
        if (tries <= MOVE_RETRY_MAX) this.retryAfterSettle();
        continue;
      }
      if (!this.current()) return;
      if (id !== m.docId) {
        console.info(`[attachments] ${m.from} → ${m.to}: server answered another row — left as it was`);
        continue;
      }
      this.fileIds.delete(m.from);
      this.deps.forgetFileId?.(m.from);
      this.fileIds.set(m.to, m.docId);
      this.deps.rememberFileId?.(m.to, m.docId);
      this.setBase(m.docId, m.sha256);
      console.info(`[attachments] ${m.from} → ${m.to} (renamed while closed; keeping file ${m.docId})`);
    }
  }

  /**
   * Give a new file whose name a teammate's other file has the next free number
   * (`video (1).mp4`). True once it is renamed. Never falls back to replacing
   * it: a file that can't be renamed now (being written, held open) stays where
   * it is, the team's waits, and the next pass tries again.
   */
  private async setAside(a: LocalAttachment): Promise<boolean> {
    if (this.deps.isDeletePending?.(a.relPath)) {
      this.skippedForPendingDelete = true;
      return false;
    }
    if (this.deps.isOwnRemoval?.(a.relPath)) {
      this.retryHeldFiles();
      return false;
    }
    // Maybe the arriving half of a rename, or still being written.
    if (this.deferForRename(a)) return false;
    const quietLeft = a.modifiedMs ? a.modifiedMs + UPLOAD_QUIET_MS - Date.now() : 0;
    if (quietLeft > 0) {
      this.retryAfterSettle(quietLeft + SETTLE_SLACK_MS);
      return false;
    }
    const tried = new Set<string>();
    for (let i = 0; i < SET_ASIDE_TRIES; i++) {
      const to = numberedPath(
        a.relPath,
        (key) => this.localPathKeys.has(key) || this.blobIdByPath.has(key) || tried.has(key),
      );
      tried.add(pathKey(to));
      if (!isSafeBlobRelPath(to)) return false;
      // Claimed before the rename: two files sent side by side never pick one name.
      this.localPathKeys.add(pathKey(to));
      try {
        await this.deps.setAsideFile!(a.relPath, to);
      } catch (e) {
        this.localPathKeys.delete(pathKey(to));
        if (!this.current()) return false;
        // Something this listing does not show (another kind of file, a folder).
        if (/already exists/i.test(String((e as Error)?.message ?? e))) continue;
        console.warn(`[attachments] ${a.relPath} could not be renamed to ${to} yet`, e);
        this.retryTransient();
        return false;
      }
      if (isUnderAttachments(to)) this.keptAside.add(pathKey(to));
      this.localPathKeys.delete(pathKey(a.relPath));
      const left = pathKey(a.relPath);
      if (this.seenLocal) this.seenLocal = new Set([...this.seenLocal].filter((k) => k !== left));
      this.fileIds.delete(a.relPath);
      this.fileStates.delete(a.relPath);
      this.setFileState(to, "queued");
      reconcileReport.record({
        kind: "renamedConflict",
        path: a.relPath,
        newPath: to,
        detail: "a teammate's file has the same name; this one was renamed and both are kept",
      });
      console.info(`[attachments] ${a.relPath} → ${to} (a teammate's other file has that name; both are kept)`);
      return true;
    }
    return false;
  }

  private async replaceOne(r: BinaryReplace, kept: string[]): Promise<void> {
    const relPath = r.local.relPath;
    // Both sides changed (or no shared base): the server's version wins and
    // no local copy is kept (decided 2026-11-19: nothing goes to .context/trash).
    if (r.keepCopy) {
      console.info(`[attachments] ${relPath} (${r.reason}) — replaced by the server's version`);
    } else {
      console.info(`[attachments] ${relPath} changed on the server — downloading the newer version`);
    }
    if (!this.current()) throw new Error("vault changed");
    await this.downloadOne(r.blob, { over: r.local.sha256 });
    if (r.keepCopy) kept.push(relPath);
  }

  // ---- Upload ------------------------------------------------------------

  /**
   * Move one local-only attachment to the server. Returns whether it counts as
   * uploaded (a dedupe does — the server has the bytes, which is the point).
   *
   * Throws {@link AbortPass} when the failure is the vault's, not the file's.
   *
   * Serialized BY CONTENT. The loop used to be serial, so two vault paths
   * holding identical bytes uploaded once and the second found the sha already
   * known; at {@link BINARY_CONCURRENCY} both lanes reach the intent together
   * and both PUT the bytes. Claiming the sha first (the same shape as
   * `drainText`'s `textDone` claim) puts the second lane behind the first, where
   * the server answers its intent `deduped` and it moves no bytes at all — which
   * is exactly the workload this pass optimises (a vault of near-duplicate
   * binaries). Distinct content never waits: the key is the sha.
   */
  private async uploadOne(a: LocalAttachment): Promise<boolean> {
    // `while`, not `if`: several lanes can be parked on one sha, and each must
    // re-check — the first to wake claims it, the rest queue behind that claim.
    while (this.uploadBySha.has(a.sha256)) {
      await this.uploadBySha.get(a.sha256);
      if (!this.current()) return false;
      // The lane ahead may have learned these bytes are refused for good.
      if (this.isPermanentlySkipped(a.sha256)) return false;
    }
    // Re-checked here: the wait for a lane or the byte budget can outlast the
    // moment the app began removing this file.
    if (this.deps.isOwnRemoval?.(a.relPath)) return false;
    let release!: () => void;
    const claim = new Promise<void>((resolve) => (release = resolve));
    this.uploadBySha.set(a.sha256, claim);
    try {
      return await this.uploadOneClaimed(a);
    } finally {
      // Drop the claim BEFORE waking the waiters, so the first one out of the
      // loop sees a free sha and takes it.
      if (this.uploadBySha.get(a.sha256) === claim) this.uploadBySha.delete(a.sha256);
      release();
    }
  }

  /** {@link uploadOne}'s body, with this sha's claim already held. `healed`:
   *  this is the one retry after {@link forgetDeadFileId} dropped a dead id. */
  private async uploadOneClaimed(a: PlannedUpload, healed = false): Promise<boolean> {
    const mime = mimeForPath(a.relPath);
    // One-step (`files-with-bytes`): a NEW tree binary registers its `files`
    // row inside the intent, with the bytes. `register` is that local id, and
    // `docId` stays unknown until the server names the row (dedupe, adopt or
    // complete). Anything else keeps the old order below.
    const register = await this.oneStepRegister(a);
    // A tree binary is a `files` row FIRST: the id has to exist before the
    // bytes, because it is what the blob carries as `doc_id` and what the
    // permission resolver answers for. A failure here is not fatal — the bytes
    // still go, with the pre-Stage-A path heuristic deciding who may read them.
    let docId = register ? undefined : await this.ensureFileRow(a);
    if (docId === undefined && this.parentMissing.delete(a.relPath)) throw new ParentNotRegistered();
    if (this.unreadable.has(pathKey(a.relPath))) throw new HiddenFile();
    // A tree binary never goes up without a `files` row: the server cannot
    // place it and refuses it (`invalid_rel_path`). No row yet and no refusal
    // on record means the index or the server has not answered yet: wait.
    if (
      docId === undefined &&
      !register &&
      !isUnderAttachments(a.relPath) &&
      this.deps.registerFile &&
      !this.registerRefused.has(a.relPath)
    ) {
      throw new NotIndexedYet();
    }
    /** Record the row a one-step upload created or bound to — exactly what
     *  `ensureFileRow` records after `POST /api/files`. */
    const bindOneStep = (file: OneStepFileRow | undefined): void => {
      if (!register || !file?.id || file.status === "pending") return;
      docId = file.id;
      this.fileIds.set(a.relPath, file.id);
      this.deps.rememberFileId?.(a.relPath, file.id, { authored: true });
    };
    // The version this edit started from. The server refuses (409 `stale_base`)
    // when the file has moved on since, instead of retiring a teammate's edit.
    const embed = isUnderAttachments(a.relPath);
    const baseSha = docId ? (a.baseSha ?? this.baseFor(docId)) : embed ? (a.baseSha ?? null) : null;
    /** Asked again as the bytes are published: an attachment's version may have
     *  moved on while they were on their way. */
    const versionBase = embed && baseSha ? { baseSha } : {};
    const legacyUpload = async (): Promise<void> => {
      try {
        await this.deps.uploadServer(a.relPath, await loadBytes(), mime, docId, baseSha);
      } catch (e) {
        const current = staleBaseCurrent(e);
        if (current) throw new StaleBase(current);
        throw e;
      }
      this.setBase(docId, a.sha256);
    };
    // Read lazily and at most once: the deduped path must move NO bytes and
    // must not even open the file, which is what makes a second device's first
    // sync a few JSON round trips instead of re-uploading the whole store.
    let cached: Uint8Array | null = null;
    const loadBytes = async (): Promise<Uint8Array> => {
      if (!cached) cached = await this.deps.readLocal(a.relPath);
      return cached;
    };

    if (!this.deps.createIntent || this.intentSupported === false) {
      await legacyUpload();
      // The legacy route answers with the blob, but through a dep that reports
      // nothing — so the text for this path waits for the next listing to name
      // its blob, which is exactly what the pass already does.
      return true;
    }

    // A big file: read (or known) with a checksum per part, and picked up where
    // an earlier upload of it stopped.
    const large = this.isBig(a.size, a.relPath) ? this.deps.large! : null;
    const sums = large ? await large.readSums(a.relPath, UPLOAD_PART_BYTES) : null;
    if (sums && sums.sha256 !== a.sha256) throw new Error(`${CHANGED_DURING_UPLOAD}: ${a.relPath}`);
    const resumable = large ? await large.resumable().catch(() => false) : false;
    const saved =
      large && resumable
        ? parseSavedUpload((await large.states()).find(([k]) => k === uploadStateKey(a.sha256))?.[1])
        : null;

    let intent: BlobIntent;
    try {
      intent = await this.deps.createIntent({
        relPath: a.relPath,
        sha256: a.sha256,
        size: a.size ?? (await loadBytes()).byteLength,
        mime,
        filename: baseName(a.relPath),
        docId,
        ...(baseSha ? { baseSha } : {}),
        ...(register ? { register } : {}),
        ...(resumable ? { resumable: true } : {}),
        ...(saved ? { uploadId: saved.uploadId, blobId: saved.blobId } : {}),
      });
      this.intentSupported = true;
    } catch (e) {
      const status = errStatus(e);
      if (errCode(e) === "copy_being_checked") throw new CopyBeingChecked();
      if (register && status === 404) {
        // No intent route after all: the old flow registers first.
        this.intentSupported = false;
        return this.uploadOneClaimed(a, healed);
      }
      if (register && isOneStepRefusal(errCode(e))) {
        // The registration was refused and NOTHING was written. Those answers
        // (path_folder_mismatch, no write access, frozen root, …) are owned by
        // the old path's `ensureFileRow`, which uploads without a doc_id or
        // retries next pass — so this file takes it, once per session.
        if (errCode(e) === "not_readable") {
          this.unreadable.add(pathKey(a.relPath));
          throw new HiddenFile();
        }
        if (errCode(e) === "path_folder_mismatch") throw new ParentNotRegistered();
        this.oneStepDeclined.add(a.relPath);
        return this.uploadOneClaimed(a, healed);
      }
      if (status === 404) {
        // A server from before this flow. Remembered, so the NEXT file skips
        // the probe entirely rather than paying a 404 each time.
        this.intentSupported = false;
        await legacyUpload();
        return true;
      }
      const current = staleBaseCurrent(e);
      if (current) throw new StaleBase(current);
      if (status === 402) {
        if (errCode(e) === "attachment_sync_requires_pro") {
          this.handleAttachmentSyncRequired(e);
          throw new AbortPass("attachment_sync_requires_pro");
        }
        this.notifyStorageLimit();
        // An edit of a file the server holds: only this one waits.
        if (baseSha && baseSha !== NO_BASE && errCode(e) === "storage_limit_reached") throw new VersionOverStorage();
        throw new AbortPass(errCode(e) ?? "storage_limit_reached");
      }
      if (
        status === 400 &&
        errCode(e) === "invalid_rel_path" &&
        docId &&
        !healed &&
        !isUnderAttachments(a.relPath)
      ) {
        // The server resolved our `files` id to NO row, so it read this as an
        // `attachments/` drop — and a tree path is not one. The id is dead: the
        // row was deleted (by a delete propagated from a stat that failed, or on
        // another device) while this device kept the file and remembered the id.
        // Retrying it is a guaranteed 400 on every pass, forever, with the file
        // badged as syncing. Forget it and register the file afresh, once.
        this.forgetDeadFileId(a.relPath, docId);
        return this.uploadOneClaimed(a, true);
      }
      if (status === 403 && isUnderAttachments(a.relPath)) {
        // An image pasted into a note: the refusal is about this person's
        // access, which can change, never about these bytes. Ask again later.
        this.refuseEmbedForNow(a);
        return false;
      }
      if (status === 403 && a.baseSha && a.serverVersion && errCode(e) !== "not_readable") {
        // An edit of a file the server already holds (its base is the server's
        // version), refused for want of write access: view-only here.
        throw new ViewOnlyFile(a.serverVersion);
      }
      if (status === 413 || status === 415 || status === 400 || status === 403) {
        // Permanent for these bytes: the file is over the cap or of a type the
        // server refuses. Retrying it every pass is a guaranteed failure every
        // pass — mark it and move on.
        //
        // A 400 (a malformed intent, or a `files` id the heal above could not
        // revive) and a 403 (no write access here) are answers too. Read as
        // transient they were retried on every pass for the rest of the
        // session, the file badged `syncing` with a registered row and no bytes
        // behind it. As a skip they badge `error`, and Retry (`retryFiles`)
        // or the next launch asks once more — bounded, and visible.
        //
        // 413/415/400 are about THESE BYTES (or this request for them) and are
        // remembered beyond this instance, so the next session start does not
        // ask again; a 403 is about access, which an owner can change, so it
        // stays a session-only skip.
        if (
          status === 400 &&
          errCode(e) === "invalid_rel_path" &&
          !docId &&
          !isUnderAttachments(a.relPath) &&
          !this.registerRefused.has(a.relPath)
        ) {
          // No row to place it under: about this request, never these bytes
          // (other paths may hold the same bytes, every empty file does).
          throw new NotIndexedYet();
        }
        // No row because its registration was refused for access: the same
        // access answer, never a verdict on the bytes.
        const accessRow =
          status === 400 && errCode(e) === "invalid_rel_path" && !docId && this.registerAccessRefused.has(a.relPath);
        if (status === 403 || accessRow) {
          this.permanentSkips.add(a.sha256);
          this.accessSkips.add(a.sha256);
        } else if (status === 413 && mime.startsWith("video/") && !isUnderAttachments(a.relPath)) {
          // The limit for videos is a setting that grows: not remembered beyond
          // this session.
          this.permanentSkips.add(a.sha256);
        } else this.skipPermanently(a.sha256);
        if (status === 415) this.noteUnsupportedType(a);
        console.warn(
          `[attachments] ${a.relPath} refused permanently (${status} ${errCode(e) ?? "?"}) — skipping`,
        );
        return false;
      }
      throw e;
    }

    // One-step: the intent names the row when it already exists (`adopted`,
    // or `created` on a dedupe, where `complete` never runs).
    bindOneStep(intent.file);

    if ("deduped" in intent && intent.deduped) {
      // Zero bytes moved — but the server now names the blob these bytes are,
      // which is all the text pass needs.
      if (intent.blob?.id) this.noteBlob(a.sha256, intent.blob.id, a.relPath);
      if (saved) await large?.setState(uploadStateKey(a.sha256), null);
      // It also names the `files` row those bytes ALREADY belong to, and that
      // is the one moment this side can learn it: the blob listing is filtered
      // by what the caller may read (a file set to Private drops out of it
      // entirely), so a renamed file can reach here looking brand new while the
      // server has held it all along. Reconciled before anything else believes
      // our id.
      await this.reconcileDedupedRow(a, docId, intent.blob);
      this.setBase(intent.blob?.docId ?? docId, a.sha256);
      return true;
    }
    if ("copied" in intent) {
      this.noteBlob(a.sha256, intent.blobId, a.relPath);
      const done = await this.completeUpload(
        intent.completeUrl,
        () => versionBase,
        () => Promise.reject(new Error(`${a.relPath}: the copy did not arrive`)),
      );
      bindOneStep(done?.file);
      this.setBase(docId, a.sha256);
      return true;
    }
    if (!("upload" in intent)) throw new Error("intent answered with no upload target");
    const { upload, completeUrl } = intent;
    this.noteBlob(a.sha256, intent.blobId, a.relPath);

    if (upload.kind === "single") {
      const put = () =>
        this.putOnce(a, {
          url: upload.url,
          method: upload.method ?? "PUT",
          headers: upload.headers ?? {},
          loadBytes,
        });
      await put();
      const small = a.size != null && a.size <= SMALL_FILE_BYTES;
      bindOneStep((await this.completeUpload(completeUrl, () => versionBase, put, small))?.file);
      this.setBase(docId, a.sha256);
      return true;
    }

    if (large && sums) {
      const parts = upload.assembled
        ? Object.entries(saved?.etags ?? {}).map(([n, etag]) => ({ partNumber: Number(n), etag }))
        : await this.sendBigParts(a, { blobId: intent.blobId, upload }, saved, sums, resumable);
      // The file as it is now is still the file whose parts went up.
      if ((await large.readSums(a.relPath, UPLOAD_PART_BYTES)).sha256 !== a.sha256) {
        throw new Error(`${CHANGED_DURING_UPLOAD}: ${a.relPath}`);
      }
      const done = await this.completeUpload(
        completeUrl,
        () => ({ uploadId: upload.uploadId, parts }),
        // The store does not have it all: the next turn asks what is missing.
        () => Promise.reject(new Error(`${a.relPath}: the store is missing parts`)),
      );
      await large.setState(uploadStateKey(a.sha256), null);
      bindOneStep(done?.file);
      this.setBase(docId, a.sha256);
      return true;
    }

    // Multipart: part n is `[(n-1)*partBytes, n*partBytes)`, 1-based like S3.
    const size = a.size ?? (await loadBytes()).byteLength;
    const known = new Map(upload.parts.map((p) => [p.partNumber, p.url]));
    let parts: Array<{ partNumber: number; etag: string }> = [];
    const runParts = async () => {
      const count = Math.max(1, Math.ceil(size / upload.partBytes));
      const numbers = Array.from({ length: count }, (_, i) => i + 1);
      // Keyed by part number, never appended in finish order: with lanes racing,
      // part 3 can answer before part 1, and S3 rejects a complete whose parts
      // are not in ascending order. The map is assembled here, the ORDER below.
      const etags = new Map<number, string>();
      let failure: unknown = null;
      await runPool(
        numbers,
        async (n) => {
          const range = {
            start: (n - 1) * upload.partBytes,
            end: Math.min(n * upload.partBytes, size),
          };
          try {
            // A part URL we were never given — or one whose presign died while
            // the earlier parts were in flight — is re-minted rather than
            // failing the whole file. `partsUrl` carries its own token, and
            // `freshPartUrl` is per part, so lanes never contend for one URL.
            let url = known.get(n) ?? (await this.freshPartUrl(upload.partsUrl, n, known));
            let res = await this.putOnce(a, {
              url,
              method: upload.method ?? "PUT",
              headers: upload.headers ?? {},
              range,
              loadBytes,
              tolerate: EXPIRED_PRESIGN,
            });
            if (EXPIRED_PRESIGN.includes(res.status)) {
              url = await this.freshPartUrl(upload.partsUrl, n, known);
              res = await this.putOnce(a, {
                url,
                method: upload.method ?? "PUT",
                headers: upload.headers ?? {},
                range,
                loadBytes,
              });
            }
            const etag = res.etag;
            if (!etag) throw new Error(`part ${n} of ${a.relPath} came back without an ETag`);
            etags.set(n, etag);
          } catch (e) {
            // `runPool` swallows what a worker throws, and a silently missing
            // part would be COMPLETED as a truncated file. So the first failure
            // is kept, stops the remaining lanes, and is re-thrown below —
            // exactly what the serial loop's throw used to do.
            failure ??= e;
          }
        },
        {
          concurrency: MULTIPART_CONCURRENCY,
          shouldStop: () => failure != null || !this.current(),
        },
      );
      if (failure) throw failure;
      if (!this.current()) throw new Error("vault changed mid-upload");
      if (etags.size !== count) throw new Error(`${a.relPath}: only ${etags.size}/${count} parts`);
      return numbers.map((n) => ({ partNumber: n, etag: etags.get(n) as string }));
    };
    parts = await runParts();
    const done = await this.completeUpload(
      completeUrl,
      () => ({ uploadId: upload.uploadId, parts, ...versionBase }),
      async () => {
        parts = await runParts();
      },
    );
    bindOneStep(done?.file);
    this.setBase(docId, a.sha256);
    return true;
  }

  /**
   * One PUT, through Rust when it is there and the webview when it is not.
   *
   * No `Authorization` is ever added here: `headers` came from the intent and
   * is the complete set the presign signed (see the module header).
   */
  private async putOnce(
    a: LocalAttachment,
    t: {
      url: string;
      method: string;
      headers: Record<string, string>;
      range?: AttachmentRange;
      loadBytes: () => Promise<Uint8Array>;
      /** Statuses to hand back instead of throwing (an expired presign). */
      tolerate?: readonly number[];
    },
  ): Promise<PutResult> {
    let res: PutResult | null = null;
    if (this.deps.putFile && this.rustTransport) {
      try {
        res = await this.deps.putFile({
          relPath: a.relPath,
          url: t.url,
          method: t.method,
          headers: t.headers,
          range: t.range,
          // What the intent declared: Rust hashes and counts the streamed body
          // against it and fails with CHANGED_DURING_UPLOAD instead of putting
          // other bytes in the store under this sha (a part checks size only).
          expectedSha256: a.sha256,
          ...(a.size != null ? { expectedSize: a.size } : {}),
        });
      } catch (e) {
        if (!isMissingCommand(e) || !this.deps.putBytes) throw e;
        // Only "the command isn't there" earns the fallback, and only once.
        this.rustTransport = false;
        console.warn("[attachments] Rust transport unavailable — using the webview", e);
      }
    }
    if (!res) {
      if (!this.deps.putBytes) throw new Error("no attachment upload transport available");
      const bytes = await t.loadBytes();
      res = await this.deps.putBytes({
        url: t.url,
        method: t.method,
        headers: t.headers,
        bytes: t.range ? bytes.subarray(t.range.start, t.range.end) : bytes,
      });
    }
    const ok = res.status >= 200 && res.status < 300;
    if (!ok && !(t.tolerate ?? []).includes(res.status)) {
      throw Object.assign(new Error(`upload PUT failed: HTTP ${res.status}`), {
        status: res.status,
      });
    }
    return res;
  }

  /** Fresh presigned URL for one part, remembered for a retry of the same part. */
  private async freshPartUrl(
    partsUrl: string,
    partNumber: number,
    known: Map<number, string>,
  ): Promise<string> {
    if (!this.deps.requestParts) throw new Error(`no URL for part ${partNumber}`);
    const { parts } = await this.deps.requestParts(partsUrl, [partNumber]);
    for (const p of parts) known.set(p.partNumber, p.url);
    const url = known.get(partNumber);
    if (!url) throw new Error(`server returned no URL for part ${partNumber}`);
    return url;
  }

  /**
   * Finish the upload. `upload_incomplete` means the server cannot see every
   * byte yet — the PUT is what to retry, not the complete.
   */
  private async completeUpload(
    completeUrl: string,
    body: () => BlobCompleteBody,
    retryPut: () => Promise<unknown>,
    small = false,
  ): Promise<{ file?: OneStepFileRow } | void> {
    const complete = this.deps.completeUpload;
    if (!complete) throw new Error("no way to complete an upload");
    // Another version landed while these bytes were on their way.
    const finish = async () => {
      try {
        return await complete(completeUrl, body(), small);
      } catch (e) {
        const current = staleBaseCurrent(e);
        throw current ? new StaleBase(current) : e;
      }
    };
    try {
      return await finish();
    } catch (e) {
      if (errCode(e) !== "upload_incomplete") throw e;
      await retryPut();
      return await finish();
    }
  }

  /** How many files move at once on this server (see {@link BATCHED_TRANSFER_LANES}). */
  private async lanes(): Promise<number> {
    if (!this.rustTransport || !this.deps.putFile || !this.deps.fetchToFile) return BINARY_CONCURRENCY;
    return (await this.deps.transferLanes?.().catch(() => null)) ?? BINARY_CONCURRENCY;
  }

  /** Does this server take 0-byte files (`empty-files`)? Unknown ⇒ false. */
  private async emptyFilesEnabled(): Promise<boolean> {
    if (!this.deps.emptyFiles || !this.deps.createIntent) return false;
    if (this.intentSupported === false) return false;
    try {
      return await this.deps.emptyFiles();
    } catch {
      return false;
    }
  }

  /** Does this server register files with their bytes (`files-with-bytes`)?
   *  Unknown or failing ⇒ false: the old flow works against every server. */
  private async oneStepFilesEnabled(): Promise<boolean> {
    if (!this.deps.filesWithBytes || !this.deps.createIntent) return false;
    if (this.intentSupported === false) return false;
    try {
      return await this.deps.filesWithBytes();
    } catch {
      return false;
    }
  }

  /**
   * The `register` a NEW tree binary's intent carries, or null for the old
   * flow: an `attachments/` drop, a file whose `files` id is already known (an
   * ordinary upload for that row), a path the server refused before (the old
   * path owns that answer), a path the local index has no row for yet, or a
   * server without `files-with-bytes`.
   */
  private async oneStepRegister(a: LocalAttachment): Promise<BlobIntentRegister | null> {
    const relPath = a.relPath;
    if (isUnderAttachments(relPath)) return null;
    if (this.fileIds.get(relPath) ?? this.deps.knownFileId?.(relPath)) return null;
    if (this.registerRefused.has(relPath) || this.oneStepDeclined.has(relPath)) return null;
    if (!(await this.oneStepFilesEnabled())) return null;
    const localId = (await this.localFileId(relPath)) ?? null;
    if (!localId) return null;
    return { docId: localId, relPath };
  }

  /** One toast per sync instance — a full vault is one fact, not one per file. */
  private notifyStorageLimit(): void {
    if (this.storageLimitNotified) return;
    this.storageLimitNotified = true;
    this.deps.notify?.(
      "This vault is out of attachment storage. New or bigger files won't sync until you free space or upgrade.",
      "error",
    );
  }

  /**
   * Remember a plan refusal for this sync instance. Watcher bursts continue to
   * call `reconcile`, so memoizing it is what turns a stable 402 into one clear
   * local-only state instead of a retry loop and a stream of identical toasts.
   */
  private handleAttachmentSyncRequired(e: unknown, announce = true): boolean {
    if (errStatus(e) !== 402 || errCode(e) !== "attachment_sync_requires_pro") return false;
    if (!this.attachmentSyncBlocked) {
      this.attachmentSyncBlocked = true;
      this.fileStates.clear();
      this.publishFileStates(true);
      this.deps.onEntitlementBlocked?.(true);
      if (announce) {
        this.deps.notify?.(
          requiresTeam(e)
            ? "Standalone files sync on the Team plan. Embedded attachments still sync with notes."
            : "Upgrade to Pro to sync standalone files. Embedded attachments sync with notes on supported servers.",
          "neutral",
        );
      }
    }
    return true;
  }

  // ---- Download ----------------------------------------------------------

  /**
   * Bring one server-only attachment down.
   *
   * The URL is asked for rather than followed from a 302, because reqwest
   * forwards `Authorization` across a redirect and a presigned S3 URL rejects a
   * request that carries one. `direct` then decides the headers, and that is the
   * whole rule: presign ⇒ nothing, our own route ⇒ the bearer.
   */
  /** Download one blob, then tell any embed waiting on it (`attachmentArrivals`). */
  private async downloadOne(b: ServerBlob, opts: { over?: string } = {}): Promise<void> {
    await this.downloadOneInner(b, opts);
    if (b.relPath && b.sha256 && isUnderAttachments(b.relPath)) {
      this.deps.setAttachmentBase?.(b.relPath, b.sha256, "down");
    }
    announceAttachmentArrived(b.relPath as string);
  }

  private async downloadOneInner(b: ServerBlob, opts: { over?: string } = {}): Promise<void> {
    const relPath = b.relPath as string;
    // Last line of the "never overwrite an occupied path" invariant
    // ({@link diffAttachments}). The diff already subtracts every path this
    // pass's listing saw, so reaching here means the file appeared AFTER the
    // listing — a drop, or an in-place save racing the pass. Either way these
    // are not the bytes at that path, and a download is a conflict, never an
    // overwrite: it is refused, reported as a failed download, and the next
    // pass uploads the local file instead (uploads run first).
    // `over` is the three-way's replacement (`replaceOne`): the version of the
    // file it decided about. The writers check it again as the bytes land, so a
    // file saved during the download is kept and judged by the next pass.
    if (opts.over === undefined && this.localPathKeys.has(pathKey(relPath))) {
      throw new Error(`${relPath} is occupied on disk, so a download will not overwrite it`);
    }
    const tree = !isUnderAttachments(relPath);
    // A tree binary needs a host that can write outside `attachments/`. Without
    // one (a unit test, an older host) it is left alone rather than pushed
    // through the attachment guard, which would refuse it anyway.
    if (tree && !this.deps.writeTreeLocal && !this.deps.fetchToFile) {
      throw new Error(`no tree-binary write transport for ${relPath}`);
    }
    // Claim the watcher echo BEFORE the write, the way the registry does for a
    // materialized note: the file lands ~150ms before the event, and an echo
    // read as an external edit is how our own placeholder came to be treated as
    // somebody's change (#93).
    const big = this.isBig(b.size, relPath);
    if (!big) this.deps.markMaterialized?.(relPath);
    let target: BlobDownloadTarget | null = null;
    if (this.deps.downloadUrl && this.downloadUrlSupported !== false) {
      try {
        target = await this.deps.downloadUrl(b.id);
        this.downloadUrlSupported = true;
      } catch (e) {
        // "Blob not found" is about this one file, whose bytes are gone: taken
        // for an old server, it moved every later download to the older route.
        if (errStatus(e) !== 404 || isBlobNotFound(e)) throw e;
        // A server that predates the presigned download: legacy from here on.
        this.downloadUrlSupported = false;
      }
    }

    if (target?.direct && big && b.sha256) {
      await this.fetchInPieces(b, opts.over ?? "");
      return;
    }
    if (big) this.deps.markMaterialized?.(relPath);
    if (target) {
      const headers = target.direct ? {} : (this.deps.authHeaders?.() ?? {});
      if (this.deps.fetchToFile && this.rustTransport) {
        try {
          await this.deps.fetchToFile({
            url: target.url,
            relPath,
            headers,
            expectedSha256: b.sha256,
            tree,
            onlyOver: opts.over ?? "",
          });
          return;
        } catch (e) {
          if (!isMissingCommand(e)) throw e;
          this.rustTransport = false;
          console.warn("[attachments] Rust transport unavailable — using the webview", e);
        }
      }
      if (this.deps.fetchBytes) {
        await this.writeOne(relPath, await this.deps.fetchBytes(target.url, headers), tree, b.sha256);
        return;
      }
    }

    // Legacy: the server proxies the bytes on `/api/blobs/:id`.
    await this.writeOne(relPath, await this.deps.downloadServer(b.id), tree, b.sha256);
  }

  /** Write downloaded bytes through the guard that matches their home. */
  private async writeOne(relPath: string, bytes: Uint8Array, tree: boolean, expected?: string | null): Promise<void> {
    const got = expected && /^[0-9a-f]{64}$/i.test(expected) ? await sha256OfBytes(bytes) : null;
    if (got && got !== expected!.toLowerCase()) {
      throw new Error(`downloaded bytes hash to ${got}, expected ${expected}`);
    }
    if (!tree) {
      await this.deps.writeLocal(relPath, bytes);
      return;
    }
    const write = this.deps.writeTreeLocal;
    if (!write) throw new Error(`no tree-binary write transport for ${relPath}`);
    await write(relPath, bytes);
  }

  // ---- `files` rows ------------------------------------------------------

  /**
   * Should this file sit out the pass because a rename may be in flight?
   *
   * Only ever an UNREGISTERED tree binary: a path this device already has an id
   * for is not the arrival half of anything, and an `attachments/` drop has no
   * row to fork. See `binaryDeletes.hasUnsettled` for what the queue is waiting
   * for, and why the answer cannot name a path.
   */
  private deferForRename(a: LocalAttachment): boolean {
    if (isUnderAttachments(a.relPath)) return false;
    if (!this.deps.isRenamePending?.()) return false;
    if (this.fileIds.get(a.relPath) ?? this.deps.knownFileId?.(a.relPath)) return false;
    console.info(`[attachments] ${a.relPath} — a delete window is unsettled; leaving it queued`);
    // Nothing else comes back for it: a folder renamed while its files went up
    // left the ones not sent yet on this computer until some other change.
    this.retryAfterSettle();
    return true;
  }

  /**
   * Register every tree binary this pass is about to upload in ONE request per
   * {@link BATCH_MAX_FILES}, instead of one round trip per file inside
   * {@link AttachmentSync.ensureFileRow}.
   *
   * Deliberately a PRE-FILL and nothing more: it writes the ids it learns into
   * `fileIds` (and `.context/config.json` via `rememberFileId`), after which
   * `ensureFileRow` takes its `remembered` fast path and every decision that
   * follows — the dedupe/adoption repair, the authorship claim, the refusal
   * memo, the per-file upload — is the same code in the same order it has
   * always been. A file this skips (no local id yet, already remembered,
   * already refused, under `attachments/`, deferred by a pending rename) simply
   * reaches `ensureFileRow` exactly as before.
   *
   * Below the threshold it does not run at all, so a small vault's behaviour is
   * byte for byte what it was.
   *
   * Per-item outcomes mirror the single path's `catch` exactly:
   *  • `created`/`adopted` with an id ⇒ remember it (`authored`, because this is
   *    the upload side — it is the only authorship signal a binary has);
   *  • `path_folder_mismatch` ⇒ the server resolved a different parent than our
   *    path implies because its folder rows are mid-reconcile: per file, never
   *    fatal, retried next pass;
   *  • any other ANSWERED refusal ⇒ a decision, not a hiccup: remembered in
   *    `registerRefused` so we stop asking, and the bytes still upload without a
   *    doc_id;
   *  • no answer for an item ⇒ nothing is recorded, and `ensureFileRow` asks for
   *    that one file the old way.
   */
  private async preregisterFiles(toUpload: LocalAttachment[]): Promise<void> {
    type BatchRow = {
      relPath: string;
      id: string | null;
      status: "created" | "adopted" | "conflict" | "error";
      code: string | null;
      error: string | null;
    };
    if (!this.deps.registerFiles || !this.deps.registerFile) return;
    const candidates: Array<{
      relPath: string;
      id: string;
      sha256: string;
      size: number;
      mime: string | null;
    }> = [];
    for (const a of toUpload) {
      if (!this.current()) return;
      if (isUnderAttachments(a.relPath)) continue;
      if (this.isPermanentlySkipped(a.sha256)) continue;
      if (this.registerRefused.has(a.relPath)) continue;
      if (this.fileIds.get(a.relPath) ?? this.deps.knownFileId?.(a.relPath)) continue;
      // The arrival half of a rename the delete queue is still pairing must not
      // be registered as a new file — the same rail `uploadOne` rides.
      if (this.deferForRename(a)) continue;
      // No local `files` row yet (the extraction worker is seconds behind a
      // drop): the next pass registers it, exactly as the single path decides.
      const id = await this.localFileId(a.relPath);
      if (!id) continue;
      candidates.push({
        relPath: a.relPath,
        id,
        sha256: a.sha256,
        size: a.size ?? 0,
        mime: mimeForPath(a.relPath),
      });
    }
    if (!useBulkPath(candidates.length)) return;

    for (let i = 0; i < candidates.length; i += BATCH_MAX_FILES) {
      if (!this.current()) return;
      const chunk = candidates.slice(i, i + BATCH_MAX_FILES);
      let results: BatchRow[];
      try {
        results = await this.deps.registerFiles(chunk);
      } catch (e) {
        const status = errStatus(e);
        const code = errCode(e);
        // A plan limit stops the PRE-REGISTRATION and nothing else: the files
        // are not broken, the vault is full. The upload loop below then hits the
        // same limit and aborts the pass the way it always has.
        if (status === 402 || code === "vault_limit_reached") {
          console.warn(`[attachments] files/batch stopped — ${code ?? status}`);
          return;
        }
        // Same reading as one refused registration, applied to the request: an
        // ANSWER (4xx that is not the retryable 400) is a decision about these
        // files; anything else is a hiccup that must not cost them their doc_id.
        const permanent = status != null && status >= 400 && status < 500 && status !== 400;
        if (permanent) for (const c of chunk) this.registerRefused.add(c.relPath);
        console.warn(
          `[attachments] files/batch failed (${status ?? "?"} ${code ?? "?"})${
            permanent ? "; uploading without doc_ids" : "; retrying next pass"
          }`,
          e,
        );
        continue;
      }
      if (!this.current()) return;
      const byPath = new Map(results.map((r) => [r.relPath, r]));
      for (const c of chunk) {
        const res = byPath.get(c.relPath);
        if (!res) continue; // unanswered ⇒ the per-file path asks again
        if (res.id && (res.status === "created" || res.status === "adopted")) {
          this.fileIds.set(c.relPath, res.id);
          this.deps.rememberFileId?.(c.relPath, res.id, { authored: true });
          continue;
        }
        if (res.code === "path_folder_mismatch") continue; // retried next pass
        if (res.code === "not_readable") {
          this.unreadable.add(pathKey(c.relPath));
          continue;
        }
        this.registerRefused.add(c.relPath);
        console.warn(
          `[attachments] ${c.relPath} — no files row (${res.code ?? res.error ?? "refused"}); uploading without a doc_id`,
        );
      }
    }
  }

  /**
   * Drop a `files` id the server no longer has, everywhere this device keeps it:
   * the session cache {@link ensureFileRow} reads first, and the registry (which
   * persists it to `.context/config.json` together with the claim that the
   * server holds its bytes — a claim about a row that is gone).
   */
  private forgetDeadFileId(relPath: string, deadId: string): void {
    this.fileIds.delete(relPath);
    this.registerRefused.delete(relPath);
    // `localIds` is deliberately kept: the local index's id is what the retry
    // registers, and without it the file would upload with no id at all.
    this.deps.forgetFileId?.(relPath);
    console.warn(
      `[attachments] ${relPath} — files row ${deadId} no longer exists on the server; registering it again`,
    );
  }

  /**
   * The server `files` id for a tree binary, registering one if this device has
   * not already.
   *
   * `undefined` for anything under `attachments/` (those blobs stay
   * path-addressed and keep the old ACL heuristic), for a host with no registry
   * dep, for a path the local index has no `files` row for yet (the extraction
   * worker is seconds behind a drop — the next pass registers it), and for a
   * refusal. In every one of those cases the bytes still upload; only the
   * doc_id is missing.
   */
  private async ensureFileRow(a: LocalAttachment): Promise<string | undefined> {
    const relPath = a.relPath;
    if (isUnderAttachments(relPath)) return undefined;
    if (!this.deps.registerFile) return undefined;
    const remembered = this.fileIds.get(relPath) ?? this.deps.knownFileId?.(relPath) ?? null;
    if (remembered) {
      this.fileIds.set(relPath, remembered);
      return remembered;
    }
    if (this.registerRefused.has(relPath)) return undefined;
    // ADOPT BEFORE CREATING is the rule, and the ONLY oracle for it is the
    // dedupe hit a page further down (`reconcileDedupedRow`). The blob listing
    // cannot answer here: it is the same listing the diff subtracts, so a path
    // whose bytes it shows is never queued for upload and never reaches this
    // method — while the path that DOES reach it is one whose blob the listing
    // hid (ACL-filtered, another user's row). So the row is adopted after the
    // intent, which dedupes on vault+sha whatever the caller may read.
    const localId = (await this.localFileId(relPath)) ?? null;
    if (!localId) return undefined;
    try {
      const id = await this.deps.registerFile({ relPath, id: localId });
      if (!id) return undefined;
      this.fileIds.set(relPath, id);
      // `authored`: this is the UPLOAD path, so these bytes are this user's. It
      // is the only authorship signal a binary has. It no longer changes how a
      // removal happens — deletions and revocations are outright for everyone,
      // author included — and it is deliberately NOT a confirmation that the
      // server holds the bytes: we have only just minted the row, and the
      // upload below can still be refused for good. `confirmFileBytes` is that
      // claim, and it is made after the transfer, never here.
      this.deps.rememberFileId?.(relPath, id, { authored: true });
      return id;
    } catch (e) {
      const status = errStatus(e);
      const code = errCode(e);
      // Three outcomes, and which one this is decides whether we ever ask again:
      //  • 400 `path_folder_mismatch` — the server resolved a different parent
      //    than our path implies, because its folder rows are mid-reconcile.
      //    Per file, never fatal, retried next pass: the registry pull that
      //    fixes it is already queued;
      //  • any other ANSWER (403 no write access, the frozen root, a path
      //    another identity already holds) is a decision, not a hiccup —
      //    asking again every pass is a guaranteed refusal every pass;
      //  • no status, or a 5xx — we never reached a decision. Offline, a
      //    restarting server. Those must not cost the file its doc_id forever.
      if (code === "not_readable") {
        this.unreadable.add(pathKey(relPath));
        return undefined;
      }
      if (code === "path_folder_mismatch") this.parentMissing.add(relPath);
      // A 400 other than `path_folder_mismatch` is an answer too: read as
      // transient, the file would wait for a row that never comes.
      const permanent = status != null && status >= 400 && status < 500 && code !== "path_folder_mismatch";
      if (permanent) this.registerRefused.add(relPath);
      if (permanent && status === 403) this.registerAccessRefused.add(relPath);
      console.warn(
        `[attachments] ${relPath} — no files row (${status ?? "?"} ${code ?? "?"})${
          permanent ? "; uploading without a doc_id" : "; retrying next pass"
        }`,
        e,
      );
      return undefined;
    }
  }

  /**
   * Adopt the `files` row these exact bytes ALREADY are, instead of leaving a
   * second one behind.
   *
   * The rule is deliberately narrow: the deduped blob carries a `doc_id` that is
   * not ours, and the path that row remembers is neither ours nor present on
   * this disk. Gone from disk is what makes it a rename rather than a twin — two
   * different files holding identical bytes share one blob (the mirror's
   * long-standing sha identity), and moving the row onto the second one would
   * take the first file's ACL with it. Both on disk ⇒ leave both alone; that
   * pair keeps the known limitation it always had.
   *
   * By the time we get here `ensureFileRow` may already have created `ours` (or
   * `.context/config.json` may remember one from a previous session's fork), so
   * this is the repair as well as the guard: that row is dropped BEFORE the
   * move, because the server adopts by path first and would otherwise hand our
   * own fork straight back. Dropping it costs no bytes — `DELETE /api/files/:id`
   * removes only blobs carrying THAT id, and the bytes carry the other one.
   *
   * Only the intent flow reaches this. The legacy route reports nothing about a
   * dedupe, so a server that predates the intent route keeps the old behaviour.
   *
   * Never fatal. The bytes are on the server either way, and a repair that
   * failed is retried by the next pass.
   */
  private async reconcileDedupedRow(
    a: LocalAttachment,
    ours: string | undefined,
    blob: { docId?: string | null; relPath?: string | null } | undefined,
  ): Promise<void> {
    if (isUnderAttachments(a.relPath)) return;
    if (!this.deps.registerFile) return;
    const theirs = blob?.docId ?? null;
    if (!theirs || theirs === ours) return;
    if (!this.isStrandedRow(blob?.relPath ?? null, a.relPath)) return;
    if (ours) {
      if (!this.deps.deleteFile) return;
      try {
        await this.deps.deleteFile(ours);
      } catch (e) {
        console.warn(`[attachments] couldn't drop the duplicate files row for ${a.relPath}`, e);
        return;
      }
      this.fileIds.delete(a.relPath);
      this.deps.forgetFileId?.(a.relPath);
      console.info(
        `[attachments] ${a.relPath} was registered twice — dropped ${ours} for ${theirs}, which owns the bytes`,
      );
    }
    await this.adoptRow(a.relPath, theirs, blob?.relPath ?? null);
  }

  /** Is `rowPath` a path this file left behind — a row stranded by a rename
   *  rather than a second file that happens to hold the same bytes? */
  private isStrandedRow(rowPath: string | null | undefined, relPath: string): boolean {
    if (!rowPath || isUnderAttachments(rowPath)) return false;
    // No pass, no disk: never decide a rename against a listing we never made.
    if (this.localPathKeys.size === 0) return false;
    const rowKey = pathKey(rowPath);
    if (rowKey === pathKey(relPath)) return false;
    return !this.localPathKeys.has(rowKey);
  }

  /** Move an existing row onto our path and record it as ours. */
  private async adoptRow(
    relPath: string,
    docId: string,
    rowPath: string | null,
  ): Promise<string | undefined> {
    if (!this.deps.registerFile) return undefined;
    try {
      const id = (await this.deps.registerFile({ relPath, id: docId })) ?? docId;
      this.fileIds.set(relPath, id);
      // No `authored` claim: adoption says nothing about who put the bytes
      // there. The claim this device made when it first uploaded them is keyed
      // by doc_id and survives the rename on its own.
      this.deps.rememberFileId?.(relPath, id);
      // Adoption happens only on a dedupe hit — the server already holds these
      // bytes under this row, which is possession however they got there.
      this.deps.confirmFileBytes?.(relPath);
      if (rowPath) this.deps.forgetFileId?.(rowPath);
      console.info(
        `[attachments] ${rowPath ?? "?"} → ${relPath} (renamed on disk; adopted file ${id} by content)`,
      );
      return id;
    } catch (e) {
      // Same reading as a refused registration: an answer is a decision, no
      // answer is a hiccup. Either way the bytes still go — without a doc_id,
      // which is what they had a moment ago.
      console.warn(`[attachments] couldn't adopt ${docId} for ${relPath}`, e);
      return undefined;
    }
  }

  /**
   * The LOCAL index's `files.id` for a path.
   *
   * One listing per PASS, not per file: a vault where 300 binaries need
   * registering would otherwise cross the IPC bridge 300 times for a map that
   * does not change while the pass runs.
   */
  private async localFileId(relPath: string): Promise<string | undefined> {
    if (!this.deps.localFileIds) return undefined;
    if (!this.localIds) {
      try {
        this.localIds = await this.deps.localFileIds();
      } catch (e) {
        console.warn("[attachments] local file ids unavailable", e);
        this.localIds = new Map();
      }
    }
    return this.localIds.get(relPath);
  }

  // ---- Extracted text ----------------------------------------------------

  /** Remember which blob holds these bytes, and offer its text. */
  private noteBlob(sha256: string, blobId: string, relPath: string): void {
    if (sha256 && blobId) {
      this.blobIdBySha.set(sha256, blobId);
      this.blobIdByPath.set(pathKey(relPath), blobId);
    }
    // A file the index extracted BEFORE it was ever uploaded gets no second
    // `files-indexed` event, so the upload is the other trigger.
    this.scheduleText([relPath]);
  }

  /**
   * `files-indexed` arrived: these paths now have extracted text in the index,
   * and the server can have it as search fuel.
   *
   * Debounced and entirely off the byte mirror's path — a 200-file drop emits
   * a handful of coalesced batches from Rust, and none of them may delay an
   * upload.
   */
  handleFilesIndexed(paths: string[]): void {
    this.scheduleText(paths);
  }

  private scheduleText(paths: string[]): void {
    if (!this.deps.uploadText || !this.deps.fileText) return;
    if (this.textSupported === false) return;
    if (!this.current()) return;
    for (const p of paths) this.pendingText.add(p);
    if (this.pendingText.size === 0) return;
    if (this.textTimer) this.clearTimeoutImpl(this.textTimer);
    this.textTimer = this.setTimeoutImpl(() => {
      this.textTimer = null;
      void this.drainText().catch((e) => console.warn("[attachments] text pass failed", e));
    }, TEXT_DEBOUNCE_MS);
  }

  /**
   * The texts the server already holds among these files, by blob id. Every
   * member's computer extracts the same words from a file it receives, and each
   * used to send them again. Unanswered: empty, and all are sent as before.
   */
  private async textsHeld(paths: string[]): Promise<Map<string, number>> {
    const held = new Map<string, number>();
    const ask = this.deps.textsHeld;
    if (!ask) return held;
    const ids = [...new Set(paths.flatMap((p) => this.blobIdByPath.get(pathKey(p)) ?? []))];
    for (let i = 0; i < ids.length && this.current(); i += TEXTS_ASKED_AT_ONCE) {
      const some = await ask(ids.slice(i, i + TEXTS_ASKED_AT_ONCE)).catch(() => null);
      if (!some) break;
      for (const [id, chars] of some) held.set(id, chars);
    }
    return held;
  }

  /** Send the extracted text for every queued path whose blob we can name. */
  private async drainText(): Promise<void> {
    const paths = [...this.pendingText];
    this.pendingText = new Set();
    const upload = this.deps.uploadText;
    const read = this.deps.fileText;
    if (!upload || !read) return;
    // View-only here: the server would refuse each one (403). One lock read per
    // batch instead of a refused request per downloaded file.
    let sendable = paths;
    if (this.deps.readOnlyPaths && paths.length > 0) {
      try {
        const readOnly = await this.deps.readOnlyPaths();
        sendable = paths.filter((p) => !readOnly(p));
        if (sendable.length < paths.length) {
          console.info(`[attachments] ${paths.length - sendable.length} view-only file(s): no text sent`);
        }
      } catch (e) {
        // Unknown: send as before; a 403 still stops that blob for the session.
        if (!this.lockViewWarned) {
          this.lockViewWarned = true;
          console.warn("[attachments] no lock view for the text pass — sending text as before", e);
        }
      }
      if (!this.current()) return;
    }
    const held = this.deps.textsHeld ? await this.textsHeld(sendable) : new Map<string, number>();
    if (!this.current()) return;
    await runProbeFirst(
      sendable,
      async (relPath) => {
        let text: Awaited<ReturnType<typeof read>>;
        try {
          text = await read(relPath);
        } catch (e) {
          console.warn("[attachments] extracted text unavailable", relPath, e);
          return;
        }
        // `pending` is the worker still working; anything else with no words is
        // a file whose text is legitimately empty (a video, an unsupported type).
        if (!text || text.status !== "ok" || text.chars <= 0 || !text.sha256) return;
        const blobId = this.blobIdBySha.get(text.sha256);
        // Not uploaded yet — the byte mirror will name the blob, and its own
        // completion re-queues this path.
        if (!blobId) return;
        if (this.textDone.has(blobId)) return;
        if (this.refusals.has(textRefusalKey(blobId))) return;
        const content = capText(text.text);
        // The server has it, from whoever extracted it first. (Another length is
        // another extraction, an improved one perhaps: that is sent.)
        if (held.get(blobId) === content.length) {
          this.textDone.add(blobId);
          return;
        }
        // Claimed BEFORE the send, not after: text describes BYTES, and two
        // paths holding the same bytes are now in flight at the same time. The
        // claim is given back below for a failure worth retrying.
        this.textDone.add(blobId);
        try {
          await upload({
            blobId,
            docId: this.fileIds.get(relPath) ?? this.deps.knownFileId?.(relPath) ?? null,
            sha256: text.sha256,
            chars: content.length,
            content,
          });
        } catch (e) {
          const status = errStatus(e);
          if (status === 404) {
            // This blob only (gone since the listing, not ready yet, another
            // vault's): the server answers that with a JSON body. Skip it and
            // keep going; its next completion or listing brings it back. Only
            // a route that is absent (the framework's plain 404) ends the
            // session's text uploads. Before, one stale blob id switched off
            // file search text for every upload until the app restarted.
            const body = (e as { body?: unknown } | null)?.body;
            if (body && typeof body === "object") {
              this.textDone.delete(blobId);
              if (this.blobIdBySha.get(text.sha256) === blobId) this.blobIdBySha.delete(text.sha256);
              return;
            }
            this.textSupported = false;
            this.pendingText.clear();
            console.warn("[attachments] server takes no extracted text — stopping for this session");
            return;
          }
          if (status === 403) {
            // No write access to this blob (a view-only member, or a file in a
            // folder they may only read). Its uploader sends the text; asking
            // again on every index batch and every session start is a
            // guaranteed 403 each time. Kept claimed, and remembered until an
            // access change (`forgetTextRefusals`) or the refusal expires.
            this.refusals.add(textRefusalKey(blobId));
            this.textRefused.add(blobId);
            console.warn(`[attachments] ${relPath} text refused (403) — not retrying until access changes`);
            return;
          }
          if (status === 413 || status === 409) {
            // 413: our char cap still overflowed the server's byte cap (multibyte
            // text). 409: the blob's bytes moved under us, and the new bytes get
            // their own extraction. Both are permanent for THIS blob.
            console.warn(`[attachments] ${relPath} text refused (${status}) — not retrying`);
            return;
          }
          this.textDone.delete(blobId);
          console.warn("[attachments] text upload failed", relPath, e);
        }
      },
      {
        concurrency: BINARY_CONCURRENCY,
        shouldStop: () => !this.current() || this.textSupported === false,
      },
    );
  }

  /** A pass skipped a download or replacement because its path sat in an open
   *  delete window (`deps.isDeletePending`); {@link deleteWindowClosed} owes it
   *  another pass. */
  private skippedForPendingDelete = false;
  /** Paths the previous pass found on disk. One of them missing now left the
   *  disk just then, before the watcher said so: downloaded back, the delete
   *  was lost for everyone. */
  private seenLocal: ReadonlySet<string> | null = null;

  /** The delete queue closed a window: run the pass a skipped file is owed.
   *  A path that really was deleted is no longer listed locally and stays
   *  deleted; one that was a save or a move's arrival gets its bytes now. */
  deleteWindowClosed(): void {
    if (!this.skippedForPendingDelete || !this.current()) return;
    this.skippedForPendingDelete = false;
    this.scheduleReconcile();
  }

  /** Debounced reconcile — collapses a burst of watcher events into one pass. */
  scheduleReconcile(): void {
    if (this.timer) this.clearTimeoutImpl(this.timer);
    this.timer = this.setTimeoutImpl(() => {
      this.timer = null;
      if (!this.current()) return;
      void this.reconcile().catch((e) =>
        console.warn("[attachments] debounced reconcile failed", e),
      );
    }, this.debounceMs);
  }

  /**
   * Drop the pending debounced pass. MUST be called when the vault this sync
   * belongs to stops being current: dereferencing the instance is not enough —
   * a live `setTimeout` keeps it (and its captured vaultId) alive and would fire
   * a reconcile against the vault the user just left.
   */
  stop(): void {
    if (this.timer) {
      this.clearTimeoutImpl(this.timer);
      this.timer = null;
    }
    if (this.embedRefusalTimer) {
      this.clearTimeoutImpl(this.embedRefusalTimer);
      this.embedRefusalTimer = null;
    }
    if (this.settleTimer) {
      this.clearTimeoutImpl(this.settleTimer);
      this.settleTimer = null;
    }
    if (this.heldTimer) {
      this.clearTimeoutImpl(this.heldTimer);
      this.heldTimer = null;
    }
    if (this.transientTimer) {
      this.clearTimeoutImpl(this.transientTimer);
      this.transientTimer = null;
    }
    if (this.bigTimer) {
      this.clearTimeoutImpl(this.bigTimer);
      this.bigTimer = null;
    }
    this.bigUp.clear();
    this.bigDown.clear();
    this.unread = [];
    // The text pass holds the same captured vaultId and must die with it.
    if (this.textTimer) {
      this.clearTimeoutImpl(this.textTimer);
      this.textTimer = null;
    }
    this.pendingText.clear();
    // The dots belong to the vault this mirror was built for. A stopped mirror
    // has nothing to say about them — and the paths it was holding are about to
    // mean a different vault's files.
    if (this.fileStates.size > 0 || this.fileStatesTimer) {
      this.fileStates = new Map();
      this.publishFileStates(true);
    }
  }

  /** True while a debounced pass is still armed (teardown assertions/tests). */
  hasPendingReconcile(): boolean {
    return this.timer != null;
  }

  /** A pass runs, is armed, or a failed transfer will be tried again
   *  (`SyncManager.pendingWork`). */
  isBusy(): boolean {
    return (
      this.running ||
      this.rerun ||
      this.timer != null ||
      this.transientTimer != null ||
      // A file still being written waits out the quiet period, then is sent.
      this.settleTimer != null ||
      this.heldTimer != null ||
      this.textTimer != null ||
      // Big files move, are read, or are tried again soon. Not one that waits for
      // room on the disk or for storage: a single run would never end.
      this.bigRunning.up ||
      this.bigRunning.down ||
      this.bigRunning.read ||
      (this.bigTimer != null && [...this.bigBackoff.values()].some((b) => !b.waiting))
    );
  }
}
