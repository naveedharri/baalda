// Vault ↔ server registry reconciliation (spec 03 §5 "doc registry mapping").
//
// On vault-connect (signed in, with an active org) we make the server aware of
// this vault's folders and notes so that `doc_id`s are STABLE and SHARED across
// devices. We adopt existing server rows by path, and for anything missing we
// create it USING THE LOCAL INDEX doc_id (the server honours a supplied id) so a
// note keeps one identity across its .md file, the local CRDT store, and the
// server. The resulting {relPath → {vaultId, docId}} map is what the sync layer
// uses to name Hocuspocus documents.
//
// The mapping is persisted to the vault's own `.context/config.json` (via ipc),
// so it travels with the vault, not the app profile.
//
// Bulk behaviour (phase 2). Registering a large vault is a bounded, checkpointed,
// cancellable, honest operation:
//   • bounded — folders (level by level, parents first) and notes go through a
//     `runPool` at `REGISTRY_CONCURRENCY`, not a sequential await-in-a-loop;
//   • checkpointed — the doc-id map is flushed incrementally (`Checkpointer`), so
//     a kill -9 at note 200/500 keeps the first 200 and the next run resumes;
//   • cancellable — every lane re-checks the VaultScope before each item;
//   • honest — a per-item failure is retried with backoff and then RECORDED
//     (`failures()`), so a vault with failures can never report fully synced.

import { VersionedMap } from "../versionedMap";
import { UnmaterializablePaths, isWindowsHost, strippedServerIndex, windowsStrip } from "./windowsPaths";
import { NO_RULES, type SyncRuleSet } from "../syncRules/match";
import { formatFor, setEnabledOptIns, type OptInGroup } from "../formats";
import { hasHiddenSegment, NO_FOLDERS, setFolderSwitches } from "../syncRules/folders";

/** The slice of a blob listing entry {@link VaultRegistry.filterBlobListing} reads. */
interface ServerBlobLike {
  relPath: string | null;
  docId?: string | null;
}
import { markAccessTreeStale } from "../accessTreeStale";
import {
  ACCESS_CHECK_MAX,
  ApiClient,
  ApiError,
  isServerTooOld,
  noteCreatedBy,
  fileCreatedBy,
  noteDocId,
  noteLastEdited,
  noteRelPath,
  vaultOrgId,
  type NoteLastEdited,
  type RegisteredFile,
  type RegisteredFolder,
  type RegisteredNote,
} from "../api";
import * as ipc from "../ipc";
import type { TreeNode } from "../ipc";
import * as perf from "../perf";
// Every case-insensitive path key below goes through `pathKey` (NFC, then
// lowercase, #259): a Mac's decomposed `Café.md` and a Windows box's composed
// one are the same note. Compare-time only — paths are never rewritten.
import { pathKey } from "../pathIdentity";
import { planSpellings, type SpellingItem } from "./caseSpelling";
import { orderMoves, swapTempPath } from "./moveOrder";
import { findFolderRings } from "./folderSwap";
import { seedWelcomeContent } from "../vault/seed";
import { Checkpointer, checkpointBatchFor } from "./checkpoint";
import { sha256Hex } from "../bridge/adapter";
import { mergeSv, svFromBase64, svIsEmpty, svToBase64, unseenWork } from "./ackedSv";
import { reconcileReport, SELF_REVOKED_DETAIL } from "./reconcileReport";
import { vaultVisibility } from "./vaultVisibility";
import { isSelfAccessChange } from "./selfAccessChanges";

/** A frozen copy of `scope` that is never current, kept by `reset()` so the
 *  registry reads as stale (not unbound) until it rebinds (#304). */
function retiredScope(scope: VaultScope): VaultScope {
  return {
    generation: scope.generation,
    orgId: scope.orgId,
    vaultPath: scope.vaultPath,
    vaultEpoch: scope.vaultEpoch,
    signal: scope.signal,
    serverVaultId: scope.serverVaultId,
    isCurrent: () => false,
  };
}


import { numberedPath } from "./numberedPath";

/** The server's creation timestamp for a listed note, when it says. */
function noteCreatedAtOf(n: RegisteredNote): string | null {
  return n.createdAt ?? n.created_at ?? null;
}

import { isSafeNotePath, planInbound, samePath, type InboundPlan, type InboundTrash } from "./inbound";
import type { BootstrapResume } from "./bootstrap";
import type { FolderBatchItem, NoteBatchItem, NoteDeleteResult } from "./bulkTypes";
import {
  base64ToBytes,
  classifySeedResult,
  packSeedChunks,
  SEED_BATCH_MAX_ITEMS,
  SEED_SINGLE_MAX_BYTES,
} from "./seedRegister";
import { FOLDER_CYCLE, FOLDER_SWAP, NOTES_WITH_STATE } from "../serverFeatures";
import { EMPTY_SHA256 } from "./emptyRename";
import { bytesToBase64 } from "./vaultProtocol";
import {
  BATCH_MAX_FOLDERS,
  BATCH_MAX_NOTES,
  IPC_CONCURRENCY,
  REGISTRY_CONCURRENCY,
  runPool,
  useBulkPath,
  withRetry,
} from "./pool";
import { nullProgressSink, type SyncProgressSink } from "./progress";
import { isSymlinkRefusal, SYMLINK_REFUSAL_REASON } from "./linkRefusals";
import { toast } from "../toast";
import { renameRefusedMessage } from "../renameGate";
import { isHeldCreateCode } from "./createRefusals";
import { isSafeTreeBinaryRelPath, type AttachmentOrigin } from "./attachments";
import { UPLOAD_PART_BYTES } from "./largeFiles";
import { NOT_CREATOR_DETAIL, NOT_CREATOR_MESSAGE, isNotCreatorCode, notCreatorCodeOf } from "./deletePolicy";
import { vaultScopes, type VaultScope, type VaultScopeSource } from "./vaultScope";
import { isTransientEnableFailure } from "./enableRetry";

/** Waits before re-asking an access check the server did not answer (2, 5, 10 s). */
let accessCheckRetryDelaysMs: number[] = [2_000, 5_000, 10_000];
export function setAccessCheckRetryDelaysForTests(ms: number[] | null): void {
  accessCheckRetryDelaysMs = ms ?? [2_000, 5_000, 10_000];
}

export interface DocMapping {
  vaultId: string;
  docId: string;
}

/**
 * What {@link VaultRegistry.deletePaths} did with ONE path.
 *
 * Reported rather than thrown, because a batch has N answers: the single-item
 * `deletePath` says "done" by returning and "refused" by throwing, and this is
 * the same two verdicts per path — plus `denied`, which the single path spells
 * as a 403 thrown out of `deleteNote`.
 */
export interface NoteDeleteOutcome {
  path: string;
  /** `deleted` ⇒ the mapping is gone locally too; the other two keep it. */
  status: "deleted" | "denied" | "failed";
  reason: string | null;
  code: string | null;
}

interface VaultSyncConfig {
  /**
   * Items the vault's sync rules hide (#401), kept apart from `docs`/`files`
   * so no sync step can act on them: neither deleted, revoked, materialized
   * nor pushed. `docs` is note doc_id → the path it sits at on THIS disk;
   * `files` is `files` id → path. `frozenFiles` are binaries a teammate
   * moved into a hidden folder: this device keeps its copy where it was,
   * tagged Local, and stops syncing it. Omitted when empty.
   */
  parked?: {
    docs?: Record<string, string>;
    files?: Record<string, string>;
    frozenFiles?: Record<string, string>;
  };
  /**
   * The vault (Better Auth org) this folder was last reconciled under. The
   * org→folder binding itself lives in webview localStorage (`context.orgVaults`),
   * which can be lost (reinstall, cleared storage, another device); this field is
   * what lets `store.setActiveOrganization` REDISCOVER the folder instead of
   * auto-creating a duplicate under the vaults root.
   */
  organizationId?: string;
  /** The server this folder syncs with (`lib/vault/folderServer.ts`). */
  serverUrl?: string;
  serverVaultId?: string;
  /** relPath → server docId (notes). */
  docs?: Record<string, string>;
  /** folder relPath → server folder id. */
  folders?: Record<string, string>;
  /**
   * TREE BINARY relPath → server `files` row id (PR3 Stage A).
   *
   * A separate key from `docs`, and it must stay separate: `docs` is the CRDT
   * note map that every sync path keys off, and a binary must never appear in
   * it (nothing about a `.docx` may reach `NoteBridge`, `ContentUploader` or
   * `registerNote`). All this remembers is "the server already has a `files`
   * row for this path under this id", so a reconnect skips the re-registration
   * round trip per binary.
   *
   * Like `docs` it is an optimization, never proof: re-registering is an
   * idempotent create with a client-supplied id, so a wiped `.context/` costs
   * one POST per binary and nothing else.
   */
  files?: Record<string, string>;
  /**
   * The subset of {@link files} whose BYTES this device has confirmed the
   * server holds: an upload that completed, a download, an intent that deduped
   * onto an existing row, or a listing whose sha matched the local file.
   *
   * Unlike {@link pushed} this IS a correctness gate, and it exists because
   * `files` is not one. A row is minted BEFORE its bytes move
   * (`attachments.ts ensureFileRow` / `preregisterFiles`), and the bytes can
   * then never follow — a Free vault's standalone file, one over the blob size
   * ceiling, one behind a full storage quota. Treating the row as proof of
   * possession is what would let a revocation take the only copy of that file
   * off the disk of the person who made it.
   *
   * Ids, not paths, so a rename carries the confirmation. ABSENT means
   * unconfirmed, which is how every config written before this key loads — the
   * safe direction, and one the next successful pass repairs by listing match
   * rather than by re-uploading anything.
   */
  filesConfirmed?: string[];
  /**
   * `files` id → the sha256 this device last agreed with the server on for that
   * file (uploaded, downloaded, or listed equal). The BASE of the blob mirror's
   * three-way decision (`attachments.ts planBinarySync`): local == base while the
   * server differs is a teammate's edit to download, local != base is a local
   * edit to upload with `baseSha`. Keyed by id so a rename carries it. Absent
   * means "no base", and a doc with no base never overwrites the server.
   */
  fileBases?: Record<string, string>;
  /** This device's files were matched with the server's once, so one it knows
   *  no id for is new here (see `registry.filesAdopted`). */
  filesAdopted?: boolean;
  /**
   * `attachments/` drops (hash-named, no `files` id) → the sha this device
   * and the server last agreed on, and how it got here: `down` = downloaded
   * from (or matched by) the server's listing, `up` = this device uploaded it.
   * The identity a revoked embed's removal needs (#408): only a `down` file
   * still hashing to its sha is removed; an `up` one is never touched. `kept`
   * = this device's own picture that was given another name (`setAsideFile`):
   * no note shows it, so a listing may never name it, and it still stays.
   */
  attachmentBases?: Record<string, { sha: string; origin: AttachmentOrigin }>;
  /**
   * Note/folder id → its own name as both sides last spelled it (capitals and
   * all). What a capitals-only rename is judged against (`caseSpelling.ts`).
   */
  spellings?: Record<string, string>;
  /**
   * Folders awaiting removal (revoked, or a deleted folder whose disk removal
   * failed), path → last server id (`VaultRegistry.revokedFolders`). The empty-only
   * removal is retried after a relaunch. Absent means none pending.
   */
  revokedFolders?: Record<string, string>;
  /**
   * docIds whose CONTENT this device has confirmed on the server (the bulk
   * upload's resume point — see `ContentUploader`).
   *
   * A "the server holds a copy" flag: the bulk upload's resume point and the
   * OUTBOUND delete-safety gate (a disk delete of a doc the server never held
   * is not propagated, because the only copy may be local). It is NEVER the
   * gate for accepting INBOUND destruction — a teammate's delete or a
   * revocation asks `hasUnseenWork` (the acknowledged state vector, `ackedSv`)
   * instead, since "confirmed once" says nothing about edits made since. The
   * vault channel's `ready.empty` stays the authority on what the server
   * actually holds. Correctness never depends on this list, because the upload
   * path is idempotent by construction (pull-before-seed; it only ever transmits
   * CRDT state that already exists locally, never re-inserts text). A missing
   * entry costs a round trip; a WRONG one (a crashed run, a wiped `.context/`,
   * a restored backup) would strand a note forever if anything treated it as
   * proof — which is why the server re-states the truth on every connect.
   */
  pushed?: string[];
  /**
   * docId → base64 Yjs state vector the SERVER is known to cover for that doc
   * (offline reconciliation, Phase 0; see `ackedSv.ts`). Recorded on Hocuspocus
   * `synced`, a batch-push ack, and a backfill/bootstrap apply. This, not
   * `pushed`, is the gate for accepting inbound destruction: a doc whose local
   * state vector it does not cover holds unseen work. Absent ⇒ never acked.
   */
  ackedSv?: Record<string, string>;
  /**
   * docIds whose current file is a registry-created 0-byte placeholder that
   * has not yet been hydrated. Persisted so a restart between materialization
   * and the canonical pull cannot turn the placeholder into a fake local edit.
   */
  unhydratedPlaceholders?: string[];
  /**
   * docId → relPath as of the last AGREED reconciliation, for THIS collection.
   *
   * The one piece of memory that makes inbound reconciliation possible: without a
   * prior agreement, "the server moved this note" and "we have never seen this
   * note" are indistinguishable, and so are "the server deleted it" and "it's new
   * here". `docs` can't serve — it's keyed by path (so a rename produces two
   * entries with no way to tell which is stale) and it's rewritten from scratch
   * every pass.
   *
   * Accumulates rather than mirroring `docs`: a doc whose access was revoked stays
   * here on purpose, so we keep recognising it as "was ours, now unreadable" and
   * keep leaving it alone. Dropping it would make the next pass see a brand-new
   * local note and re-register it — the ghost, back every other pull.
   */
  baseline?: Record<string, string>;
  /**
   * docIds a NAMED user is recorded as having authored, learned from the
   * listing's `created_by` and accumulated like {@link baseline}.
   *
   * Persisted by older clients for the former author-recovery policy. Current
   * deletion and revocation behavior is final regardless of authorship; the
   * field remains readable so existing config files stay compatible.
   *
   * The `userId` is not decoration. This file travels with the vault (it is
   * read on any device that opens the folder) and a device can be signed into a
   * different account tomorrow. Honouring a list that belonged to someone else
   * would attribute THEIR notes to THIS user. A list whose
   * `userId` does not match the session is dropped, not inherited. (An older
   * config's bare `string[]` is unattributable and is dropped for the same
   * reason; the next pass relearns it.)
   */
  authored?: { userId: string; docIds: string[] };
  /**
   * Where the bulk BOOTSTRAP download got to, so a killed run resumes instead of
   * re-paging the vault (`sync/bootstrap.ts`).
   *
   * Written through this same checkpointer — i.e. through the already-atomic
   * `set_vault_config` — and always AFTER the page it describes has been
   * applied, so the worst a crash can do is re-send one page, which the Rust
   * eligibility table makes a no-op. Guarded by `serverVaultId` like every other
   * key here: a cursor into another collection's session names nothing.
   */
  bootstrap?: BootstrapResume;
}

/**
 * A tree that came from `ipc.listTree` — the FULL recursive walk.
 *
 * The brand is unforgeable outside this module, so no caller can hand the LAZY
 * sidebar tree (`store.refreshTree` → `ipc.listChildren`, where unexpanded
 * folders carry placeholder children) to anything that mutates the disk. That
 * exact confusion is what once materialized empty files over 428 real notes, and
 * inbound reconciliation raises the stakes: a short tree would read as "the
 * server deleted everything I can't see".
 */
type FullTree = TreeNode & { readonly __fullTree: unique symbol };

/**
 * Rust stamps `childrenLoaded: true` on every directory in `list_tree` and
 * `false`/absent only on `list_children` placeholders, so this is a real check
 * rather than a formality.
 */
function assertFullTree(node: TreeNode): void {
  if (node.isDir && node.childrenLoaded !== true) {
    throw new Error(`[registry] partial tree at "${node.path}" — refusing to reconcile`);
  }
  for (const child of node.children ?? []) assertFullTree(child);
}

/**
 * How the registry asks the layers above it to let go of a doc before its path
 * moves or disappears.
 *
 * Injected rather than imported so this module stays free of the editor and the
 * background doc store (and unit-testable without either).
 */
/** Adopt a persisted `ackedSv` map, merging any acks recorded in memory since. */
function adoptAcked(
  rec: Record<string, string> | undefined,
  live: Map<string, string> | null,
): Map<string, string> {
  const out = new Map<string, string>();
  if (rec && typeof rec === "object" && !Array.isArray(rec)) {
    for (const [id, b64] of Object.entries(rec)) {
      if (id && typeof b64 === "string" && b64) out.set(id, b64);
    }
  }
  for (const [id, b64] of live ?? []) {
    const prev = out.get(id);
    const b = svFromBase64(b64);
    if (b) out.set(id, svToBase64(mergeSv(prev ? svFromBase64(prev) : null, b)));
  }
  return out;
}

export interface InboundHost {
  /**
   * A pass released the baseline claim on a path a deleted note used to hold,
   * because a file WITH content sits there now. This pass suppressed it; only
   * the next one registers it as the new note it is. Ask for that pass: with
   * no later disk change nothing would, and the file stayed unsynced while the
   * app said Synced (a folder deleted, then re-created at the same paths).
   */
  claimsReleased?(): void;
  /**
   * A local file was held back from registering because this device deleted
   * its path (or a folder above it) moments ago (`isOwnDelete`). Pull again
   * once that mark has aged out, `delayMs` from now, so a file re-created
   * there registers without waiting for some unrelated change.
   */
  pullAfter?(delayMs: number): void;
  /** Pull now: a note waits for a folder only a pass can make. Unlike
   *  {@link pullAfter} a later booking never takes its place. */
  pullSoon?(): void;
  /**
   * The server just created these folders for this device. The host checks
   * them against disk: one already deleted again is a disk delete whose
   * watcher event came while it was unmapped.
   */
  foldersRegistered?(paths: readonly string[]): void;
  /**
   * This device's local Yjs state vector for `docId` (resident bridge first,
   * else the SQLite CRDT store), or null when it holds no CRDT for it. Used by
   * {@link VaultRegistry.hasUnseenWork}. Optional: no host ⇒ file fallback only.
   */
  localStateVector?(docId: string): Promise<Uint8Array | null>;
  /**
   * `docId` was deleted on the server while this device held unseen work.
   * Push its local CRDT to the server's soft-deleted copy if the server will
   * take it (the server trash, D6). Best-effort and never awaited by the
   * removal loop: a refusal is fine, the `.context/trash` copy already exists.
   */
  recoverDeletedDoc?(docId: string, path: string): Promise<void>;
  /** The markdown this device's local CRDT holds for `docId`, or null. */
  localText?(docId: string): Promise<string | null>;
  /** The markdown the server holds for these notes; one it did not answer for
   *  is missing. Writes nothing here. */
  serverTexts?(docIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /** Notes that were not readable on the previous pass are readable now (a
   *  grant). Once per pass, never on the first pass after a vault opens. */
  accessGranted?(info: { count: number; paths: string[] }): void;
  /**
   * Resolve only once NOTHING can still write to `docId`'s current path — the
   * editor's bridge, the background hot bridge, and any in-flight cold apply.
   *
   * Without this, a bridge that still holds the OLD path egests after the move and
   * RECREATES the file. Worse than a stray copy: the watcher then indexes it as a
   * new file and mints a fresh docId, so the note is resurrected *and* forked into
   * a second server row.
   */
  /** `write: false`: without writing its file first (see `SyncManager.releaseDoc`). */
  releaseDoc(docId: string, opts?: { write?: boolean }): Promise<void>;
  /** The file moved: re-point anything showing it (e.g. the open editor). */
  notePathChanged(docId: string, from: string, to: string): void;
  /** Several files moved AT ONCE (a swap: each takes another's path). Applied
   *  one by one, a same-named pair re-pointed the open note there and back. */
  notePathsChanged?(moves: ReadonlyArray<{ docId: string; from: string; to: string }>): void;
  /** The vault's sync rules (#401) now hide this note: close it if it is open
   *  (the file stays on disk, the app just stops showing and syncing it). */
  noteParked?(docId: string, relPath: string): void;
  /** A parked note the rules no longer hide is mapped again: send whatever
   *  was edited in it while hidden, through the external-edit route. */
  parkedReturned?(docId: string, relPath: string): void;
  /**
   * The file is gone: close anything showing it. Confirmed deletions and
   * revocations now pass `null`; the nullable destination remains in the host
   * contract for compatibility with older recovery behavior.
   */
  noteRemoved(
    docId: string,
    path: string,
    trashedTo: string | null,
    reason: "deleted" | "revoked",
    crdtCleared?: boolean,
  ): void;
  /**
   * A server-only note was just materialized as a 0-byte placeholder at `path`.
   * Fill it in from THIS DEVICE's local CRDT, if it has one, and resolve whether
   * it did.
   *
   * The registry cannot do this itself: the content lives in a Y.Doc, and only
   * the session owns bridges. Best-effort by contract — false leaves today's
   * empty placeholder, which hydrates lazily on open (a fresh device has nothing
   * to fill it with anyway).
   *
   * It matters because the placeholder is a real file write, so the watcher
   * reports it and the local-change push diff-merges it into the note's CRDT. On
   * a device that already holds the note, that merge was a delete-all — and it
   * was pushed (#93). Writing the content the device already has removes the
   * trigger instead of guarding against it.
   */
  materializeContent(docId: string, path: string): Promise<boolean>;
  /**
   * A teammate's move of this doc's file landed late (the file was held open
   * elsewhere): write the doc out where it is mapped now, if the file is merely
   * behind it.
   */
  fileMayLag?(docId: string): void;
  /**
   * May this pass act on a wholesale loss of access — is the session live AND
   * did the server announce an access change moments ago
   * (`SyncManager.revocationAuthority`)?
   *
   * Inbound asks because a shrunken readable set only means "access was taken
   * away" when both hold: before the session is live, absence can still mean
   * "this device hasn't caught up"; with no `acl-changed` frame behind it, a
   * listing that came back small is more likely a server fault than a decision
   * anyone made. See `InboundInput.authoritative`.
   *
   * Optional: a registry with no host (unit tests) never has the authority,
   * which keeps the conservative behaviour as the default.
   */
  revocationAuthority?(): boolean;
  /**
   * May this pass remove an EMPTY, unmapped folder whose registration the server
   * just refused with `no_write_access`? True only while the session is live and
   * the vault root is present. Optional: no host means never.
   */
  mayRemoveRefusedEmptyFolders?(): boolean;
  /**
   * WHICH docs the server has named as no longer readable in this vault session
   * — the union of every `ready.revoked` list and every live `drop` frame — or
   * `null` when it has never named any.
   *
   * Only consulted on an authoritative pass, where it narrows the cap lift to
   * the docs actually named. `null` is the old-server path (nothing is ever
   * named, so the live `reauth` keeps the wholesale lift it always had).
   *
   * NOT an independent opinion: the names and the listing absences are the same
   * server function read twice. The independent one is
   * {@link revocationRefused} / the access-check round trip below. See
   * `InboundInput.authoritativeRevoked`.
   *
   * Optional, like the question above: a registry with no host never has a list
   * and never has the authority either.
   */
  authoritativeRevoked?(): ReadonlySet<string> | null;
  /**
   * The server's own resolver says these docs are still readable, so their
   * removal was refused. Drop them from the named-revocation set: leaving them
   * there would let a later pass try again on the strength of a claim that has
   * already been contradicted.
   *
   * `listedAt`: the evidence is a listing that started then; an id the server
   * named after that moment stays named (the listing predates the change).
   */
  revocationRefused?(docIds: string[], listedAt?: number): void;
  /**
   * When this device last heard that access changed (an ACL frame, a reauth,
   * `ready.revoked`), in ms; 0 = never. A removal pass that hears of a newer
   * change than its listing asks the server again before going on.
   */
  accessSignalAt?(): number;
  /**
   * The vault root folder is gone (renamed, moved, unmounted) while the app is
   * open (#221). Every structural step stops while this holds — materialize,
   * register, move, delete — because each of them would act on a folder that no
   * longer exists: re-creating the old root from the server, or reading the
   * whole vault as deleted. Synchronous, so {@link VaultRegistry.stale} can ask.
   */
  structurePaused?(): boolean;
  /**
   * Ask the disk right now whether the vault root is still a folder, and
   * resolve false (having paused structure) when it is not. Called at the top
   * of every reconcile and pull, before anything reads the tree.
   */
  confirmVaultRoot?(): Promise<boolean>;
  /**
   * Docs removed from disk in a live bulk delete that the user has not decided
   * about yet ("delete for everyone" or "restore", #221). Until they answer, a
   * pull neither re-materializes these nor treats them as anything else.
   */
  heldDocIds?(): ReadonlySet<string>;
  /** Files left the disk and it is not decided yet whether they were deleted or
   *  renamed. Answering true promises another pull once it is. */
  renamesUndecided?(): boolean;
  /** The file of a note this device just registered is gone: judge it like any
   *  other file removed from disk (a rename or a delete). False: not taken. */
  noteLeftDisk?(relPath: string): boolean;
  /** The same for a registered folder that was here in the previous pass. */
  folderLeftDisk?(relPath: string): boolean;
  /**
   * PR4 (receiving side without placeholders): asked once per pull that is
   * about to materialize server-only notes, `count` of them. When a bootstrap
   * download is guaranteed to run after this pull (the bulk engine of
   * `enable`, a `bootstrap` frame, or one already running) or the live vault
   * channel will backfill them, answer a predicate saying whether `docId`'s
   * content is coming — i.e. this device holds no local CRDT for it (and, for
   * the channel, the server holds state for it). Those notes get NO 0-byte
   * placeholder: `apply_bootstrap_batch` creates the file with its content.
   * `null` (or no hook) keeps today's placeholders. The host MUST call
   * {@link VaultRegistry.materializePendingFromBootstrap} when that download
   * ends, however it ends, or the deferred notes stay absent until the next pull.
   */
  bootstrapWillDeliver?(count: number): ((docId: string) => boolean) | null;
  /**
   * The signed-in user's id, or null when there is no session.
   *
   * Used to keep legacy authorship metadata attributable to one account.
   */
  localUserId?(): string | null;
  /**
   * A revoked TREE BINARY is about to be removed from disk by US.
   *
   * The binary delete queue (`binaryDeletes.ts`) watches every non-note file in
   * the vault and reads "gone from disk, present on the server" as the user
   * deleting it — which is exactly what this removal looks like. Left unclaimed,
   * a revocation would come back 2.5 s later as `DELETE /api/files/:id` and
   * destroy the OWNER's copy of a file they had merely stopped sharing.
   *
   * One echo per path, the same contract `registry.markMaterialized` makes for a
   * note placeholder. Called BEFORE the removal, so the claim is in place before
   * the watcher can possibly fire.
   */
  suppressBinaryDelete?(relPath: string): void;
  /**
   * A tree binary left this disk: drop its sidebar dot and any cached state.
   *
   * The binary equivalent of {@link noteRemoved}, and deliberately a separate
   * hook — there is no doc to release, no CRDT to clear and no editor to close.
   * `trashedTo` names the recovery copy; null means the source was already absent.
   */
  fileRemoved?(docId: string, path: string, trashedTo: string | null): void;
  /**
   * These docs were just CREATED server-side by this pass — rows that did not
   * exist a moment ago, never rows adopted by path or doc_id.
   *
   * The difference is the whole point: a row the server has only now made holds
   * no CRDT at all, so its content can be pushed through the batch path with
   * `expectEmpty`; an ADOPTED row may already hold a teammate's (or this user's
   * other device's) work, and seeding it is precisely the split-brain the
   * pull-before-seed rule exists to prevent. The session uses this to route a
   * live import of brand-new notes through `DocBatchPusher` instead of one
   * WebSocket per note.
   *
   * Called once per registration chunk, never with an empty list, and always
   * AFTER the mapping is in place — so a handler may look the path up
   * immediately. Fire-and-forget: a throwing handler must not fail a pass.
   */
  noteServerCreated?(docIds: readonly string[]): void;

  /**
   * The server's advertised features (the cached `/health` answer, see
   * `serverFeatures.ts`). Absent, or a set without `notes-with-state`, keeps
   * today's two-step flow (register, then push).
   */
  serverFeatures?(): Promise<ReadonlySet<string>>;
  /** A due folder swap check ran, or was given up: updates held for it may land. */
  swapCheckSettled?(): void;
  /**
   * The one-step create state for a note about to register: its local CRDT
   * encoded, or — when the local doc is empty — a THROWAWAY doc seeded from the
   * file. Never seeds the live local doc: that happens only after the server
   * says it took this exact state (`noteSeeded`). null ⇒ send no state.
   */
  buildNoteState?(docId: string, relPath: string): Promise<NoteSeedState | null>;
  /**
   * The server now holds `seed.state` (`applied`, or `covered` on a retry).
   * markPushed + recordAck(sv), and fold a throwaway seed into the local doc
   * (same ops the server holds, so no doubling). Called only AFTER the
   * response: a crash before it leaves the note unpushed and the retry is
   * answered `covered`.
   */
  noteSeeded?(docId: string, sv: Uint8Array | null, seed: NoteSeedState): void | Promise<void>;
  /**
   * The server holds content this device has not seen (`conflict` on our id,
   * or an adopt onto another id). HTTP pull-then-merge; never apply local
   * state blindly onto it.
   */
  noteNeedsMerge?(docIds: readonly string[], loserIds?: readonly string[]): void;
}

/** What `InboundHost.buildNoteState` hands the registry. */
export interface NoteSeedState {
  /** `Y.encodeStateAsUpdate` (V1). */
  state: Uint8Array;
  /** sha256 hex of the text `state` yields. */
  textSha256: string;
  /** True when built on a throwaway doc from the file (local CRDT was empty). */
  fresh: boolean;
}

export interface ReconcileInput {
  /** Active organization to create the vault under (required to create). */
  organizationId: string;
  /** Display name for a newly created server vault. */
  vaultName: string;
  /** True only when the user JUST created this vault. Gates first-run seeding:
   *  without it an empty vault stays empty — adopting an existing folder,
   *  joining a team vault, or reopening one must never invent content. */
  seedIfEmpty?: boolean;
  /** Runs right after this pass CREATED the server collection, before any
   *  folder or note is sent: the vault-key gate keys the new vault here, so
   *  its first notes go up encrypted. "paused" ends the pass (`paused`). */
  afterCollectionCreated?: (vaultId: string) => Promise<"proceed" | "paused">;
  /** Runs once this pass has adopted the collection it CREATED, right before
   *  the first folder or note is sent: the sync session starts here, so the
   *  notes go up with their text instead of empty with the text to follow. */
  onCollectionReady?: () => void;
}

/** A folder/note that could NOT be registered, after retries. Surfaced so the
 *  vault is never reported fully synced while an arbitrary subset is local-only. */
export interface RegistryFailure {
  /** `pull`: the whole registry pull failed (recorded by `SyncManager`, not here). */
  kind: "folder" | "note" | "materialize" | "inbound" | "inbound-blocked" | "orphan" | "pull";
  /** Vault-relative path. */
  path: string;
  /** Intended docId, when known (notes) — phase 3 keys its badge by this. */
  docId: string | null;
  reason: string;
  /** Server error code when it carried one (`vault_limit_reached`, …). */
  code: string | null;
}

/** Paths already toasted about a frozen-root refusal — reconcile re-runs and
 *  retry clicks re-hit the same 403, and one sticky explanation is enough. */
const frozenRootNotified = new Set<string>();

/**
 * How long a held create refusal ({@link VaultRegistry.heldRefusals}) is trusted
 * before the registry asks the server again on its own. An access change
 * re-asks at once ({@link VaultRegistry.retryHeldRefusals}); this is the slow
 * backstop for a grant whose announcement never reached this device.
 */
/** How long a revoked note with unsent work waits before the access re-check
 *  that decides whether it leaves the disk (a quick access flap keeps it). */
export const REVOKE_UNSENT_SETTLE_MS = 2_000;

/** Rust's answer when a removal guarded by `ifAtBaseOf` found the file saved
 *  since it last synced (`commands.rs CHANGED_ON_DISK`). */
export const CHANGED_ON_DISK = "changed on disk since it last synced; kept";
export const HELD_REFUSAL_RETRY_MS = 10 * 60_000;
/** Waits between tries of one teammate rename the OS refused, within a pass. */
export const INBOUND_RENAME_RETRY_MS = [250, 750];
/** The next pass after a refused teammate rename, doubling per pass up to the max. */
export const INBOUND_RENAME_REPULL_MS = 2_000;
export const INBOUND_RENAME_REPULL_MAX_MS = 5 * 60_000;

/** Total time one pass spends re-trying refused teammate renames. */
export const INBOUND_RENAME_RETRY_BUDGET_MS = 3_000;

/**
 * A teammate rename the OS itself refused (`(os error N)`, other than "not
 * found"): on Windows another program holding the file open, a virus scan or a
 * cloud drive uploading it. That clears by itself, so it is asked again and the
 * note waits at its old path. Anything else Rust refuses (the new name is taken,
 * #129; the file is gone; a path it never syncs) is settled: another try gets
 * the same answer.
 */
const OS_REFUSAL = /\(os error (\d+)\)/;
export function renameMayClear(reason: string): boolean {
  const m = OS_REFUSAL.exec(reason);
  return m !== null && m[1] !== "2" && m[1] !== "3";
}
/** The pass after one that could not make a folder, doubling, this many times. */
const ORPHAN_REPULL_MS = 5_000;
const ORPHAN_REPULL_TRIES = 5;
/** Each refused re-ask doubles the hold (10 → 20 → 40 min …), up to this. */
export const HELD_REFUSAL_MAX_MS = 6 * 60 * 60_000;
/** First hold for a create that failed for no stated reason (network, 5xx). */
export const HELD_TRANSIENT_RETRY_MS = 60_000;
/** A transient hold doubles up to this, not to {@link HELD_REFUSAL_MAX_MS}: a
 *  server that was briefly down must not leave a new note unsynced for hours. */
export const HELD_TRANSIENT_MAX_MS = 60 * 60_000;

/**
 * Per-note create refusals that will not change on the next pull either, so
 * they are held and backed off like the access ones, not re-sent (with freshly
 * built Yjs state) on every pass. Unlike `isHeldCreateCode` these are not about
 * access: they never reach the create-refusal banner.
 */
/** Why a note held for a full vault is not on the server (its hover). */
const NOTE_LIMIT_HELD_REASON = "This vault's plan has reached its note limit. It stays on this computer until there is room.";

const BACKOFF_CREATE_CODES = new Set([
  "path_folder_mismatch",
  "note_limit_reached",
  "doc_id_conflict",
  "invalid_state",
  "too_large",
  "note_too_large",
]);

/** How long a hold lasts after `attempts` refused asks starting at `baseMs`. */
export function heldRefusalDelayMs(attempts: number, baseMs: number): number {
  const cap = baseMs <= HELD_TRANSIENT_RETRY_MS ? HELD_TRANSIENT_MAX_MS : HELD_REFUSAL_MAX_MS;
  return Math.min(baseMs * 2 ** Math.max(0, Math.min(attempts - 1, 30)), cap);
}

/**
 * How many inbound REMOVALS run at once.
 *
 * A unit here includes local disk checks and a `deleteFile` call, so it takes the shared local width
 * ({@link IPC_CONCURRENCY}) rather than the registry's HTTP one. A folder a
 * teammate deleted arrives here as hundreds of independent paths, and serially
 * that was one round trip through the bridge per file with the link and the
 * disk idle in between.
 */
const INBOUND_REMOVE_CONCURRENCY = IPC_CONCURRENCY;

/**
 * Notes per page when THIS file asks for the registry.
 *
 * 5,000 — the server's own `PAGE_LIMIT_MAX` (`http/routes/registry.ts`), not
 * `api.ts`'s gentler 1,000 default. A pull re-reads the whole listing, and
 * during an import the watcher fires it about once a second: at 1,000 a
 * 5,000-note vault paid FIVE round trips per pull, each one rebuilding the
 * permission-filtered readable set on the server from scratch. One page is one
 * build. A server that predates pagination ignores `limit` entirely and answers
 * the whole vault, exactly as before, and one that supports it accepts 5,000 as
 * its documented ceiling (above it the route answers 400, which is why this
 * tracks the cap rather than exceeding it).
 */
const PULL_PAGE_LIMIT = 5000;

/**
 * The share of a closed-app-moved folder's notes and agreed binaries that must
 * reappear, byte-identical, at the same sub-path under ONE new folder before
 * the pair is applied as a folder move (#276). The same value as the live
 * pairing's `FOLDER_MOVE_MIN_RATIO` in `docSession.ts`.
 */
const FOLDER_MOVE_MIN_RATIO = 0.8;
/** Passes a due folder swap check may be put off by a passing failure (a
 *  stale pass, the index or the health call) before it is given up. */
const SWAP_CHECK_MAX_RETRIES = 5;

/** How long a registry-made move stays "ours" (see `RegistrySync.isOwnMove`):
 *  comfortably past the watcher debounce and the 2.5 s disk-delete grace. */
const OWN_MOVE_TTL_MS = 120_000;

/** How long a path this device deleted in-app stays "ours" (see
 *  `RegistrySync.isOwnDelete`): past the pulls its own delete triggers. */
export const OWN_DELETE_TTL_MS = 60_000;

/** How long "the person asked for this to be deleted" holds: past the end of a
 *  very large delete, whose files leave the disk one after another. */
const ASKED_DELETE_TTL_MS = 10 * 60_000;
/** How long a path the registry removed from disk ITSELF stays "ours" (see
 *  `VaultRegistry.isOwnRemoval`): past the watcher's echo, the 2.5 s delete
 *  window and the slowest removal pass, with room for a long one on Windows. */
export const OWN_REMOVAL_TTL_MS = 120_000;

/**
 * The longest a sidebar delete of a not-yet-registered path waits for the
 * registrations in flight (see `settleRegistrations`). Past it the delete goes
 * ahead as before — a hung request must not freeze the sidebar.
 */
export const REGISTRATION_SETTLE_MS = 15_000;

/**
 * The most same-path conflicts one pass may resolve by renaming. A real one is
 * two people creating the same note while apart — a handful at most. Hundreds
 * in one pass means the premise is wrong (the files are the server's own notes,
 * written here by this device), and renaming them all renamed a whole team's
 * notes. Over the cap nothing is renamed; the paths are left exactly as they
 * are and reported.
 */
function samePathConflictCap(listed: number): number {
  return Math.max(10, Math.ceil(listed * 0.01));
}

/** Extensions treated as editable notes (reconciled to the server `notes` set).
 *  Images/PDFs surface in the tree but sync as embedded attachments, not notes.
 *
 *  Deliberately a LITERAL, not an import of `lib/formats.ts NOTE_EXTS`: this
 *  list and the ones in `inbound.ts` and Rust `vault.rs` are what
 *  `__tests__/formatsLockstep.test.ts` compares against the registry, and a
 *  list that imports its own answer cannot drift — nor can it detect drift. */

/** Echo-match key: how the OS may hand back a path we wrote (case, NFC, and on
 *  Windows stripped trailing dots/spaces). Compare-time only. */
function echoKey(relPath: string): string {
  return pathKey(isWindowsHost() ? windowsStrip(relPath) : relPath);
}

const NOTE_EXTS = ["md", "markdown", "mdx", "txt", "html", "htm", "canvas", "url", "webloc"];
function isNoteFile(path: string): boolean {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return path.includes(".") && NOTE_EXTS.includes(ext);
}

/** Flatten a tree into folder paths and note paths (both vault-relative). */
/** Tree binaries (non-note files the attachment sync uploads) in a local tree. */
function treeBinaryPaths(root: TreeNode): string[] {
  const out: string[] = [];
  const walk = (n: TreeNode) => {
    if (n.isDir) for (const c of n.children ?? []) walk(c);
    else if (!isNoteFile(n.path) && isSafeTreeBinaryRelPath(n.path)) out.push(n.path);
  };
  walk(root);
  return out;
}

export function flattenTree(root: TreeNode): { folders: TreeNode[]; notes: TreeNode[] } {
  const folders: TreeNode[] = [];
  const notes: TreeNode[] = [];
  const walk = (n: TreeNode) => {
    if (n.isDir) {
      if (n.path) folders.push(n); // skip the root (empty path)
      for (const c of n.children ?? []) walk(c);
    } else if (isNoteFile(n.path)) {
      notes.push(n); // only text/note files become server notes
    }
  };
  walk(root);
  // Parents before children so folder parentId links resolve.
  folders.sort((a, b) => a.path.split("/").length - b.path.split("/").length);
  return { folders, notes };
}

function parentDir(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

/** Server error `code` field, when the body carried one. */
/** A creator-rule 403, re-worded to the sentence every surface shows; the
 *  body (and so the code) is kept for callers that branch on it. */
function creatorRefusal(err: unknown): ApiError {
  const e = err as ApiError;
  return new ApiError(403, NOT_CREATOR_MESSAGE, e.body);
}

function errorCode(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null;
  const body = err.body;
  if (body && typeof body === "object" && "code" in body) {
    const code = (body as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return null;
}

/**
 * "Retrying this can never help."
 *
 * Any 4xx is the server telling us the REQUEST is wrong, not that it was
 * unlucky: 402 = a plan limit (`vault_limit_reached` / `member_limit_reached`),
 * 403 = no grant, 409 = this doc_id already belongs to another vault. Those must
 * be surfaced immediately rather than retried forever. 5xx and network failures
 * (no `ApiError` at all) are the retryable ones.
 */
function isTerminalApiError(err: unknown): boolean {
  return err instanceof ApiError && err.status >= 400 && err.status < 500;
}

/** Split `items` into consecutive groups of at most `size` (never empty). */
function chunked<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * The server answered a rename/move with a "no" on the merits (view-only, a
 * lock, a frozen root, the creator rule, the rename brake, a read-only plan):
 * asking again gets the same answer. Network errors, 401 and 5xx are not
 * refusals; those are retried by the next pass.
 */
export function isMoveRefusal(err: unknown): boolean {
  return err instanceof ApiError && [400, 402, 403, 409, 429].includes(err.status);
}

/** What `RegistrySync.moveOnServer` reports. `refused`: the server said no
 *  (see {@link isMoveRefusal}); the caller should put the disk back. */
export type ServerMoveResult =
  | { ok: true }
  | { ok: false; refused: boolean; code: string | null; status: number | null };

function reasonOf(err: unknown): string {
  if (err instanceof ApiError) return `${err.status}: ${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}

/** A server note that could not be materialized. A symbolic link at the path is
 *  not a disk-write failure but a deliberate refusal, so it is recorded as an
 *  `inbound-blocked` safety issue (code `symlink`) rather than `materialize`. */
function materializeFailure(path: string, docId: string | null, err: unknown): RegistryFailure {
  if (isSymlinkRefusal(err)) {
    return { kind: "inbound-blocked", path, docId, reason: SYMLINK_REFUSAL_REASON, code: "symlink" };
  }
  return { kind: "materialize", path, docId, reason: reasonOf(err), code: null };
}

/** The shapes `listFolderRegistry` / `listNoteRegistry` resolve to, named here so
 *  the optimistic prefetch can hold onto them. Inferred rather than re-declared,
 *  so they cannot drift from the api client. */
type FolderRegistry = Awaited<ReturnType<ApiClient["listFolderRegistry"]>>;
type NoteRegistry = Awaited<ReturnType<ApiClient["listNoteRegistry"]>>;

/** Oldest a listing asked for ahead of the first pass may be when it starts. */
const EARLY_LISTING_MAX_MS = 10_000;

export class VaultRegistry {
  private serverVaultId: string | null = null;
  /**
   * The folder + note listings, started OPTIMISTICALLY against the collection id
   * `.context/config.json` already names, in parallel with the `listVaults` call
   * whose only job is to validate that id.
   *
   * On every warm relaunch the cached id is correct, so this takes a whole
   * serial round trip out of the launch chain. When validation resolves a
   * DIFFERENT collection the prefetch is simply discarded and the listings are
   * re-issued — the id is the cache key precisely so a wrong guess cannot be
   * mistaken for the right one.
   */
  private prefetchedListings: {
    vaultId: string;
    p: Promise<[FolderRegistry, NoteRegistry]>;
    startedAt: number;
  } | null = null;
  /** The org this registry is reconciling under (see `VaultSyncConfig.organizationId`). */
  private organizationId: string | null = null;
  /** The server these maps were read from, as the client named it then. */
  private serverUrl: string | undefined;
  private byPath = new Map<string, DocMapping>();
  /** Reverse of byPath: docId → relPath, for the vault sync engine (spec 05). */
  private byDocId = new Map<string, string>();
  /** Lazy case-folded view of `byPath` (lowercased path → the path as mapped).
   *  Null = not built / invalidated; see `canonicalNotePath`. */
  private byPathCi: Map<string, string> | null = null;
  private folderByPath = new VersionedMap<string, string>();
  /**
   * Folders awaiting removal, path → last server id. Includes revocations and
   * deleted folders whose removal failed on disk.
   * `folderByPath` is re-derived from the listing every pass, so without this a
   * folder whose notes were still on disk when its removal was first tried (the
   * note revocation held for its ACL signal or access check, or refused by the
   * cap) lost its id for good and stayed as an empty shell once the notes went
   * on a later pass. Fed back into `planInbound` as a recorded id so the same
   * gated, empty-only removal is retried; dropped once the folder is gone or
   * listed again. Persisted so a failed removal retries after restart.
   */
  private revokedFolders = new VersionedMap<string, string>();
  /** Folder paths (pathKey) the server refused to register with
   *  `no_write_access` during the current pass. */
  private noWriteFolderRefusals = new Set<string>();
  /** Folder ids the last listing named as deleted (`tombstones`); with
   *  {@link revokedFolders} it says which kept local folders are dead
   *  (see {@link isInsideDeadFolder}). */
  private deadFolderIds = new Set<string>();
  /** Tree-binary relPath → server `files` id (see `VaultSyncConfig.files`).
   *  Deliberately NOT part of `byPath`/`byDocId`: those two are the CRDT note
   *  join, and a binary has no Y.Doc, no bridge and no content upload. */
  private fileByPath = new Map<string, string>();
  /** `files` ids whose BYTES this device has confirmed on the server — the
   *  binary counterpart of {@link pushed}, and unlike it a correctness gate.
   *  See {@link confirmFileBytes} and `VaultSyncConfig.filesConfirmed`. */
  private filesConfirmed = new Set<string>();
  /** `files` id → last agreed sha256 (see `VaultSyncConfig.fileBases`). */
  private fileBases = new Map<string, string>();
  private adoptedFiles = false;
  /** `attachments/` path → agreed sha + origin (see `VaultSyncConfig.attachmentBases`). */
  private attachmentBases = new Map<string, { sha: string; origin: AttachmentOrigin }>();
  /** id → agreed own-name spelling (see `VaultSyncConfig.spellings`). */
  private spellings = new Map<string, string>();
  /** `id\u0000name` capitals the server refused, or a disk rename that failed: not retried this session. */
  private spellingRefused = new Set<string>();
  /** When this device last changed a spelling: an older listing can't judge it. */
  private spellingActedAt = 0;
  /** Folders the watcher saw change while still present: the next pass looks
   *  for two of them having swapped names (`folderSwap.ts`). */
  private swapHints = false;
  private swapHintAt = 0;
  /** A refused swap put two folders back: this pass's disk listing is stale. */
  private swapPutBack = false;
  /** The first pass of this registry also looks (a swap made while closed). */
  private swapCheckedOnce = false;
  /** Passes that bailed out of a due swap check before it could look. */
  private swapCheckRetries = 0;
  /** docIds whose content this device has confirmed on the server. See
   *  `VaultSyncConfig.pushed` for why this is an optimization, not a guarantee. */
  private pushed = new Set<string>();
  /** docId → base64 server-acknowledged state vector (see `VaultSyncConfig.ackedSv`). */
  private ackedSvs = new Map<string, string>();
  /**
   * docIds deleted on the server while this device held unseen work, whose
   * local ops are being offered to the server's soft-deleted copy (D1/D6).
   * In-memory: the `.context/trash` copy is the durable guarantee.
   */
  private recoverPending = new Set<string>();

  /**
   * docIds the vault channel's `ready.tombstones` named as soft-deleted. Folded
   * into the listing's tombstones on every pull (only when the listing itself
   * answers the tombstone question, so an older server's `null` stays "cannot
   * answer"). Session-scoped; cleared with the rest on a vault switch.
   */
  private serverTombstones = new Set<string>();

  /** Record ids `ready.tombstones` named (see {@link serverTombstones}). */
  noteServerTombstones(docIds: readonly string[]): void {
    for (const d of docIds) if (d) this.serverTombstones.add(d);
  }

  /** Did `ready.tombstones` name `docId` this session? */
  isServerTombstoned(docId: string): boolean {
    return this.serverTombstones.has(docId);
  }

  /**
   * The note ids the previous pass's listing held, and when it was taken.
   * Null until the first pass after a vault is opened, which only seeds it
   * (everything is "new" to a first listing). Cleared on a vault switch.
   */
  private lastListed: { ids: Set<string>; at: number } | null = null;

  /**
   * Fire `InboundHost.accessGranted` once for the notes that became readable
   * since the previous pass. A note counts only when it is newly LISTED, not
   * already mapped on this device (this device's own creations are mapped the
   * moment they register), and CREATED before the previous listing was taken:
   * a teammate's brand-new note is new content, not a grant. A row whose
   * creation time the server does not send is not counted.
   */
  private detectAccessGrants(serverNotes: RegisteredNote[], startedAt: number): void {
    const ids = new Set(serverNotes.map((n) => noteDocId(n)));
    const prev = this.lastListed;
    this.lastListed = { ids, at: startedAt };
    if (!prev) return;
    const paths: string[] = [];
    for (const n of serverNotes) {
      const id = noteDocId(n);
      if (prev.ids.has(id) || this.byDocId.has(id)) continue;
      const created = Date.parse(noteCreatedAtOf(n) ?? "");
      if (!Number.isFinite(created) || created >= prev.at) continue;
      const rp = noteRelPath(n);
      if (rp) paths.push(rp);
    }
    if (paths.length === 0) return;
    try {
      this.host?.accessGranted?.({ count: paths.length, paths });
    } catch (e) {
      console.warn("[registry] accessGranted listener threw", e);
    }
  }

  /**
   * Did this device's user just remove their OWN access to `docId` (the note,
   * an ancestor folder, or the whole vault)? Only changes the WORDING of the
   * report line; the removal and its recovery copy are decided before this.
   */
  isSelfRevocation(docId: string, path: string): boolean {
    const ids: Array<string | null | undefined> = [docId, this.organizationId, this.vaultId];
    const segs = path.split("/");
    for (let i = segs.length - 1; i > 0; i--) ids.push(this.folderByPath.get(segs.slice(0, i).join("/")));
    return isSelfAccessChange(ids);
  }

  /** Paths (lower-cased) this pass may re-create that were mapped before it. */
  private restoreCandidatesCi = new Set<string>();
  /**
   * Server-only notes this pull did NOT write a placeholder for because a
   * bootstrap download will create them WITH content (PR4). `pathKey(relPath)`
   * → docId, plus the reverse, so both of the bootstrap runner's callbacks
   * (`markMaterialized(relPath)`) clear an entry in O(1).
   *
   * In memory ONLY, on purpose: it is never persisted as "done". A killed or
   * interrupted download leaves the files missing on disk, and the next pull's
   * `toMaterialize` (a disk-vs-server difference) finds them again — deferring
   * them to a resumed bootstrap or writing today's placeholder.
   */
  private pendingFromBootstrap = new Map<string, string>();
  private pendingFromBootstrapByDoc = new Map<string, string>();
  /** The vault epoch the pending set was recorded under; a flush in another vault drops it. */
  private pendingFromBootstrapEpoch: number | null = null;

  /**
   * Registrations in flight: sync passes (`reconcile`, `pull`) and the eager
   * single-item calls (`registerNote` when a note opens, `registerFolder` when
   * one is created). A sidebar delete of a path none of them has mapped YET
   * waits for them — before this it skipped the server (nothing to delete
   * there yet), the registration landed a moment later, and the next pull
   * wrote the "deleted" note back from the server (the restored-note banner).
   */
  private readonly registrations = new Set<Promise<unknown>>();

  private trackRegistration<T>(p: Promise<T>): Promise<T> {
    this.registrations.add(p);
    const done = () => {
      this.registrations.delete(p);
    };
    p.then(done, done);
    return p;
  }

  /** Wait, bounded, for the registrations in flight. True when there were any. */
  private async settleRegistrations(): Promise<boolean> {
    if (this.registrations.size === 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...this.registrations]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, REGISTRATION_SETTLE_MS);
      }),
    ]);
    clearTimeout(timer);
    return true;
  }

  /** Is `folder` ("" = the top level) mapped to a server folder here? */
  isFolderKnown(folder: string): boolean {
    return folder === "" || this.folderByPath.has(folder) || this.folderByPath.has(this.canonicalFolderPath(folder) ?? folder);
  }

  /** Is `path` known to the server as a note or a folder (exact spelling)? */
  private isMappedPath(path: string): boolean {
    return this.folderByPath.has(path) || this.byPath.has(path);
  }

  /** Notes already announced as restored this session (like attachments.ts). */
  private readonly restoreNoticed = new Set<string>();

  /** A materialize just re-created `rp`: report it if it was a mapped note (D5). */
  private noteRestored(rp: string): void {
    if (!this.restoreCandidatesCi.delete(pathKey(rp))) return;
    const docId = this.byPath.get(rp)?.docId;
    // Once per note per session: a note re-created by more than one pull is
    // still one thing to tell the user, not a fresh banner on every pull.
    const noticeKey = docId ?? pathKey(rp);
    if (this.restoreNoticed.has(noticeKey)) return;
    this.restoreNoticed.add(noticeKey);
    reconcileReport.record({
      kind: "restoredFromServer",
      docId,
      path: rp,
      detail: "removed on this device without reaching the team; restored from the server",
    });
  }

  /** Is a D1 recovery push in flight for `docId`? */
  isRecoverPending(docId: string): boolean {
    return this.recoverPending.has(docId);
  }
  /** Last agreed docId → relPath (see `VaultSyncConfig.baseline`). */
  private baselineDocs = new Map<string, string>();
  /** Lower-cased paths known to hold another note than the team's there (the
   *  create met it, see {@link clashedAtCreate}, or both texts were read): the
   *  cap on clashes is only for the ones that could not be checked. */
  private readonly createClashes = new Set<string>();
  /** docIds this user authored (see `VaultSyncConfig.authored`). Accumulates. */
  private authoredDocs = new Set<string>();
  /** Whose authorship {@link authoredDocs} describes. Null until a session with
   *  a user id has learned or adopted one. */
  private authoredBy: string | null = null;
  /**
   * The collection `baselineDocs` describes. A baseline recorded against ANOTHER
   * collection must never decide that a file moved or died, so a mismatch
   * disables inbound reconciliation for the pass — degrading to the outbound-only
   * behaviour we had before, never to a guess.
   */
  private baselineVaultId: string | null = null;
  /** Set by `SyncManager`; absent in unit tests, where inbound is a no-op host. */
  private host: InboundHost | null = null;
  /** Local note paths the current pass must not re-register (see `InboundPlan.suppress`). */
  private inboundSuppressed = new Set<string>();
  /**
   * Local note paths the server has told us are a DUPLICATE of an identity it
   * already holds somewhere else (#129).
   *
   * `POST /api/notes` with a docId the vault already has at another path is an
   * idempotent no-op that echoes the row's canonical `rel_path`. The file at the
   * path we asked about is therefore a stale second copy — a move whose source
   * survived, a materialize that raced a rename. It is left ON DISK and
   * UNMAPPED: registering it as a new note would publish a duplicate of the note
   * to the whole team, and deleting a user's file on a mapping disagreement is
   * out of the question. Remembering it here is what stops the pull asking the
   * same question every pass — which is what pinned `registering` at 0/N.
   *
   * Cleared per path the moment the server does account for it (the user removed
   * or moved the duplicate), and wholesale on `reset`.
   */
  private aliasPaths = new Set<string>();
  /**
   * docId → the local path its file still sits at, for a teammate's rename this
   * pass did NOT carry out because a per-pass safety cap refused it, or because
   * this OS cannot hold the new name. (A taken destination keeps its own rule,
   * #129: the note maps at the server's path.) The mapping step keeps
   * the note there instead of re-mapping it to the server path: re-mapping left
   * the old file unmapped (it re-registered as a duplicate, with its folders)
   * and wrote the note again at the new path. Reset every pass; the next pass
   * plans the move again.
   */
  private heldRenames = new Map<string, string>();
  /** Passes in a row whose teammate renames the OS refused (backs off the re-pull). */
  private inboundRenameRetries = 0;
  /** Docs whose teammate rename the OS refused and that have not moved yet. */
  private renameRetryDocs = new Set<string>();
  /** Docs whose refused rename landed this pass: their file may be behind the doc. */
  private renamesLanded = new Set<string>();
  /**
   * Lower-cased local paths the server answered `not_readable` for: a folder or
   * note already exists there, and this user cannot see it (an item set to
   * Private after it reached their disk). Registering them again can only get
   * the same answer, and before the server refused it the adopt-then-prune
   * cycle re-sent ~3,900 folders every 10 s (prod 2026-09-23). Nothing on disk
   * is touched. An entry leaves when the server lists the path again (access
   * came back) or the path leaves the disk; wholesale on `reset`.
   */
  private hiddenPaths = new Set<string>();
  /**
   * Lower-cased path → doc_id of notes whose access was REVOKED but which could
   * not leave the disk this pass (a recovery copy failed, or the path's
   * identity could not be proven). Opening one would show refused content, so
   * {@link isHiddenPath} answers true for them too. An entry leaves when the
   * server lists that doc again (access came back) or the file is removed.
   */
  private revokedKept = new Map<string, string>();
  /**
   * Doc ids of revoked notes whose guarded removal Rust refused with
   * {@link CHANGED_ON_DISK}: the file's bytes are not the ones last synced,
   * although the index still says they are (a save it has not read yet, or
   * a row left stale by a same-second swap while the app was closed). The
   * index alone would judge them clean on every later pass, and Rust would
   * refuse every time, so the file stayed on disk forever showing "You don't
   * have access" (2026-11-30). The next pass treats them as unsent work: asked
   * about once more, then removed with a notice if access is still off.
   */
  private changedSinceIndex = new Set<string>();
  /**
   * Notes this pass let go of and is about to remove (a teammate's delete, an
   * access removal), from `releaseDoc` until the file is gone. A teammate's
   * update for one is held meanwhile (`isBeingRemoved` → the store's
   * `holdUpdates`): applied in that window it opened a fresh bridge on the
   * file, which wrote the note back right after the removal, unmapped.
   */
  private removingDocs = new Set<string>();
  /** When this pass's listing was requested: an access change heard after it
   *  may have given back what the listing left out (see {@link regrantedSince}). */
  private listingStartedAt = 0;
  /**
   * Lower-cased local note paths, and the doc_ids they carried, that the server
   * refused with `note_deleted`: the id names a note a teammate DELETED, and
   * this device still holds a copy it never confirmed uploading (so the inbound
   * pass refused to remove it — it may be the only copy of that work).
   *
   * Asking again can only get the same answer, and before the server refused it
   * the answer was a false "created": a vault-wide `registry-changed`
   * broadcast, a content upload whose token mint 404'd, and 4 upload slots
   * waiting 10 s each — every ~30 s, forever (prod 2026-09-23). The file is left
   * exactly where it is, as an unsynced local note; it is deliberately NOT
   * re-registered under a fresh id, which would silently undo a teammate's
   * delete for the whole vault. A path leaves when it leaves the disk or the
   * server lists it again (the note was restored); an id when the server lists
   * it again; both wholesale on `reset`.
   */
  private deletedPaths = new Set<string>();
  private deletedDocIds = new Set<string>();
  /**
   * Lower-cased paths whose create the server refused for ACCESS
   * (`no_write_access`, `root_frozen` — see `createRefusals.ts`), with the
   * failure and when it was last asked.
   *
   * Edits to existing notes keep syncing in exactly those cases, so before this
   * a script writing new files into a view-only folder stranded every one of
   * them for days with nothing louder than a Health row. Held refusals outlive
   * the per-pass `failed` reset (they are still true until access changes), so
   * the vault never reads "Synced" while they stand; and they are NOT re-sent on
   * every pull — the answer cannot change until access does. They are asked
   * again after {@link HELD_REFUSAL_RETRY_MS}, doubling per refused ask up to
   * {@link HELD_REFUSAL_MAX_MS}, or at once when access changes
   * ({@link retryHeldRefusals}). The other lasting per-note refusals
   * (`BACKOFF_CREATE_CODES`) and transient batch failures (from
   * {@link HELD_TRANSIENT_RETRY_MS}) are held the same way. An entry leaves
   * (and its backoff with it) when its path registers or leaves the disk;
   * wholesale on `reset`.
   */
  private heldRefused = new VersionedMap<
    string,
    {
      failure: RegistryFailure;
      at: number;
      attempts: number;
      baseMs: number;
      /** `path_folder_mismatch`: the parent folder's id when it was asked
       *  (null: none). Another id now, and it is asked at once
       *  ({@link releaseFolderHolds}). */
      parentId?: string | null;
    }
  >();
  /** Passes in a row that kept notes back because their folder could not be
   *  made; each books the next, a few times (`ORPHAN_REPULL_TRIES`). */
  private orphanRepulls = 0;
  /**
   * Paths THIS device just created as materialized placeholders, awaiting their
   * own watcher echo (see {@link consumeMaterialized}).
   *
   * `writeNoteIfMissing` is a real atomic write, so the watcher reports the file
   * ~150ms later as `modified` for a path the registry maps — indistinguishable,
   * from the sync layer's side, from an AI having just written it. Queuing a
   * content push for it is how a 0-byte placeholder came to be diff-merged into a
   * populated doc as a delete-all (#93). One entry is consumed per path by the
   * first event that arrives for it.
   */
  private materialized = new Set<string>();
  /** {@link materialized} by `echoKey`, so an OS-respelled echo matches in O(1). */
  private materializedByKey = new Map<string, string>();
  /**
   * Server paths this OS cannot hold as spelled (Windows: trailing dot/space,
   * reserved device names, forbidden characters, MAX_PATH). Skipped by the
   * inbound folder and materialize steps with one warning per path per session,
   * never retried: creating them either fails on every pull or lands under a
   * stripped name the watcher reports back as a new folder (`windowsPaths.ts`).
   */
  unmaterializable = new UnmaterializablePaths(isWindowsHost, (p) => this.isExcludedPath(p));

  // ---- Sync rules (#401) --------------------------------------------------
  /** The vault's rules as Rust walks with them (`setSyncRules`). */
  private rules: SyncRuleSet = NO_RULES;
  /** Notes the rules hide: doc_id → path on this disk. See `VaultSyncConfig.parked`. */
  private parkedDocs = new Map<string, string>();
  /** Tree binaries the rules hide: `files` id → path on this disk. */
  private parkedFiles = new Map<string, string>();
  /** Binaries a teammate moved into a hidden folder: id → the VISIBLE path
   *  this device keeps them at, unsynced and tagged Local. */
  private frozenFiles = new VersionedMap<string, string>();
  /**
   * Paths the same-path conflict step ({@link resolveSamePathConflicts}) just
   * moved a local file away from or onto, with the time it did so.
   *
   * That move is the registry's own, not the user's: the vacated path is still
   * mapped to the teammate's note (and is about to be materialized back), and
   * the conflict copy holds this device's bytes. Seen through the watcher it is
   * indistinguishable from a rename made in Finder, so the disk-delete drain
   * and {@link pairClosedAppRenames} paired the two halves and renamed the
   * TEAMMATE'S note on the server to the conflict name — for everyone. See
   * {@link isOwnMove}.
   */
  private ownMoves = new Map<string, { at: number; source: boolean }>();
  /**
   * Paths (case-folded) this device deleted in-app moments ago, keyed to when.
   * A sidebar delete is server-first, then disk: between the two, a pull the
   * delete itself triggered sees the tombstoned folders still on disk with
   * notes in them, re-registered or kept them (`folderKept`, "because you
   * added notes"), and ran the unseen-work gate on notes the user had just
   * deleted on purpose. A path under one of these is the user's own decision,
   * never a teammate's delete to second-guess. See {@link isOwnDelete}.
   */
  private ownDeletes = new Map<string, number>();
  /**
   * Paths (`echoKey`) this registry took off the disk ITSELF moments ago: a
   * revoked or deleted note, a revoked tree binary or embed, a removed folder,
   * an empty stub. Keyed to when.
   *
   * The watcher reports those removals like any other, and to the disk-delete
   * drain a mapped, pushed note that vanished IS a user delete. The mapping is
   * only pruned at the END of the pass that removed the file, so whenever the
   * echo arrived first (a long pass: a thousand revoked notes, a slow disk) the
   * app's own access-change cleanup went back to the server as soft deletes in
   * this user's name. Refused while access was off, ACCEPTED the moment it came
   * back: an owner who set Everyone to No access and then granted folders again
   * deleted 1,038 notes for the whole team (#419, #420). See {@link isOwnRemoval}.
   */
  private ownRemovals = new Map<string, number>();
  private unhydratedPlaceholders = new Set<string>();
  /** Everything that could not be registered in the last run. */
  private failed: RegistryFailure[] = [];
  /** See {@link lastPassDrift}. */
  private passDrift: { missingMapped: number; unmappedLocal: number } | null = null;
  /** Set when the server refused on a plan limit: the rest of the run is
   *  pointless (every further create would 402 too), so it stops. */
  private limitReached: string | null = null;
  /** Set by a 402 `account_read_only` (lapsed Team account) this run. */
  private accountReadOnly = false;

  /**
   * The scope this registry's *contents* belong to: `serverVaultId` and the path
   * maps were all resolved for THAT vault. Bound by `reconcile`, dropped by
   * `reset`. Null means "not bound" — nothing reconciled yet, or no scope manager
   * scope at all (unit tests), which keeps the legacy unguarded behaviour.
   *
   * It is deliberately NOT re-read from `scopes.current()` per operation. Doing
   * that defeats the entire guard: the debounced `pull()` fires *after* a vault
   * switch, so `current()` is already the NEW vault while `serverVaultId` still
   * holds the OLD one — which is precisely the merge this class exists to
   * prevent. The question is never "what vault is open now" but "is the vault my
   * data came from still the open one".
   */
  private bound: VaultScope | null = null;

  /**
   * Coalesced writer for `.context/config.json`. Recreated per `reconcile` and
   * disposed by `reset()` — disposal is synchronous precisely so a queued flush
   * can't snapshot the vault we left and write it into the one we just opened.
   */
  private checkpoint: Checkpointer<VaultSyncConfig> | null = null;
  /** Resume point for the bulk bootstrap download; see {@link VaultSyncConfig.bootstrap}. */
  private bootstrapState: BootstrapResume | null = null;

  /**
   * The config `primeLocal` parsed, held for the `reconcile` that follows it.
   * One read of a file that is ~1.85 MB on a 6k-note vault, per boot, shared by
   * both — instead of one apiece.
   */
  private primedConfig: VaultSyncConfig | null = null;

  /**
   * Notified whenever the {relPath → docId} map changes.
   *
   * This map is the ONLY place a sidebar path and a note's docId meet, and every
   * sync fact (`docSyncState`) is keyed by docId — so the UI needs it to badge a
   * row. It used to be read imperatively from `getMapping()` during render, which
   * is not reactive: rows kept a stale badge until something else re-rendered
   * them. The listener (owned by `SyncManager`, which coalesces it) replaces that.
   *
   * Owned for the process lifetime, so `reset()` deliberately does NOT clear it —
   * a vault switch has to be *published* as "no mapped notes", not go silent.
   */
  private onMapChanged: (() => void) | null = null;

  /**
   * Notified with the {docId → last-edit} map every time a pull tells us who
   * last touched each note.
   *
   * Liveness rides the registry re-pull rather than a protocol frame of its own:
   * the server already fires `registry-changed` when it stamps an edit, and that
   * pull is coalesced (120ms/250ms), so "edited by X just now" converges on the
   * same round trip that moves/renames use. Owned for the process lifetime like
   * {@link onMapChanged} — a vault switch must *publish* an empty map, not go
   * silent.
   */
  private onNoteMeta: ((meta: Record<string, NoteLastEdited>) => void) | null = null;

  /**
   * Notified with the {relPath → color id} map on every pull.
   *
   * Item colors used to be a localStorage preference keyed by path, so a folder
   * you tinted was grey on every other machine and for every teammate. They are
   * a fact about the folder, not about this computer, so they live on the row
   * (keyed by id, surviving renames) and ride the registry pull that already
   * fires whenever the structure changes. Keyed by PATH on the way out because
   * that is what the sidebar draws with.
   */
  private onColors: ((colors: Record<string, string>) => void) | null = null;
  /** Notified per recorded failure, in order (see {@link setFailureListener}). */
  private onFailure: ((failure: RegistryFailure) => void) | null = null;
  /**
   * The vault is full for new notes: the server answered `note_limit_reached`.
   * Every other new note would get the same answer, so while this is set new
   * notes are held on this computer without asking, and no note is reported on
   * its own (the vault-full card says it once). When the hold is due ONE note
   * goes as a probe; accepted, everything held goes. Room made here (an upgrade,
   * notes deleted) asks at once. Before, every new note was sent and refused,
   * each one a "didn't sync" row.
   */
  private noteLimitFull: { at: number; attempts: number; probing: boolean } | null = null;

  constructor(
    private readonly api: ApiClient,
    /** Where the current VaultScope comes from; injectable for tests. */
    private readonly scopes: VaultScopeSource = vaultScopes,
    /** Progress reporting; a no-op sink by default (unit tests). */
    private progress: SyncProgressSink = nullProgressSink,
  ) {}

  get vaultId(): string | null {
    return this.serverVaultId;
  }

  /** Point the registry at a progress sink (SyncManager, per vault scope). */
  setProgressSink(sink: SyncProgressSink): void {
    this.progress = sink;
  }

  /** Subscribe to {relPath → docId} changes (see {@link onMapChanged}). */
  setMapListener(cb: (() => void) | null): void {
    this.onMapChanged = cb;
  }

  /** Subscribe to per-note last-edit metadata (see {@link onNoteMeta}). */
  setNoteMetaListener(cb: ((meta: Record<string, NoteLastEdited>) => void) | null): void {
    this.onNoteMeta = cb;
  }

  /** Subscribe to the vault's shared item colors (see {@link onColors}). */
  setColorListener(cb: ((colors: Record<string, string>) => void) | null): void {
    this.onColors = cb;
  }

  /**
   * Subscribe to failures as they are recorded.
   *
   * {@link failures} is the accumulated list, which answers "what is broken
   * now"; this answers "when, and in what order" — the difference between a
   * Health page that can show a vault's sync history and one that can only show
   * its current wreckage. Purely additive: the failure is recorded, badged and
   * logged exactly as before whether or not anyone listens.
   */
  setFailureListener(cb: ((failure: RegistryFailure) => void) | null): void {
    this.onFailure = cb;
  }

  /** Provide the editor/doc-store coupling inbound reconciliation needs. Without
   *  a host, inbound still runs but nothing is released — safe only in tests,
   *  where no bridge is open. */
  setInboundHost(host: InboundHost | null): void {
    this.host = host;
  }

  /** Announce a change to the path→docId map. Fired freely (once per adopted or
   *  created note); the listener is responsible for coalescing. */
  private notifyMapChanged(): void {
    // Every `byPath` mutation funnels through here, which makes it the one place
    // the case-folded view has to be dropped. See `canonicalNotePath`.
    this.byPathCi = null;
    this.onMapChanged?.();
    markAccessTreeStale();
  }

  /**
   * The path this vault already uses for `relPath`, compared case-insensitively,
   * or null if nothing is mapped there yet.
   *
   * macOS and Windows cannot distinguish `Projects/Community/x.md` from
   * `Projects/community/x.md` — they are one file. If this device maps its disk
   * spelling to a second doc_id while the server holds another, the two docs
   * write over each other through that one file forever (the 2026-09-04 runaway;
   * `samePath` in the server's tree-ops.ts has the full account). The server now
   * adopts case-insensitively and answers with its canonical spelling, so this
   * is the client half: recognise that we already track the file and reuse the
   * mapping instead of registering a twin.
   *
   * Exact hits skip the folded map entirely, so the common path is one Map.get
   * and nothing is built during a reconcile that finds everything already
   * mapped. The lazy index is rebuilt at most once per mutation batch.
   */
  private canonicalNotePath(relPath: string): string | null {
    if (this.byPath.has(relPath)) return relPath;
    if (!this.byPathCi) {
      this.byPathCi = new Map();
      // Insertion order = first writer wins, so a vault that still holds
      // pre-migration-023 twins resolves to one of them consistently rather
      // than alternating between passes.
      for (const rp of this.byPath.keys()) {
        const k = pathKey(rp);
        if (!this.byPathCi.has(k)) this.byPathCi.set(k, rp);
      }
    }
    return this.byPathCi.get(pathKey(relPath)) ?? null;
  }

  /** Folder twin of {@link canonicalNotePath}. Scanned rather than indexed:
   *  `folderByPath` is a fraction of `byPath` and this runs only when a folder
   *  is genuinely missing from the map. */
  private canonicalFolderPath(relPath: string): string | null {
    if (this.folderByPath.has(relPath)) return relPath;
    const want = pathKey(relPath);
    for (const rp of this.folderByPath.keys()) {
      if (pathKey(rp) === want) return rp;
    }
    return null;
  }

  /**
   * Publish the last-edit stamps carried by a registry pull, keyed by **docId**
   * (the sidebar joins it back to a row through the path→docId map). Notes the
   * server has no stamp for are simply absent, so the whole map replaces the
   * previous one rather than merging into it.
   */
  private publishNoteMeta(serverNotes: RegisteredNote[]): void {
    const cb = this.onNoteMeta;
    if (!cb) return;
    const meta: Record<string, NoteLastEdited> = {};
    for (const n of serverNotes) {
      const id = noteDocId(n);
      let edited = noteLastEdited(n);
      const heard = this.heardEdits.get(id);
      if (heard) {
        // A listing asked for before that edit still names the one before it.
        if (!edited || Date.parse(edited.at) < Date.parse(heard.at)) edited = heard;
        else this.heardEdits.delete(id);
      }
      if (edited) meta[id] = edited;
    }
    this.noteMeta = meta;
    cb(meta);
  }

  /** The stamps last published, and those the channel brought since a listing. */
  private noteMeta: Record<string, NoteLastEdited> = {};
  private readonly heardEdits = new Map<string, NoteLastEdited>();

  /** "Last edited by" stamps the vault channel brought: no listing is needed. */
  applyNoteEdits(edits: ReadonlyArray<NoteLastEdited & { docId: string }>): void {
    const meta = { ...this.noteMeta };
    for (const { docId, userId, name, at } of edits) {
      const known = meta[docId];
      if (known && Date.parse(known.at) > Date.parse(at)) continue;
      meta[docId] = { userId, name, at };
      this.heardEdits.set(docId, meta[docId]);
    }
    this.noteMeta = meta;
    this.onNoteMeta?.(meta);
  }

  /**
   * Publish the server's item colors, keyed by vault-relative path.
   *
   * Whole-map replacement, like {@link publishNoteMeta}: a folder whose color was
   * cleared by a teammate has no row here, and merging would keep it tinted
   * forever on this machine.
   */
  private publishColors(
    serverFolders: RegisteredFolder[],
    serverNotes: RegisteredNote[],
  ): void {
    const cb = this.onColors;
    if (!cb) return;
    const colors: Record<string, string> = {};
    for (const f of serverFolders) if (f.color) colors[f.path] = f.color;
    for (const n of serverNotes) {
      const rp = noteRelPath(n);
      if (rp && n.color) colors[rp] = n.color;
    }
    cb(colors);
  }

  /** A retired registry must never be rebound, even by suspended work. */
  private retired = false;

  /** End this instance permanently. Suspended work can never adopt a new scope. */
  retire(): void {
    this.retired = true;
    this.reset();
    this.setInboundHost(null);
    this.setMapListener(null);
    this.setNoteMetaListener(null);
    this.setColorListener(null);
    this.setFailureListener(null);
    this.setPushedListener(null);
  }

  /** Clear cached state. Session teardown must use retire(), then a new instance. */
  reset(): void {
    // Synchronously first: a pending flush must never outlive the vault.
    this.checkpoint?.dispose();
    this.checkpoint = null;
    this.primedConfig = null;
    this.serverVaultId = null;
    this.organizationId = null;
    this.serverUrl = undefined;
    this.passDrift = null;
    this.byPath.clear();
    this.byDocId.clear();
    this.byPathCi = null;
    // Paths, so they belong to the vault we are leaving.
    this.aliasPaths.clear();
    this.hiddenPaths.clear();
    this.revokedKept.clear();
    this.changedSinceIndex.clear();
    this.deletedPaths.clear();
    this.deletedDocIds.clear();
    this.heldRefused.clear();
    this.orphanRepulls = 0;
    this.folderByPath.clear();
    this.noteMeta = {};
    this.heardEdits.clear();
    this.revokedFolders.clear();
    this.noWriteFolderRefusals.clear();
    // Server ids for vault A's binaries name nothing in vault B.
    this.fileByPath.clear();
    this.filesConfirmed.clear();
    this.fileBases.clear();
    this.adoptedFiles = false;
    this.attachmentBases.clear();
    this.spellings.clear();
    this.spellingRefused.clear();
    this.spellingActedAt = 0;
    this.pushed.clear();
    this.ackedSvs.clear();
    this.serverTombstones.clear();
    this.lastListed = null;
    this.seenOnDisk = null;
    this.leftFolders.clear();
    this.createClashes.clear();
    // A surviving baseline is exactly the cross-vault confusion this method
    // exists to prevent — it would tell vault B that vault A's notes moved.
    this.baselineDocs.clear();
    this.authoredDocs.clear();
    this.authoredBy = null;
    this.baselineVaultId = null;
    this.failed = [];
    this.limitReached = null;
    this.accountReadOnly = false;
    // Paths, so they belong to the vault we are leaving — and a stale entry would
    // suppress the next vault's first watcher event for the same relative path.
    this.materialized.clear();
    this.materializedByKey.clear();
    this.ownMoves.clear();
    this.ownDeletes.clear();
    this.askedDeletes.clear();
    this.ownRemovals.clear();
    this.unhydratedPlaceholders.clear();
    this.parkedDocs.clear();
    this.parkedFiles.clear();
    this.frozenFiles.clear();
    // The identical-config memo (see {@link writeConfig}) is only honest while
    // this registry is the last thing that wrote `.context/config.json`. A
    // teardown ends that: `store.clearVaultStamp` writes the same file through
    // `ipc.setVaultConfig`, and deleting `.context/` by hand (a documented dev
    // habit) rewrites it to nothing — either way a surviving memo would make the
    // next identical write a no-op and leave the doc-id map unpersisted.
    this.lastWrittenConfig = null;
    // Retired, never unbound (#304): a pass still awaiting when the vault
    // switches must resume to `stale() === true` and an epoch Rust rejects.
    // Nulling `bound` read as "fresh, unpinned" and let vault A's pass finish
    // against vault B. Teardown runs before the scope manager's `end()`, so the
    // old scope may still answer `isCurrent()`; the sentinel never does.
    // `primeLocal` / `reconcileNow` rebind to the current scope.
    this.bound = this.bound ? retiredScope(this.bound) : null;
    this.progress = nullProgressSink;
  }

  /** True when this registry's contents belong to a vault that is no longer the
   *  open one. Bail silently — "the user moved on" is not an error. */
  private stale(): boolean {
    if (this.retired) return true;
    if (this.bound != null && !this.bound.isCurrent()) return true;
    // A vanished vault root (#221) is the same answer for a different reason:
    // whatever this pass meant to write belongs to a folder that is not there.
    return this.host?.structurePaused?.() === true;
  }

  /**
   * What the last structure pass saw that it could not explain (#221):
   * `missingMapped` notes this device already knew by path whose files are no
   * longer on disk (re-materialized from the server), and `unmappedLocal` files
   * on disk the server has never seen (registered as new). Both at once, on the
   * first pass after a vault opens, is what a rename, move or delete made while
   * the app was closed looks like. Reported only; the pass acts as it always did.
   */
  lastPassDrift(): { missingMapped: number; unmappedLocal: number } | null {
    return this.passDrift;
  }

  /**
   * Where to report progress. Silenced once this registry's contents are stale.
   *
   * This class is a process singleton, so a newer `enable` for ANOTHER vault will
   * already have replaced `this.progress` with that vault's reporter by the time a
   * reconcile for the vault we left reaches its next checkpoint. Emitting through
   * the raw field would then pour vault A's counts into vault B's progress bar.
   */
  private get sink(): SyncProgressSink {
    return this.stale() ? nullProgressSink : this.progress;
  }

  /** `expectedEpoch` to pin vault-relative IPC to: the epoch of the vault these
   *  contents came from, so Rust refuses any call that outlives it. */
  private epoch(): number | null {
    return this.bound?.vaultEpoch ?? null;
  }

  /** Server doc mapping for a note's vault-relative path, if registered. */
  /** Did the server answer `not_readable` for this path? A note there is
   *  hidden from this user, whatever is still on disk (#408). */
  isHiddenNotePath(relPath: string): boolean {
    return this.isHiddenPath(relPath);
  }

  getMapping(relPath: string): DocMapping | null {
    return this.byPath.get(relPath) ?? null;
  }

  /**
   * {@link getMapping}, but tolerant of a case-different spelling.
   *
   * `byPath` is keyed by the path the SERVER says a doc lives at (see
   * `registerNote`), while the sidebar and the editor know a note by its DISK
   * spelling. On macOS/Windows those are the same file even when they disagree
   * about case, so an exact `Map.get` can miss a note that is perfectly well
   * mapped — which used to leave a teammate's presence dot homeless on the
   * receiving side and made the sender announce nothing on the sending side
   * (#125).
   *
   * Hot path (`peersForNode` runs per sidebar row, per render): an exact hit
   * costs one `Map.get` and never touches the folded index; the O(n) build
   * behind `canonicalNotePath` happens only on a genuine miss, is cached, and
   * is invalidated once per mutation batch by `notifyMapChanged`.
   */
  getMappingCi(relPath: string): DocMapping | null {
    const exact = this.byPath.get(relPath);
    if (exact) return exact;
    const canonical = this.canonicalNotePath(relPath);
    return canonical ? (this.byPath.get(canonical) ?? null) : null;
  }

  /** Vault-relative path for a docId, if mapped (reverse of getMapping). */
  pathForDocId(docId: string): string | null {
    return this.byDocId.get(docId) ?? null;
  }

  /**
   * Was `relPath` created by this device's own materialize step, and is its
   * watcher echo still owed? Consumes the entry, so the SECOND event for the
   * path (a real external edit) is treated normally.
   */
  consumeMaterialized(relPath: string): boolean {
    if (this.materialized.delete(relPath)) {
      this.materializedByKey.delete(echoKey(relPath));
      return true;
    }
    // The OS may report our write under its own spelling: another case, NFD on
    // macOS, or (Windows) trailing dots/spaces stripped. Still our echo.
    const original = this.materializedByKey.get(echoKey(relPath));
    if (original === undefined || !this.materialized.delete(original)) return false;
    this.materializedByKey.delete(echoKey(relPath));
    return true;
  }

  /**
   * Record a path THIS device just wrote, so its watcher echo is recognised as
   * ours (see {@link materialized}).
   *
   * Public because the binary sync materializes too: a tree binary a teammate
   * dropped lands here as a blob written straight to disk, and its echo must
   * not be mistaken for an external edit any more than a note placeholder's is.
   */
  markMaterialized(relPath: string): void {
    // Bounded: an echo that never arrives (the write was outside the watcher's
    // window, the vault was closed) would otherwise pin the entry forever. A
    // vault's worth of placeholders is the natural high-water mark, so a set an
    // order of magnitude past that is stale by definition.
    if (this.materialized.size > 20_000) {
      this.materialized.clear();
      this.materializedByKey.clear();
    }
    this.materialized.add(relPath);
    this.materializedByKey.set(echoKey(relPath), relPath);
    // The file is back, written by us: a later removal of it is news again.
    this.ownRemovals.delete(echoKey(relPath));
    this.clearPendingPath(relPath);
  }

  /** Drop a deferred materialization: its file now exists (or was meant to go). */
  private clearPendingPath(relPath: string): void {
    if (this.pendingFromBootstrap.size === 0) return;
    const key = pathKey(relPath);
    const docId = this.pendingFromBootstrap.get(key);
    if (docId === undefined) return;
    this.pendingFromBootstrap.delete(key);
    this.pendingFromBootstrapByDoc.delete(docId);
    this.arrivedAt.set(docId, relPath);
  }

  /**
   * Where a deferred note's file was just created, until the next pass reads
   * the disk (see {@link settleArrivals}).
   */
  private readonly arrivedAt = new Map<string, string>();

  /**
   * A deferred note's text arrives beside the pulls, so its file can be created
   * AFTER a pass read the disk. When that same pass follows a rename of the
   * note, it saw no file to move: it wrote an empty one at the new name, and the
   * real one stayed behind at the old name for good (a note made and renamed
   * within a few seconds, as everyone names a new note). Move it instead.
   * Returns the paths that now have their file.
   */
  private async settleArrivals(): Promise<string[]> {
    const landed: string[] = [];
    for (const [docId, at] of [...this.arrivedAt]) {
      const to = this.pathForDocId(docId);
      if (!to || samePath(to, at)) continue;
      this.arrivedAt.delete(docId);
      if (this.stopRun()) break;
      // The old name may be another note's by now.
      const holder = this.getMapping(at)?.docId;
      if ((holder && holder !== docId) || this.unmaterializable.skip(to)) continue;
      const there = await ipc.noteExists(at, this.epoch()).catch(() => false);
      if (!there || this.stale()) continue;
      this.movedNow.set(docId, null);
      await this.host?.releaseDoc(docId);
      if (this.stale()) break;
      this.noteOwnMove(at, to);
      try {
        await ipc.renamePath(at, to, this.epoch());
        this.movedNow.delete(docId); // the mapping already says `to`
        this.host?.notePathChanged(docId, at, to);
        landed.push(to);
      } catch (e) {
        this.movedNow.delete(docId);
        this.forgetOwnMove(at, to);
        if (ipc.isVaultMismatch(e)) break;
        console.warn(`[registry] moving ${at} to ${to} failed`, e);
      }
    }
    return landed;
  }

  /** The same, for a file created while a pass was already past its own look. */
  settleArrivalsSoon(): void {
    const step = async () => (this.stale() ? false : (await this.settleArrivals()).length > 0);
    this.pullChain = this.pullChain.then(step, step).then(
      () => false,
      () => false,
    );
  }

  /**
   * The deferred path of `docId`, or null when no placeholder is pending for
   * it in THIS vault. Content arriving for such a doc creates the file with its
   * text (`deferredArrival.ts`); `markMaterialized` then clears the entry.
   */
  deferredPathFor(docId: string): string | null {
    if (this.pendingFromBootstrapEpoch !== this.epoch()) return null;
    return this.pendingFromBootstrapByDoc.get(docId) ?? null;
  }

  /** Deferred server-only notes still waiting for their bootstrap page (PR4). */
  pendingFromBootstrapCount(): number {
    return this.pendingFromBootstrap.size;
  }

  /**
   * Did the registry itself move a file off or onto `relPath` moments ago (see
   * {@link ownMoves})? Such a path is never a user delete and never one half of
   * a user rename. Not consumed: the watcher may report the path more than once,
   * so entries simply age out.
   */
  isOwnMove(relPath: string): boolean {
    const entry = this.ownMoves.get(pathKey(relPath));
    if (entry === undefined) return false;
    if (Date.now() - entry.at > OWN_MOVE_TTL_MS) {
      this.ownMoves.delete(pathKey(relPath));
      return false;
    }
    return true;
  }

  /**
   * Did the registry move a file AWAY from `relPath` moments ago? Only that
   * side's removal is ours. The path a move put a file ONTO is the person's
   * file again at once: deleting it is a real delete (a refused rename put
   * back, then deleted, must still be put back if the server refuses).
   */
  isOwnMoveSource(relPath: string): boolean {
    return this.isOwnMove(relPath) && this.ownMoves.get(pathKey(relPath))?.source === true;
  }

  /**
   * The file an own move put onto `relPath` has left it again (the watcher
   * found the path empty): whatever arrives there next is the person's, not
   * our move's echo, so the mark ends now instead of aging out. Without this,
   * a note moved away and straight back within {@link OWN_MOVE_TTL_MS} was not
   * paired as a rename: the old path went out as a delete and the words came
   * back under a new id (2026-11-28). Source marks are left alone.
   */
  releaseOwnMoveTarget(relPath: string): void {
    const entry = this.ownMoves.get(pathKey(relPath));
    if (entry !== undefined && entry.source === false) this.ownMoves.delete(pathKey(relPath));
  }

  /**
   * Did this device delete `relPath`, or a folder above it, in-app within
   * {@link OWN_DELETE_TTL_MS}? Not consumed, entries age out.
   */
  isOwnDelete(relPath: string): boolean {
    return this.ownDeleteExpiry(relPath) !== null;
  }

  /** When the youngest own-delete mark covering `relPath` ages out, or null. */
  private ownDeleteExpiry(relPath: string): number | null {
    if (this.ownDeletes.size === 0) return null;
    const now = Date.now();
    const parts = pathKey(relPath).split("/");
    let until: number | null = null;
    for (let i = parts.length; i > 0; i--) {
      const key = parts.slice(0, i).join("/");
      const at = this.ownDeletes.get(key);
      if (at === undefined) continue;
      if (now - at > OWN_DELETE_TTL_MS) {
        this.ownDeletes.delete(key);
        continue;
      }
      until = Math.max(until ?? 0, at + OWN_DELETE_TTL_MS);
    }
    return until;
  }

  /**
   * Did this registry remove `relPath` from disk itself within
   * {@link OWN_REMOVAL_TTL_MS} (see {@link ownRemovals})? Such a removal is
   * never a user delete: not a note delete, not a file delete, not a folder
   * delete, and never half of a rename. Not consumed (the watcher may report a
   * path more than once); the entry ends when the file is written back
   * (`markMaterialized`, {@link forgetOwnRemoval}) or ages out.
   */
  /**
   * Notes this pass moved for a teammate, docId → where the file is NOW (null
   * while the move itself runs). The mapping names the old path until the pass
   * ends, and a teammate's text arriving in between was written there: the old
   * file came back, and the moved one stayed as it was (a new note named and
   * then filled stayed empty on everyone else's computer).
   */
  private readonly movedNow = new Map<string, string | null>();

  /** Its file is changing place this moment: hold what arrives for it. */
  isBeingMoved(docId: string): boolean {
    return this.movedNow.get(docId) === null;
  }

  /** Where the note's file is, also between a move and the end of its pass. */
  filePathForDocId(docId: string): string | null {
    return this.movedNow.get(docId) ?? this.pathForDocId(docId);
  }

  /** Whether this pass is removing `docId` right now (see {@link removingDocs}). */
  isBeingRemoved(docId: string): boolean {
    return this.removingDocs.has(docId);
  }

  isOwnRemoval(relPath: string): boolean {
    if (this.ownRemovals.size === 0) return false;
    const k = echoKey(relPath);
    const at = this.ownRemovals.get(k);
    if (at === undefined) return false;
    if (Date.now() - at > OWN_REMOVAL_TTL_MS) {
      this.ownRemovals.delete(k);
      return false;
    }
    return true;
  }

  /**
   * Mark paths this registry (or the blob mirror on its behalf) is ABOUT to
   * remove from disk. Before the removal, never after: the watcher's debounce
   * is 150 ms and the mark has to be in place when the echo is read.
   */
  markOwnRemovals(paths: readonly string[]): void {
    if (paths.length === 0) return;
    const now = Date.now();
    // Bounded by AGE, never by clearing: a revocation of 30,000 notes must not
    // wipe the marks of the chunks whose echoes have not arrived yet.
    if (this.ownRemovals.size > 20_000) {
      for (const [k, at] of this.ownRemovals) if (now - at > OWN_REMOVAL_TTL_MS) this.ownRemovals.delete(k);
    }
    for (const p of paths) this.ownRemovals.set(echoKey(p), now);
  }

  /** The file is on disk again (a watcher event said so): its removal is over. */
  forgetOwnRemoval(relPath: string): void {
    if (this.ownRemovals.size === 0) return;
    this.ownRemovals.delete(echoKey(relPath));
  }

  /** Mark in-app deletes as this device's own (see {@link ownDeletes}). */
  markOwnDeletes(paths: readonly string[]): void {
    if (this.ownDeletes.size > 20_000) this.ownDeletes.clear();
    const now = Date.now();
    for (const p of paths) this.ownDeletes.set(pathKey(p), now);
  }

  /**
   * Paths the person asked to delete in the app, path key → when. Unlike
   * {@link ownDeletes} never set for something that merely left the disk, so
   * the file queue can tell "delete these forty files" from a disk that went
   * away (`BinaryDeleteDeps.askedToDelete`).
   */
  private askedDeletes = new Map<string, number>();

  /** The person is deleting these in the app (the sidebar, before anything goes). */
  noteAskedDeletes(paths: readonly string[]): void {
    const now = Date.now();
    for (const [k, at] of this.askedDeletes) if (now - at > ASKED_DELETE_TTL_MS) this.askedDeletes.delete(k);
    for (const p of paths) this.askedDeletes.set(pathKey(p), now);
  }

  /** Refused or failed: these stay, so a disk that goes away later is judged as
   *  usual instead of counting as this delete. */
  forgetAskedDeletes(paths: readonly string[]): void {
    for (const p of paths) this.askedDeletes.delete(pathKey(p));
  }

  /**
   * Did the person ask for `relPath` (or a folder above it) to be deleted?
   * `"with-folder"`: the folder is already deleted on the server, and what was
   * in it went with it.
   */
  askedToDelete(relPath: string): "with-folder" | "itself" | null {
    if (this.askedDeletes.size === 0) return null;
    const now = Date.now();
    const parts = relPath.split("/");
    let asked: "itself" | null = null;
    for (let i = parts.length; i > 0; i--) {
      const path = parts.slice(0, i).join("/");
      const at = this.askedDeletes.get(pathKey(path));
      if (at === undefined || now - at > ASKED_DELETE_TTL_MS) continue;
      if (i < parts.length && !this.folderByPath.has(path)) return "with-folder";
      asked = "itself";
    }
    return asked;
  }

  private unmarkOwnDelete(path: string): void {
    this.ownDeletes.delete(pathKey(path));
  }

  /** The registry is moving a file `from` → `to` on this disk. */
  private noteOwnMove(from: string, to: string): void {
    // Expired marks go first; clearing everything instead dropped the marks of
    // the move still running (a 10,000-note folder move crosses 20,000).
    if (this.ownMoves.size > 20_000) {
      const now = Date.now();
      for (const [k, e] of this.ownMoves) if (now - e.at > OWN_MOVE_TTL_MS) this.ownMoves.delete(k);
      if (this.ownMoves.size > 200_000) this.ownMoves.clear();
    }
    const at = Date.now();
    this.ownMoves.set(pathKey(from), { at, source: true });
    this.ownMoves.set(pathKey(to), { at, source: false });
  }

  /** A move that did not happen marks nothing as ours. */
  private forgetOwnMove(from: string, to: string): void {
    this.ownMoves.delete(pathKey(from));
    this.ownMoves.delete(pathKey(to));
  }

  markUnhydratedPlaceholder(docId: string): void {
    this.unhydratedPlaceholders.add(docId);
    this.checkpoint?.touch();
  }

  clearUnhydratedPlaceholder(docId: string): void {
    if (!this.unhydratedPlaceholders.delete(docId)) return;
    this.checkpoint?.touch();
  }

  isUnhydratedPlaceholder(docId: string): boolean {
    return this.unhydratedPlaceholders.has(docId);
  }

  // ---- Tree binaries (PR3 Stage A) ---------------------------------------
  //
  // A `files` row is NOT a note: no Y.Doc, no bridge, no content upload. The
  // only thing this map buys is the doc_id the blob store stamps on the bytes,
  // which is what makes a binary obey its folder's share instead of the path
  // heuristic. Kept beside the note map only because both belong to the vault
  // and both travel in `.context/config.json`.

  /** The server `files` id this device registered for a tree binary, if any. */
  getFileId(relPath: string): string | null {
    return this.fileByPath.get(relPath) ?? null;
  }

  /** Every tree binary this device has a `files` id for — the binary half of
   *  the evidence a folder moved outside the app is paired by
   *  (`docSession.drainFolderMoves`). */
  mappedFiles(): Array<{ fileId: string; relPath: string }> {
    return [...this.fileByPath].map(([relPath, fileId]) => ({ fileId, relPath }));
  }

  /**
   * Remember a registered tree binary and queue the config write.
   *
   * `authored` means THIS device put the bytes there. It is retained in config
   * for compatibility with older clients; current removal policy does not
   * exempt the uploader. A DOWNLOAD calls this with `authored` off.
   */
  setFileId(
    relPath: string,
    id: string,
    opts: { authored?: boolean; createdBy?: string | null } = {},
  ): void {
    if (this.stale()) return;
    const me = this.host?.localUserId?.() ?? null;
    if (opts.authored || (me !== null && opts.createdBy === me)) this.claimAuthorship(id);
    if (this.fileByPath.get(relPath) === id) return;
    // A pass whose listings were read before a followed move finished names
    // the OLD path again. The id already lives at the path the move put it on;
    // mapping it back made the old name's watcher echo look like this user
    // deleting the file, and the delete queue removed it for everyone.
    if (this.isOwnMoveSource(relPath)) {
      for (const [p, other] of this.fileByPath) if (other === id && !samePath(p, relPath)) return;
      // Another file lives here now: deleting it is the person's own delete.
      this.ownMoves.delete(pathKey(relPath));
    }
    this.fileByPath.set(relPath, id);
    this.persist();
    markAccessTreeStale();
  }

  /** Add one doc to the persisted authorship list, claiming the list for this
   *  user first — the same guard `learnAuthorship` makes, and for the same
   *  reason: a list learned under one account says nothing about another. */
  private claimAuthorship(docId: string): void {
    const me = this.host?.localUserId?.() ?? null;
    if (me === null) return;
    if (this.authoredBy !== me) {
      this.authoredBy = me;
      this.authoredDocs.clear();
    }
    if (this.authoredDocs.has(docId)) return;
    this.authoredDocs.add(docId);
    this.persist();
  }

  private fileMovedListener: ((from: string, to: string, id: string) => void) | null = null;

  /** Told of every registration that moved with its file (see {@link moveFileId}). */
  setFileMovedListener(fn: ((from: string, to: string, id: string) => void) | null): void {
    this.fileMovedListener = fn;
  }

  /** A folder moved with its files. Untold, the blob mirror kept each old path:
   *  a new file made there later was taken for the one that had moved away. */
  private tellFilesMoved(was: ReadonlyMap<string, string>): void {
    if (!this.fileMovedListener) return;
    const from = new Map([...was].map(([p, id]) => [id, p] as const));
    for (const [to, id] of this.fileByPath) {
      const old = from.get(id);
      if (old !== undefined && old !== to) this.fileMovedListener(old, to, id);
    }
  }

  /** Drop one path's id mapping and nothing else: the same `files` id lives on
   *  at another path, so its confirmation and base stay with it. */
  forgetStaleFilePath(relPath: string): void {
    if (this.stale()) return;
    if (this.fileByPath.delete(relPath)) this.persist();
  }

  /** Forget a tree binary whose file is gone (the delete queue drained it), so
   *  a path re-used later registers afresh instead of adopting a dead id. */
  forgetFileId(relPath: string): void {
    if (this.stale()) return;
    this.dropFileId(relPath);
  }

  /** {@link forgetFileId} without the vault-change guard, for a caller that has
   *  ALREADY removed this vault's file: the id must not outlive its bytes even
   *  when the vault changed during the removal. `persist` still refuses then. */
  private dropFileId(relPath: string): void {
    const id = this.fileByPath.get(relPath);
    if (!this.fileByPath.delete(relPath)) return;
    // The row is gone, so the claim about its bytes goes with it. Leaving it
    // behind would let a path re-used later inherit a confirmation that was
    // made about a different file's content.
    if (id) {
      this.filesConfirmed.delete(id);
      this.fileBases.delete(id);
    }
    this.persist();
  }

  /** The sha256 this device last agreed with the server on for a `files` id —
   *  the base of the blob mirror's three-way decision. */
  getFileBase(docId: string): string | null {
    return this.fileBases.get(docId) ?? null;
  }

  /**
   * Has the blob mirror matched this folder's files with the server's once?
   * From then on every synced file here has an id, so a file without one is
   * new, never an old copy of what the server holds. A config from before this
   * was recorded counts as matched when it agreed on any file.
   */
  filesAdopted(): boolean {
    return this.adoptedFiles;
  }

  markFilesAdopted(): void {
    if (this.stale() || this.adoptedFiles) return;
    this.adoptedFiles = true;
    this.persist();
  }

  /** Give a NEW local file (no `files` id) another name, marked as our own
   *  move: the name it leaves is a teammate's file, never deleted by this. */
  async setAsideFile(from: string, to: string): Promise<void> {
    if (this.stale()) throw new Error("vault changed");
    this.noteOwnMove(from, to);
    try {
      await ipc.renamePath(from, to, this.epoch());
    } catch (e) {
      this.forgetOwnMove(from, to);
      throw e;
    }
  }

  /** The agreed sha + origin of an `attachments/` drop (#408), or null. */
  getAttachmentBase(relPath: string): { sha: string; origin: AttachmentOrigin } | null {
    return this.attachmentBases.get(relPath) ?? null;
  }

  /** Record what this device and the server agree an `attachments/` drop holds.
   *  An `up` origin is sticky for the same bytes: a later listing match never
   *  downgrades this device's own upload into a removable download. */
  setAttachmentBase(relPath: string, sha256: string, origin: AttachmentOrigin): void {
    if (this.stale() || !relPath || !sha256) return;
    const cur = this.attachmentBases.get(relPath);
    if (cur && cur.sha === sha256 && (cur.origin === origin || cur.origin !== "down")) return;
    this.attachmentBases.set(relPath, { sha: sha256, origin });
    this.persist();
  }

  /** Forget an `attachments/` drop's base (the file left this disk). */
  forgetAttachmentBase(relPath: string): void {
    if (this.stale() || !this.attachmentBases.delete(relPath)) return;
    this.persist();
  }

  /** Record that this device and the server agree on these bytes for `docId`. */
  setFileBase(docId: string, sha256: string): void {
    if (this.stale()) return;
    if (!docId || !sha256 || this.fileBases.get(docId) === sha256) return;
    this.fileBases.set(docId, sha256);
    this.persist();
  }

  /**
   * Move this device's NEW work (unmapped notes and files, see `applyInbound`)
   * out of folders a teammate moved, into the same place under each folder's new
   * path. The deepest moved folder that holds a path decides where it goes.
   * True when anything moved.
   */
  private async carryNewWorkIntoMovedFolders(
    plan: InboundPlan,
    notes: readonly TreeNode[],
    binaries: readonly string[],
    knownFiles: ReadonlySet<string>,
  ): Promise<boolean> {
    const moves = [...(plan.movedFolders ?? [])].sort((a, b) => b.from.length - a.from.length);
    const destOf = (p: string): string | null => {
      const key = pathKey(p);
      const mf = moves.find((m) => key.startsWith(pathKey(m.from) + "/"));
      return mf ? mf.to + p.slice(mf.from.length) : null;
    };
    const handled = new Set<string>([
      ...plan.renames.map((r) => pathKey(r.from)),
      ...plan.trash.map((t) => pathKey(t.path)),
    ]);
    const fresh = (p: string): boolean =>
      !handled.has(pathKey(p)) &&
      !plan.suppress.has(p) &&
      !this.inboundSuppressed.has(p) &&
      !this.deletedPaths.has(pathKey(p)) &&
      !this.isOwnDelete(p) &&
      !this.isOwnRemoval(p);
    const candidates = [
      ...notes.map((n) => n.path).filter((p) => !this.byPath.has(p) && fresh(p)),
      ...binaries.filter((p) => !knownFiles.has(p) && !this.fileByPath.has(p) && fresh(p)),
    ];
    let moved = false;
    for (const from of candidates) {
      if (this.stopRun() || this.stale()) break;
      const to = destOf(from);
      if (!to || this.unmaterializable.skip(to)) continue;
      this.noteOwnMove(from, to);
      try {
        await ipc.renamePath(from, to, this.epoch());
        moved = true;
        console.info(`[registry] ${from} → ${to} (made here in a folder a teammate moved; following the folder)`);
      } catch (e) {
        this.forgetOwnMove(from, to);
        if (ipc.isVaultMismatch(e)) return moved;
        console.info(`[registry] couldn't carry ${from} into the moved folder`, e);
      }
    }
    return moved;
  }

  /**
   * Follow a teammate's move of a tree binary on THIS disk: `from` → `to`,
   * keeping its `files` id, marked as our own move so the watcher's echo is
   * never read as a delete or a new file. A destination already taken, or a
   * file already gone, leaves everything as it was. True when it moved.
   */
  async followFileMove(from: string, to: string): Promise<boolean> {
    if (this.stale() || samePath(from, to) || !this.fileByPath.has(from)) return false;
    const id = this.fileByPath.get(from);
    this.noteOwnMove(from, to);
    try {
      await ipc.renamePath(from, to, this.epoch());
    } catch (e) {
      if (!ipc.isVaultMismatch(e)) console.info(`[registry] couldn't follow the move ${from} → ${to}`, e);
      return false;
    }
    // Released while the rename ran: the blob pass removed this file because
    // the server deleted it (or access went). Its removal found nothing at
    // `from`, so the bytes now sit at `to` with no id, and the next pass
    // uploaded them as a NEW file: a teammate's delete came back.
    if (this.fileByPath.get(from) !== id) {
      this.markOwnRemovals([to]);
      try {
        await ipc.deleteFile(to, this.epoch());
        console.info(`[registry] ${to} was removed on the server while following its move — removed here too`);
      } catch (e) {
        if (!ipc.isVaultMismatch(e)) console.warn(`[registry] couldn't remove ${to} after a raced move`, e);
      }
      return false;
    }
    this.moveFileId(from, to);
    console.info(`[registry] ${from} → ${to} (moved by a teammate; keeping the file id)`);
    return true;
  }

  /** Move a registration with its file — a rename done outside the app, where
   *  the server row moved rather than died (`binaryDeletes.applyRename`). */
  moveFileId(from: string, to: string): void {
    if (this.stale()) return;
    const id = this.fileByPath.get(from);
    if (!id) return;
    this.fileByPath.delete(from);
    this.fileByPath.set(to, id);
    this.fileMovedListener?.(from, to, id);
    // `filesConfirmed` is keyed by doc_id precisely so a move needs no entry of
    // its own: the row travelled, and so did what we know about its bytes.
    this.persist();
  }

  /**
   * THIS device has confirmed the server holds this path's bytes.
   *
   * The one signal that makes a tree binary removable — see
   * {@link removeRevokedBinary}. Only the blob mirror may call it, and only
   * from a position where the server's possession is a fact rather than an
   * inference: a completed upload, a download (the bytes came FROM there), an
   * intent that deduped onto an existing row, or a listing whose sha matches
   * this file's. Registering a row is NOT one of those positions.
   *
   * Keyed by doc_id, not path, so a rename carries it (see {@link moveFileId}).
   */
  confirmFileBytes(relPath: string): void {
    if (this.stale()) return;
    const id = this.fileByPath.get(relPath);
    if (!id || this.filesConfirmed.has(id)) return;
    this.filesConfirmed.add(id);
    this.persist();
  }

  /** Has this device confirmed the server holds this doc's bytes? */
  fileBytesConfirmed(docId: string): boolean {
    return this.filesConfirmed.has(docId);
  }

  /**
   * Every tree binary's server `files` id — what the vault channel's `hello`
   * announces so `ready.revoked` can name a revoked binary.
   *
   * CONFIRMED rows only. The server names a revocation by intersecting this
   * claim with its readable set, so announcing a row whose bytes never left
   * this device would invite an answer we must refuse anyway — and refusing it
   * is not free: every `ready.revoked` re-stamps the ACL-authority clock
   * (`docSession.aclChangedAt`), so a permanently unconfirmable file (a Free
   * vault's standalone binary, one over the blob ceiling, one behind a full
   * quota) would hold the wholesale-removal window open for every OTHER doc on
   * every reconnect. Not claiming it ends the loop at the source; the guard in
   * {@link removeRevokedBinary} is the belt to this pair of braces.
   */
  fileDocIds(): string[] {
    return [...this.fileByPath.values()].filter((id) => this.filesConfirmed.has(id));
  }

  /**
   * The same map inverted, doc_id → path, for the inbound plan's binary pass.
   * Last one wins on the (impossible-by-construction) duplicate id.
   *
   * Deliberately NOT filtered by {@link filesConfirmed}, unlike
   * {@link fileDocIds}. The two rails do different jobs: not claiming a row
   * stops the server asking, while planning one and REFUSING it is what makes
   * the refusal visible (`removeRevokedBinary` records it, so Vault Health can
   * say a file stayed and why). Filtering here as well would silently drop a
   * doc the server named some other way — a live `drop`, or a name that
   * outlived the confirmation — and silence is the one thing this path must
   * not produce.
   */
  localFiles(): Map<string, string> {
    const byDocId = new Map<string, string>();
    for (const [rp, id] of this.fileByPath) byDocId.set(id, rp);
    return byDocId;
  }

  /** Adopt a `files` map read from `.context/config.json`, plus the subset of
   *  its ids whose bytes this device once confirmed. An older config has no
   *  such key and every row loads UNCONFIRMED — the safe direction: the next
   *  pass whose listing matches the file's sha confirms it without moving a
   *  byte (`AttachmentSync.pass`). */
  private adoptConfigFiles(
    files: Record<string, string>,
    confirmed: readonly string[],
    bases: Record<string, string> = {},
  ): void {
    for (const [rp, id] of Object.entries(files)) {
      if (typeof id === "string" && id) this.fileByPath.set(rp, id);
    }
    for (const id of confirmed) if (typeof id === "string" && id) this.filesConfirmed.add(id);
    for (const [id, sha] of Object.entries(bases)) {
      if (id && typeof sha === "string" && sha) this.fileBases.set(id, sha);
    }
  }

  private adoptSpellings(rec: VaultSyncConfig["spellings"]): void {
    if (!rec || typeof rec !== "object") return;
    for (const [id, name] of Object.entries(rec)) {
      if (id && typeof name === "string" && name) this.spellings.set(id, name);
    }
  }

  private adoptAttachmentBases(rec: VaultSyncConfig["attachmentBases"]): void {
    if (!rec || typeof rec !== "object") return;
    for (const [rp, v] of Object.entries(rec)) {
      if (!rp || !v || typeof v.sha !== "string" || !v.sha) continue;
      if (v.origin !== "up" && v.origin !== "down" && v.origin !== "kept") continue;
      this.attachmentBases.set(rp, { sha: v.sha, origin: v.origin });
    }
  }

  /** Adopt a bootstrap cursor read from `.context/config.json`, under the same
   *  collection guard everything else here is adopted under. */
  private adoptBootstrap(cfg: VaultSyncConfig, vaultId: string): void {
    const saved = cfg.bootstrap;
    this.bootstrapState =
      saved && saved.serverVaultId === vaultId && typeof saved.sessionId === "string"
        ? saved
        : null;
  }

  /** All mapped doc ids (for the vault sync engine's initial doc set). */
  allDocIds(): string[] {
    return [...this.byDocId.keys()];
  }

  /** Every note whose local CRDT and disk base must survive a garbage sweep:
   *  the mapped ones AND the ones the sync rules set aside (#401). A hidden
   *  note has no index row, so without this the sweep deleted its history
   *  and disk base, and when the rule went the server text was written over
   *  whatever had been typed into the file meanwhile. */
  crdtKeepIds(): string[] {
    return [...this.byDocId.keys(), ...this.parkedDocs.keys()];
  }

  /** Every mapped note as {docId, relPath} — the bulk upload's work list. */
  mappedNotes(): Array<{ docId: string; relPath: string }> {
    return [...this.byDocId].map(([docId, relPath]) => ({ docId, relPath }));
  }

  /** Read-only census of the last reconciled server registry for Health. */
  healthInventory(): {
    hasServerVault: boolean;
    notePaths: string[];
    folderPaths: string[];
    filePaths: string[];
  } {
    return {
      hasServerVault: this.serverVaultId != null,
      notePaths: [...this.byPath.keys()].sort(),
      folderPaths: [...this.folderByPath.keys()].sort(),
      filePaths: [...this.fileByPath.keys()].sort(),
    };
  }

  /** Server folder id for a folder's vault-relative path, if registered. */
  getFolderId(relPath: string): string | null {
    return this.folderByPath.get(relPath) ?? null;
  }

  /**
   * Every mapped folder, note and tree file as id → path. The sidebar tree is
   * lazy (an unexpanded folder has no children), so a lock check made away from
   * the sidebar resolves ids here instead (`locks.ts lockScopesByPath` index).
   */
  idToPathIndex(): Map<string, string> {
    const out = new Map<string, string>();
    for (const [rp, id] of this.folderByPath) out.set(id, rp);
    for (const [rp, m] of this.byPath) out.set(m.docId, rp);
    for (const [rp, id] of this.fileByPath) out.set(id, rp);
    return out;
  }

  /**
   * Persist an item's accent color on the server row behind `relPath`.
   *
   * Resolves folder-first, then note. Returns false when the path isn't mapped
   * (a local-only vault, or a file registered a moment ago) — the caller keeps
   * its optimistic local value rather than reporting a failure the user can do
   * nothing about.
   */
  async setColor(relPath: string, colorId: string | null): Promise<boolean> {
    const folderId = this.folderByPath.get(relPath);
    if (folderId) {
      await this.api.updateFolder(folderId, { color: colorId });
      return true;
    }
    const mapping = this.byPath.get(relPath);
    if (mapping) {
      await this.api.updateNote(mapping.docId, { color: colorId });
      return true;
    }
    return false;
  }

  // ---- content-push checkpoint (resume point for the bulk upload) ---------

  /** Has this device confirmed `docId`'s content on the server? */
  isPushed(docId: string): boolean {
    return this.pushed.has(docId);
  }

  private onPushed: ((docId: string) => void) | null = null;

  /** Told of every confirmed push, on every path, even for a doc already
   *  marked: the session clears that doc's failure rows (`FailureGrace`). */
  setPushedListener(cb: ((docId: string) => void) | null): void {
    this.onPushed = cb;
  }

  /** Record that `docId`'s content is on the server (checkpointed, batched). */
  markPushed(docId: string): void {
    try {
      this.onPushed?.(docId);
    } catch (e) {
      console.warn("[registry] pushed listener threw", e);
    }
    // Server confirmation does not prove a local file exists. An empty
    // content run can be acknowledged without an egest, while this note is
    // still waiting for its first file. Only markMaterialized (a confirmed
    // disk write) may discharge that pending arrival.
    if (this.pushed.has(docId)) return;
    this.pushed.add(docId);
    this.checkpoint?.touch();
  }

  /**
   * Forget that `docId`'s content is on the server.
   *
   * The counterpart to `markPushed`, for the one case where the server's copy
   * genuinely goes away underneath a live checkpoint: a history reset
   * (`SyncManager.resetNoteHistory`). Leaving the doc marked pushed there would
   * skip it in every future content run, so the freshly-emptied server doc would
   * never be re-filled from the file.
   */
  unmarkPushed(docId: string, opts: { keepAck?: boolean } = {}): void {
    if (!this.pushed.delete(docId)) return;
    // A re-check (Retry, an access change, publishing Home) only re-queues the
    // doc: what the server holds is unchanged, so its ack stays. Dropping it made
    // every op this device holds read as unsent, and a later teammate delete or
    // access removal then said "your unsent changes went" about nothing.
    if (!opts.keepAck) this.ackedSvs.delete(docId);
    this.checkpoint?.touch();
  }

  // ---- server-acknowledged state vector (offline reconciliation) ----------

  /**
   * The server now covers at least `sv` for `docId` (Hocuspocus `synced`, a
   * batch-push ack, a backfill/bootstrap apply). Merged by per-client max, so a
   * late, smaller ack can never shrink what the server is known to hold.
   */
  recordAck(docId: string, sv: Uint8Array): void {
    if (!docId || svIsEmpty(sv)) return;
    const prev = this.ackedSvs.get(docId);
    const merged = svToBase64(mergeSv(prev ? svFromBase64(prev) : null, sv));
    if (merged === prev) return;
    this.ackedSvs.set(docId, merged);
    this.checkpoint?.touch();
  }

  /** The server-acknowledged state vector for `docId`, or null (never acked). */
  ackedSvOf(docId: string): Uint8Array | null {
    const b64 = this.ackedSvs.get(docId);
    return b64 ? svFromBase64(b64) : null;
  }

  /**
   * Does this device hold work on `docId` the server has not acknowledged?
   *
   * The gate for accepting INBOUND destruction (a teammate's delete, a
   * revocation): a stale device accepts it, a device with unseen work keeps a
   * recovery copy first. With a local CRDT the answer is the state-vector
   * comparison; without one (a never-opened note, or no host), the file's hash
   * against the disk base Rust records on every egest. Unreadable ⇒ true.
   */
  async hasUnseenWork(docId: string, relPath: string | null): Promise<boolean> {
    return (await this.unseenWorkVerdict(docId, relPath)) !== "none";
  }

  /**
   * {@link hasUnseenWork} with the one distinction the inbound removal needs:
   *  - `none`    — stale device: accept the delete / revocation outright;
   *  - `unseen`  — this doc holds work the server never acknowledged;
   *  - `unknown` — a non-empty file at the doc's path with no local CRDT and NO
   *    disk base for the doc. A confirmed deletion can still proceed after
   *    index identity verification and a recovery copy. Otherwise leave it
   *    untouched: a re-import under a fresh local id also lands here.
   */
  /**
   * A revocation takes content away, so a copy kept "just in case" is the very
   * thing it exists to remove. Decided 2026-11-19: a revoked note is removed
   * outright unless this device can PROVE it holds edits the server never saw.
   * Proof is local ops beyond a recorded server acknowledgement, or file bytes
   * that differ from both the recorded disk base and the local CRDT text.
   *
   * What is NOT proof:
   *   - no disk base and no CRDT ("unknown"): the base is cleared with the CRDT,
   *     so a note this device only ever received ends up here;
   *   - a CRDT the server never acknowledged: a view-only doc never records an
   *     acknowledgement, so everything it received reads as unseen.
   * Identity still has to be proven (the local index ties this path to this
   * doc id), so an unrelated file reusing the path is never touched.
   */
  private async revokedVerdict(
    gone: { docId: string; path: string },
    verdict: "unseen" | "unknown",
    titles: () => Promise<Array<{ path: string; id: string }>>,
  ): Promise<"none" | "unseen" | "unknown"> {
    if (verdict === "unseen") {
      // Ops beyond a real acknowledgement are this device's own work.
      if (this.ackedSvOf(gone.docId) !== null) return "unseen";
      const crdt = (await this.host?.localText?.(gone.docId)) ?? null;
      // Without a CRDT the verdict came from file bytes that differ from the
      // recorded disk base: edits made on disk. Keep them.
      if (crdt === null) return "unseen";
      let file: string | null;
      try {
        file = await ipc.readNote(gone.path, this.epoch());
      } catch (e) {
        if (ipc.isVaultMismatch(e) || this.stale()) throw e;
        file = null;
      }
      // A file that differs from the CRDT holds bytes nothing else has.
      if (file !== null && file.trim().length > 0 && file !== crdt) return "unseen";
    }
    const indexed = await titles();
    return indexed.some((note) => note.id === gone.docId && samePath(note.path, gone.path))
      ? "none"
      : verdict;
  }

  async unseenWorkVerdict(
    docId: string,
    relPath: string | null,
  ): Promise<"none" | "unseen" | "unknown"> {
    try {
      const localSv = (await this.host?.localStateVector?.(docId)) ?? null;
      const ackedSv = this.ackedSvOf(docId);
      if (localSv && !svIsEmpty(localSv)) {
        return unseenWork({ localSv, ackedSv }) ? "unseen" : "none";
      }
      if (relPath === null) return "none";
      let text: string;
      try {
        text = await ipc.readNote(relPath, this.epoch());
      } catch {
        // A failed read after the vault switched says nothing about THIS
        // vault's disk (#304): refuse rather than accept outright.
        if (this.stale()) return "unknown";
        return "none"; // no file ⇒ nothing on this disk to lose
      }
      if (text.trim().length === 0) return "none";
      const diskBase = (await ipc.getDiskBase(docId, this.epoch()).catch(() => null)) ?? null;
      if (diskBase === null) return "unknown";
      const fileHash = await sha256Hex(text);
      return unseenWork({ localSv: null, ackedSv, fileHash, diskBase }) ? "unseen" : "none";
    } catch {
      return "unknown";
    }
  }


  // ---- bootstrap resume point (the bulk download's cursor) ---------------

  /**
   * Where the bootstrap download got to for THIS collection, or null.
   *
   * Collection-guarded on read as well as on write: a cursor recorded against
   * another `vaults` row would page a session that does not exist here, and the
   * honest answer to that is "start again", not "resume into the wrong vault".
   */
  bootstrapResume(): BootstrapResume | null {
    const state = this.bootstrapState;
    if (!state) return null;
    if (!this.serverVaultId || state.serverVaultId !== this.serverVaultId) return null;
    return state;
  }

  /** Record (or clear, with `null`) the bootstrap cursor. Checkpointed, never
   *  written synchronously — the page it describes is already applied. */
  setBootstrapResume(state: BootstrapResume | null): void {
    if (this.stale()) return;
    this.bootstrapState = state;
    this.checkpoint?.touch();
  }

  /** Flush any owed checkpoint now (end of a phase / before teardown). */
  async flushCheckpoint(): Promise<void> {
    await this.checkpoint?.flush();
  }

  /** Completed config.json writes (tests: "did we checkpoint incrementally?"). */
  checkpointWrites(): number {
    return this.checkpoint?.writes ?? 0;
  }

  // ---- failure reporting --------------------------------------------------

  /** Everything that could not be registered in the last reconcile/pull. */
  failures(): RegistryFailure[] {
    if (this.heldRefused.size === 0) return [...this.failed];
    // Held refusals were not asked again this pass, but they are still true.
    const listed = new Set(this.failed.map((f) => pathKey(f.path)));
    const out = [...this.failed];
    for (const [key, { failure }] of this.heldRefused) {
      if (!listed.has(key)) out.push(failure);
    }
    return out;
  }

  hasFailures(): boolean {
    return this.failed.length > 0 || this.heldRefused.size > 0;
  }

  /** Creates the server refused for access, still standing (see {@link heldRefused}). */
  heldRefusals(): RegistryFailure[] {
    return [...this.heldRefused.values()]
      .filter((e) => isHeldCreateCode(e.failure.code))
      .map((e) => e.failure);
  }

  /** How many notes are held back right now for the plan's note limit. */
  noteLimitRefusalCount(): number {
    let n = 0;
    for (const e of this.heldRefused.values()) {
      if (e.failure.kind === "note" && e.failure.code === "note_limit_reached") n++;
    }
    return n;
  }

  /** The note at `path` was refused because the vault is at the Free plan's
   *  note limit: it stays on this computer only (the open note says so). */
  isNoteLimitRefused(path: string): boolean {
    const e = this.heldRefused.get(pathKey(path));
    return e?.failure.kind === "note" && e.failure.code === "note_limit_reached";
  }

  /**
   * Access may have changed: ask about every held refusal again on the next
   * pass. Entries stay listed (they are still unsynced) until that pass answers.
   * Returns whether there was anything to re-ask.
   */
  retryHeldRefusals(): boolean {
    for (const e of this.heldRefused.values()) e.at = 0;
    if (this.noteLimitFull) this.noteLimitFull.at = 0;
    return this.heldRefused.size > 0;
  }

  /**
   * The vault has room for notes again (an upgrade, notes deleted, a bigger
   * plan): ask about the notes held back for the note limit on the next pass.
   * Their hold otherwise doubles up to hours, and nothing else asks: an
   * upgrade changes no one's access. Returns whether any were held.
   */
  retryNoteLimitRefusals(): boolean {
    let any = this.noteLimitFull != null;
    this.noteLimitFull = null;
    for (const e of this.heldRefused.values()) {
      if (e.failure.kind === "note" && e.failure.code === "note_limit_reached") {
        e.at = 0;
        any = true;
      }
    }
    return any;
  }

  /** Is the vault full for new notes, as far as this computer knows? */
  isNoteLimitFull(): boolean {
    return this.noteLimitFull != null;
  }

  /**
   * Room MAY have been made (this computer deleted notes, or Sync now): one
   * probe note goes on the next pass instead of waiting out the hold.
   */
  probeNoteLimitSoon(): void {
    if (!this.noteLimitFull) return;
    this.noteLimitFull.at = 0;
    this.noteLimitFull.probing = false;
    // Past their own holds, so the probe has a note to send; the latch still
    // lets only one go.
    for (const e of this.heldRefused.values()) {
      if (e.failure.kind === "note" && e.failure.code === "note_limit_reached") e.at = 0;
    }
    try {
      this.host?.pullAfter?.(500);
    } catch (e) {
      console.warn("[registry] couldn't book the note-limit probe", e);
    }
  }

  /** Held for the note limit: listed as not on the server, never its own row. */
  private holdForNoteLimit(f: RegistryFailure): void {
    const key = pathKey(f.path);
    const prev = this.heldRefused.get(key);
    this.heldRefused.set(key, { failure: f, at: Date.now(), attempts: (prev?.attempts ?? 0) + 1, baseMs: HELD_REFUSAL_RETRY_MS });
  }

  /** A probe note was taken: the vault has room, so every held note goes. */
  private noteLimitLifted(): void {
    if (!this.noteLimitFull) return;
    this.retryNoteLimitRefusals();
    try {
      this.host?.pullAfter?.(500);
    } catch (e) {
      console.warn("[registry] couldn't book the pass after the note-limit probe", e);
    }
  }

  /**
   * `path` (a note, or a folder and everything in it) left the disk: stop
   * holding it. Returns whether anything was held there.
   */
  forgetHeldRefusal(path: string): boolean {
    if (this.heldRefused.size === 0) return false;
    const key = pathKey(path);
    let forgot = false;
    for (const k of [...this.heldRefused.keys()]) {
      if (k === key || k.startsWith(`${key}/`)) {
        this.heldRefused.delete(k);
        forgot = true;
      }
    }
    return forgot;
  }

  /**
   * Held and not yet due for another ask — skipped by this pass. So is anything
   * inside a held FOLDER: the server would refuse each child ("no folder at …")
   * on every pull, one row per file. They are asked once the folder registers.
   */
  isInsideDeadFolder(path: string): boolean {
    if (this.deadFolderIds.size === 0) return false;
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
      if (this.deadFolderIds.has(this.revokedFolders.get(path.slice(0, i)) ?? "")) return true;
    }
    return false;
  }

  isHeldRefusal(path: string): boolean {
    if (this.heldRefused.size === 0) return false;
    const now = Date.now();
    let key = pathKey(path);
    for (;;) {
      const e = this.heldRefused.get(key);
      if (e != null && now - e.at < heldRefusalDelayMs(e.attempts, e.baseMs)) return true;
      const i = key.lastIndexOf("/");
      if (i === -1) return false;
      key = key.slice(0, i);
    }
  }

  /**
   * A note refused because the server had no such folder is asked again as soon
   * as its folder is there under another id, or is about to be made by this
   * pass (`making`): the refusal's cause is gone, and waiting out the hold left
   * the note off the server for ten minutes. The same id keeps the hold.
   */
  private releaseFolderHolds(making: ReadonlySet<string>): void {
    for (const e of this.heldRefused.values()) {
      if (e.failure.kind !== "note" || e.failure.code !== "path_folder_mismatch") continue;
      const dir = parentDir(e.failure.path);
      const id = this.folderByPath.get(dir);
      if (id !== undefined ? id !== e.parentId : making.has(pathKey(dir))) e.at = 0;
    }
  }

  /** True once this run saw a 402 `account_read_only` (the Team account lapsed). */
  isAccountReadOnly(): boolean {
    return this.accountReadOnly;
  }

  /** The plan-limit code that stopped the run, if one did. */
  limitCode(): string | null {
    return (
      this.limitReached ??
      this.failed.find((f) => f.code === "note_limit_reached")?.code ??
      // Held, so not re-asked (or re-reported) this pass, but still true.
      ([...this.heldRefused.values()].some((e) => e.failure.code === "note_limit_reached")
        ? "note_limit_reached"
        : null)
    );
  }

  /**
   * Record something that could not be synced.
   *
   * Public because the session records failures too: a batch of disk deletes the
   * blast-radius cap refused (`SyncManager.drainDiskDeletes`) has to reach the
   * same "N items not synced" surface as a failed create, or a refusal that
   * protected the user's notes would be invisible to them.
   */
  recordFailure(
    f: RegistryFailure,
    opts?: { holdTransient?: boolean; parentId?: string | null },
  ): "ok" | "failed" {
    if (f.kind === "folder" && f.code === "no_write_access") {
      this.noWriteFolderRefusals.add(pathKey(f.path));
    }
    // Something already exists at this path that this user cannot see (an item
    // set to Private after it reached their disk). Not a failure and nothing to
    // fix: the file stays exactly where it is, local-only, and the path is left
    // out of every later pass until the server lists it again — see `hiddenPaths`.
    if (f.code === "not_readable" && (f.kind === "folder" || f.kind === "note")) {
      this.hiddenPaths.add(pathKey(f.path));
      return "ok";
    }
    // The id names a note deleted on the server. Reported ONCE (the path is
    // skipped from now on — see `deletedPaths`), with a reason that says the
    // file is safe and why it no longer syncs.
    // The billing account lapsed: sync is read-only for the whole account.
    // That is a state, not a broken item, so it never becomes a failure row;
    // the run stops because every further write would get the same answer.
    if (f.code === "account_read_only") {
      this.accountReadOnly = true;
      return "failed";
    }
    if (f.code === "note_deleted" && f.kind === "note") {
      const firstTime = !this.deletedPaths.has(pathKey(f.path));
      this.deletedPaths.add(pathKey(f.path));
      if (f.docId) this.deletedDocIds.add(f.docId);
      if (!firstTime) return "failed";
      f = {
        ...f,
        reason: "deleted on the server by another member. Kept on this device, no longer synced",
      };
    }
    if (f.kind === "note" && f.code === "note_limit_reached") {
      // Once per answer to the vault, not per note: a batch of 100 refusals is
      // one "full", and only a refused probe doubles the wait.
      const full = this.noteLimitFull;
      if (!full) this.noteLimitFull = { at: Date.now(), attempts: 1, probing: false };
      else if (full.probing) this.noteLimitFull = { at: Date.now(), attempts: full.attempts + 1, probing: false };
      this.holdForNoteLimit(f);
      return "failed";
    }
    const holdBase =
      f.kind !== "note" && f.kind !== "folder"
        ? null
        : isHeldCreateCode(f.code) || (f.kind === "note" && f.code != null && BACKOFF_CREATE_CODES.has(f.code))
          ? HELD_REFUSAL_RETRY_MS
          : opts?.holdTransient
            ? HELD_TRANSIENT_RETRY_MS
            : null;
    if (holdBase != null) {
      const prev = this.heldRefused.get(pathKey(f.path));
      const firstTime = prev == null;
      this.heldRefused.set(pathKey(f.path), {
        failure: f,
        at: Date.now(),
        attempts: (prev?.attempts ?? 0) + 1,
        baseMs: holdBase,
        ...(opts?.parentId !== undefined ? { parentId: opts.parentId } : {}),
      });
      // A re-ask that got the same answer is not news.
      if (!firstTime) {
        if (f.docId) this.sink.doc(f.docId, "error");
        return "failed";
      }
    }
    this.failed.push(f);
    if (f.code === "vault_limit_reached" || f.code === "member_limit_reached") {
      this.limitReached = f.code;
    }
    // A frozen-root refusal is the user's problem to fix (move the item into a
    // folder), not a transient sync error — so say so, once per path. Without
    // this the item just counts toward "N not synced" forever with no reason.
    if (f.code === "root_frozen" && !frozenRootNotified.has(f.path)) {
      frozenRootNotified.add(f.path);
      toast(
        `"${f.path}" can't sync. This vault's root is frozen. Move it into a folder to sync it.`,
        "error",
      );
    }
    if (f.docId) this.sink.doc(f.docId, "error");
    // Keep all diagnostics, but cap per-item logging and UI timeline emissions
    // during a mass refusal. Thousands of synchronous log renders can freeze it.
    if (this.failed.length > 20) return "failed";
    // Timeline only — a listener must never be able to change what a run does.
    try {
      this.onFailure?.(f);
    } catch (e) {
      console.warn("[registry] failure listener threw", e);
    }
    console.warn(`[registry] ${f.kind} ${f.path} failed — ${f.reason}`);
    return "failed";
  }

  /** Stop the current bulk run? Either the vault moved on, or the server told us
   *  we've hit a plan limit and every further create would 402 as well. */
  private stopRun(): boolean {
    return this.stale() || this.limitReached != null || this.accountReadOnly;
  }

  // ---- config.json -------------------------------------------------------

  private async loadConfig(): Promise<VaultSyncConfig> {
    try {
      const raw = await ipc.getVaultConfig(this.epoch());
      if (!raw) return {};
      return JSON.parse(raw) as VaultSyncConfig;
    } catch {
      return {};
    }
  }

  /** The value the checkpointer writes: whatever the in-memory maps hold NOW. */
  private configSnapshot(): VaultSyncConfig {
    const docs: Record<string, string> = {};
    for (const [rp, m] of this.byPath) docs[rp] = m.docId;
    const folders: Record<string, string> = {};
    for (const [rp, id] of this.folderByPath) folders[rp] = id;
    const files: Record<string, string> = {};
    for (const [rp, id] of this.fileByPath) files[rp] = id;
    const baseline: Record<string, string> = {};
    for (const [docId, rp] of this.baselineDocs) baseline[docId] = rp;
    return {
      organizationId: this.organizationId ?? undefined,
      serverUrl: this.serverUrl,
      serverVaultId: this.serverVaultId ?? undefined,
      docs,
      folders,
      files,
      // Omitted while empty, so a vault with no tree binaries writes the same
      // bytes it always did and the identical-config memo keeps working.
      ...(this.filesConfirmed.size > 0 ? { filesConfirmed: [...this.filesConfirmed] } : {}),
      ...(this.fileBases.size > 0 ? { fileBases: Object.fromEntries(this.fileBases) } : {}),
      ...(this.fileBases.size > 0 || this.adoptedFiles ? { filesAdopted: this.adoptedFiles } : {}),
      ...(this.attachmentBases.size > 0
        ? { attachmentBases: Object.fromEntries(this.attachmentBases) }
        : {}),
      ...(this.spellings.size > 0 ? { spellings: Object.fromEntries(this.spellings) } : {}),
      ...(this.revokedFolders.size > 0
        ? { revokedFolders: Object.fromEntries(this.revokedFolders) }
        : {}),
      pushed: [...this.pushed],
      ...(this.ackedSvs.size > 0 ? { ackedSv: Object.fromEntries(this.ackedSvs) } : {}),
      ...(this.unhydratedPlaceholders.size > 0
        ? { unhydratedPlaceholders: [...this.unhydratedPlaceholders] }
        : {}),
      baseline,
      ...(this.parkedDocs.size + this.parkedFiles.size + this.frozenFiles.size > 0
        ? {
            parked: {
              ...(this.parkedDocs.size > 0 ? { docs: Object.fromEntries(this.parkedDocs) } : {}),
              ...(this.parkedFiles.size > 0 ? { files: Object.fromEntries(this.parkedFiles) } : {}),
              ...(this.frozenFiles.size > 0 ? { frozenFiles: Object.fromEntries(this.frozenFiles) } : {}),
            },
          }
        : {}),
      // Written only when we know whose it is; an unattributed list is worse
      // than none (see `VaultSyncConfig.authored`).
      ...(this.authoredBy
        ? { authored: { userId: this.authoredBy, docIds: [...this.authoredDocs] } }
        : {}),
      // Omitted when there is no run to resume, so a drained session leaves no
      // stale cursor behind for the next launch to chase.
      ...(this.bootstrapState ? { bootstrap: this.bootstrapState } : {}),
    };
  }

  /**
   * Bring local disk into line with the server's structure: create folders that
   * only exist server-side, apply remote renames/moves, and permanently remove
   * notes when the server says they were deleted OR when they left this
   * user's readable set (access revoked — see `InboundTrash.reason`).
   *
   * Every mutation below is guarded, and the guards are the point:
   *   - a persisted baseline for THIS collection must exist (else we can't tell a
   *     remote move from a note we've simply never seen);
   *   - the tree must be the full walk (enforced by the `FullTree` brand);
   *   - the scope is re-checked immediately before each call, and every IPC is
   *     epoch-pinned so Rust refuses anything that outlives the vault;
   *   - the doc is RELEASED first, so no bridge can egest to the old path and
   *     recreate the file we just moved;
   *   - and `planInbound` caps how much one pass may change.
   */
  /**
   * Resolve `plan.needsAccessCheck` against the server's OTHER permission
   * answer, and strike from the plan everything that answer does not confirm.
   *
   * Three outcomes, and the default of each is "keep the file":
   *
   *  - the resolver also says no access ⇒ the removal stands;
   *  - the resolver still grants access ⇒ the two server answers disagree, the
   *    file stays, and the path is un-suppressed so the next pass treats it as
   *    an ordinary note again rather than freezing it out;
   *  - the request fails ⇒ no answer, so nothing in the group is removed. A
   *    permission change is never so urgent that it justifies deleting files on
   *    a round trip that did not happen.
   */
  /**
   * Remember which of these notes THIS user wrote.
   *
   * Accumulative, like the baseline, and persisted: by the time a revocation
   * needs the answer the doc is in no listing. A revoked tree binary this user
   * created keeps a recovery copy ({@link removeRevokedBinary}); notes do not
   * branch on it.
   */
  private learnAuthorship(serverNotes: RegisteredNote[]): void {
    const me = this.host?.localUserId?.() ?? null;
    if (me === null) return;
    // A list learned under one account says nothing about another. Claim it (or
    // start a fresh one) before adding to it, so the persisted record is always
    // attributable to exactly one user.
    if (this.authoredBy !== me) {
      this.authoredBy = me;
      this.authoredDocs.clear();
    }
    for (const n of serverNotes) {
      if (noteCreatedBy(n) === me) this.authoredDocs.add(noteDocId(n));
    }
  }

  /**
   * Learn which tree binaries THIS user registered, from `GET /api/files`'s
   * `created_by`. Best effort and off the pull's critical path: a failed or
   * missing listing just leaves the set as it was (a file not known to be ours
   * is treated as someone else's, which only makes Delete stricter).
   */
  private async learnFileAuthorship(vaultId: string): Promise<void> {
    const me = this.host?.localUserId?.() ?? null;
    const list = (this.api as { listFiles?: ApiClient["listFiles"] }).listFiles;
    if (typeof list !== "function") return;
    let files: RegisteredFile[];
    const listedAt = Date.now();
    try {
      files = await list.call(this.api, vaultId);
    } catch {
      return;
    }
    if (this.stale()) return;
    // A file listed again is readable again: it leaves the session's
    // named-revocation set, as a listed note does. Kept there, every later
    // access signal (a teammate's delete sends one) planned to remove every
    // file whose access had once been taken away and given back; only the
    // access-check stood between that and the disk.
    const named = this.host?.authoritativeRevoked?.();
    if (named && named.size > 0) {
      const again = files.map((f) => f.id).filter((id) => named.has(id));
      if (again.length > 0) this.host?.revocationRefused?.(again, listedAt);
    }
    if (me === null || (this.host?.localUserId?.() ?? null) !== me) return;
    if (this.authoredBy !== me) {
      this.authoredBy = me;
      this.authoredDocs.clear();
    }
    let added = false;
    for (const f of files) {
      if (fileCreatedBy(f) !== me || this.authoredDocs.has(f.id)) continue;
      this.authoredDocs.add(f.id);
      added = true;
    }
    if (added) this.persist();
  }

  /**
   * Take the persisted authorship list only if it is THIS user's.
   *
   * Anything else — another account's list, or an older config's unattributed
   * `string[]` — is dropped rather than inherited, and the next `learnAuthorship`
   * rebuilds it from the listing. Keeping attribution account-scoped prevents
   * stale ownership metadata from leaking between sign-ins.
   */
  private adoptAuthored(cfg: VaultSyncConfig): void {
    this.authoredDocs = new Set();
    this.authoredBy = null;
    const rec = cfg.authored;
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) return;
    const me = this.host?.localUserId?.() ?? null;
    if (me === null || typeof rec.userId !== "string" || rec.userId !== me) return;
    this.authoredBy = me;
    for (const d of rec.docIds ?? []) if (typeof d === "string" && d) this.authoredDocs.add(d);
  }

  /**
   * Take one revoked TREE BINARY off this disk.
   *
   * The same decision as a revoked note's, reached by the same plan — and a
   * completely different execution, because a binary has no doc:
   *
   *  - nothing to `releaseDoc`: no bridge, no provider, no editor session;
   *  - nothing to `clearYjsDoc`: the bytes never entered the CRDT pipeline;
   *  - a `pushed` checkpoint it cannot use, and a stand-in that had to be built.
   *    The `files` row is NOT that stand-in, though it was read as one: the row
   *    is minted before the bytes move (`attachments.ts ensureFileRow`,
   *    `preregisterFiles`), and on a Free vault, above the blob size ceiling or
   *    behind a full quota the bytes never follow it. Removing such a file on a
   *    revocation destroys the only copy there is — exactly what `isPushed`
   *    refuses to do for a note. So the real stand-in is
   *    {@link confirmFileBytes}: an upload that completed, a download, an
   *    intent that deduped, or a listing whose sha matched. Unconfirmed rows
   *    are not announced in `hello.files` either, so the server cannot name
   *    them and the plan never reaches here — this check is the belt;
   *  - and one thing a note does NOT need: the binary delete queue has to be
   *    told this removal was ours, or it propagates it back as a user delete and
   *    the owner loses their copy of a file they only meant to stop sharing.
   *
   * Someone else's file is DELETED, like a revoked note: access removal is a
   * confidentiality act, and a copy in `.context/trash` left it readable on
   * the ex-reader's disk for good (reported 2026-11-03). Only while the file
   * on disk still hashes to its last agreed base (`fileBases`), though:
   * confirmation proves an EARLIER upload, so a file edited here since then
   * holds work the server never saw, and it keeps a recovery copy exactly like
   * a revoked note with unseen work. No base, or no hash, counts as edited.
   * A file THIS user created keeps its bytes in recovery storage too, the way
   * a revoked note keeps its author's unsent work: it was theirs before it was
   * shared. `trashNote` atomically moves any file, including binaries.
   */
  private async removeRevokedBinary(
    gone: InboundTrash,
    _localSha: (relPath: string) => Promise<string | null>,
  ): Promise<boolean> {
    // The one refusal, and the same shape the note rail's `isPushed` makes: the
    // mapping is LEFT in place, so a pass that later confirms these bytes can
    // remove the file properly. It stays out of `hello.files` meanwhile
    // (`fileDocIds`), so nothing re-announces it and the ACL-authority clock is
    // not re-stamped on every reconnect.
    // A deletion needs no confirmed bytes: the id match is the proof, and a
    // deleted file leaves whatever this device held (deleted means deleted).
    if (gone.reason !== "deleted" && !this.filesConfirmed.has(gone.docId)) {
      this.recordFailure({
        kind: "orphan",
        path: gone.path,
        docId: gone.docId,
        code: null,
        reason:
          "access was removed, but this device never confirmed its bytes upstream, so it was left on disk",
      });
      return false;
    }
    // BEFORE the removal, so the claim beats the watcher to the queue.
    this.markOwnRemovals([gone.path]);
    this.host?.suppressBinaryDelete?.(gone.path);
    try {
      // Access removal deletes outright: no local copy, whoever made the file
      // and whatever was edited here (decided 2026-11-19).
      const trashedTo: string | null = null;
      try {
        await ipc.deleteFile(gone.path, this.epoch());
      } catch (e) {
        if (ipc.isVaultMismatch(e) || this.stale()) return false;
        // A confirmed absence is idempotent. Any other failure keeps the file
        // and its identity for retry; never fall back to hard deletion.
        if (await ipc.binaryExists(gone.path, this.epoch())) throw e;
      }
      // The row is gone for us, so the mapping goes with it — otherwise the next
      // `hello` re-announces an id whose file is not here, the server names it
      // revoked again, and the ACL-authority clock is re-stamped on every
      // reconnect for a removal that already happened. BEFORE the vault-change
      // return: the file has already left this vault's disk, and this registry
      // is that vault's, so a switch mid-await must not strand the id.
      this.dropFileId(gone.path);
      if (this.stale()) return false;
      this.authoredDocs.delete(gone.docId);
      this.host?.fileRemoved?.(gone.docId, gone.path, trashedTo);
      if (trashedTo) reconcileReport.record({
        kind: this.isSelfRevocation(gone.docId, gone.path) ? "selfRevoked" : "keptLocally",
        docId: gone.docId,
        path: gone.path,
        detail: trashedTo,
      });
      return true;
    } catch (e) {
      if (ipc.isVaultMismatch(e)) return false;
      this.recordFailure({
        kind: "inbound",
        path: gone.path,
        docId: gone.docId,
        reason: reasonOf(e),
        code: null,
      });
      return false;
    }
  }

  /**
   * The file holds bytes the doc never took in: edited on disk (an editor, an
   * AI agent, a script) and not yet ingested, which the CRDT-based verdict
   * cannot see. Any read failure answers false (nothing provable to keep).
   */
  private async fileAheadOfDiskBase(docId: string, relPath: string): Promise<boolean> {
    try {
      const text = await ipc.readNote(relPath, this.epoch());
      if (text.trim().length === 0) return false;
      const diskBase = (await ipc.getDiskBase(docId, this.epoch()).catch(() => null)) ?? null;
      if (diskBase === null) return false;
      return (await sha256Hex(text)) !== diskBase;
    } catch {
      return false;
    }
  }

  /**
   * The revoked notes with unsent work that must NOT be removed now: readable
   * again after {@link REVOKE_UNSENT_SETTLE_MS}, or unanswerable (any failed
   * slice keeps the whole group, like {@link confirmRevocations}).
   */
  /** The person's unsent edits left with a note or file whose access was
   *  removed (deleted means deleted): say so, never silently (2026-11-26). */
  private reportUnsentRemoved(gone: { docId: string; path: string }): void {
    console.info(`[sync] ${gone.path}: removed with unsent changes (access removed); told the person`);
    reconcileReport.record({
      kind: "unsentRemoved",
      docId: gone.docId,
      path: gone.path,
      ...(this.isSelfRevocation(gone.docId, gone.path) ? { detail: SELF_REVOKED_DETAIL } : {}),
    });
  }

  private async recheckUnsentRevocations(
    vaultId: string,
    gone: InboundTrash[],
  ): Promise<{ kept: Set<string>; readable: Set<string> }> {
    const ids = gone.map((g) => g.docId);
    if (ids.length === 0) return { kept: new Set(), readable: new Set() };
    await new Promise<void>((resolve) => setTimeout(resolve, REVOKE_UNSENT_SETTLE_MS));
    try {
      // `accessCheck` answers the ids that are still unreadable (`none`); every
      // other id — readable again, or unanswered — stays on disk.
      const stillRevoked = new Set<string>();
      for (let i = 0; i < ids.length; i += ACCESS_CHECK_MAX) {
        for (const docId of await this.api.accessCheck(vaultId, ids.slice(i, i + ACCESS_CHECK_MAX))) {
          stillRevoked.add(docId);
        }
        if (this.stopRun()) return { kept: new Set(ids), readable: new Set() };
      }
      const readable = new Set(ids.filter((id) => !stillRevoked.has(id)));
      if (stillRevoked.size > 0) {
        console.info(`[sync] re-checked ${ids.length} revoked item(s) with unsent changes: ${stillRevoked.size} still without access, removing`);
      }
      return { kept: readable, readable };
    } catch (e) {
      console.warn("[sync] could not re-check access before removing unsent edits; kept them", reasonOf(e));
      return { kept: new Set(ids), readable: new Set() };
    }
  }

  /**
   * Of these planned revocations, the ones the server no longer answers `none`
   * for (access given back while the pass was removing): they stay on disk, as
   * {@link recheckUnsentRevocations} keeps a note the server reads again. A
   * failed check stops nothing: the removal was already confirmed, and only an
   * answer may change it. The kept ones leave the named-revocation set.
   */
  private async regrantedSince(vaultId: string, items: InboundTrash[]): Promise<string[]> {
    const ids = items.map((t) => t.docId);
    if (ids.length === 0) return [];
    try {
      const readable: string[] = [];
      for (let i = 0; i < ids.length; i += ACCESS_CHECK_MAX) {
        const slice = ids.slice(i, i + ACCESS_CHECK_MAX);
        const none = new Set(await this.api.accessCheck(vaultId, slice));
        for (const id of slice) if (!none.has(id)) readable.push(id);
        if (this.stopRun()) return [];
      }
      if (readable.length > 0) {
        console.info(`[sync] access came back for ${readable.length} of ${ids.length} item(s) mid-removal; kept`);
        this.host?.revocationRefused?.(readable);
      }
      return readable;
    } catch (e) {
      console.warn("[sync] could not re-check access mid-removal; removing as planned", reasonOf(e));
      return [];
    }
  }

  private async confirmRevocations(vaultId: string, plan: InboundPlan): Promise<void> {
    const asked = new Set(plan.needsAccessCheck);
    let confirmed = new Set<string>();
    try {
      // Chunked, because the route refuses more than `ACCESS_CHECK_MAX` ids with
      // a 400 — and a 400 reads here as "no answer", so one oversized request
      // turned every revocation on a vault of more than 2000 mapped notes into a
      // permanent failure that repeated on every connect and never landed.
      //
      // A throw on ANY slice fails the WHOLE group, not just that slice: the
      // answers are corroboration for one decision, and acting on the half we
      // happened to get back would delete files on a partial second opinion.
      // A check the server answered "not now" (503 `server_busy`, a restart, a
      // timeout) is asked again a few times within this pass: leaving the group
      // was safe, but nothing asked again until the next access change, so the
      // files stayed with someone who had lost access (2026-12-10 five-app test).
      for (let attempt = 0; ; attempt++) {
        try {
          confirmed = new Set<string>();
          const ids = [...asked];
          for (let i = 0; i < ids.length; i += ACCESS_CHECK_MAX) {
            const slice = ids.slice(i, i + ACCESS_CHECK_MAX);
            for (const docId of await this.api.accessCheck(vaultId, slice)) {
              confirmed.add(docId);
            }
            if (this.stopRun()) throw new Error("vault changed during the access check");
          }
          break;
        } catch (e) {
          const wait = accessCheckRetryDelaysMs[attempt];
          if (wait === undefined || !isTransientEnableFailure(e) || this.stopRun()) throw e;
          console.warn(`[sync] access check not answered (${reasonOf(e)}); asking again in ${Math.round(wait / 1000)} s`);
          await new Promise((r) => setTimeout(r, wait));
          if (this.stopRun()) throw e;
        }
      }
    } catch (e) {
      for (const t of plan.trash) {
        if (t.reason !== "revoked" || !asked.has(t.docId)) continue;
        plan.suppress.delete(t.path);
        plan.rejected.push({
          kind: "trash",
          path: t.path,
          docId: t.docId,
          reason: `refused: could not confirm the access change with the server (${reasonOf(e)}), so it was left on disk`,
        });
      }
      plan.trash = plan.trash.filter((t) => !(t.reason === "revoked" && asked.has(t.docId)));
      return;
    }
    const disputed: string[] = [];
    for (const t of plan.trash) {
      if (t.reason !== "revoked" || !asked.has(t.docId) || confirmed.has(t.docId)) continue;
      disputed.push(t.docId);
      // Un-suppress: the server says we may still read it, so it is an ordinary
      // note again. Leaving it suppressed would keep it out of every later pass
      // on the strength of a claim the server has just contradicted.
      plan.suppress.delete(t.path);
      plan.rejected.push({
        kind: "trash",
        path: t.path,
        docId: t.docId,
        reason:
          "refused: the server listing omitted it but the resolver still grants access, so it was left on disk",
      });
    }
    if (disputed.length === 0) return;
    const dropped = new Set(disputed);
    plan.trash = plan.trash.filter((t) => !(t.reason === "revoked" && dropped.has(t.docId)));
    // Tell the session, so the contradicted ids leave the named-revocation set
    // instead of being retried on the next authoritative pass.
    this.host?.revocationRefused?.(disputed);
  }

  private async applyInbound(
    vaultId: string,
    args: {
      folders: TreeNode[];
      notes: TreeNode[];
      /** The index's {path → docId} rows, READ ON DEMAND: they are needed only
       *  for on-disk notes this registry doesn't already map, and the read parks
       *  on the index write lock (see the thunk in `syncStructure`). */
      titles: () => Promise<Array<{ path: string; id: string }>>;
      serverFolders: Array<{ id: string; path: string }>;
      serverNotes: RegisteredNote[];
      tombstones: string[] | null;
      folderTombstones: string[] | null;
      /** Tree binaries on disk, as listed before this pass moved anything. */
      binaries?: readonly string[];
    },
  ): Promise<{ changedDisk: boolean; suppress: Set<string> }> {
    const none = { changedDisk: false, suppress: new Set<string>() };
    // No baseline for this collection ⇒ no inbound. A first run, a config written
    // by another vault, or a wiped `.context` all land here, and all of them mean
    // "we have no idea what moved" — which must degrade to outbound-only, never to
    // a guess about what to delete.
    if (this.baselineVaultId !== vaultId) return none;

    const localNotePaths = new Set(args.notes.map((n) => n.path));
    // What docId does this device believe each on-disk note has?
    //
    // The registry's OWN map answers first, and it has to: a note this device
    // MATERIALIZED from the server got its file written by `writeNoteIfMissing`,
    // and Rust's indexer mints a fresh local UUID for any file it hasn't seen
    // before. The materialize step now rebinds that row to the server's id
    // straight away (#147), but every note materialized by an older build still
    // carries the fork, so `byPath` remains the only place the two identities
    // are reliably joined (see viewingDocId.ts, which says the same thing for
    // presence).
    //
    // Keying this map on index ids alone therefore made every remote delete of a
    // materialized note a no-op: `local.get(serverDocId)` came back undefined, the
    // plan read that as "already gone locally" and suppressed nothing, and the
    // outbound half below re-registered the still-present file under its LOCAL id
    // — resurrecting the note on the server as a brand-new row with a brand-new
    // docId. Deleting it again just repeated the cycle, which is what made a
    // deleted note look undeletable.
    //
    // The index id stays as the fallback for paths the registry doesn't map yet
    // (a note created locally and not yet registered). One docId per path either
    // way — `claimed` stops a mapped path also entering under its index id, which
    // would let one file be both renamed and trashed in a single pass.
    const local = new Map<string, string>();
    const claimed = new Set<string>();
    for (const path of localNotePaths) {
      const m = this.byPath.get(path);
      // `byPath` can still hold another collection's entries at this point (they
      // are pruned after inbound runs), and those ids mean nothing here.
      if (m && m.vaultId === vaultId) {
        local.set(m.docId, path);
        claimed.add(path);
      }
    }
    // Then the same file under this disk's spelling: `byPath` is keyed by the
    // SERVER's path, so a teammate's `casef/b.md` that landed in this disk's
    // `CaseF/` folder is named `CaseF/b.md` by the tree. Missed here, it fell
    // to the index, whose older rows carry a fresh local id for it: a delete of
    // the real id then found no local note and the file was re-registered as a
    // new one, for everyone. One disk path per doc; exact matches win.
    for (const path of localNotePaths) {
      if (claimed.has(path)) continue;
      const m = this.getMappingCi(path);
      if (m && m.vaultId === vaultId && !local.has(m.docId)) {
        local.set(m.docId, path);
        claimed.add(path);
      }
    }
    // Only notes that are BOTH in the tree and in the index have a docId we can
    // match on. The index now covers the WHOLE note family (`index.rs` asks
    // `vault::is_note_file`), so a `.txt`/`.canvas` note is inbound-renameable
    // like any other; before that it could only ever be materialized, never
    // renamed or trashed — the safe direction, but a half-synced one.
    //
    // Asked for only when some on-disk note is NOT claimed above: on a
    // steady-state relaunch the registry's own map covers every one of them, so
    // this loop has nothing to add and the index read is pure launch latency.
    if ([...localNotePaths].some((p) => !claimed.has(p))) {
      for (const t of await args.titles()) {
        if (localNotePaths.has(t.path) && !claimed.has(t.path)) local.set(t.id, t.path);
      }
    }
    const server = new Map<string, string>();
    for (const n of args.serverNotes) {
      const rp = noteRelPath(n);
      if (rp) server.set(noteDocId(n), rp);
    }

    // A folder a teammate moved carries the tree files this device knows under
    // it. The vault channel names deleted FILES (`ready.tombstones`) only once it
    // is connected, so a pass that runs first (an app opened after a teammate's
    // move and delete) would carry deleted files to the new path and re-create
    // the deleted folders there. Asked once, only when a known folder moved and
    // files sit under it; the planner then judges those deletes like any other
    // (same per-pass limit). A failed listing leaves today's behaviour.
    let tombstones = args.tombstones ? new Set(args.tombstones) : null;
    if (tombstones && this.fileByPath.size > 0 && typeof this.api.listFileTombstones === "function") {
      const serverPathById = new Map(args.serverFolders.map((f) => [f.id, f.path] as const));
      const movedFrom = [...this.revokedFolders, ...this.folderByPath]
        .filter(([p, id]) => {
          const at = serverPathById.get(id);
          return at !== undefined && pathKey(at) !== pathKey(p);
        })
        .map(([p]) => pathKey(p) + "/");
      const carries =
        movedFrom.length > 0 &&
        [...this.fileByPath.keys()].some((rp) => movedFrom.some((f) => pathKey(rp).startsWith(f)));
      if (carries) {
        try {
          for (const id of await this.api.listFileTombstones(vaultId)) tombstones.add(id);
        } catch (e) {
          console.warn("[registry] couldn't list deleted files before following a folder move", e);
        }
        if (this.stale()) return none;
      }
    }
    const plan = planInbound({
      server,
      tombstones,
      baseline: this.baselineDocs,
      local,
      serverFolders: new Set(args.serverFolders.map((f) => f.path)),
      serverFolderIds: new Map(args.serverFolders.map((f) => [f.id, f.path] as const)),
      localFolders: new Set(args.folders.map((f) => f.path)),
      folderTombstones: args.folderTombstones ? new Set(args.folderTombstones) : null,
      // The persisted path → server-folder-id join: an id match against a
      // tombstone is proof the local folder IS the deleted one.
      // Plus the ids of folders that left the visible set on an earlier pass
      // but could not be removed yet (`revokedFolders`).
      localFolderIds: new Map([...this.revokedFolders, ...this.folderByPath]),
      // Both listings came back 200 (a failure throws out of `syncStructure`
      // before this runs), the session is live, and the server itself announced
      // an access change moments ago — so a doc absent from these listings has
      // genuinely left this user's readable set. That is what lets "Entire vault
      // → Private" remove ALL of them; without it the revocation cap refuses any
      // pass that takes away more than half the vault, which is every
      // whole-vault revocation there is.
      authoritative: this.host?.revocationAuthority?.() === true,
      // …and, when the server named the docs rather than only announcing that
      // access moved, the names. The cap then lifts for those docs only.
      authoritativeRevoked: this.host?.authoritativeRevoked?.() ?? undefined,
      // Legacy authorship metadata remains in the plan input for config/API
      // compatibility. Confirmed removal no longer branches on it.
      authoredByMe: this.authoredDocs,
      // Tree binaries: doc_id → path, the `files` map inverted. Only ever acted
      // on when the server NAMED the id — see the binary pass in `planInbound`.
      localFiles: this.localFiles(),
    });

    // Anything the cap lift saved has to survive a SECOND, differently-computed
    // answer before a file is deleted. `GET /api/notes` and the vault channel's
    // `ready.revoked` are one function read twice, so a regression inside it
    // produces the short listing and the announcement together — which is
    // exactly the authority needed to clear a member's disk. `access-check`
    // resolves each doc through `effectivePermission` instead, and a
    // disagreement means the file stays.
    const plannedRemovals = plan.trash.length + plan.removeFolders.length;
    if (plannedRemovals > 0) this.sink.phase("removing", plannedRemovals);
    if (plan.needsAccessCheck.length > 0) {
      await this.confirmRevocations(vaultId, plan);
      if (this.stale()) return none;
    }

    for (const r of plan.rejected) {
      // A name no note may have here: the file stays put, still mapped, or the
      // passes after this one registered it as new over and over.
      const at = r.kind === "rename" && r.docId && !isSafeNotePath(r.path) ? this.byDocId.get(r.docId) : null;
      if (at) this.heldRenames.set(r.docId!, at);
      this.recordFailure({
        kind: "inbound-blocked",
        path: r.path,
        docId: r.docId,
        reason: r.reason,
        code: null,
      });
    }

    let changedDisk = false;
    /** Baseline claims released this pass; see {@link InboundHost.claimsReleased}. */
    let releasedClaims = 0;

    // Folders first: a rename or materialize below may need one as a parent.
    // `ensureFolder` is idempotent, so a folder that already exists costs nothing
    // and a second pull is a no-op.
    for (const path of plan.createFolders) {
      if (this.stopRun()) break;
      // A listing fetched before this device's own folder delete committed still
      // names the folder. Re-creating it after the sidebar removed it left an
      // empty directory with no server id, which the outbound step registered as
      // a NEW folder once the own-delete window closed: deleted folders came back
      // empty, for the whole team.
      if (this.isOwnDelete(path)) continue;
      if (this.unmaterializable.skip(path)) continue;
      // Here a pass ago: it left the disk just now (see `seenOnDisk`).
      if (this.inLeftFolder(path)) continue;
      if (this.seenOnDisk?.folders.has(pathKey(path)) && this.host?.folderLeftDisk?.(path) === true) {
        this.leftFolders.add(pathKey(path));
        continue;
      }
      try {
        // Only a directory this call actually created is a disk change — and it
        // is OUR change, so its watcher echo is remembered and consumed rather
        // than read as an external edit that needs another pull (#98).
        if (await ipc.ensureFolder(path, this.epoch())) {
          changedDisk = true;
          this.markMaterialized(path);
        }
      } catch (e) {
        if (ipc.isVaultMismatch(e)) return none;
        this.recordFailure({
          kind: "inbound",
          path,
          docId: null,
          reason: reasonOf(e),
          code: null,
        });
      }
    }

    // Many renames (a teammate moved a folder of notes): each one skips the
    // index's whole-vault link pass and ONE runs after the loop. Paid per
    // rename it was ~50 ms a note on a 1,200-note vault, growing with the
    // vault, all under the index lock the UI and the watcher wait on.
    const deferLinks = plan.renames.length > 1;
    let linksOwed = false;
    /** A rename the OS refused this pass: the next pass asks again (see below). */
    let renameRetryOwed = false;
    let renameRetryMs = 0;
    for (const move of plan.renames) {
      if (this.stopRun()) break;
      // A destination this OS cannot hold (Windows): keep the old local path.
      if (this.unmaterializable.skip(move.to)) {
        this.heldRenames.set(move.docId, move.from);
        continue;
      }
      // Nothing may still hold the old path when we move it.
      this.movedNow.set(move.docId, null);
      await this.host?.releaseDoc(move.docId);
      if (this.stale()) return { changedDisk, suppress: plan.suppress };
      // Ours, before the watcher can report it: a pass that follows a big folder
      // move runs for minutes, and the mapping still names `from` until it ends.
      // Unmarked, the delete drain paired each echo as THIS user's rename and
      // sent it back to the server, where a member is refused moving a
      // teammate's note, and the refusal put the file back: a loop.
      this.noteOwnMove(move.from, move.to);
      try {
        // Rust refuses a rename onto an existing file, so this cannot overwrite
        // content — we lean on that rather than pre-checking and racing.
        if (deferLinks) linksOwed = true;
        let retried = false;
        // Asked again a few times within the pass: on Windows a file another
        // program has open (a virus scan of a note just written, a cloud drive
        // uploading it) refuses the rename for a moment.
        for (let attempt = 0; ; attempt++) {
          try {
            if (deferLinks) await ipc.renamePath(move.from, move.to, this.epoch(), { deferLinks: true });
            else await ipc.renamePath(move.from, move.to, this.epoch());
            break;
          } catch (e) {
            const wait = INBOUND_RENAME_RETRY_MS[attempt];
            // Bounded per pass: a lock that lasts would otherwise hold the pull
            // chain for every note of a big folder move. The next pass asks again.
            if (wait === undefined || renameRetryMs + wait > INBOUND_RENAME_RETRY_BUDGET_MS) throw e;
            if (ipc.isVaultMismatch(e) || !renameMayClear(reasonOf(e))) throw e;
            renameRetryMs += wait;
            retried = true;
            await new Promise((r) => setTimeout(r, wait));
            if (this.stale()) {
              this.forgetOwnMove(move.from, move.to);
              return { changedDisk, suppress: plan.suppress };
            }
          }
        }
        changedDisk = true;
        this.movedNow.set(move.docId, move.to);
        this.host?.notePathChanged(move.docId, move.from, move.to);
        // The file was held open for a while: a teammate's edit that came
        // meanwhile may not have reached it. Written out once the mapping
        // below points at the new path (see `renamesLanded`).
        if (this.renameRetryDocs.delete(move.docId) || retried) this.renamesLanded.add(move.docId);
      } catch (e) {
        this.movedNow.delete(move.docId);
        if (ipc.isVaultMismatch(e)) return { changedDisk, suppress: plan.suppress };
        // Not moved: the old path is still this note, and deleting it is a real delete.
        this.forgetOwnMove(move.from, move.to);
        // The file is still at its old path, so the note stays mapped there and
        // the next pass moves it (see `heldRenames`). Mapped at the new path,
        // the old file read as a new note: it registered again with its old
        // folder (a folder the team had moved or deleted came back for
        // everyone) and the note was written a second time at the new path.
        // Also for an OS refusal `renameMayClear` calls settled (Windows says
        // "path not found" for some destination problems) while the file is
        // still here: the same split otherwise.
        const why = reasonOf(e);
        if (
          renameMayClear(why) ||
          (OS_REFUSAL.test(why) && (await ipc.noteExists(move.from, this.epoch()).catch(() => false)))
        ) {
          this.heldRenames.set(move.docId, move.from);
          this.renameRetryDocs.add(move.docId);
          renameRetryOwed = true;
        }
        this.recordFailure({
          kind: "inbound",
          path: move.to,
          docId: move.docId,
          reason: reasonOf(e),
          code: null,
        });
      }
    }
    if (renameRetryOwed) {
      this.inboundRenameRetries++;
      this.host?.pullAfter?.(
        Math.min(INBOUND_RENAME_REPULL_MS * 2 ** (this.inboundRenameRetries - 1), INBOUND_RENAME_REPULL_MAX_MS),
      );
    } else {
      // A note that was waiting and no longer has a move planned (deleted, its
      // access gone, moved back) waits for nothing, and the next refusal starts
      // from the short wait again.
      if (this.renameRetryDocs.size > 0) {
        const planned = new Set(plan.renames.map((m) => m.docId));
        for (const id of this.renameRetryDocs) if (!planned.has(id)) this.renameRetryDocs.delete(id);
      }
      if (this.renameRetryDocs.size === 0) this.inboundRenameRetries = 0;
    }
    if (linksOwed) {
      // Best effort: a failure here leaves the owed pass recorded in the index,
      // which runs it with its next link pass or the next open.
      try {
        await ipc.flushDeferredLinks(this.epoch());
      } catch (e) {
        if (!ipc.isVaultMismatch(e)) console.warn("[registry] deferred link pass failed", e);
      }
    }

    // A folder a teammate moved: its notes went above, its tree binaries go
    // here (the server's folder move carried their rows along at the same
    // sub-path). Without this the old directory kept them, was never emptied,
    // and the outbound half registered it again as a new folder.
    // A file the server DELETED is not carried: the folder's move took only its
    // live rows. Carried, it made the deleted subfolder again at the new path,
    // and the outbound half registered it as new folders: a teammate's delete
    // came back, empty, for everyone. It stays where it is; the removal loop
    // below deletes it there, under the same per-pass limit as every delete.
    const deadIds = tombstones ?? new Set<string>();
    const knownFiles = new Set(this.fileByPath.keys());
    // Collected first and ordered vacate-first: in a teammate's swap of two
    // folders, a file whose same-named twin has yet to leave steps aside
    // through a temporary name (`moveOrder.ts`) instead of being refused.
    const fileMoves: Array<{ from: string; to: string; id: string }> = [];
    for (const mf of plan.movedFolders ?? []) {
      const prefix = pathKey(mf.from) + "/";
      for (const [rp, fileId] of this.fileByPath) {
        if (!pathKey(rp).startsWith(prefix)) continue;
        if (deadIds.has(fileId)) continue;
        const to = mf.to + rp.slice(mf.from.length);
        if (this.unmaterializable.skip(to)) continue;
        fileMoves.push({ from: rp, to, id: fileId });
      }
    }
    for (const m of orderMoves(fileMoves, (x) => swapTempPath(x.from, x.id))) {
      if (this.stopRun()) break;
      if (await this.followFileMove(m.from, m.to)) changedDisk = true;
      if (this.stale()) return { changedDisk, suppress: plan.suppress };
    }
    // New work made here in that folder (a note or file the server has never
    // seen: written offline, or before the move reached this device) follows it
    // too, to the same place under the new path. Left behind, it kept the old
    // directory alive and the outbound half registered the old name again as a
    // second folder holding just that note. Only what no server row and no
    // removal accounts for moves; a destination already taken keeps it where it
    // is (Rust refuses to rename onto an existing path).
    if ((plan.movedFolders ?? []).length > 0) {
      if (await this.carryNewWorkIntoMovedFolders(plan, args.notes, args.binaries ?? [], knownFiles)) {
        changedDisk = true;
      }
      if (this.stale()) return { changedDisk, suppress: plan.suppress };
    }

    // Use bounded IPC batches for large revocations. Only one batch is resident
    // and in flight, and each yields to the UI before preparing the next one.
    // Authorization and the unconfirmed-content guard still precede every delete.
    const removalTotal = plan.trash.length + plan.removeFolders.length;
    if (removalTotal > 0) this.sink.phase("removing", removalTotal);
    const bulkRemoval = useBulkPath(plan.trash.length);
    /** Parent folders of the notes a teammate deleted that this pass removed. */
    const deletedNoteParents = new Set<string>();
    /** path → `.context/trash` copy made for unseen work before removal. */
    // The disk's binary hashes, listed once per pass and only if a revoked
    // binary needs them. A failed listing answers null: kept, never deleted.
    let binaryShas: Promise<Map<string, string | null> | null> | null = null;
    const localBinarySha = async (relPath: string): Promise<string | null> => {
      binaryShas ??= ipc.listBinaries(this.epoch()).then(
        (list) => new Map(list.map((b) => [b.relPath, b.sha256])),
        () => null,
      );
      const sha = (await binaryShas)?.get(relPath);
      // A big file nothing has read yet: read it now, for this decision only.
      if (sha !== null) return sha ?? null;
      return ipc.hashLargeFile(relPath, UPLOAD_PART_BYTES, this.epoch()).then(
        (s) => s.sha256,
        () => null,
      );
    };
    /** Revoked items the server answered readable again mid-pass: they stay. */
    const regranted = new Set<string>();
    let accessHeardAt = this.listingStartedAt;
    /** How many of `plan.trash` the chunks before this one held. */
    let reached = 0;
    try {
    for (const planned of chunked(plan.trash, bulkRemoval ? 64 : INBOUND_REMOVE_CONCURRENCY)) {
      const from = reached;
      reached += planned.length;
      if (this.stopRun()) return { changedDisk, suppress: plan.suppress };
      // Access changed again after this pass's listing (given back 30 s after a
      // removal, say): the rest of the plan may be out of date. Asked once per
      // new change, never per chunk, so a removal still in force only pays one
      // more check; before, a whole vault went on leaving the disk for minutes
      // after it was given back, then downloaded again.
      const heard = this.host?.accessSignalAt?.() ?? 0;
      if (heard > accessHeardAt) {
        accessHeardAt = heard;
        const left = plan.trash.slice(from).filter((t) => t.reason === "revoked" && !regranted.has(t.docId));
        for (const id of await this.regrantedSince(vaultId, left)) regranted.add(id);
        if (this.stopRun()) return { changedDisk, suppress: plan.suppress };
      }
      // Kept, and still out of this pass's sight (`suppress`): its listing is
      // the one that left them out, so registering them from it would send
      // every kept note up again as new. The access change already asked for
      // the pull whose listing names them.
      const group = regranted.size === 0 ? planned : planned.filter((g) => {
        if (!regranted.has(g.docId)) return true;
        this.sink.item("ok");
        return false;
      });
      if (group.length === 0) continue;
      const ready: InboundTrash[] = [];
      /** Revoked notes holding work the server never saw: judged again just
       *  before they leave the disk (see below). */
      const unsentRevoked = new Set<string>();
      /** Revoked binaries whose bytes left their agreed base (edited here and
       *  not uploaded yet): judged again with the notes, removed after. */
      const unsentBinaries: InboundTrash[] = [];
      /** Notes a teammate deleted that held work the server never saw: they
       *  leave all the same (deleted means deleted), and the person is told. */
      const unsentDeleted = new Set<string>();
      /** Which of them hold CRDT ops the server never saw (the rest: the file left its disk base). */
      const heldUnseenOf = new Set<string>();
      // Revoked or deleted notes whose file left its disk base (edited on disk,
      // not yet taken in): one index query per chunk, never a read per note. A
      // failed query falls back to reading each one.
      const revokedNotes = group.filter((g) => (g.reason === "revoked" || g.reason === "deleted") && !g.binary);
      const drifted: Set<string> | null =
        revokedNotes.length === 0
          ? new Set()
          : await (async () =>
              ipc.listDiskDrift(revokedNotes.map((g) => ({ docId: g.docId, path: g.path })), this.epoch()))()
              .then((rows) => new Set(rows.map((r) => r.docId)), () => null);
      let cancelled = false;
      await runPool(group, async (gone) => {
        try {
          if (gone.binary) {
            if (gone.reason === "revoked") {
              const base = this.fileBases.get(gone.docId) ?? null;
              const local = base === null ? null : await localBinarySha(gone.path);
              if (base !== null && local !== null && local !== base) {
                unsentBinaries.push(gone);
                return;
              }
            }
            const removed = await this.removeRevokedBinary(gone, localBinarySha);
            if (removed) changedDisk = true;
            this.sink.item(removed ? "ok" : "failed");
            return;
          }
          // The gate is UNSEEN WORK, not `pushed`: a stale device (nothing new
          // since the server's last acknowledgement) accepts the delete or the
          // revocation outright; a device holding ops the server never saw keeps
          // a recovery copy under `.context/trash` first (offline
          // reconciliation D1/D7). Measured BEFORE the release, while a resident
          // bridge still answers for ops not yet in SQLite.
          // This device deleted the note at its OLD path, and the file now sits
          // somewhere else: a move (an outside script moving and rewriting a
          // note, #410) that the disk-delete drain read as a delete. The user
          // never deleted these words, so the file stays and comes back as a
          // new note; the old id stays dead on the server.
          if (
            gone.reason === "deleted" && gone.deletedFrom &&
            this.isOwnDelete(gone.deletedFrom) && !this.isOwnDelete(gone.path)
          ) {
            await this.host?.releaseDoc(gone.docId);
            await ipc.rebindNoteId(gone.path, crypto.randomUUID(), this.epoch());
            this.baselineDocs.delete(gone.docId);
            plan.suppress.delete(gone.path);
            changedDisk = true;
            console.info(`[sync] ${gone.path} was moved, not deleted: keeping it as a new note`);
            this.sink.item("ok");
            return;
          }
          // A note this device deleted in-app moments ago is the user's own
          // decision: no recovery copy, no report, whatever it held unpushed.
          let verdict = gone.reason !== "revoked" && this.isOwnDelete(gone.path)
            ? "none"
            : await this.unseenWorkVerdict(gone.docId, gone.path);
          if (gone.reason === "revoked" && verdict !== "none") {
            verdict = await this.revokedVerdict(gone, verdict, args.titles);
          }
          // What this device holds that the server never saw, before "unknown"
          // is promoted below: a never-opened file with no baseline is not an
          // offline edit, and must not be reported as one.
          const heldUnseen = verdict === "unseen";
          if (verdict === "unknown" && gone.reason === "deleted") {
            // No content baseline is not the same as no identity. Newly created
            // or never-opened files can lack CRDT/disk-base state, while the
            // index still proves this is exactly the tombstoned document.
            // Preserve its bytes before accepting the team's deletion. A fresh
            // local ID at the same path is NOT proof and stays protected.
            const indexed = await args.titles();
            if (indexed.some((note) => note.id === gone.docId && samePath(note.path, gone.path))) {
              verdict = "unseen";
            }
          }
          if (verdict === "unknown") {
            // Unprovable identity: the old "left on disk" refusal, unchanged.
            this.recordFailure({
              kind: "orphan", path: gone.path, docId: gone.docId, code: null,
              reason: gone.reason === "revoked"
                ? "access was removed, but this device never confirmed its content upstream, so it was left on disk"
                : "deleted on the server, but this device never confirmed its content, so it was left on disk",
            });
            // Releasing the claim lets a file that is really a NEW note at this
            // path (re-imported under a fresh local id) register on a later
            // pass. A file still carrying THIS doc_id stays suppressed without
            // it: `planInbound` suppresses any local note whose own id is
            // tombstoned, and the server refuses a dead id with `note_deleted`
            // besides (prod 2026-09-23).
            if (gone.reason !== "revoked" && this.baselineDocs.delete(gone.docId)) releasedClaims++;
            this.sink.item("failed");
            return;
          }
          this.removingDocs.add(gone.docId);
          await this.host?.releaseDoc(gone.docId);
          // A delete or an access removal leaves this disk outright (decided
          // 2026-11-19): no local copy, and unsent edits are not pushed into
          // the deleted note either. Deleted means deleted.
          if (
            gone.reason === "revoked" &&
            (verdict === "unseen" || this.changedSinceIndex.has(gone.docId) ||
              (drifted ? drifted.has(gone.docId) : await this.fileAheadOfDiskBase(gone.docId, gone.path)))
          ) {
            unsentRevoked.add(gone.docId);
          }
          if (
            gone.reason === "deleted" &&
            !this.isOwnDelete(gone.path) &&
            (heldUnseen || (drifted ? drifted.has(gone.docId) : await this.fileAheadOfDiskBase(gone.docId, gone.path)))
          ) {
            unsentDeleted.add(gone.docId);
            if (heldUnseen) heldUnseenOf.add(gone.docId);
          }
          if (!this.stopRun()) ready.push(gone);
        } catch (e) {
          if (ipc.isVaultMismatch(e) || this.stale()) {
            cancelled = true;
            return;
          }
          this.sink.item(this.recordFailure({
            kind: "inbound", path: gone.path, docId: gone.docId,
            reason: reasonOf(e), code: null,
          }));
        }
      }, { concurrency: INBOUND_REMOVE_CONCURRENCY, shouldStop: () => cancelled || this.stopRun() });
      if (cancelled || this.stopRun()) return { changedDisk, suppress: plan.suppress };
      // A quick access flap (No access, then back a second later) must not cost
      // the person what they typed: the revocation was confirmed while access
      // was off, but this pass can reach the removal after it came back, and
      // the files then returned from the server WITHOUT the unsent edits. So a
      // revoked note holding unsent work is asked about once more, after a
      // short settle, and stays (and is pushed) if the server reads it as
      // readable again. A failed check also keeps it: removal needs an answer.
      // A revocation still in force removes it exactly as before.
      if (unsentRevoked.size > 0 || unsentBinaries.length > 0) {
        const { kept, readable } = await this.recheckUnsentRevocations(vaultId, [
          ...ready.filter((g) => unsentRevoked.has(g.docId)),
          ...unsentBinaries,
        ]);
        if (this.stopRun()) return { changedDisk, suppress: plan.suppress };
        for (const g of unsentBinaries) {
          if (kept.has(g.docId)) {
            plan.suppress.delete(g.path);
            console.info(`[sync] ${g.path}: access came back before its unsent changes were removed; kept`);
            this.sink.item("ok");
            continue;
          }
          const removed = await this.removeRevokedBinary(g, localBinarySha);
          if (removed) {
            changedDisk = true;
            this.reportUnsentRemoved(g);
          }
          this.sink.item(removed ? "ok" : "failed");
        }
        if (kept.size > 0) {
          for (let i = ready.length - 1; i >= 0; i--) {
            const g = ready[i];
            if (!kept.has(g.docId)) continue;
            ready.splice(i, 1);
            plan.suppress.delete(g.path);
            this.changedSinceIndex.delete(g.docId);
            console.info(`[sync] ${g.path}: access came back before its unsent edits were removed; kept`);
          }
          // Only an id the server ANSWERED as readable leaves the named set;
          // an unanswered one stays named, so the next pass judges it again
          // (as `confirmRevocations` does on a failed check).
          if (readable.size > 0) this.host?.revocationRefused?.([...readable]);
        }
      }
      let outcomes: Array<{ path: string; error: string | null }>;
      // BEFORE the removal: the watcher echo of these files must never read as
      // the user deleting them (#419). The mappings are still in place until
      // this pass prunes them, so nothing else would tell the two apart.
      this.markOwnRemovals(ready.map((gone) => gone.path));
      try {
        // A revoked note judged clean was judged from the index, which can lag
        // a save by up to a second: removed only while its bytes are still the
        // ones last synced. A save that raced the access change stays, and the
        // next pass sees it as unsent work (kept if access came back).
        const atBase = (gone: InboundTrash) =>
          gone.reason === "revoked" && !unsentRevoked.has(gone.docId) ? gone.docId : null;
        if (bulkRemoval) {
          outcomes = ready.length === 0 ? [] : await ipc.deleteFilesBatch(ready.map((gone) => ({
            path: gone.path, docId: gone.reason === "revoked" ? gone.docId : null, ifAtBaseOf: atBase(gone),
          })), this.epoch());
        } else {
          outcomes = await Promise.all(ready.map(async (gone) => {
            try {
              const base = atBase(gone);
              if (base !== null) {
                const [out] = await ipc.deleteFilesBatch([{ path: gone.path, docId: null, ifAtBaseOf: base }], this.epoch());
                return out ?? { path: gone.path, error: "local cleanup did not return a result" };
              }
              await ipc.deleteFile(gone.path, this.epoch());
              return { path: gone.path, error: null };
            } catch (e) {
              if (ipc.isVaultMismatch(e)) throw e;
              return { path: gone.path, error: reasonOf(e) };
            }
          }));
        }
      } catch (e) {
        if (ipc.isVaultMismatch(e) || this.stale()) return { changedDisk, suppress: plan.suppress };
        outcomes = ready.map((gone) => ({ path: gone.path, error: reasonOf(e) }));
      }
      if (this.stale()) return { changedDisk, suppress: plan.suppress };
      const byPath = new Map(outcomes.map((out) => [out.path, out]));
      for (const gone of ready) {
        const out = byPath.get(gone.path);
        if (!out || out.error) {
          this.forgetOwnRemoval(gone.path); // still on disk: nothing of ours to echo
          if (gone.reason === "revoked") this.revokedKept.set(pathKey(gone.path), gone.docId);
          if (out?.error === CHANGED_ON_DISK) {
            if (gone.reason === "revoked") this.changedSinceIndex.add(gone.docId);
            console.info(`[sync] ${gone.path}: saved while its access changed; kept for the next pass`);
            this.sink.item("ok");
            continue;
          }
          this.sink.item(this.recordFailure({ kind: "inbound", path: gone.path, docId: gone.docId,
            reason: out?.error ?? "local cleanup did not return a result", code: null }));
          continue;
        }
        this.revokedKept.delete(pathKey(gone.path));
        this.changedSinceIndex.delete(gone.docId);
        changedDisk = true;
        this.baselineDocs.delete(gone.docId);
        this.authoredDocs.delete(gone.docId);
        this.host?.noteRemoved(gone.docId, gone.path, null, gone.reason, bulkRemoval);
        if (gone.reason === "revoked" && unsentRevoked.has(gone.docId)) this.reportUnsentRemoved(gone);
        if (gone.reason === "deleted" && unsentDeleted.has(gone.docId)) {
          // Said once, like an access removal's unsent work: since the trash
          // went (2026-11-19) the words just vanished with no notice.
          console.info(`[sync] ${gone.path}: deleted by a teammate with unsent changes here (${heldUnseenOf.has(gone.docId) ? "ops the server never saw" : "file changed on disk"}); told the person`);
          reconcileReport.record({ kind: "deletedByTeammate", docId: gone.docId, path: gone.path });
        }
        if (gone.reason === "deleted" && gone.path.includes("/")) {
          deletedNoteParents.add(gone.path.slice(0, gone.path.lastIndexOf("/")));
        }
        this.sink.item("ok");
      }
      // Removed (dropped by its host) or kept: either way no longer held.
      for (const g of group) this.removingDocs.delete(g.docId);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    } finally {
      this.removingDocs.clear();
    }

    // A tombstoned doc whose old path a live note has since taken: its baseline
    // claim is all that is left of it, and keeping it would re-stub the path.
    for (const docId of plan.releaseClaims) this.baselineDocs.delete(docId);

    // Paths the plan suppressed WITHOUT trashing: a tombstoned note whose file
    // is still on disk under an identity the index no longer ties to the
    // tombstone (a materialized placeholder whose mapping was pruned). The plan
    // cannot prove that file IS the deleted note, so it leaves it — rightly, for
    // a file with text in it. An EMPTY file is different: there is no work in it
    // to lose, and left alone it sits unmapped, uncounted and unsyncable forever
    // (21 zero-byte stubs under re-created "… 2/" folders in one vault). So the
    // empty ones can be removed permanently without risking user content.
    // (`plan.stubs` is only ever filled for notes the server confirmed deleted —
    // never for revocations or a listing that didn't report tombstones, where
    // "I don't know" must remove nothing.)
    for (const path of plan.stubs) {
      if (this.stopRun()) break;
      if (!(await this.isEmptyOnDisk(path))) {
        // A file WITH content at a path the server says was deleted, and no
        // docId match to prove it is that note (the `dead && loc === undefined`
        // branch in `planInbound`). We will not trash it — we cannot prove whose
        // it is — but we must also stop claiming it, or the baseline suppresses
        // this path on every pass forever and the user's content becomes
        // permanently unsyncable while the header still reads "Synced".
        //
        // That is exactly what re-dropping a previously-synced folder did: 176
        // `Daily/*` tombstones still held baseline entries, the re-imported files
        // landed on those same paths under fresh local index ids, and all 176 were
        // suppressed — `0/174`, nothing queued, no error, and only opening a note
        // synced it (the editor calls `registerNote` directly, bypassing
        // `suppress`). Releasing the claim lets the NEXT pass register it as the
        // new local note it is.
        //
        // The trade this makes, deliberately: a file that really IS the deleted
        // note — same path, new local identity — re-registers under a fresh docId
        // instead of staying dead (the resurrect this branch was written to
        // prevent). That case is visible and re-deletable; silent permanent
        // divergence is neither, and `.md` on disk is the source of truth. The
        // device that performed the delete removes its own file, so it never
        // reaches here. Recorded rather than done silently.
        for (const [docId, rp] of [...this.baselineDocs]) {
          if (rp !== path) continue;
          this.baselineDocs.delete(docId);
          releasedClaims++;
          this.recordFailure({
            kind: "inbound",
            path,
            docId,
            reason:
              "deleted on the server but still on disk with content, so it is being re-registered as a new local note",
            code: "resurrected_local_note",
          });
        }
        continue;
      }
      if (this.stale()) return { changedDisk, suppress: plan.suppress };
      try {
        this.markOwnRemovals([path]);
        await ipc.deleteFile(path, this.epoch());
        changedDisk = true;
        // Nothing is at that path any more, so no baseline entry may keep
        // claiming it (which would suppress a genuinely new file there later).
        for (const [docId, rp] of [...this.baselineDocs]) {
          if (rp === path) this.baselineDocs.delete(docId);
        }
      } catch (e) {
        if (ipc.isVaultMismatch(e)) return { changedDisk, suppress: plan.suppress };
        // Left on disk; it stays suppressed and harmless, as before.
      }
    }

    if (releasedClaims > 0) {
      try {
        this.host?.claimsReleased?.();
      } catch (e) {
        console.warn("[registry] claimsReleased listener threw", e);
      }
    }

    // Folders the server has deleted, moved away from, or taken this user's
    // access to (made private: absent from the permission-filtered listing with
    // no tombstone), children before parents, AFTER the trash loop above has
    // moved their notes out. Empty-only removal (`remove_dir`, never recursive):
    // a folder still holding anything stays on disk and — its dead mapping
    // dropped below — re-registers under a fresh id, because content must live
    // somewhere. Either way the stale id leaves the map, so nothing can later
    // rename/color/re-register against a deleted server row.
    // Folders a teammate DELETED that survive the empty-only removal stay
    // pending; whether one is kept for this device's new notes (D8) is judged
    // in the outbound half, which can tell new work from leftovers.
    const listedFolderIds = new Set(args.serverFolders.map((f) => f.id));
    const listedFolderPath = new Map(args.serverFolders.map((f) => [f.id, f.path] as const));
    // A folder a teammate's delete just emptied that NO server folder owns (the
    // directories a followed move created, deleted before this device recorded
    // their ids): removed, deepest first and empty-only, up to the first folder
    // the server knows. Left, the outbound half saw an empty unknown folder and
    // registered it, bringing the deleted folder back, empty, for everyone.
    {
      const known = new Set(
        [...args.serverFolders.map((f) => f.path), ...this.folderByPath.keys(), ...this.revokedFolders.keys()].map(pathKey),
      );
      const tried = new Set<string>();
      const chains = [...deletedNoteParents].sort((a, b) => b.split("/").length - a.split("/").length);
      for (const start of chains) {
        if (this.stopRun()) break;
        for (let dir = start; dir; dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "") {
          const key = pathKey(dir);
          if (known.has(key) || tried.has(key)) break;
          tried.add(key);
          this.markOwnRemovals([dir]);
          let removed = false;
          try {
            removed = await ipc.deleteFolderIfEmpty(dir, this.epoch());
          } catch (e) {
            this.forgetOwnRemoval(dir);
            if (ipc.isVaultMismatch(e)) return { changedDisk, suppress: plan.suppress };
            break;
          }
          if (!removed) {
            this.forgetOwnRemoval(dir);
            break;
          }
          changedDisk = true;
          this.markMaterialized(dir);
        }
      }
    }
    // Empty directories inside a folder being removed that no server folder
    // owns (a teammate's move made them while the folder was being deleted):
    // gone first, deepest first, each empty-only. Left, they held the dead
    // folder open on this one disk forever, an empty tree nobody else had.
    const ownedFolder = new Set([...this.folderByPath.keys(), ...this.revokedFolders.keys()].map(pathKey));
    const localDirs = args.folders.map((f) => f.path).sort((a, b) => b.split("/").length - a.split("/").length);
    for (const path of plan.removeFolders) {
      if (this.stopRun()) break;
      const folderId = this.folderByPath.get(path) ?? this.revokedFolders.get(path);
      const prefix = pathKey(path) + "/";
      for (const sub of localDirs) {
        if (!pathKey(sub).startsWith(prefix) || ownedFolder.has(pathKey(sub))) continue;
        this.markOwnRemovals([sub]);
        try {
          if (await ipc.deleteFolderIfEmpty(sub, this.epoch())) {
            changedDisk = true;
            this.markMaterialized(sub);
          } else this.forgetOwnRemoval(sub);
        } catch (e) {
          this.forgetOwnRemoval(sub);
          if (ipc.isVaultMismatch(e)) return { changedDisk, suppress: plan.suppress };
        }
      }
      try {
        // A folder this device deleted in-app is removed whole (the sidebar's
        // own recursive delete), never kept as a teammate's delete would be.
        const own = this.isOwnDelete(path);
        // A folder this pass removes is not one the user deleted on disk: its
        // `tree` echo must never reach the server as a folder delete.
        this.markOwnRemovals([path]);
        let removed = await ipc.deleteFolderIfEmpty(path, this.epoch());
        if (!removed && own) {
          await ipc.deletePath(path, this.epoch());
          removed = true;
        }
        if (!removed) this.forgetOwnRemoval(path);
        // A failed child removal also keeps its parents pending. Their being
        // non-empty is not evidence of NEW local work and must not resurrect
        // an otherwise deleted subtree.
        // A tombstoned folder that is not empty stays pending too (#409). Its
        // leftovers are usually the deleted notes this pass could not remove
        // YET (not live, a cap, an unanswered check): reading "not empty" as
        // new local work dropped the dead id, so the outbound half registered
        // the folder as brand-new and it came back, empty, for everyone. The
        // outbound prune judges real new work (`newLocalWork`: an unmapped
        // note no deletion accounts for) and only then lets it re-register.
        // A folder a teammate MOVED whose old directory still holds leftovers
        // (deleted notes a cap kept for now) is pending as well: forgotten, the
        // outbound half registered the old name as a brand-new folder.
        const movedAway =
          folderId !== undefined &&
          listedFolderIds.has(folderId) &&
          pathKey(listedFolderPath.get(folderId) ?? "") !== pathKey(path);
        const pending =
          !removed && folderId !== undefined && (!listedFolderIds.has(folderId) || movedAway);
        if (pending) {
          if (this.revokedFolders.get(path) !== folderId) {
            this.revokedFolders.set(path, folderId);
            this.persist();
          }
        } else if (this.revokedFolders.delete(path)) {
          this.persist();
        }
        this.sink.item("ok");
        if (removed) {
          changedDisk = true;
          this.markMaterialized(path); // our removal; one watcher echo to swallow
        }
      } catch (e) {
        if (ipc.isVaultMismatch(e)) return { changedDisk, suppress: plan.suppress };
        // A failed removal is not evidence of new local work. Retain the
        // deleted identity across retries/restarts rather than registering the
        // same directory as a brand-new folder in the outbound half below.
        if (folderId !== undefined) {
          this.revokedFolders.set(path, folderId);
          this.persist();
        }
        this.sink.item("failed");
        this.recordFailure({
          kind: "inbound",
          path,
          docId: null,
          reason: reasonOf(e),
          code: null,
        });
      }
      this.folderByPath.delete(path);
    }
    if (plannedRemovals > 0) {
      this.sink.flush();
      this.sink.phase("registering", 0);
    }
    // Drop EVERY mapping whose id is tombstoned, not just the ones whose dir
    // still existed: a surviving dead entry would make `registerFolder` at the
    // same path adopt the deleted row's id and silently skip creating.
    if (args.folderTombstones) {
      const dead = new Set(args.folderTombstones);
      for (const [rp, id] of [...this.folderByPath]) {
        if (dead.has(id)) this.folderByPath.delete(rp);
      }
    }

    return { changedDisk, suppress: plan.suppress };
  }

  /**
   * Pair each missing mapped path with an unmapped local file holding its
   * exact text (sha256 of this device's local CRDT text against the file), and
   * turn the pair into a RENAME: the server row moves (`renamePath`) and the
   * index row gets the doc_id back (`rebindNoteId`). Each candidate is used
   * once; a text shared by two candidates is ambiguous and pairs nothing. The
   * listing row is rewritten in place so the rest of the pass agrees.
   * Returns from → to for every pair that landed.
   */
  private async pairClosedAppRenames(
    missingMapped: string[],
    unmapped: string[],
    serverNotes: RegisteredNote[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (missingMapped.length === 0 || unmapped.length === 0 || !this.host?.localText) return out;
    const held = this.host.heldDocIds?.() ?? null;
    // A conflict move the registry made itself is not a rename made while the
    // app was closed; pairing it renamed the teammate's note (see `ownMoves`).
    missingMapped = missingMapped.filter((p) => !this.isOwnMove(p));
    unmapped = unmapped.filter((p) => !this.isOwnMove(p));
    if (missingMapped.length === 0 || unmapped.length === 0) return out;
    const byHash = new Map<string, string | null>(); // null ⇒ ambiguous
    for (const p of unmapped) {
      let text: string;
      try {
        text = await ipc.readNote(p, this.epoch());
      } catch (e) {
        if (ipc.isVaultMismatch(e)) return out;
        continue;
      }
      if (text.trim().length === 0) continue;
      const h = await sha256Hex(text);
      byHash.set(h, byHash.has(h) ? null : p);
    }
    if (byHash.size === 0) return out;
    for (const from of missingMapped) {
      if (this.stopRun()) break;
      const docId = this.byPath.get(from)?.docId;
      if (!docId || (held && held.has(docId))) continue;
      let text: string | null = null;
      try {
        text = (await this.host.localText(docId)) ?? null;
      } catch {
        text = null;
      }
      if (!text || text.trim().length === 0) continue;
      const to = byHash.get(await sha256Hex(text));
      if (!to) continue;
      byHash.delete(await sha256Hex(text));
      const res = await this.moveOnServer(from, to);
      if (!res.ok) {
        // Renamed in Finder while the app was closed, and the server says no
        // (view-only, a lock…): the old name goes back, or the next pull
        // would bring the note back at the old path AND keep the renamed copy.
        if (res.refused && (await this.revertRefusedMove(from, to))) {
          try {
            await ipc.rebindNoteId(from, docId, this.epoch());
          } catch (e) {
            if (ipc.isVaultMismatch(e)) return out;
          }
          toast(renameRefusedMessage(from, false, res.code, res.status), "error");
        }
        continue;
      }
      try {
        await ipc.rebindNoteId(to, docId, this.epoch());
      } catch (e) {
        if (ipc.isVaultMismatch(e)) return out;
        console.warn(`[registry] couldn't rebind ${to} to ${docId}`, e);
      }
      for (const n of serverNotes) {
        if (noteDocId(n) !== docId) continue;
        if (n.relPath !== undefined) n.relPath = to;
        if (n.rel_path !== undefined || n.relPath === undefined) n.rel_path = to;
      }
      console.info(`[registry] ${from} → ${to} (renamed while the app was closed; keeping doc ${docId})`);
      out.set(from, to);
    }
    return out;
  }

  /**
   * Pair each registered folder whose directory is gone with an unregistered
   * folder that appeared, while the app was closed (#276), and turn the pair
   * into ONE server folder move (`renamePath` → `PATCH /folders/:id`), exactly
   * what the live `docSession.drainFolderMoves` (#221/#266) does when it SEES
   * the move. The folder id, and every note and `files` id under it, is kept;
   * the old path stops existing on the server, so no device re-materializes it.
   *
   * Positive evidence only — absence alone never moves or deletes anything,
   * which is what keeps an unmounted volume or a half-copied folder safe:
   *  - G = a folder this device recorded an id for, missing on disk, which the
   *    server still lists under that id at the SAME path and has not
   *    tombstoned (a server-side move or delete is the inbound step's job);
   *  - C = a folder on disk the server does not list and this device has no id
   *    for, whose parent is the root or a registered folder (the move needs a
   *    parent id);
   *  - evidence = mapped notes under G whose file at `C/<sub-path>` hashes to
   *    this device's local CRDT text, plus registered binaries under G whose
   *    file at `C/<sub-path>` hashes to the agreed base (`fileBases`). A
   *    binary with no base, or a note with no local text, counts on neither
   *    side. At least {@link FOLDER_MOVE_MIN_RATIO} of what G held must match,
   *    and each C is used once.
   * Below the ratio nothing happens here and the pass behaves as before. A
   * move the server refuses changes nothing. The listing rows are rewritten in
   * place so the rest of the pass agrees. Returns from → to per landed move.
   */
  private async pairClosedAppFolderMoves(
    localFolders: readonly string[],
    localNotes: readonly string[],
    serverFolders: RegisteredFolder[],
    serverNotes: RegisteredNote[],
    folderTombstones: readonly string[] | null,
    titles?: () => Promise<ipc.NoteTitle[]>,
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (this.folderByPath.size === 0 || localFolders.length === 0) return out;
    // The local index carries a note's id with its file (filesystem identity),
    // so a note EDITED while the folder moved still proves the move: by bytes
    // alone a one-note folder edited while closed never paired, its old path
    // came back from the server and the edited copy stayed unsynced.
    let indexAt: Map<string, string> | null | undefined;
    const indexPathOf = async (docId: string): Promise<string | undefined> => {
      if (indexAt === undefined) {
        try {
          indexAt = titles ? new Map((await titles()).map((t) => [t.id, t.path] as const)) : null;
        } catch {
          indexAt = null;
        }
      }
      return indexAt?.get(docId);
    };
    const under = (p: string, root: string) => p === root || p.startsWith(root + "/");
    const topmost = (paths: readonly string[]) =>
      paths.filter((p) => !paths.some((q) => q !== p && under(p, q)));
    const localCi = new Set(localFolders.map((p) => pathKey(p)));
    const serverPathById = new Map(serverFolders.map((f) => [f.id, f.path] as const));
    const serverCi = new Set(serverFolders.map((f) => pathKey(f.path)));
    const mappedCi = new Set([...this.folderByPath.keys()].map((p) => pathKey(p)));
    const dead = new Set(folderTombstones ?? []);
    const allGone = [...this.folderByPath]
      .filter(([p, id]) => {
        if (localCi.has(pathKey(p)) || dead.has(id)) return false;
        const now = serverPathById.get(id);
        return now !== undefined && samePath(now, p);
      })
      .map(([p]) => p);
    const gone = topmost(allGone);
    if (gone.length === 0) return out;
    // Its parent must be the root, a registered folder, or itself a folder only
    // this disk has (the move registers it first, `moveOnServer`), up to one
    // that is. Requiring a REGISTERED parent missed every folder moved into a
    // new folder while the app was closed: its notes went over one by one
    // into a second folder with no sharing rows, and the people the old one
    // was shared with lost them (2026-11-28 five-app test).
    const newHere = (p: string) => !serverCi.has(pathKey(p)) && !mappedCi.has(pathKey(p));
    const cands = localFolders.filter((c) => {
      if (!newHere(c)) return false;
      for (let a = parentDir(c); a !== ""; a = parentDir(a)) {
        if (this.folderByPath.has(a)) return true;
        if (!newHere(a)) return false;
      }
      return true;
    });
    if (cands.length === 0) return out;

    const notesOnDisk = new Set(localNotes);
    const mappedNotes = [...this.byPath].map(([relPath, m]) => ({ relPath, docId: m.docId }));
    const mappedFiles = [...this.fileByPath].flatMap(([relPath, fileId]) => {
      const base = this.fileBases.get(fileId);
      return base ? [{ relPath, base }] : [];
    });
    let binaryShas: Map<string, string> | null | undefined;
    const localBinaryShas = async (): Promise<Map<string, string> | null> => {
      if (binaryShas !== undefined) return binaryShas;
      try {
        const list = await ipc.listBinaries(this.epoch());
        // A big file not read yet says nothing about where it came from.
        binaryShas = new Map(list.flatMap((b) => (b.sha256 ? [[b.relPath, b.sha256] as const] : [])));
      } catch (e) {
        if (!ipc.isVaultMismatch(e)) console.warn("[registry] folder move: couldn't list binaries", e);
        binaryShas = null;
      }
      return binaryShas;
    };
    const docShas = new Map<string, string | null>();
    const docSha = async (docId: string): Promise<string | null> => {
      if (docShas.has(docId)) return docShas.get(docId) ?? null;
      let text: string | null = null;
      try {
        text = (await this.host?.localText?.(docId)) ?? null;
      } catch {
        text = null;
      }
      const sha = text == null ? null : await sha256Hex(text);
      docShas.set(docId, sha);
      return sha;
    };
    const fileSha = async (path: string): Promise<string | null> => {
      try {
        return await sha256Hex(await ipc.readNote(path, this.epoch()));
      } catch {
        return null;
      }
    };
    const usedCands = new Set<string>();

    // PLAN deepest first, MOVE parents first: the same rule as the live
    // `docSession.drainFolderMoves`. A paired sub-folder counts for its parent
    // when its new place lies under the parent's candidate and is no evidence
    // either way when it went elsewhere, so "rename P and P/Sub" stays two
    // folder moves and "move Sub out, delete the emptied P" stays Sub's move;
    // by position alone the parent sank and its notes went over one by one into
    // a folder without its sharing rows (2026-11-28 five-app test).
    type Plan = {
      g: string;
      to: string;
      notesUnder: typeof mappedNotes;
      matched: Set<string>;
      matchedFiles: Set<string>;
      score: number;
      total: number;
    };
    const plans: Plan[] = [];
    // The TOPMOST planned folder below `g` holding `p`, counted only where it
    // landed at its parent's spot under the candidate (see the live drain's
    // `landsUnder`: counted under any candidate above, a folder two levels
    // down paired with the renamed top folder).
    const ownerBelow = (p: string, g: string): Plan | undefined => {
      let best: Plan | undefined;
      for (const pl of plans) {
        if (pl.g === g || !under(pl.g, g) || !under(p, pl.g)) continue;
        if (!best || pl.g.length < best.g.length) best = pl;
      }
      return best;
    };
    const landsUnder = (o: Plan, g: string, c: string): boolean => {
      const rel = o.g.slice(g.length + 1);
      const i = rel.lastIndexOf("/");
      const want = i === -1 ? c : c + "/" + rel.slice(0, i);
      return parentDir(o.to) === want;
    };
    const goneBelow = (g: string) => topmost(allGone.filter((p) => p !== g && under(p, g)));
    const planFor = async (g: string): Promise<boolean> => {
      for (const s of goneBelow(g)) if (!(await planFor(s))) return false;
      if (this.stopRun()) return false;
      const notesUnder = mappedNotes.filter((n) => under(n.relPath, g));
      const filesUnder = mappedFiles.filter((f) => under(f.relPath, g));
      if (notesUnder.length + filesUnder.length === 0) return true; // no evidence either way — as before
      const shas = filesUnder.length > 0 ? await localBinaryShas() : null;
      if (this.stale()) return false;
      let best: Plan | null = null;
      for (const c of cands) {
        if (usedCands.has(c)) continue;
        const at = (p: string) => c + p.slice(g.length);
        let total = 0;
        const matched = new Set<string>();
        const matchedFiles = new Set<string>();
        const present: typeof mappedNotes = [];
        const filesPresent: typeof mappedFiles = [];
        for (const n of notesUnder) {
          const o = ownerBelow(n.relPath, g);
          if (!o) {
            total++;
            if (notesOnDisk.has(at(n.relPath))) present.push(n);
          } else if (landsUnder(o, g, c)) {
            total++;
            if (o.matched.has(n.docId)) matched.add(n.docId);
          }
        }
        for (const f of filesUnder) {
          const o = ownerBelow(f.relPath, g);
          if (!o) {
            total++;
            if (shas?.has(at(f.relPath))) filesPresent.push(f);
          } else if (landsUnder(o, g, c)) {
            total++;
            if (o.matchedFiles.has(f.relPath)) matchedFiles.add(f.relPath);
          }
        }
        if (total === 0) continue;
        const need = Math.ceil(total * FOLDER_MOVE_MIN_RATIO);
        if (matched.size + matchedFiles.size + present.length + filesPresent.length < need) continue; // no hashing at all
        for (const n of present) {
          const carried = await indexPathOf(n.docId);
          if (this.stale()) return false;
          if (carried !== undefined && samePath(carried, at(n.relPath))) {
            matched.add(n.docId);
            continue;
          }
          const a = await docSha(n.docId);
          if (this.stale()) return false;
          if (a == null) continue;
          const b = await fileSha(at(n.relPath));
          if (this.stale()) return false;
          if (a === b) matched.add(n.docId);
        }
        for (const f of filesPresent) if (shas!.get(at(f.relPath)) === f.base) matchedFiles.add(f.relPath);
        const score = matched.size + matchedFiles.size;
        if (score >= need && (!best || score > best.score)) {
          best = { g, to: c, notesUnder, matched, matchedFiles, score, total };
        }
      }
      if (best) {
        usedCands.add(best.to);
        plans.push(best);
      }
      return true;
    };
    for (const g of gone) if (!(await planFor(g))) return out;

    // A ROTATION (`mv B C && mv A B`): A's items sit in B, a folder still on
    // disk and registered. Same rule as the live `docSession.drainFolderMoves`:
    // B is A's target only when A's items match there AND B's own items no
    // longer match at their own paths but match under a new folder (or the next
    // folder of a chain); B moves first, then A takes its path. By name alone
    // B's sharing reached A's notes (2026-11-28 five-app test).
    const regDirs = [...this.folderByPath.keys()].filter((p) => localCi.has(pathKey(p)));
    const notesOf = (g: string) => mappedNotes.filter((n) => under(n.relPath, g));
    const filesOf = (g: string) => mappedFiles.filter((f) => under(f.relPath, g));
    const scoreAt = async (g: string, c: string) => {
      const notes = notesOf(g);
      const files = filesOf(g);
      const total = notes.length + files.length;
      const need = Math.ceil(total * FOLDER_MOVE_MIN_RATIO);
      const shas = files.length > 0 ? await localBinaryShas() : null;
      const at = (p: string) => c + p.slice(g.length);
      const present = notes.filter((n) => notesOnDisk.has(at(n.relPath)));
      const filesPresent = shas ? files.filter((f) => shas.has(at(f.relPath))) : [];
      if (total === 0 || present.length + filesPresent.length < need) return null;
      const matched = new Set<string>();
      const matchedFiles = new Set<string>();
      for (const n of present) {
        const a = await docSha(n.docId);
        if (a != null && a === (await fileSha(at(n.relPath)))) matched.add(n.docId);
      }
      for (const f of filesPresent) if (shas!.get(at(f.relPath)) === f.base) matchedFiles.add(f.relPath);
      const score = matched.size + matchedFiles.size;
      return score >= need ? { notes, matched, matchedFiles, score, total } : null;
    };
    const vacated = async (r: string): Promise<boolean> => {
      const notes = notesOf(r);
      const files = filesOf(r);
      const total = notes.length + files.length;
      if (total === 0) return false;
      const shas = files.length > 0 ? await localBinaryShas() : null;
      let home = 0;
      for (const n of notes) {
        if (!notesOnDisk.has(n.relPath)) continue;
        const a = await docSha(n.docId);
        if (a != null && a === (await fileSha(n.relPath))) home++;
      }
      for (const f of files) if (shas?.get(f.relPath) === f.base) home++;
      return total - home >= Math.ceil(total * FOLDER_MOVE_MIN_RATIO);
    };
    const claimed = (p: string) => plans.some((pl) => under(p, pl.g) || under(pl.g, p) || under(p, pl.to) || under(pl.to, p));
    const rotateFrom = async (src: string, chain: ReadonlySet<string>): Promise<Plan[] | null> => {
      for (const r of regDirs) {
        if (chain.has(r) || under(r, src) || under(src, r) || claimed(r)) continue;
        const here = await scoreAt(src, r);
        if (this.stale()) return null;
        if (!here || !(await vacated(r))) continue;
        let best: { c: string; s: NonNullable<Awaited<ReturnType<typeof scoreAt>>> } | null = null;
        for (const c of cands) {
          if (usedCands.has(c) || under(c, r)) continue;
          const s = await scoreAt(r, c);
          if (s && (!best || s.score > best.s.score)) best = { c, s };
        }
        const next: Plan[] | null = best
          ? [{ g: r, to: best.c, notesUnder: best.s.notes, matched: best.s.matched, matchedFiles: best.s.matchedFiles, score: best.s.score, total: best.s.total }]
          : await rotateFrom(r, new Set([...chain, r]));
        if (!next) continue;
        if (best) usedCands.add(best.c);
        return [
          ...next,
          { g: src, to: r, notesUnder: here.notes, matched: here.matched, matchedFiles: here.matchedFiles, score: here.score, total: here.total },
        ];
      }
      return null;
    };
    for (const g of gone) {
      if (plans.some((p) => under(p.g, g))) continue;
      const chain = await rotateFrom(g, new Set([g]));
      if (this.stale()) return out;
      if (chain) {
        console.info(`[registry] folder rotation: ${chain.map((p) => `${p.g} → ${p.to}`).join(", ")}`);
        plans.push(...chain);
      }
    }

    const done: Plan[] = [];
    const failed: Plan[] = [];
    // Parents before children, and a folder whose path another plan takes over
    // before that plan; index rows are re-keyed afterwards in REVERSE (in a
    // rotation a path of B's still carries B's note id until A's note takes it).
    const order: Plan[] = [];
    const waiting = [...plans].sort((a, b) => a.g.split("/").length - b.g.split("/").length);
    const blocks = (q: Plan, p: Plan) => q !== p && (under(p.g, q.g) || under(p.to, q.g));
    while (waiting.length > 0) {
      const i = waiting.findIndex((p) => !waiting.some((q) => blocks(q, p)));
      if (i < 0) break;
      order.push(waiting.splice(i, 1)[0]);
    }
    const rebinds: Array<() => Promise<boolean>> = [];
    for (const p of order) {
      if (this.stopRun()) break;
      if (failed.some((f) => under(p.g, f.g) || under(p.to, f.g))) continue;
      let anc: Plan | undefined;
      for (const d of done) if (d.g !== p.g && under(p.g, d.g) && (!anc || d.g.length > anc.g.length)) anc = d;
      const now = (q: string) => (anc ? anc.to + q.slice(anc.g.length) : q);
      const from = now(p.g);
      const to = p.to;
      if (from !== to) {
        // Nothing may still write to the OLD paths once they move: a bridge that
        // egests after the move re-creates the file (and forks the note).
        for (const n of p.notesUnder) await this.host?.releaseDoc(n.docId);
        if (this.stale()) return out;
        const res = await this.moveOnServer(from, to);
        if (!res.ok) {
          // Same as a note above: a refused folder rename is put back on disk.
          if (res.refused && (await this.revertRefusedMove(from, to))) {
            toast(renameRefusedMessage(from, true, res.code, res.status), "error");
          }
          failed.push(p);
          continue;
        }
        if (this.stale()) return out;
        // The index row at each new note path was minted a fresh id on launch;
        // give it the kept doc id back (same local half `pairClosedAppRenames` does).
        const items = p.notesUnder
          .map((n) => ({ n, np: to + now(n.relPath).slice(from.length) }))
          .filter((i) => notesOnDisk.has(i.np));
        rebinds.push(async () => {
          for (const { n, np } of items) {
            try {
              await ipc.rebindNoteId(np, n.docId, this.epoch());
            } catch (e) {
              if (ipc.isVaultMismatch(e)) return false;
              console.warn(`[registry] couldn't rebind ${np} to ${n.docId}`, e);
            }
            this.host?.notePathChanged(n.docId, n.relPath, np);
          }
          return true;
        });
        const remap = (q: string) => (under(q, from) ? to + q.slice(from.length) : q);
        for (const f of serverFolders) {
          if (!under(f.path, from)) continue;
          if (f.path === from) f.name = baseName(to);
          f.path = remap(f.path);
        }
        for (const n of serverNotes) {
          const rp = noteRelPath(n);
          if (!rp || !under(rp, from)) continue;
          if (n.relPath !== undefined) n.relPath = remap(rp);
          if (n.rel_path !== undefined || n.relPath === undefined) n.rel_path = remap(rp);
        }
      }
      if (from !== to) {
        console.info(
          `[registry] ${p.g} → ${to} (folder moved while the app was closed; ${p.score}/${p.total} items matched, keeping folder and file ids)`,
        );
      }
      done.push(p);
      out.set(p.g, to);
    }
    for (const rebind of rebinds.reverse()) {
      if (!(await rebind()) || this.stale()) return out;
    }
    return out;
  }

  /**
   * Same-path create (offline reconciliation D4): this device made a note at a
   * path where, meanwhile, a teammate's note appeared on the server.
   *
   * A candidate is a listed note this device has NEVER agreed on (absent from
   * the baseline and from the doc map) whose path holds an UNMAPPED, non-empty
   * local file with a different local id. A device with no baseline for this
   * collection is excluded: a first sync adopts by path on purpose (the same
   * files copied onto a second machine). The listing carries no content hash,
   * so the baseline is what separates "someone else's new note" from "mine".
   *
   * The note the team already has keeps the name; the one made here takes the
   * next free number (`plan (1).md`, `numberedPath`), like any other file
   * (decided 2026-12-30). A teammate's note is never renamed from here: that
   * once renamed a whole team's notes, and the server refuses it.
   */
  private async resolveSamePathConflicts(
    serverNotes: RegisteredNote[],
    localNotePathCi: Map<string, string>,
    titles: () => Promise<ipc.NoteTitle[]>,
  ): Promise<Set<string>> {
    /** Lower-cased paths held out of the pass: the teammate's note there must
     *  NOT be bound to the local file, or the next egest writes over it. */
    const held = new Set<string>();
    if (this.baselineDocs.size === 0) return held;
    const candidates: Array<{ n: RegisteredNote; localPath: string; docId: string }> = [];
    for (const n of serverNotes) {
      const rp = noteRelPath(n);
      const docId = noteDocId(n);
      if (!rp || this.baselineDocs.has(docId) || this.byDocId.has(docId)) continue;
      const localPath = localNotePathCi.get(pathKey(rp));
      if (localPath === undefined || this.byPath.has(localPath)) continue;
      candidates.push({ n, localPath, docId });
    }
    if (candidates.length === 0) return held;
    const localIds = new Map((await titles()).map((t) => [pathKey(t.path), t.id] as const));
    const taken = new Set<string>([
      ...localNotePathCi.keys(),
      ...serverNotes.map((x) => pathKey(noteRelPath(x) ?? "")),
    ]);
    const conflicts: typeof candidates = [];
    for (const c of candidates) {
      if (this.stopRun()) return held;
      if (localIds.get(pathKey(c.localPath)) === c.docId) continue; // the same note
      // This device already holds the server note's own CRDT, so it has seen
      // that note — the file at its path is that note, written here by the
      // materialize step or the bulk download, not a create of ours made while
      // apart. (A genuine same-path create is precisely a teammate's note this
      // device has NEVER seen.) A reset re-downloads the whole vault, and every
      // note whose index row had not been bound to its id yet used to land here.
      try {
        if ((await this.host?.localText?.(c.docId)) != null) continue;
      } catch {
        /* unreadable local store: fall through to the other checks */
      }
      if (await this.isEmptyOnDisk(c.localPath)) continue; // nothing of ours to lose
      conflicts.push(c);
    }
    // The same text on both sides is one note, like any other file: two copies
    // of Baalda on one folder, or a tool writing the same note on two computers.
    if (conflicts.length > 0 && this.host?.serverTexts) {
      let texts: ReadonlyMap<string, string> = new Map();
      try {
        texts = await this.host.serverTexts(conflicts.map((c) => c.docId));
      } catch (e) {
        console.warn("[registry] could not compare notes with the same name; both are kept", e);
      }
      const plain = (s: string) => s.replace(/\r\n/g, "\n").trim();
      for (const c of [...conflicts]) {
        if (this.stopRun()) return held;
        const theirs = texts.get(c.docId);
        if (theirs === undefined) continue;
        const ours = await ipc.readNote(c.localPath, this.epoch()).catch(() => null);
        if (ours !== null && plain(ours) === plain(theirs)) {
          conflicts.splice(conflicts.indexOf(c), 1);
          this.createClashes.delete(pathKey(c.localPath));
        } else if (ours !== null) {
          this.createClashes.add(pathKey(c.localPath)); // read both: two notes, for certain
        }
      }
    }
    if (conflicts.length === 0) return held;
    const uncertain = conflicts.filter((c) => !this.createClashes.has(pathKey(c.localPath))).length;
    if (uncertain > samePathConflictCap(serverNotes.length)) {
      // Refused wholesale, before anything moves. Held out of this pass exactly
      // like a conflict whose rename failed: left on disk, never bound to the
      // teammate's id, never renamed on either side.
      console.warn(
        `[registry] ${uncertain} same-path conflicts in one pass (cap ${samePathConflictCap(serverNotes.length)}) — renaming none`,
      );
      for (const { localPath } of conflicts) {
        held.add(pathKey(localPath));
        localNotePathCi.delete(pathKey(localPath));
        this.aliasPaths.add(localPath);
        this.recordFailure({
          kind: "note", path: localPath, docId: null, code: null,
          reason: "a teammate's note exists at the same path; too many such clashes at once to rename safely, so it was left on disk and not synced",
        });
      }
      return held;
    }
    for (const { localPath } of conflicts) {
      if (this.stopRun()) return held;
      const target = numberedPath(localPath, (key) => taken.has(key));
      taken.add(pathKey(target));
      try {
        // Open here, its last keystrokes go into the file first and the tab
        // moves along: left at the old name, it would write into their note.
        const ownId = localIds.get(pathKey(localPath));
        if (ownId) await this.host?.releaseDoc(ownId);
        // Not `markMaterialized`: the watcher event for `target` is what gets
        // the renamed note registered as the NEW note it is, promptly.
        await ipc.renamePath(localPath, target, this.epoch());
        this.noteOwnMove(localPath, target);
        this.host?.notePathChanged(ownId ?? "", localPath, target);
        this.createClashes.delete(pathKey(localPath));
        localNotePathCi.delete(pathKey(localPath));
        reconcileReport.record({
          kind: "renamedConflict", path: localPath, newPath: target,
          detail: "a teammate's note has the same name; this one was renamed and both are kept",
        });
      } catch (e) {
        if (ipc.isVaultMismatch(e)) return held;
        // Could not move ours: never bind it to their id. Hold the path out of
        // this pass entirely, so the file is left exactly as it is.
        held.add(pathKey(localPath));
        localNotePathCi.delete(pathKey(localPath));
        this.aliasPaths.add(localPath);
        this.recordFailure({
          kind: "note", path: localPath, docId: null, code: null,
          reason: `a teammate's note was created at the same path and this one could not be renamed, so it was left on disk and not synced (${reasonOf(e)})`,
        });
      }
    }
    return held;
  }

  /**
   * Is this note empty on disk (nothing but whitespace)? Public for the session's
   * `ready.empty` probe: a doc the server has no content for AND whose file here
   * is empty has nothing to push, so it must not be queued (see
   * `SyncManager.settleServerEmpty`). Epoch-pinned like every read here.
   */
  isNoteEmptyOnDisk(relPath: string): Promise<boolean> {
    return this.isEmptyOnDisk(relPath);
  }

  /** Is this note empty on disk? Used to decide whether an unconfirmed note is
   *  safe to remove — an empty file can't be holding the only copy of anything. */
  private async isEmptyOnDisk(relPath: string): Promise<boolean> {
    try {
      const text = await ipc.readNote(relPath, this.epoch());
      return text.trim().length === 0;
    } catch {
      // Unreadable ⇒ treat as non-empty, i.e. refuse to remove it.
      return false;
    }
  }

  /** Read the FULL tree (never the lazy sidebar one) — see {@link FullTree}. */
  private async readFullTree(): Promise<FullTree> {
    const tree = await ipc.listTree(this.epoch());
    assertFullTree(tree);
    return tree as FullTree;
  }

  private async writeConfig(cfg: VaultSyncConfig): Promise<void> {
    // Never write another vault's doc map into this folder's config.
    if (this.stale()) return;
    if (!cfg.serverVaultId) return; // nothing meaningful to persist yet
    // Compact, not pretty-printed. This file is rewritten whole on every
    // checkpoint and holds three entries per note; two-space indentation added
    // ~35% to every one of those writes for the benefit of nobody — it is derived
    // state, not something a person edits.
    const json = JSON.stringify(cfg);
    // Identical bytes are not a write. A checkpoint fires on a timer as well as
    // on a count, and during a bulk run most of those ticks find a map nothing
    // has added to — a 5,000-note vault's config is ~500 KB, and re-serializing
    // it into a temp file and renaming it over the old one several times a
    // second is pure I/O for a file that did not change. Keyed by collection so
    // a vault switch can never be mistaken for a no-op, and this stays the ONLY
    // writer of the file (anything else touching it would make the memo lie).
    if (this.lastWrittenConfig?.vaultId === cfg.serverVaultId && this.lastWrittenConfig.json === json) {
      return;
    }
    await ipc.setVaultConfig(json, this.epoch());
    this.lastWrittenConfig = { vaultId: cfg.serverVaultId, json };
  }

  /** The last bytes {@link writeConfig} actually persisted, and for which
   *  collection. See the no-op check there. */
  private lastWrittenConfig: { vaultId: string; json: string } | null = null;

  private newCheckpointer(): Checkpointer<VaultSyncConfig> {
    this.checkpoint?.dispose();
    const cp = new Checkpointer<VaultSyncConfig>({
      write: (cfg) => this.writeConfig(cfg),
      snapshot: () => this.configSnapshot(),
      // Starts at the default and is retuned by `tuneCheckpointBatch` the moment
      // we know how many notes this vault has (see `checkpointBatchFor`).
      everyItems: checkpointBatchFor(this.byPath.size),
    });
    this.checkpoint = cp;
    return cp;
  }

  /** Size the config.json flush batch to this vault: one write per
   *  `checkpointBatchFor(n)` notes, so the write COUNT stays flat as the file
   *  itself grows. */
  private tuneCheckpointBatch(mapped: number): void {
    this.checkpoint?.setEveryItems(checkpointBatchFor(mapped));
  }

  /**
   * Map one path to one docId — and ONLY one.
   *
   * The invariant `byPath` and `byDocId` are two views of: a docId lives at
   * exactly one path. Setting a docId that is already mapped elsewhere used to
   * leave the old `byPath` key in place while `byDocId` flipped to the new path,
   * so the two maps disagreed and `configSnapshot` persisted BOTH keys — the
   * "duplicate path alias" of #129 (470 mapped paths for 464 identities). The
   * consequences were all silent: the alias re-entered `missingNotes` on every
   * pull (re-stamping `registering 0/N` forever), the canonical file lost its
   * badge because `store.docIdByPath` is built from `byDocId`, and the bridge
   * egested the doc's text into whichever path `byDocId` happened to hold.
   *
   * The LAST writer wins, deliberately: within a pass the server listing
   * (`resolveNote`, step 3) runs before anything else that maps a note, so this
   * is what lets the server's canonical spelling displace a stale one loaded
   * from `.context/config.json`. Nothing after step 3 may displace a listing
   * entry — the create pool no longer tries (see the `!samePath(serverPath, rp)`
   * branch in `syncStructure`), which is what keeps this a backstop rather than
   * a source of alternation between two spellings on successive passes.
   */
  private setMapping(relPath: string, docId: string, vaultId: string): void {
    const previous = this.byDocId.get(docId);
    if (previous !== undefined && previous !== relPath) this.byPath.delete(previous);
    this.byPath.set(relPath, { vaultId, docId });
    this.byDocId.set(docId, relPath);
    this.movedNow.delete(docId);
    // Registered: a held refusal for this path is answered.
    if (this.heldRefused.size > 0) this.heldRefused.delete(pathKey(relPath));
    this.notifyMapChanged();
  }

  /**
   * Adopt `.context/config.json`'s `docs` map — ONE path per docId.
   *
   * Configs in the wild already carry duplicate path aliases (#129), and
   * `configSnapshot` round-trips whatever it is given, so without a dedupe here
   * an alias minted by an older build survives every relaunch even after the
   * bug that minted it is gone.
   *
   * LAST entry wins. The file's key order is `byPath`'s insertion order, and in
   * the shape that produced these aliases the stale path was already in the map
   * when the canonical one arrived from the server listing — so the later key is
   * the one the server agreed with. It is a tie-break, not a source of truth:
   * this runs offline (`primeLocal` has no listing yet, and `reconcile` reads
   * the config before it fetches one), and step 3 of `syncStructure` re-derives
   * every mapping from the server on the same pass, with `setMapping` letting
   * the listing displace whatever was loaded here.
   */
  private adoptConfigDocs(docs: Record<string, unknown>, vaultId: string): void {
    const pathForDoc = new Map<string, string>();
    for (const [rp, docId] of Object.entries(docs)) {
      if (typeof docId === "string" && docId) pathForDoc.set(docId, rp);
    }
    for (const [docId, rp] of pathForDoc) this.setMapping(rp, docId, vaultId);
  }

  /**
   * Ensure the server knows this vault's folders + notes; adopt existing ids,
   * create missing rows, and persist the mapping. Idempotent.
   *
   * Reads the tree ITSELF (`listTree`, the full recursive walk) rather than
   * accepting one from the caller — exactly as `pull()` does, and for a reason
   * that cost 428 notes: the sidebar's tree is LAZY. `store.refreshTree` fetches
   * only the top level, and every unexpanded folder carries an empty `children`
   * placeholder. Handed that tree, `flattenTree` sees root-level notes and
   * nothing else, so (a) no nested note is ever registered or uploaded, and
   * (b) — the destructive half — every nested note the server already knows
   * about looks server-only to step 5 below and gets materialized as an EMPTY
   * file over real content. A partial tree must never reach this method, and the
   * only way to guarantee that is for this method to be the one that reads it.
   *
   * Returns `{ seeded }` — true only when this call wrote first-run starter
   * content into a brand-new, empty vault (so the caller can open it).
   */
  /**
   * Adopt this folder's OWN doc-id map from `.context/config.json`, with no
   * server round trip — so a note this device already maps can open with a
   * provider (pull-before-seed, spec 03 §5) while `reconcile` is still running.
   *
   * Provisional by construction: the collection id comes from disk, and
   * `reconcile` re-validates it against `listVaults` a moment later. A mismatch
   * drops these mappings in `syncStructure`'s different-collection prune,
   * exactly as it drops a stale map today.
   *
   * REQUIRES the config to carry the `organizationId` stamp, and for it to
   * match: a pre-stamp config proves nothing about whose folder this is, and
   * priming a foreign one is the cross-vault merge every guard in this file
   * exists to stop. Such a folder simply doesn't prime — the reconcile then
   * adopts it the slow, verified way, which is today's behaviour.
   *
   * Returns whether anything was adopted.
   */
  async primeLocal(orgId: string): Promise<boolean> {
    if (this.retired) return false;
    this.bound = this.scopes.current();
    const cfg = await this.loadConfig();
    if (this.stale()) return false;
    if (!cfg.organizationId || cfg.organizationId !== orgId) return false;
    if (!cfg.serverVaultId) return false;
    // Handed to `reconcile` so the file is read once per boot, not twice.
    this.primedConfig = cfg;
    this.organizationId = orgId;
    this.serverUrl = this.api.getBaseUrl?.();
    this.serverVaultId = cfg.serverVaultId;
    // The layers above read the collection id off the scope.
    if (this.bound) this.bound.serverVaultId = cfg.serverVaultId;
    // So a `markPushed` for a note opened during the window is persisted rather
    // than dropped (`reconcile` adopts this same checkpointer).
    this.newCheckpointer();
    this.adoptConfigDocs(cfg.docs ?? {}, cfg.serverVaultId);
    for (const [rp, id] of Object.entries(cfg.folders ?? {})) {
      if (typeof id === "string" && id) this.folderByPath.set(rp, id);
    }
    this.adoptRevokedFolders(cfg.revokedFolders);
    this.adoptConfigFiles(cfg.files ?? {}, cfg.filesConfirmed ?? [], cfg.fileBases ?? {});
    this.adoptedFiles ||= cfg.filesAdopted ?? this.fileBases.size > 0;
    this.adoptAttachmentBases(cfg.attachmentBases);
    this.adoptSpellings(cfg.spellings);
    this.adoptParked(cfg.parked);
    this.pushed = new Set(cfg.pushed ?? []);
    this.ackedSvs = adoptAcked(cfg.ackedSv, null);
    this.unhydratedPlaceholders = new Set(cfg.unhydratedPlaceholders ?? []);
    // Same collection guard as `reconcile`'s: the baseline describes the
    // collection the config names, which is the one we just adopted.
    this.baselineDocs = new Map<string, string>();
    for (const [docId, rp] of Object.entries(cfg.baseline ?? {})) {
      if (typeof rp === "string" && rp) this.baselineDocs.set(docId, rp);
    }
    this.adoptAuthored(cfg);
    this.adoptBootstrap(cfg, cfg.serverVaultId);
    this.baselineVaultId = cfg.serverVaultId;
    return true;
  }

  reconcile(input: ReconcileInput): Promise<{ seeded: boolean; paused?: true }> {
    return this.trackRegistration(this.reconcileNow(input));
  }

  private async reconcileNow(input: ReconcileInput): Promise<{ seeded: boolean; paused?: true }> {
    if (this.retired) return { seeded: false };
    // Bind this registry to the vault the reconcile is FOR — this is the one
    // operation allowed to (re)claim it. Every await below is a chance for the
    // user to switch vaults; each `stale()` checkpoint drops the rest of the work
    // instead of applying it to whatever vault is now open.
    // `primeLocal` may have claimed the same scope moments ago; keep that claim
    // while it is still current rather than re-reading it.
    if (!this.bound || !this.bound.isCurrent()) this.bound = this.scopes.current();
    // See `pullOnce`: nothing below may run against a vault root that is gone.
    if (this.host?.confirmVaultRoot && !(await this.host.confirmVaultRoot())) {
      return { seeded: false };
    }
    if (this.stale()) return { seeded: false };
    this.organizationId = input.organizationId;
    this.serverUrl = this.api.getBaseUrl?.();
    this.failed = [];
    this.limitReached = null;
    this.accountReadOnly = false;
    // NOT unconditional: `newCheckpointer` disposes the previous one, and after
    // a prime that one may hold a `markPushed` for a note the user opened during
    // the window — dropping it loses a real fact about the server.
    this.checkpoint ?? this.newCheckpointer();
    this.sink.phase("registering", 0);
    // When the prime already parsed the config, its collection id is known
    // before the disk walk: start the listings and the collection list now so
    // they fly alongside `readFullTree` instead of behind it. Consumed below only
    // for that SAME id (`takeListings` checks it); a failure falls back to the
    // ordinary request.
    // Asked even earlier by `askEarly`; an answer that old by now is asked again.
    if (this.prefetchedListings && Date.now() - this.prefetchedListings.startedAt > EARLY_LISTING_MAX_MS) {
      this.prefetchedListings = null;
    }
    this.askEarly();
    // Epoch-pinned like every other read here: a vault switch mid-walk makes Rust
    // reject it, which `stale()` then turns into a clean drop.
    this.arrivedAt.clear();
    const tree = await this.readFullTree();
    if (this.stale()) return { seeded: false };
    // The prime already parsed it (one read per boot); it is consumed here so a
    // later pull re-reads from disk as before.
    const cfg = this.primedConfig ?? (await this.loadConfig());
    this.primedConfig = null;
    if (this.stale()) return { seeded: false };
    this.tuneCheckpointBatch(Object.keys(cfg.docs ?? {}).length);

    // 1. Ensure a server note collection (the `vaults` table row, 1:1 with this
    //    vault in practice) — resolved by ID, never by name (names collide and
    //    vary per device; the vault's org id is the identity).
    //    Precedence:
    //      a. the collection id recorded in .context/config.json, IF it still
    //         exists in THIS vault (a stale or cross-vault id is discarded);
    //      b. the vault's oldest existing collection (server lists created_at
    //         ASC), so every device deterministically adopts the same one —
    //         matching by folder name here used to fork a second, empty
    //         collection (and 403 for plain members, who can't create them),
    //         which is why a freshly-joined device saw an empty vault;
    //      c. create one (owner/admin bootstrapping a brand-new vault).
    // Start the listings for the id we already believe in, so they fly alongside
    // the validation rather than behind it. See `prefetchedListings`.
    if (cfg.serverVaultId) this.prefetchListings(cfg.serverVaultId);
    const listed = this.listedVaults;
    this.listedVaults = null;
    const vaults = await (listed ? listed.catch(() => this.api.listVaults()) : this.api.listVaults());
    if (this.stale()) return { seeded: false };
    const inOrg = vaults.filter((v) => vaultOrgId(v) === input.organizationId);
    let vaultId = cfg.serverVaultId ?? null;
    if (vaultId && !inOrg.some((v) => v.id === vaultId)) vaultId = null;
    let createdCollection = false;
    if (!vaultId) {
      let vault = inOrg[0] ?? null;
      if (!vault) {
        try {
          createdCollection = true;
          vault = await this.api.createVault({
            name: input.vaultName,
            organizationId: input.organizationId,
          });
        } catch (e) {
          // Only owner/admin may create a collection (403 for a plain member).
          // A member reaching here means the server showed them no collection
          // in this vault — they have no access to one yet, which is a waiting
          // state, not a broken client. Letting this throw failed the whole
          // reconcile, so sync never came on and the only visible remedy made
          // them a brand-new vault of their own. Report it and stop instead.
          throw new Error(
            `No accessible note collection in this vault yet. ${
              e instanceof Error ? e.message : String(e)
            }`,
          );
        }
      }
      vaultId = vault.id;
    }
    if (this.stale()) return { seeded: false };
    // A brand-new collection is keyed before anything is sent to it. Reading its
    // (empty) listings needs no key, so they are asked for alongside.
    if (createdCollection) this.prefetchListings(vaultId);
    if (createdCollection && input.afterCollectionCreated) {
      const verdict = await input.afterCollectionCreated(vaultId);
      if (this.stale()) return { seeded: false };
      if (verdict === "paused") return { seeded: false, paused: true };
    }
    this.serverVaultId = vaultId;
    // Publish the resolved collection id on the scope for the layers above.
    if (this.bound) this.bound.serverVaultId = vaultId;
    // Adopt the previous run's content-push checkpoint. This is what makes a
    // killed backfill resume instead of re-walking the whole vault. Guarded on
    // the collection matching, like everything else read back from config: a
    // pushed-set recorded against another collection says nothing about this one.
    //
    // The in-memory set is folded in, not replaced: a note opened during the
    // PRIME window can be confirmed (`confirmOpenDoc` → `markPushed`) before
    // this line runs, and that is a real fact about the server. Overwriting it
    // from the file would send the doc back through the content run for nothing.
    // Both halves still die together when the collection doesn't match.
    this.pushed =
      cfg.serverVaultId === vaultId
        ? new Set([...(cfg.pushed ?? []), ...this.pushed])
        : new Set();
    this.ackedSvs =
      cfg.serverVaultId === vaultId ? adoptAcked(cfg.ackedSv, this.ackedSvs) : new Map();
    this.unhydratedPlaceholders =
      cfg.serverVaultId === vaultId
        ? new Set([...(cfg.unhydratedPlaceholders ?? []), ...this.unhydratedPlaceholders])
        : new Set();
    // Adopt the baseline ONLY if the config we just read describes the collection
    // we actually resolved. Anything else (a first run, a config from another
    // vault, a rewritten `.context`) leaves it empty, which disables inbound for
    // this pass — outbound-only, i.e. exactly the old behaviour.
    this.baselineDocs = new Map<string, string>();
    this.baselineVaultId = null;
    this.authoredDocs = new Set();
    this.authoredBy = null;
    if (cfg.serverVaultId === vaultId && cfg.baseline) {
      for (const [docId, rp] of Object.entries(cfg.baseline)) {
        if (typeof rp === "string" && rp) this.baselineDocs.set(docId, rp);
      }
      this.adoptAuthored(cfg);
      this.baselineVaultId = vaultId;
    }
    // Restore the path → server-docId join too, under the same collection guard.
    //
    // `docs` was written every pass and read back by nobody, so after a relaunch
    // the ONE link between a file and its server identity was gone until the
    // server's listing rebuilt it in step 3. For a note the server has since
    // DELETED that listing never comes, so inbound could not recognise the file
    // as the deleted doc and the note lingered on disk (and, before the inbound
    // fix, got re-registered under a new docId).
    //
    // Safe to trust for exactly the reason it can't serve as the baseline: it is
    // rewritten from scratch each pass and maintained by `registerNote` /
    // `deletePath`, so it describes what this device believes NOW. A note the
    // user deleted and recreated at the same path carries the new docId here, not
    // the old one — so a stale tombstone still fails to match, which is what
    // stops inbound removing a file it can't prove the identity of. Step 3
    // overwrites these entries from the server and step 4 prunes whatever the
    // server no longer lists, so nothing survives the pass unconfirmed.
    if (cfg.serverVaultId === vaultId && cfg.docs) {
      this.adoptConfigDocs(cfg.docs, vaultId);
    }
    // Restore the folder path → server-id join too (same collection guard). It
    // was written every pass and read back by nobody — so after a relaunch a
    // folder the server had DELETED could not be recognised as the deleted one
    // (the tombstone match is by id), and the outbound half re-registered it.
    if (cfg.serverVaultId === vaultId && cfg.folders) {
      for (const [rp, id] of Object.entries(cfg.folders)) {
        if (typeof id === "string" && id) this.folderByPath.set(rp, id);
      }
    }
    if (cfg.serverVaultId === vaultId) this.adoptRevokedFolders(cfg.revokedFolders);
    // Same guard for the tree-binary map: an id minted against another
    // collection names nothing here.
    if (cfg.serverVaultId === vaultId && cfg.files) {
      this.adoptConfigFiles(cfg.files, cfg.filesConfirmed ?? [], cfg.fileBases ?? {});
    }
    if (cfg.serverVaultId === vaultId) {
      this.adoptedFiles ||= cfg.filesAdopted ?? Object.keys(cfg.fileBases ?? {}).length > 0;
    }
    if (cfg.serverVaultId === vaultId) this.adoptAttachmentBases(cfg.attachmentBases);
    if (cfg.serverVaultId === vaultId) this.adoptSpellings(cfg.spellings);
    if (cfg.serverVaultId === vaultId) this.adoptParked(cfg.parked);
    this.adoptBootstrap(cfg, vaultId);

    // 1b. First-run seeding. A vault the user JUST created (`seedIfEmpty`) —
    //     with nothing on the server AND an empty local folder — gets
    //     welcome/starter content so the vault isn't an empty void. We seed
    //     BEFORE flattening so the files register as ordinary server docs in
    //     steps 2–4. Skipped when the server already has notes (joining/
    //     rejoining a populated vault) or the folder already has content —
    //     those paths adopt/materialize instead. And skipped WITHOUT the
    //     caller's explicit creation intent: turning on sync for a folder the
    //     user opened, or joining an empty team vault, must never invent
    //     content in it.
    //
    //     Ask the FREE questions first. Only a just-created vault can seed, and
    //     only into an empty folder — both local facts. The server's note list
    //     is not free: it is the same `GET /api/notes` that `syncStructure`
    //     fetches below (`listNoteRegistry`), so on a 6k-note vault every
    //     ordinary relaunch downloaded all 6k rows TWICE to answer one boolean.
    let workingTree = tree;
    let seeded = false;
    const localFlat = flattenTree(tree);
    if (
      input.seedIfEmpty === true &&
      localFlat.notes.length === 0 &&
      localFlat.folders.length === 0
    ) {
      const serverNotes = await this.api.listNotes(vaultId);
      if (this.stale()) return { seeded: false };
      if (serverNotes.length === 0) {
        await seedWelcomeContent(this.epoch());
        if (this.stale()) return { seeded: false };
        workingTree = await this.readFullTree();
        seeded = true;
      }
    }

    if (createdCollection) input.onCollectionReady?.();
    await this.syncStructure(vaultId, workingTree, { inbound: true }).finally(() => this.movedNow.clear());
    return { seeded };
  }

  /**
   * The tail of the pull chain. Pulls are SERIALIZED: two interleaved
   * `syncStructure` passes feed the shared progress reporter from both sides at
   * once (each resets the denominator the other is still counting against),
   * which is how the header once read "Syncing 585/164".
   */
  private pullChain: Promise<boolean> = Promise.resolve(false);

  /**
   * Re-pull the server's folder/note set and reconcile it against the current
   * local tree WITHOUT re-resolving the vault or seeding. Called when the vault
   * channel signals a `registry` change (a teammate created/renamed/moved/
   * deleted something) so this device's tree catches up live. Idempotent, and
   * serialized — a pull that arrives while one is running waits its turn.
   *
   * Resolves TRUE only when the pass actually changed something this device can
   * see (disk moved, rows created, notes materialized), so callers can skip a
   * sidebar refresh — and the re-render flicker it causes — for the common
   * "nothing new" pull.
   */
  pull(): Promise<boolean> {
    // COLLAPSED as well as serialized: while one pull runs, every further
    // request joins the ONE queued pull behind it rather than queueing its own.
    // That queued pull has not started yet, so it still reads the server after
    // every joined request was made — nothing a joiner asked about is missed.
    // Before this, a slow full pull (an 11k-note vault's paged listing takes
    // seconds) let each `registry` frame landing meanwhile queue another full
    // pull, and the backlog never drained under steady churn.
    if (this.queuedPull) return this.queuedPull;
    const run = this.pullChain.then(
      () => {
        this.queuedPull = null;
        return this.pullOnce();
      },
      () => {
        this.queuedPull = null;
        return this.pullOnce();
      },
    );
    this.pullChain = run.catch(() => false);
    this.pullsOwed++;
    void this.pullChain.then(() => {
      this.pullsOwed--;
    });
    const tracked = this.trackRegistration(run);
    this.queuedPull = tracked;
    return tracked;
  }

  /** The collection list asked for before the first pass; that pass uses it. */
  private listedVaults: ReturnType<VaultRegistry["api"]["listVaults"]> | null = null;
  /** Ask for the collections now: the key gate reads them, then the first pass
   *  does, and each asking on its own was a round trip more when sync is turned
   *  on. */
  listVaultsEarly(): ReturnType<VaultRegistry["api"]["listVaults"]> {
    if (!this.listedVaults) {
      this.listedVaults = this.api.listVaults();
      this.listedVaults.catch(() => {
        /* asked again where it is needed */
      });
    }
    return this.listedVaults;
  }

  /** Ask for everything the first pass starts from as soon as the prime named
   *  the collection. Nothing is applied: that waits for the key gate and the
   *  rules, which used to be a round trip each BEFORE these were even asked. */
  askEarly(): void {
    const vaultId = this.primedConfig?.serverVaultId;
    if (!vaultId || this.stale()) return;
    this.prefetchListings(vaultId);
    this.listVaultsEarly();
  }

  /** Pulls asked for and not yet finished (running or queued). */
  private pullsOwed = 0;
  /** True while a pull runs or waits its turn (`SyncManager.pendingWork`). */
  isPulling(): boolean {
    return this.pullsOwed > 0;
  }

  /** The pull queued behind the running one and not yet started; later
   *  {@link pull} calls join it. Cleared the moment it starts. */
  private queuedPull: Promise<boolean> | null = null;

  /**
   * Kick the folder + note listings for `vaultId` without awaiting them. Idempotent
   * per collection id: a second call for the same id reuses the flight in progress.
   */
  private prefetchListings(vaultId: string): void {
    if (this.prefetchedListings?.vaultId === vaultId) return;
    // PAGED: the note listing follows the server's keyset cursor internally, so
    // a 6,000-note vault is a handful of round trips instead of one response
    // that has to be built, serialized and parsed whole. The answer is
    // identical either way — including `tombstones: null` meaning "the server
    // did not say", which is what stops the reconciler inferring a delete — and
    // a server that predates `limit`/`after` ignores them, answers everything
    // with no `nextAfter`, and is therefore asked exactly once.
    const startedAt = Date.now();
    const p = Promise.all([
      this.api.listFolderRegistry(vaultId),
      this.api.listNoteRegistryPaged(vaultId, { limit: PULL_PAGE_LIMIT }),
    ]) as Promise<[FolderRegistry, NoteRegistry]>;
    // The consumer awaits this and handles the failure; attach here so a reject
    // that arrives before `takeListings` runs is never an unhandled rejection.
    // One that failed before it was wanted is asked again then.
    p.catch(() => {
      if (this.prefetchedListings?.p === p) this.prefetchedListings = null;
    });
    this.prefetchedListings = { vaultId, p, startedAt };
  }

  /**
   * The listings for `vaultId`, using the optimistic prefetch when it was started
   * for this same collection. Consumed once — a later pull re-issues them, because
   * these describe the server as of one moment and a pull's whole job is to ask
   * again.
   */
  private async takeListings(vaultId: string): Promise<[FolderRegistry, NoteRegistry]> {
    const hit = this.prefetchedListings;
    this.prefetchedListings = null;
    if (hit && hit.vaultId === vaultId) return hit.p;
    return Promise.all([
      this.api.listFolderRegistry(vaultId),
      this.api.listNoteRegistryPaged(vaultId, { limit: PULL_PAGE_LIMIT }),
    ]) as Promise<[FolderRegistry, NoteRegistry]>;
  }

  private async pullOnce(): Promise<boolean> {
    // Scope-guarded because this is THE historical corruption path: a debounced
    // pull that survived a vault switch still held vault A's `serverVaultId`
    // while `listTree()` returned vault B's tree, so B's folders/notes were
    // created under A and A's doc map was written into B's config.json.
    if (this.stale()) return false;
    if (!this.serverVaultId) return false;
    // The root is still a folder (#221). Asked of the disk, not of the last
    // watcher batch: a renamed root may never have reported anything.
    if (this.host?.confirmVaultRoot && !(await this.host.confirmVaultRoot())) return false;
    if (this.stale()) return false;
    const vaultId = this.serverVaultId;
    this.arrivedAt.clear();
    const tree = await this.readFullTree();
    if (this.stale()) return false;
    // The vault id must not have moved on either (a reconcile for another vault
    // could have re-pointed it while we were reading the tree).
    if (this.serverVaultId !== vaultId) return false;
    return this.syncStructure(vaultId, tree, { inbound: true }).finally(() => this.movedNow.clear());
  }

  /**
   * The shared core of reconcile/pull: make the server + this device agree on the
   * folder/note set. Adopts existing rows by path, creates missing ones (reusing
   * local doc_ids), materializes server-only notes onto disk, and checkpoints the
   * {relPath → docId} + {folderPath → id} maps to `.context/config.json`.
   *
   * Bounded and cancellable throughout: folders go level by level (so a parent
   * always exists before its children ask for its id), notes go in one flat pool,
   * and every lane re-checks the scope before it picks up an item.
   */
  private async syncStructure(
    vaultId: string,
    workingTree: FullTree,
    opts: { inbound: boolean },
  ): Promise<boolean> {
    if (this.stale()) return false;
    // Did this pass change anything the sidebar can see? Returned so a pull
    // that found nothing new can skip the tree refresh (and its flicker).
    let mutated = false;
    // Failures describe THIS pass. They used to accumulate across pulls — every
    // registry signal re-recorded the same refusals, so a vault could never come
    // back from "N not synced" even after the underlying cause was gone.
    this.failed = [];
    this.limitReached = null;
    this.accountReadOnly = false;
    // Notes created while a paged listing was in flight are new content, not
    // permission grants. The cutoff is the request start, never its completion.
    const listingStartedAt = this.prefetchedListings?.vaultId === vaultId
      ? this.prefetchedListings.startedAt : Date.now();
    this.listingStartedAt = listingStartedAt;
    const [folderRegistry, noteRegistry] = await this.takeListings(vaultId);
    if (this.stale()) return false;
    // The empty state of a member who can read nothing yet reads this.
    vaultVisibility.publish({
      vaultId,
      readableItems: folderRegistry.folders.length + noteRegistry.notes.length,
      hiddenContent: noteRegistry.hiddenContent ?? null,
      canCreateRoot: noteRegistry.canCreateRoot ?? null,
    });
    let serverFolders = folderRegistry.folders;
    let serverNotes = noteRegistry.notes;
    // The vault's sync rules (#401) FIRST: everything below sees neither a
    // hidden server row nor a parked mapping, so no step can delete, revoke,
    // materialize or push one.
    {
      const part = await this.partitionByRules(vaultId, workingTree, serverFolders, serverNotes);
      if (this.stale()) return false;
      serverFolders = part.serverFolders;
      serverNotes = part.serverNotes;
      if (part.changedDisk) {
        mutated = true;
        workingTree = await this.readFullTree();
        if (this.stale()) return false;
      }
    }
    let { folders, notes } = flattenTree(workingTree);
    let binaries = treeBinaryPaths(workingTree);
    // The paths this device already knew BEFORE this pass (#221 drift report).
    // A previous pull may have mapped a new remote note but deferred its
    // first disk write. Its absence is still an arrival, not evidence of a
    // local delete or rename. Keep it out of both recovery and rename pairing.
    const priorMappedCi = new Set(
      [...this.byPath.keys()]
        .map((p) => pathKey(p))
        .filter((p) => !this.pendingFromBootstrap.has(p)),
    );
    const checkpoint = this.checkpoint ?? this.newCheckpointer();
    // A pull can be the first thing to touch a big vault's map (a reconnect
    // catch-up), so retune here too rather than trusting the construction-time
    // guess.
    this.tuneCheckpointBatch(this.byPath.size);

    // The local index's docId per note path, for inbound to match by docId
    // rather than by path (a rename changes the path, which is exactly why
    // path-matching produced duplicates).
    //
    // A memoized THUNK, not a value: this read parks on the SQLite index write
    // lock held by the background rebuild (#84), which made it the single worst
    // blocking call on the launch path — and a steady-state relaunch needs it for
    // nothing at all. Both consumers (the inbound fallback identity map and the
    // registry creation pass) ask for it only when they have an unmapped path to
    // resolve. Memoized so the two of them share one read when they do.
    let titlesCache: ipc.NoteTitle[] | null = null;
    const titles = async (): Promise<ipc.NoteTitle[]> =>
      (titlesCache ??= await (async () => {
        // Timed, because this is the one call on the launch path that can park
        // for seconds on a lock nothing here controls. When a launch is slow and
        // the network numbers look fine, this is where to look first.
        const started = performance.now();
        const rows = await ipc.listNoteTitles(this.epoch());
        const ms = Math.round(performance.now() - started);
        if (ms > 250) {
          console.warn(
            `[sync] listNoteTitles parked ${ms}ms on the index lock (${rows.length} notes)`,
          );
        }
        return rows;
      })());

    // 0a. Two folders that swapped names (`folderSwap.ts`): one server swap,
    //     before anything below reads their notes as moved one by one.
    const swapWasOwed = this.swapHints;
    this.swapChecking = swapWasOwed;
    try {
      if (await this.pairFolderSwaps(folders, serverFolders, serverNotes, titles)) mutated = true;
    } finally {
      this.swapChecking = false;
    }
    if (swapWasOwed && !this.swapHints) this.host?.swapCheckSettled?.();
    if (this.stale()) return false;
    if (this.swapPutBack) {
      // The disk changed under this pass's listing: the next pass reads it again.
      this.swapPutBack = false;
      void this.pull();
      return false;
    }

    // 0. A folder renamed or moved while the app was closed (#276), BEFORE the
    //    inbound step: left alone, inbound read the stale server row at the old
    //    path as "missing locally" and re-created it on disk as an empty ghost
    //    (for every member), while the new path registered as a second folder.
    const movedFolders = await this.pairClosedAppFolderMoves(
      folders.map((f) => f.path),
      notes.map((n) => n.path),
      serverFolders,
      serverNotes,
      folderRegistry.tombstones,
      titles,
    );
    if (this.stale()) return false;
    if (movedFolders.size > 0) mutated = true;

    // Learn who wrote what, BEFORE any of the steps below and outside the inbound
    // guard: the very first pass of a fresh vault has no baseline and so runs no
    // inbound, yet it is the one pass that sees every row. Authorship has to be
    // captured while the row is still LISTED — once access to it is taken away
    // the listing omits it, which is precisely the moment the answer is needed.
    this.learnAuthorship(serverNotes);
    // Files too: the blob listing names no creator, so a member's own file
    // pulled down on another device would otherwise never count as theirs.
    void this.learnFileAuthorship(vaultId);
    // Access GRANTS: notes readable now that were not in the previous pass's
    // listing. Measured against the listing, before anything below maps them.
    this.detectAccessGrants(serverNotes, listingStartedAt);
    // A note listed again is readable again: its "you lost this" report line
    // (kept locally / deleted by a teammate) no longer holds this session.
    reconcileReport.forgetReadable(new Set(serverNotes.map((n) => noteDocId(n))));
    // And it leaves the session's named-revocation set: kept there, a note
    // whose access came back still counted as "leaving", so the images it
    // embeds read as unused and left this disk on the next access change.
    const named = this.host?.authoritativeRevoked?.();
    if (named && named.size > 0) {
      const again = serverNotes.map((n) => noteDocId(n)).filter((id) => named.has(id));
      if (again.length > 0) this.host?.revocationRefused?.(again, listingStartedAt);
    }
    if (this.revokedKept.size > 0) {
      const listed = new Set(serverNotes.map((n) => noteDocId(n)));
      for (const [key, docId] of this.revokedKept) if (listed.has(docId)) this.revokedKept.delete(key);
      for (const docId of this.changedSinceIndex) if (listed.has(docId)) this.changedSinceIndex.delete(docId);
    }

    // 1. Inbound: apply the server's structural changes to disk. Runs first so the
    //    outbound steps below see a tree that already agrees about paths.
    this.heldRenames = new Map();
    this.leftFolders.clear();
    if (opts.inbound) {
      const applied = await this.applyInbound(vaultId, {
        folders,
        notes,
        titles,
        serverFolders,
        serverNotes,
        // A teammate deleting a note the rules hide here changes nothing here:
        // the file is outside sync, and keeping it is the rule (#401).
        tombstones: (() => {
          const t =
            noteRegistry.tombstones && this.serverTombstones.size > 0
              ? [...new Set([...noteRegistry.tombstones, ...this.serverTombstones])]
              : noteRegistry.tombstones;
          return t && this.parkedDocs.size > 0 ? t.filter((id) => !this.parkedDocs.has(id)) : t;
        })(),
        folderTombstones: folderRegistry.tombstones,
        binaries,
      });
      if (this.stale()) return false;
      if (applied.changedDisk) {
        mutated = true;
        // One re-read, only when we actually moved something. Without it the steps
        // below still see the OLD path as a local note missing from the server (so
        // they re-register it) and the NEW path as server-only (so they materialize
        // an empty file over it) — the duplicate we just fixed, reintroduced.
        // Patching the in-memory lists by hand instead is the dual-bookkeeping that
        // caused this class of bug in the first place.
        const reread = await this.readFullTree();
        if (this.stale()) return false;
        ({ folders, notes } = flattenTree(reread));
        binaries = treeBinaryPaths(reread);
        // The paths moved under us, so any memoized read describes the old tree.
        titlesCache = null;
        // Re-read the server's notes too: `move_note` bumps rows we may have just
        // raced, and a stale list here would undo the move we just applied.
        const fresh = await this.api.listNoteRegistryPaged(vaultId, { limit: PULL_PAGE_LIMIT });
        if (this.stale()) return false;
        const planned = serverNotes;
        serverNotes = this.filterServerNotes(fresh.notes);
        // A note a teammate renamed BETWEEN the two listings: nothing above moved
        // its file, so the steps below would map it at the new name, write an
        // empty file there and leave the real one at the old name for good. It
        // keeps its planned place for this pass, and the next one moves it.
        {
          const here = new Set(notes.map((x) => pathKey(x.path)));
          const was = new Map(planned.map((n) => [noteDocId(n), n] as const));
          let late = false;
          serverNotes = serverNotes.map((n) => {
            const before = was.get(noteDocId(n));
            const from = before ? noteRelPath(before) : null;
            const to = noteRelPath(n);
            if (!before || !from || !to || samePath(from, to)) return n;
            if (!here.has(pathKey(from)) || here.has(pathKey(to))) return n;
            late = true;
            return before;
          });
          if (late) this.host?.pullAfter?.(0);
        }
        // A note the PLANNED listing had and this one lacks was deleted (or its
        // access removed) while the pass ran. Nothing above judged that, so the
        // steps below would see a local note missing from the server and register
        // it as NEW: a teammate deleting three folders in a row made every other
        // device re-register the second and third ("No folder at …"), then their
        // folders, empty, for everyone. Held for this pass; the next pull (the
        // delete's own broadcast asks for one) judges it like any other.
        const freshIds = new Set(serverNotes.map((n) => noteDocId(n)));
        // Both paths: a note this pass moved (a teammate's folder move) sits
        // at the listing's path already, while the mapping still names the old
        // one until the pass ends. Holding only the old path let 608 deleted
        // notes register as new at the moved path, then their folders.
        // And the note's identity follows its file. Its mapping goes at the end
        // of this pass (the server no longer lists it), so what the next pass
        // knows it by is the local index and the baseline. Both still named the
        // path this pass moved it AWAY from, or a different local id: the next
        // pass found an unknown file at the new path and registered it as a new
        // note, which brought the teammate's deleted folder back for everyone.
        const onDiskCi = new Set(notes.map((x) => pathKey(x.path)));
        const followed: Array<[string, string]> = [];
        for (const n of planned) {
          const id = noteDocId(n);
          if (freshIds.has(id)) continue;
          const mapped = this.byDocId.get(id);
          if (mapped) applied.suppress.add(mapped);
          const listed = noteRelPath(n);
          if (listed) applied.suppress.add(listed);
          if (
            mapped && listed && pathKey(mapped) !== pathKey(listed) &&
            !onDiskCi.has(pathKey(mapped)) && onDiskCi.has(pathKey(listed))
          ) {
            followed.push([listed, id]);
          }
        }
        for (const [listed, id] of followed) {
          this.baselineDocs.set(id, listed);
          try {
            await ipc.rebindNoteId(listed, id, this.epoch());
          } catch (e) {
            if (ipc.isVaultMismatch(e) || this.stale()) return false;
            console.warn("[registry] couldn't re-key a moved note the server deleted", listed, e);
          }
          if (this.stale()) return false;
        }
      }
      this.inboundSuppressed = applied.suppress;
      // Capitals-only renames, both ways, once the tree agrees about everything
      // else (`caseSpelling.ts`).
      const spelled = await this.settleSpellings(folders, notes, serverFolders, serverNotes, listingStartedAt);
      if (this.stale()) return false;
      if (spelled) {
        mutated = true;
        const reread = await this.readFullTree();
        if (this.stale()) return false;
        ({ folders, notes } = flattenTree(reread));
        binaries = treeBinaryPaths(reread);
        titlesCache = null;
      }
    } else {
      this.inboundSuppressed = new Set();
    }

    // Published from the FINAL note list (the inbound branch above may have
    // re-read it), so the "edited by" tags reflect the same rows the rest of this
    // pass reconciles against.
    this.publishNoteMeta(serverNotes);
    this.publishColors(serverFolders, serverNotes);

    // Drop anything belonging to a different collection before we start adding:
    // the maps are written into incrementally from here on (so a mid-run
    // checkpoint is a valid partial map rather than an empty one), which is only
    // safe if nothing from another vault is still in them.
    for (const [rp, m] of [...this.byPath]) {
      if (m.vaultId !== vaultId) {
        this.byPath.delete(rp);
        // Only when the reverse entry is THIS path. A legacy config can still
        // carry two paths for one docId (#129), and dropping one of them must
        // never take the surviving path's identity with it — that silently
        // removes the doc from `mappedNotes`, `allDocIds`, `contentWorkList`
        // and every badge derived from them.
        if (this.byDocId.get(m.docId) === rp) this.byDocId.delete(m.docId);
        this.notifyMapChanged();
      }
    }

    // 2. Folders: adopt by path, create missing (parents first).
    //
    // The path → id map is RE-DERIVED from the server's listing, not merely added
    // to. A folder the server moved keeps its id under a new path, and the old
    // path's entry used to survive here forever. This device then believed the
    // old directory — still on disk, e.g. holding a `.txt` the index doesn't key
    // and so the per-note rename never carried — was registered, never re-created
    // it, and registered any note inside it with the MOVED folder's id. The server
    // rightly refused that as `path_folder_mismatch`, on every pull, forever:
    // "1 not synced" with nothing the user could do about it.
    //
    // Matched case-INSENSITIVELY, and the local spelling wins. macOS and Windows
    // store one directory per case-insensitive name, so `Projects/community` on
    // disk and `Projects/Community` on the server are the same folder — and after
    // migration 023 merged the case-duplicated rows, that disagreement is exactly
    // what a vault that had them looks like. Compared exactly, all 71 merged
    // folders (and the 164 notes under them) read as "missing from the server" on
    // every pass: the client registered them, the server adopted them
    // case-insensitively and answered with ITS spelling, the client filed the
    // mapping under that, and the local paths were still unmatched next pass.
    // A 235-item wave that could never empty — "Syncing 225/235", restart, loop.
    const serverFolderByPathCi = new Map(
      serverFolders.map((f) => [pathKey(f.path), f.id] as const),
    );
    const listedFolderIds = new Set(serverFolders.map((f) => f.id));
    const deadFolderIds = new Set(folderRegistry.tombstones ?? []);
    this.deadFolderIds = deadFolderIds;
    const onDiskFoldersCi = new Set(folders.map((f) => pathKey(f.path)));
    for (const [rp, id] of [...this.folderByPath]) {
      if (serverFolderByPathCi.get(pathKey(rp)) !== id) {
        this.folderByPath.delete(rp);
        // Left the visible set (not moved, not deleted) and still on disk: keep
        // the id so the next inbound pass can remove it once it is empty.
        if (
          !listedFolderIds.has(id) &&
          !deadFolderIds.has(id) &&
          onDiskFoldersCi.has(pathKey(rp)) &&
          this.revokedFolders.get(rp) !== id
        ) {
          this.revokedFolders.set(rp, id);
          this.persist();
        }
      }
    }
    // A pending folder that is listed again or left the disk no longer needs
    // removal. A tombstoned identity stays pending when disk removal failed —
    // until the folder holds NEW local work (a note no server row accounts
    // for, e.g. one the user made after the failed removal). That folder can
    // no longer be emptied, so keep it: drop the dead id so the folder is
    // re-registered below and the note inside it can register too. Without
    // this the server refused every note in it ("No folder at …") forever.
    // Only judged after an inbound pass, which is what fills
    // `inboundSuppressed` with the deleted notes still on disk.
    // A tree binary counts too when this device holds no `files` id for it:
    // a file the server deleted with the folder is still mapped until the
    // attachment pass trashes it, so only a NEW drop reads as new work.
    // Without this a fresh file in a deleted folder waited forever, its
    // upload held by `isInsideDeadFolder`.
    const newLocalWork = (rp: string): boolean => {
      const prefix = pathKey(rp) + "/";
      // A path this app is removing itself is not new work either: the
      // attachment pass removes a deleted file and forgets its id while this
      // pass runs, so the file it is taking away read as a new drop and released
      // the deleted folder to be registered again (a teammate's delete during a
      // move came back as empty folders).
      const fresh = (p: string) =>
        pathKey(p).startsWith(prefix) &&
        !this.deletedPaths.has(pathKey(p)) &&
        !this.isOwnDelete(p) &&
        !this.isOwnRemoval(p);
      return (
        notes.some(
          (n) => fresh(n.path) && !this.byPath.has(n.path) && !this.inboundSuppressed.has(n.path),
        ) ||
        binaries.some((p) => fresh(p) && !this.fileByPath.has(p))
      );
    };
    const serverFolderPathById = new Map(serverFolders.map((f) => [f.id, f.path] as const));
    /** Pending because its id now lives at ANOTHER path (see `applyInbound`). */
    const movedAway = (rp: string, id: string): boolean => {
      const at = serverFolderPathById.get(id);
      return at !== undefined && pathKey(at) !== pathKey(rp);
    };
    for (const [rp, id] of [...this.revokedFolders]) {
      const kept =
        opts.inbound === true &&
        (deadFolderIds.has(id) || movedAway(rp, id)) &&
        onDiskFoldersCi.has(pathKey(rp)) &&
        newLocalWork(rp);
      // A moved-away entry ends once a server folder lives at that path again
      // (a teammate made a new one there): the directory is that folder now.
      const reused = movedAway(rp, id) && serverFolderByPathCi.has(pathKey(rp));
      if ((listedFolderIds.has(id) && !movedAway(rp, id)) || !onDiskFoldersCi.has(pathKey(rp)) || kept || reused) {
        this.revokedFolders.delete(rp);
        this.persist();
        if (kept) {
          reconcileReport.record({
            kind: "folderKept",
            path: rp,
            detail: "deleted by a teammate, kept because it still holds notes created here",
          });
        }
      }
    }
    // The path we keep is the one on DISK: every other lookup in this class is
    // made with a local path, so mapping the server's spelling instead would
    // leave those lookups missing. The id is the identity; the spelling is ours.
    const localFolderPathCi = new Map(folders.map((f) => [pathKey(f.path), f.path] as const));
    for (const f of serverFolders) {
      const rp = localFolderPathCi.get(pathKey(f.path)) ?? f.path;
      // A listing fetched before this device's own folder delete landed still
      // names the folder; re-mapping it would resurrect a dead id locally.
      if (this.isOwnDelete(rp)) continue;
      this.folderByPath.set(rp, f.id);
    }
    // …and drop the twin the merge left behind. Both spellings are in the
    // persisted map for a vault that had case-duplicated rows, and neither is
    // wrong enough for the prune above to remove (they carry the same id), so
    // without this they stay in `config.json` for good.
    for (const rp of [...this.folderByPath.keys()]) {
      const onDisk = localFolderPathCi.get(pathKey(rp));
      if (onDisk !== undefined && onDisk !== rp) {
        this.folderByPath.delete(rp);
        mutated = true;
      }
    }
    // A hidden path the server now lists (access came back), or that left the
    // disk, is an ordinary path again.
    if (this.hiddenPaths.size > 0) {
      const onDiskCi = new Set([...folders, ...notes].map((x) => pathKey(x.path)));
      for (const key of [...this.hiddenPaths]) {
        if (serverFolderByPathCi.has(key) || !onDiskCi.has(key)) this.hiddenPaths.delete(key);
      }
    }
    // Windows: a local `X` that is this disk's spelling of server `X.` (or
    // anything under it) is that server item materialized, never a new one.
    const strippedServer = strippedServerIndex([
      ...serverFolders.map((f) => f.path),
      ...serverNotes.map((n) => noteRelPath(n)).filter((p): p is string => !!p),
    ]);
    // Inside a folder a teammate deleted that this disk could not remove: the
    // server has no parent for it, so each ask is "No folder at …" on every
    // pass. Such a folder waits; a NOTE made inside re-registers the parent
    // (`newLocalWork` above), and then its subfolders go too.
    const insideDeadFolder = (path: string): boolean => this.isInsideDeadFolder(path);
    // A folder holding nothing but notes the server no longer gives us (deleted
    // or revoked, kept on disk by a refusal: `inboundSuppressed`) is not one the
    // user made. A teammate's folder move followed here creates the new
    // directories; a delete landing before this device recorded their ids left
    // them unmapped, and registering them brought the deleted folders back,
    // empty, for everyone. An empty folder, or one with any other note or file,
    // still registers.
    const holdsOnlySuppressed = (rp: string): boolean => {
      const prefix = pathKey(rp) + "/";
      const under = (p: string) => pathKey(p).startsWith(prefix);
      // Only a file this device has no id for (and is not removing) is new,
      // like `newLocalWork`: a known one the move carried here, deleted since,
      // is the attachment pass's to remove.
      const files = binaries.filter(under);
      if (files.some((p) => !this.fileByPath.has(p) && !this.isOwnRemoval(p))) return false;
      const inside = notes.filter((n) => under(n.path));
      if (inside.some((n) => !this.inboundSuppressed.has(n.path))) return false;
      return inside.length + files.length > 0;
    };
    // A file or folder at a path this device deleted moments ago is held back
    // (it may be the deleted note itself, its disk removal still to come). One
    // the user re-created there is not, but it looks the same until the mark
    // ages out, and then nothing asked again: it stayed unsynced until some
    // unrelated change (a folder too, and every file waiting inside it). So
    // remember when the last such mark ends and pull right after.
    let ownDeleteWaitUntil = 0;
    const heldByOwnDelete = (p: string): boolean => {
      const until = this.ownDeleteExpiry(p);
      if (until === null) return false;
      ownDeleteWaitUntil = Math.max(ownDeleteWaitUntil, until);
      return true;
    };
    const missingFolders = folders.filter(
      (f) =>
        !this.folderByPath.has(f.path) &&
        !holdsOnlySuppressed(f.path) &&
        !this.unmaterializable.skipShadow(f.path, strippedServer) &&
        !deadFolderIds.has(this.revokedFolders.get(f.path) ?? "") &&
        !movedAway(f.path, this.revokedFolders.get(f.path) ?? "") &&
        !insideDeadFolder(f.path) &&
        !this.hiddenPaths.has(pathKey(f.path)) &&
        !heldByOwnDelete(f.path) &&
        !this.isHeldRefusal(f.path) &&
        // A folder just left the disk: this may be where it went, and registered
        // now as a new one it lost its sharing. Judged first; a pass follows.
        this.leftFolders.size === 0,
    );

    // 3. Notes: adopt by relPath, create missing. Any first-run seeding happened
    //    in reconcile before this runs; the seeded files register here as docs.
    // Case-insensitive for the same reason as the folders above, and again the
    // local spelling is the one mapped.
    const localNotePathCi = new Map(notes.map((n) => [pathKey(n.path), n.path] as const));
    /** Every path the server accounted for, in the spelling we MAPPED it under. */
    const resolvedNotePaths = new Set<string>();
    /** The same set, lower-cased — what every membership test below compares on. */
    const resolvedNotePathsCi = new Set<string>();
    const resolveNote = (serverPath: string, docId: string) => {
      // A teammate's move this pass did not carry out: the file is still at its
      // old path, so the note stays mapped there (see `heldRenames`).
      const heldAt = this.heldRenames.get(docId);
      const kept = heldAt === undefined ? undefined : localNotePathCi.get(pathKey(heldAt));
      const mapped = kept ?? localNotePathCi.get(pathKey(serverPath)) ?? serverPath;
      this.setMapping(mapped, docId, vaultId);
      resolvedNotePaths.add(mapped);
      resolvedNotePathsCi.add(pathKey(mapped));
    };
    // D4: two people created a note at the same path while apart. Resolve it
    // BEFORE anything binds the local file to the server's id, which would
    // otherwise egest the teammate's text over this device's bytes.
    const heldConflicts = await this.resolveSamePathConflicts(serverNotes, localNotePathCi, titles);
    if (this.stale()) return mutated;
    for (const n of serverNotes) {
      const rp = noteRelPath(n);
      if (rp && !heldConflicts.has(pathKey(rp))) resolveNote(rp, noteDocId(n));
    }
    // Mapped at their new paths now: write out what reached the doc while the
    // file could not be moved.
    if (this.renamesLanded.size > 0) {
      const landed = [...this.renamesLanded];
      this.renamesLanded.clear();
      for (const id of landed) this.host?.fileMayLag?.(id);
    }
    // The note twin of the folder collapse above: a mapping under a spelling this
    // pass did not resolve, whose case-variant it DID, is the leftover of a
    // merged pair. `byDocId` already points at the spelling we kept, so only the
    // path index needs the removal.
    for (const [rp, m] of [...this.byPath]) {
      if (resolvedNotePaths.has(rp)) continue;
      if (!resolvedNotePathsCi.has(pathKey(rp))) continue;
      if (m.vaultId !== vaultId) continue;
      this.byPath.delete(rp);
      this.notifyMapChanged();
      mutated = true;
    }

    // `inboundSuppressed` is what stops the ghost. A note the server has DELETED
    // (or that we've lost access to) is still on disk, so it looks "missing from
    // the server" here and used to be re-created — which the server answers 201 to
    // without clearing `deleted_at`, leaving a sidebar entry that can never sync.
    //
    // `aliasPaths` is the same idea for the other refusal: a path the server has
    // already told us is a duplicate of an identity it holds elsewhere (#129).
    // Asking again can only get the same answer, so the pass would re-enter the
    // `registering` phase — and reset its counter to 0/N — forever. Entries are
    // dropped the moment the server DOES account for the path (the user deleted
    // or moved the duplicate, or the note genuinely moved back), so a healed
    // vault re-registers normally.
    for (const rp of [...this.aliasPaths]) {
      if (
        resolvedNotePathsCi.has(pathKey(rp)) ||
        !localNotePathCi.has(pathKey(rp))
      ) {
        this.aliasPaths.delete(rp);
      }
    }
    for (const key of [...this.hiddenPaths]) {
      if (resolvedNotePathsCi.has(key)) this.hiddenPaths.delete(key);
    }
    // Restored on the server, or gone from this disk: no longer a refusal to
    // remember (see `deletedPaths`).
    for (const key of [...this.deletedPaths]) {
      if (resolvedNotePathsCi.has(key) || !localNotePathCi.has(key)) this.deletedPaths.delete(key);
    }
    // Registered after all (another device, or access came back), or gone from
    // this disk: no longer held (see `heldRefused`).
    if (this.heldRefused.size > 0) {
      const onDiskCi = new Set(folders.map((f) => pathKey(f.path)));
      for (const key of [...this.heldRefused.keys()]) {
        const isNote = localNotePathCi.has(key);
        if (isNote ? resolvedNotePathsCi.has(key) : !onDiskCi.has(key) || serverFolderByPathCi.has(key)) {
          this.heldRefused.delete(key);
        }
      }
    }
    if (this.deletedDocIds.size > 0) {
      const listed = new Set(serverNotes.map((n) => noteDocId(n)));
      for (const id of [...this.deletedDocIds]) if (listed.has(id)) this.deletedDocIds.delete(id);
    }
    const making = new Set(missingFolders.map((f) => pathKey(f.path)));
    if (this.heldRefused.size > 0) this.releaseFolderHolds(making);
    let missingNotes = notes.filter(
      (n) =>
        !resolvedNotePathsCi.has(pathKey(n.path)) &&
        !this.unmaterializable.skipShadow(n.path, strippedServer) &&
        !this.inboundSuppressed.has(n.path) &&
        !this.aliasPaths.has(n.path) &&
        !this.hiddenPaths.has(pathKey(n.path)) &&
        !this.deletedPaths.has(pathKey(n.path)) &&
        !heldByOwnDelete(n.path) &&
        !this.isHeldRefusal(n.path),
    );
    if (ownDeleteWaitUntil > 0) {
      try {
        this.host?.pullAfter?.(ownDeleteWaitUntil - Date.now() + 500);
      } catch (e) {
        console.warn("[registry] pullAfter listener threw", e);
      }
    }

    // 3b. A rename made while the app was closed (offline reconciliation, row
    // 4b): a mapped note's file is missing AND an unmapped file holds exactly
    // its text. Without this the old path is re-materialized and the new one
    // registers as a SECOND note. The same content-hash pairing the live
    // disk-delete drain makes, run before anything registers or materializes.
    if (missingNotes.length > 0) {
      const paired = await this.pairClosedAppRenames(
        [...resolvedNotePaths].filter(
          (rp) => !localNotePathCi.has(pathKey(rp)) && priorMappedCi.has(pathKey(rp)),
        ),
        missingNotes.map((n) => n.path),
        serverNotes,
      );
      if (this.stale()) return mutated;
      if (paired.size > 0) {
        mutated = true;
        for (const [from, to] of paired) {
          resolvedNotePaths.delete(from);
          resolvedNotePathsCi.delete(pathKey(from));
          resolvedNotePaths.add(to);
          resolvedNotePathsCi.add(pathKey(to));
        }
        const taken = new Set([...paired.values()].map((p) => pathKey(p)));
        missingNotes = missingNotes.filter((n) => !taken.has(pathKey(n.path)));
      }
    }

    // Notes that were here a pass ago and are not now (see `seenOnDisk`), before
    // anything registers: a new file may be the other half of a rename.
    const leftNotes = new Set<string>();
    if (this.seenOnDisk) {
      const undecided = this.host?.heldDocIds?.() ?? null;
      for (const rp of resolvedNotePaths) {
        const key = pathKey(rp);
        if (localNotePathCi.has(key) || !this.seenOnDisk.notes.has(key) || !priorMappedCi.has(key)) continue;
        const docId = this.byPath.get(rp)?.docId;
        if (docId && undecided?.has(docId)) continue; // already heard
        if (this.inLeftFolder(rp) || this.host?.noteLeftDisk?.(rp) === true) leftNotes.add(key);
      }
    }

    // A mapped note's file just left the disk and the session has not decided
    // yet whether that is a delete or a rename. A new file may be its other
    // half: registered now, one note became two (its old name came back beside
    // it). The session asks for another pass the moment it has decided.
    if (missingNotes.length > 0 && this.host?.renamesUndecided?.() === true) missingNotes = [];

    // Announce the phase only when there is something to create. A pull with
    // nothing missing — the common case: the server broadcast `registry-changed`
    // for a checkpoint stamp, a teammate's rename, our own last-edited mark —
    // used to announce "registering 0" here, which the corner pill rendered as
    // "Syncing" for the length of the listing round-trip on every note open.
    // The initial `reconcile` still shows life on its own (see its early
    // `phase("registering", 0)`); this is the quiet path for everything after.
    const toCreate = missingFolders.length + missingNotes.length;
    if (toCreate > 0) this.sink.phase("registering", toCreate);
    // A bulk pass stretches the checkpoint's TIME window (the batch trigger is
    // what flushes during a run; see `Checkpointer.setBulk`). Same threshold the
    // batch paths below take, so the two can never disagree about what "bulk" is.
    checkpoint.setBulk(useBulkPath(toCreate));

    // Titles + local doc_ids for the notes we are about to CREATE server-side —
    // so the index read happens only when there is something to create (on a
    // fully-registered vault, never). `this.sink.phase` above needs none of it.
    //
    // The local index already keyed each note by a stable doc_id. Supply it as
    // the server id so a note has ONE identity across the .md file, the local
    // CRDT store, and the server (the invariant: key by doc_id, never by path).
    // Omitting it lets the server mint a *different* random id, which forks the
    // note — the editor's bridge persists CRDT under the local id while sync
    // reads/writes the server id, so content silently fails to appear.
    const titleRows = missingNotes.length > 0 ? await titles() : [];
    if (this.stale()) return false;
    const titleByPath = new Map(titleRows.map((t) => [t.path, t.title] as const));
    const idByPath = new Map(titleRows.map((t) => [t.path, t.id] as const));

    // Folders this pass creates on the server, to check against disk at the end.
    const hadFolder = new Set(this.folderByPath.keys());
    // ---- folders, level by level ----
    const byDepth = new Map<number, TreeNode[]>();
    for (const f of missingFolders) {
      const depth = f.path.split("/").length;
      const bucket = byDepth.get(depth);
      if (bucket) bucket.push(f);
      else byDepth.set(depth, [f]);
    }
    // At/above the threshold the whole set goes in batches instead: the server
    // sorts by depth and resolves parents IN-REQUEST, which is what removes the
    // level-by-level serialization (a deep tree paid one round trip per level).
    this.noWriteFolderRefusals.clear();
    if (useBulkPath(missingFolders.length)) {
      if (await this.registerFoldersBatched(vaultId, missingFolders, checkpoint)) {
        mutated = true;
      }
    } else
    for (const depth of [...byDepth.keys()].sort((a, b) => a - b)) {
      if (this.stopRun()) break;
      // Inside a folder refused at a shallower depth: held with it.
      const level = byDepth.get(depth)!.filter((f) => !this.isHeldRefusal(f.path));
      for (let i = level.length; i < byDepth.get(depth)!.length; i++) this.sink.item("failed");
      await runPool(
        level,
        async (f) => {
          const parentPath = parentDir(f.path);
          const parentId = parentPath ? (this.folderByPath.get(parentPath) ?? null) : null;
          const out = await withRetry<RegisteredFolder>(
            () =>
              this.api.createFolder({ vaultId, name: f.name, path: f.path, parentId }),
            { isTerminal: isTerminalApiError, shouldStop: () => this.stopRun() },
          );
          if (out.ok) {
            this.folderByPath.set(f.path, out.value.id);
            markAccessTreeStale();
            checkpoint.touch();
            mutated = true;
            this.sink.item("ok");
          } else {
            this.sink.item(this.recordFailure({
              kind: "folder",
              path: f.path,
              docId: null,
              reason: reasonOf(out.error),
              code: errorCode(out.error),
            }));
          }
        },
        { concurrency: REGISTRY_CONCURRENCY, shouldStop: () => this.stopRun() },
      );
    }
    if (this.stale()) return mutated;
    if (this.noWriteFolderRefusals.size > 0) {
      const gone = await this.removeRefusedEmptyFolders(folders.map((f) => f.path));
      this.noWriteFolderRefusals.clear();
      if (this.stale()) return mutated;
      if (gone.length > 0) mutated = true;
    }
    // A folder refused just now holds its notes too (see `isHeldRefusal`):
    // without its id each would be refused on its own.
    if (this.heldRefused.size > 0) {
      const before = missingNotes.length;
      missingNotes = missingNotes.filter((n) => !this.isHeldRefusal(n.path));
      for (let i = missingNotes.length; i < before; i++) this.sink.item("failed");
    }
    // A folder this pass could not make for a passing reason: its notes would be
    // refused one by one ("No folder at …") and then held long after the folder
    // is there. They wait for it, and the next pass is booked here.
    const orphans = missingNotes.filter((n) => {
      const dir = parentDir(n.path);
      // One this person may not see is no passing reason: its notes are asked.
      return making.has(pathKey(dir)) && !this.folderByPath.has(dir) && !this.hiddenPaths.has(pathKey(dir));
    });
    if (orphans.length > 0) {
      const waiting = new Set(orphans);
      missingNotes = missingNotes.filter((n) => !waiting.has(n));
      for (const _ of orphans) this.sink.item("failed");
      if (this.orphanRepulls < ORPHAN_REPULL_TRIES && !this.stopRun()) {
        this.host?.pullAfter?.(ORPHAN_REPULL_MS * 2 ** this.orphanRepulls++);
      }
    } else this.orphanRepulls = 0;
    // A full vault: new notes stay here, and at most one asks (see `noteLimitFull`).
    if (this.noteLimitFull && missingNotes.length > 0) {
      const full = this.noteLimitFull;
      const due = Date.now() - full.at >= heldRefusalDelayMs(full.attempts, HELD_REFUSAL_RETRY_MS);
      const probe = due ? missingNotes.slice(0, 1) : [];
      for (const n of missingNotes.slice(probe.length)) {
        this.holdForNoteLimit({
          kind: "note",
          path: n.path,
          docId: idByPath.get(n.path) ?? null,
          reason: NOTE_LIMIT_HELD_REASON,
          code: "note_limit_reached",
        });
        this.sink.item("failed");
      }
      // A probe that never comes back must not ask again at once.
      if (due) {
        full.at = Date.now();
        full.probing = true;
      }
      missingNotes = probe;
    }

    // ---- notes ----
    // Above the threshold: the same work, batched. Identical accounting —
    // `withRetry` per request, `recordFailure` per item, `checkpoint.touch` per
    // accepted row, one `sink.item` per item, and the 402 stop through
    // `stopRun()` — so the two paths cannot report a vault differently.
    // Filled by the per-note path below; the batch path announces per chunk.
    const createdNow: string[] = [];
    const probeSent = this.noteLimitFull?.probing === true;
    // One-step creates: a server that takes state with the registration gets
    // EVERY new note through the batch route, whatever the count — 1 note is
    // one request of one item, and no note opens a socket to upload.
    // `BULK_THRESHOLD_DOCS` no longer gates creates there.
    const oneStep =
      missingNotes.length > 0 &&
      !!this.host?.buildNoteState &&
      (await this.oneStepCreates());
    if (oneStep || useBulkPath(missingNotes.length)) {
      const bulk = await this.registerNotesBatched(vaultId, missingNotes, {
        titleByPath,
        idByPath,
        resolvedNotePaths,
        resolvedNotePathsCi,
        checkpoint,
        oneStep,
      });
      if (bulk) mutated = true;
    } else
    // ---- …or one flat pool (parentIds are all resolved by now) ----
    await runPool(
      missingNotes,
      async (note) => {
        const rp = note.path;
        const docId = idByPath.get(rp) ?? null;
        // Refused for the note limit by another note of this pass: this one would be too.
        if (this.noteLimitFull && !this.noteLimitFull.probing) {
          this.holdForNoteLimit({ kind: "note", path: rp, docId, reason: NOTE_LIMIT_HELD_REASON, code: "note_limit_reached" });
          this.sink.item("failed");
          return;
        }
        if (docId) this.sink.doc(docId, "queued");
        const folderId = this.folderByPath.get(parentDir(rp)) ?? null;
        const out = await withRetry(
          () =>
            this.api.createNote({
              vaultId,
              relPath: rp,
              title: titleByPath.get(rp) ?? note.name,
              folderId,
              docId: docId ?? undefined,
            }),
          { isTerminal: isTerminalApiError, shouldStop: () => this.stopRun() },
        );
        if (out.ok) {
          const serverPath = noteRelPath(out.value);
          // The server answers 200 in two quite different situations, and the
          // `rel_path` it echoes is how they are told apart (#129):
          //
          //  * it accepted `rp`, or adopted a live row whose spelling is a
          //    CASE-VARIANT of it (its uniqueness is `lower(rel_path)`, like the
          //    filesystem's). Then `rp` — the local spelling — is what we map,
          //    exactly as `resolveNote` does.
          //  * the docId we supplied already names a row in this vault at a
          //    DIFFERENT path. `INSERT … ON CONFLICT (id) DO NOTHING` wrote
          //    nothing and the row did NOT move; the echo is the canonical path.
          //    The file at `rp` is then a stale second copy of a note that is
          //    already registered elsewhere, and mapping `rp` to that docId is
          //    what minted the duplicate path alias: two paths, one identity, a
          //    reverse map pointing at the stale copy, and both keys persisted
          //    into `.context/config.json` to be reloaded forever.
          //
          // So: map nothing, claim nothing (`resolvedNotePaths` would shield the
          // alias from the step-4 prune), report it once, and remember the path
          // so the next pull does not ask the same question again. The FILE is
          // left alone — see `aliasPaths`.
          if (serverPath && !samePath(serverPath, rp)) {
            this.aliasPaths.add(rp);
            this.recordFailure({
              kind: "note",
              path: rp,
              // Deliberately no docId. The identity is FINE — it is registered,
              // it syncs, and it lives at `serverPath`. Badging it `error` would
              // paint the healthy note's sidebar row red for a problem that
              // belongs to the other FILE, and the content run would stamp it
              // `synced` again moments later. The path is the whole report.
              docId: null,
              reason: `already registered at ${serverPath}, so it was left on disk and not synced`,
              code: null,
            });
            this.sink.item("failed");
            return;
          }
          // Keep `rp` (the local spelling) even when the server adopted a
          // case-variant and answered with its own — see `resolveNote`.
          const noteId = noteDocId(out.value);
          this.setMapping(rp, noteId, vaultId);
          resolvedNotePaths.add(rp);
          resolvedNotePathsCi.add(pathKey(rp));
          // 201, not 200: a row the server MADE (see `api.createNote`). An
          // adopted one may already hold content and must never be announced.
          if (out.value.created && noteId) {
            createdNow.push(noteId);
            this.bornHere.add(noteId);
          }
          checkpoint.touch();
          mutated = true;
          this.sink.item("ok");
          return;
        }
        // 409 = this note's local doc_id is already a note in a DIFFERENT vault
        // (e.g. this folder was previously synced to another vault whose ids the
        // local index still carries). Deliberately leave it UNMAPPED: the note
        // keeps working locally, whereas mapping it would point sync at a doc the
        // user has no grant on, which only yields a permanent 403. Rotating the
        // local doc_id to rejoin such a note to this vault is not implemented.
        const code = errorCode(out.error) ?? (isConflict(out.error) ? "doc_id_conflict" : null);
        // The server says the folder id we sent is not the folder at this path:
        // our mapping for the parent is stale (see step 2). Drop it so the next
        // pass re-creates the folder and this note registers — belt to step 2's
        // braces, for a listing that changed between the two reads of one pass.
        if (code === "path_folder_mismatch") this.folderByPath.delete(parentDir(rp));
        this.sink.item(this.recordFailure({
          kind: "note",
          path: rp,
          docId,
          reason: reasonOf(out.error),
          code,
        }, { parentId: folderId }));
      },
      { concurrency: REGISTRY_CONCURRENCY, shouldStop: () => this.stopRun() },
    );
    // After the mappings, so a handler can resolve every id it is given.
    this.announceCreated(createdNow);
    if (createdNow.length > 0 && probeSent) this.noteLimitLifted();
    if (this.stale()) return mutated;

    // A held folder that a re-ask just registered is answered too (notes leave
    // through `setMapping`).
    if (this.heldRefused.size > 0) {
      for (const rp of this.folderByPath.keys()) this.heldRefused.delete(pathKey(rp));
    }

    // 4. Prune mappings for notes that no longer exist anywhere (deleted on the
    //    server AND absent locally), then checkpoint the map.
    for (const [rp, m] of [...this.byPath]) {
      if (!resolvedNotePathsCi.has(pathKey(rp))) {
        this.byPath.delete(rp);
        // Reverse entry only if it still names this path — see the same guard in
        // the cross-collection prune above (#129).
        if (this.byDocId.get(m.docId) === rp) this.byDocId.delete(m.docId);
        this.notifyMapChanged();
      }
    }
    // The push checkpoint describes docs we still track OR still remember in the
    // baseline. The baseline part is load-bearing: a note deleted remotely leaves
    // the server listing (and hence `byDocId`) on the pass that LEARNS about the
    // delete, but its file may only be removed on a LATER pass — and the removal
    // executor refuses any doc whose content was never confirmed upstream.
    // Pruning `pushed` by `byDocId` alone erased that confirmation in between,
    // which is how already-synced notes turned into permanent "left on disk"
    // orphans with an error badge that never cleared.
    // A doc a rule hides (parked) keeps both, like its CRDT (`crdtKeepIds`):
    // dropped, un-hiding read everything it had received as this device's
    // own unsent work, and a later access change said "your unsent changes
    // went" about nothing.
    const kept = (docId: string) =>
      this.byDocId.has(docId) || this.baselineDocs.has(docId) || this.parkedDocs.has(docId);
    for (const docId of [...this.pushed]) {
      if (!kept(docId)) this.pushed.delete(docId);
    }
    for (const docId of [...this.ackedSvs.keys()]) {
      if (!kept(docId)) this.ackedSvs.delete(docId);
    }
    checkpoint.touch();
    await checkpoint.flush();
    if (this.stale()) return mutated;

    // 5. Materialize server-only notes locally. This is what makes a folder
    //    that's empty on this device (a just-joined vault, or a fresh
    //    per-vault folder) actually show the vault's notes. We create the file
    //    empty — `writeNoteIfMissing` creates any missing parent folders — and
    //    then, when THIS DEVICE already holds the note's CRDT, immediately write
    //    its text (`InboundHost.materializeContent`). Otherwise it stays a 0-byte
    //    placeholder and hydrates lazily when the note is opened
    //    (pull-before-seed in docSession, which never seeds a non-empty server
    //    doc from an empty file) or when the vault channel backfills it.
    //
    //    The hydrate is not cosmetic. A local delete of a synced note used to
    //    reach this step, be re-created as 0 bytes, and then have that emptiness
    //    diff-merged into the note's still-populated CRDT and pushed — the
    //    server's copy destroyed by a file the app had just written (#93).
    //
    //    CREATE-ONLY, never overwrite. `toMaterialize` is a *difference of two
    //    lists*, and the local side of that difference is only as complete as the
    //    tree we were given. When it was short — a lazily-loaded tree that stopped
    //    at the vault root — every nested note read as "server-only" and a plain
    //    empty `writeNote` destroyed 428 real notes. `reconcile` now reads the
    //    full tree itself, which fixes the wrong input; this call makes the same
    //    mistake non-destructive if it ever recurs. Both, deliberately: one bug
    //    here is worth a belt and braces.
    // Case-insensitive, or a note whose server spelling differs from the one on
    // disk would be "server-only" here and get an empty file written at the other
    // spelling — which on a case-insensitive filesystem is the SAME file.
    const localNotePaths = new Set(notes.map((n) => pathKey(n.path)));
    for (const rp of await this.settleArrivals()) {
      localNotePaths.add(pathKey(rp));
      mutated = true;
    }
    if (this.stale()) return mutated;
    // Removed from disk in a live bulk delete the user has not answered yet
    // (#221): neither restored nor deleted until they do.
    const held = this.host?.heldDocIds?.() ?? null;
    const toMaterialize = [...resolvedNotePaths].filter((rp) => {
      const born = this.bornHere.size > 0 ? (this.byPath.get(rp)?.docId ?? null) : null;
      if (localNotePaths.has(pathKey(rp))) {
        // Mapped before this pass looked: any later removal is heard normally.
        if (born && priorMappedCi.has(pathKey(rp))) this.bornHere.delete(born);
        return false;
      }
      // Same stale-listing race as the inbound folder step: a note this device
      // just deleted in-app must not come back as a placeholder, which would
      // also re-create its deleted parent folders on disk.
      if (this.isOwnDelete(rp)) return false;
      // A name this OS cannot hold (Windows): never a placeholder, never a retry.
      if (this.unmaterializable.skip(rp)) return false;
      if (held && held.size > 0) {
        const docId = this.byPath.get(rp)?.docId;
        if (docId && held.has(docId)) return false;
      }
      // Asked once: put back by the drain (too many at once), it comes back here
      // and is written like any other.
      if (leftNotes.has(pathKey(rp))) {
        if (born) this.bornHere.delete(born);
        return false;
      }
      if (born && this.bornHere.delete(born) && this.host?.noteLeftDisk?.(rp) === true) return false;
      return true;
    });
    this.seenOnDisk = { notes: localNotePaths, folders: onDiskFoldersCi };
    this.passDrift = {
      missingMapped: toMaterialize.filter((rp) => priorMappedCi.has(pathKey(rp))).length,
      unmappedLocal: missingNotes.length,
    };
    // D5: a path this device had MAPPED before the pass and no longer has on
    // disk was removed here without the delete reaching the team (app closed,
    // or a refused propagation). Re-creating it undoes that; say so.
    // Never one this device removed itself (an access change, a teammate's
    // delete): access given back while that removal was under way lists the
    // note again before any pass has dropped its mapping, and "removed on this
    // device without reaching the team" was then said for every such note.
    this.restoreCandidatesCi = new Set(
      toMaterialize
        .filter((rp) => priorMappedCi.has(pathKey(rp)) && !this.isOwnRemoval(rp))
        .map((rp) => pathKey(rp)),
    );
    // PR4: no placeholders for notes that are about to arrive WITH content —
    // a bootstrap download (a fresh device joining a 20,000-note vault used to
    // write 20,000 0-byte files here) or, for a small arrival, the live vault
    // channel's backfill (the host decides; see `bootstrapWillDeliver`).
    // Kept as placeholders (written now, exactly as before): notes this device
    // holds CRDT for (`materializeContent` fills them below), notes the server
    // holds no state for, D5 restores (their report is written here), and
    // everything when the host cannot promise delivery.
    let materializeNow = toMaterialize;
    if (toMaterialize.length > 0) {
      const willDeliver = this.host?.bootstrapWillDeliver?.(toMaterialize.length) ?? null;
      if (willDeliver) {
        materializeNow = [];
        const epoch = this.epoch();
        if (this.pendingFromBootstrapEpoch !== epoch) {
          this.pendingFromBootstrap.clear();
          this.pendingFromBootstrapByDoc.clear();
          this.pendingFromBootstrapEpoch = epoch;
        }
        for (const rp of toMaterialize) {
          const docId = this.byPath.get(rp)?.docId ?? null;
          if (docId && !this.restoreCandidatesCi.has(pathKey(rp)) && willDeliver(docId)) {
            this.pendingFromBootstrap.set(pathKey(rp), docId);
            this.pendingFromBootstrapByDoc.set(docId, rp);
          } else {
            materializeNow.push(rp);
          }
        }
      }
    }
    this.sink.addTotal(materializeNow.length);
    // Materializing is the other half a pull can be bulk for — a fresh device
    // writes the whole vault here without registering a single row above.
    if (useBulkPath(toMaterialize.length)) checkpoint.setBulk(true);
    if (materializeNow.length === 0) {
      // Everything is deferred to the bootstrap download (or nothing to do).
    } else if (useBulkPath(toMaterialize.length)) {
      if (await this.materializeBatched(materializeNow)) mutated = true;
    } else
    await runPool(
      materializeNow,
      async (rp) => {
        // Doubly guarded: the pool's shouldStop stops the run the instant the
        // vault changes, and the pinned epoch makes Rust refuse anything that
        // slips past (this loop used to litter vault A's note paths through
        // vault B's folder).
        try {
          // Create-only FIRST and unconditionally — that guard is what makes a
          // wrong "server-only" verdict cost nothing (see above), and its boolean
          // says whether THIS pass created the file, so an existing real note is
          // never touched by the hydrate below.
          const created = await ipc.writeNoteIfMissing(rp, "", this.epoch(), this.byPath.get(rp)?.docId);
          // A path that already held a file is not a change: claiming one made a
          // pull with nothing to do report "changed" (and re-read the registry,
          // and refresh the UI) on every pass it ran.
          if (created) {
            mutated = true;
            // Remember it for one watcher echo, so the sync layer does not treat
            // our own placeholder as an external edit worth pushing.
            this.markMaterialized(rp);
            this.noteRestored(rp);
            // The mapping is already in `byPath`: step 3 registered/adopted
            // every server note above, and `toMaterialize` is a subset of that
            // same resolved server listing. No config.json re-read needed.
            const docId = this.byPath.get(rp)?.docId ?? null;
            // Put the SERVER's doc_id on the row Rust just indexed, BEFORE
            // anything can open the note.
            //
            // `writeNoteIfMissing` re-indexes synchronously, and `index_one`
            // reuses an id only via `id_for_path` — a path Rust has never seen
            // gets a FRESH `Uuid::new_v4()`. Without this rebind the note
            // carries two identities for the rest of its life: `Editor.tsx`
            // keys its bridge by the INDEX id (`ipc.getNoteMeta`) while
            // `syncManager.openDoc` / `vaultDocStore` key `DocSync` by the
            // registry's SERVER id — two Y.Docs, two local CRDT logs, one file
            // (#147). Every teammate who joins a shared vault got this for
            // every note they didn't already have.
            //
            // Safe here specifically because the row is one pass old and holds
            // no CRDT: `rebind_note_id` re-keys `notes`/`note_tags`/`links` and
            // re-resolves backlinks, but deliberately does NOT touch
            // `yjs_updates`/`yjs_snapshot` — with nothing there yet that is a
            // clean no-op rather than a stranded log. It also refuses (false,
            // never a merge) when the id already belongs to a DIFFERENT path,
            // so a stale row from an earlier run cannot break the UNIQUE path
            // constraint or fork the note; we simply keep today's behaviour.
            //
            // Before `materializeContent`, which promotes a bridge under the
            // server id and writes through it — that write re-indexes, and
            // `id_for_path` then preserves the id we just bound.
            if (docId) {
              try {
                const rebound = await ipc.rebindNoteId(rp, docId, this.epoch());
                if (!rebound) {
                  console.warn(`[registry] couldn't rebind ${rp} to ${docId} (id taken?)`);
                }
              } catch (e) {
                // Never abort the pull for this: the old behaviour (a note with
                // a local-only index id) is the fallback, and it is what every
                // build before this one did.
                if (!ipc.isVaultMismatch(e)) {
                  console.warn(`[registry] rebinding ${rp} to ${docId} failed`, e);
                } else {
                  return; // the vault moved on
                }
              }
            }
            // Fill it in from local CRDT when this device has it. Best effort: a
            // failure leaves today's 0-byte placeholder, which is exactly the
            // current behaviour, so this can never make things worse.
            if (docId && this.host) {
              try {
                await this.host.materializeContent(docId, rp);
              } catch (e) {
                console.warn(`[registry] hydrating ${rp} from local CRDT failed`, e);
              }
            }
          }
          this.sink.item("ok");
        } catch (e) {
          if (ipc.isVaultMismatch(e)) return; // the vault moved on — not a failure
          this.sink.item(
            this.recordFailure(materializeFailure(rp, this.byPath.get(rp)?.docId ?? null, e)),
          );
        }
      },
      { concurrency: REGISTRY_CONCURRENCY, shouldStop: () => this.stopRun() },
    );

    // 6. Record what we now agree on, for the NEXT pass to compare against.
    //
    //    Accumulative, not a mirror of `byDocId`: entries for docs we've lost
    //    access to are kept deliberately. They're pruned from `byPath` above, so
    //    without keeping them here the next pass would see a brand-new local note
    //    and re-register it — the ghost returning on every other pull. Entries only
    //    leave when the file leaves (see `applyInbound`).
    for (const [docId, rp] of this.byDocId) this.baselineDocs.set(docId, rp);
    this.baselineVaultId = vaultId;
    // …and each item's own spelling wherever disk and server now spell it the
    // same (`caseSpelling.ts`). Here, not only in the spelling step: a note
    // registered or arriving in this pass had no row there yet, and a
    // capitals-only rename made before the next pass found nothing to judge.
    {
      const own = (p: string) => p.slice(p.lastIndexOf("/") + 1).normalize("NFC");
      const diskNotesExact = new Set(notes.map((n) => n.path));
      const diskFoldersExact = new Set(folders.map((f) => f.path));
      const listedNote = new Map(serverNotes.map((n) => [noteDocId(n), noteRelPath(n)] as const));
      const listedFolder = new Map(serverFolders.map((f) => [f.id, f.path] as const));
      // Not listed yet = registered by this pass under the path we sent.
      for (const [docId, rp] of this.byDocId) {
        const sp = listedNote.has(docId) ? listedNote.get(docId) : rp;
        if (!sp) continue;
        const here = diskNotesExact.has(rp) || this.pendingFromBootstrap.has(pathKey(rp)) || this.materialized.has(rp);
        if (here && own(rp) === own(sp)) this.spellings.set(docId, own(sp));
      }
      for (const [fp, id] of this.folderByPath) {
        const sp = listedFolder.get(id) ?? fp;
        if (diskFoldersExact.has(fp) && own(fp) === own(sp)) this.spellings.set(id, own(sp));
      }
    }
    // Flushed, not just touched: the baseline is only useful to the NEXT run, so
    // one that never reaches disk is one inbound reconciliation that silently
    // can't happen after a relaunch.
    checkpoint.touch();
    await checkpoint.flush();
    // The run is over, so the short idle window comes back — and the flush above
    // means nothing is owed across the switch.
    checkpoint.setBulk(false);
    // A folder this pass registered that is already gone from disk again (made
    // and deleted within a second): its removal came while it was unmapped and
    // was dropped, so without this the next pull re-created it, empty, on
    // every device.
    const createdFolders = missingFolders
      .map((f) => f.path)
      .filter((p) => !hadFolder.has(p) && this.folderByPath.has(p));
    if (createdFolders.length > 0) {
      try {
        this.host?.foldersRegistered?.(createdFolders);
      } catch (e) {
        console.warn("[registry] foldersRegistered listener threw", e);
      }
    }
    perf.mark("reconcile-done");
    return mutated;
  }

  // ---- batched structure registration (the bulk engine's outbound half) ----
  //
  // Substitutions INSIDE reconcile, not a second reconciler: same `withRetry`,
  // same `recordFailure`, same `checkpoint.touch`, same `sink.item` accounting,
  // same 402 stop through `stopRun()`. Only the number of round trips changes.

  /**
   * Register every missing folder in `POST /folders/batch` requests.
   *
   * No `parentId` and no depth loop: the server sorts by depth and resolves each
   * parent inside the request. Sent in depth order anyway so a chunk boundary
   * can never split a parent from its child in a way the server has to guess at.
   */
  private async registerFoldersBatched(
    vaultId: string,
    folders: TreeNode[],
    checkpoint: Checkpointer<VaultSyncConfig>,
  ): Promise<boolean> {
    let mutated = false;
    // One depth at a time: chunks of the same depth run in parallel, but a
    // chunk never races the chunk holding its parents. Sorted chunks ran
    // together refused every folder whose parent was still in flight
    // ("No folder at …"), and each note inside it with them (2026-11-02, a
    // 9,500-folder import).
    const byDepth = new Map<number, TreeNode[]>();
    for (const f of folders) {
      const depth = f.path.split("/").length;
      const level = byDepth.get(depth);
      if (level) level.push(f);
      else byDepth.set(depth, [f]);
    }
    for (const depth of [...byDepth.keys()].sort((a, b) => a - b)) {
      if (this.stopRun()) break;
      // Only folders whose parent the server holds (registered before this
      // pass or at the depth above): a parent refused for ANY reason used to
      // send its whole subtree anyway, every pass, each one answered "No
      // folder at …" (production, 2026-11-20 → 27: ~9,000 refusals, 131 a
      // batch, hourly, from one vault). The per-level path below has always
      // held them back with the folder they sit in.
      const all = byDepth.get(depth)!;
      const level = all.filter((f) => {
        if (this.isHeldRefusal(f.path)) return false;
        const parent = parentDir(f.path);
        return !parent || this.folderByPath.has(parent) || this.folderByPath.has(this.canonicalFolderPath(parent) ?? parent);
      });
      for (let i = level.length; i < all.length; i++) this.sink.item("failed");
      if (level.length === 0) continue;
      if (await this.registerFolderChunks(vaultId, chunked(level, BATCH_MAX_FOLDERS), checkpoint)) {
        mutated = true;
      }
    }
    return mutated;
  }

  private async registerFolderChunks(
    vaultId: string,
    chunks: TreeNode[][],
    checkpoint: Checkpointer<VaultSyncConfig>,
  ): Promise<boolean> {
    let mutated = false;
    await runPool(
      chunks,
      async (group) => {
        const items: FolderBatchItem[] = group.map((f) => ({ path: f.path, name: f.name }));
        const out = await withRetry(() => this.api.batchCreateFolders(vaultId, items), {
          isTerminal: isTerminalApiError,
          shouldStop: () => this.stopRun(),
        });
        if (!out.ok) {
          // A failed REQUEST is a failure of every folder in it: the run must
          // not claim work it cannot prove happened.
          for (const f of group) {
            this.sink.item(this.recordFailure({
              kind: "folder",
              path: f.path,
              docId: null,
              reason: reasonOf(out.error),
              code: errorCode(out.error),
            }));
          }
          return;
        }
        const byPath = new Map(out.value.map((r) => [r.path, r]));
        for (const f of group) {
          const res = byPath.get(f.path);
          if (res && res.id && (res.status === "created" || res.status === "adopted")) {
            this.folderByPath.set(f.path, res.id);
            markAccessTreeStale();
            checkpoint.touch();
            mutated = true;
            this.sink.item("ok");
            continue;
          }
          this.sink.item(this.recordFailure({
            kind: "folder",
            path: f.path,
            docId: null,
            reason: res?.error ?? res?.code ?? "the server did not answer for this folder",
            code: res?.code ?? null,
          }));
        }
      },
      { concurrency: REGISTRY_CONCURRENCY, shouldStop: () => this.stopRun() },
    );
    return mutated;
  }

  /**
   * Register every missing note in `POST /notes/batch` requests.
   *
   * Item for item this is the single-note path (`api.createNote`), including the
   * two refusals that are NOT ordinary errors:
   *
   *  * a canonical `relPath` echo that differs from what we sent is the
   *    duplicate-path alias of #129 — map nothing, claim nothing, remember the
   *    path so the next pull does not ask again, leave the FILE alone;
   *  * `path_folder_mismatch` means our parent mapping is stale, so it is
   *    dropped and the next pass re-creates the folder.
   *
   * `folderPath` (the parent's path) rather than `folderId` is what makes the
   * chunking safe: a folder created in an earlier chunk needs no id lookup here.
   */
  /**
   * Hand the session the ids the server just CREATED (see
   * {@link InboundHost.noteServerCreated}). Empty lists are not announced, and a
   * throwing listener is a listener problem — never a failed pass.
   */
  private announceCreated(docIds: readonly string[]): void {
    if (docIds.length === 0) return;
    try {
      this.host?.noteServerCreated?.(docIds);
    } catch (e) {
      console.warn("[registry] noteServerCreated listener threw", e);
    }
  }

  /** Settle notes the server now holds our state for — only after its answer. */
  private async settleSeeded(
    list: ReadonlyArray<{ docId: string; sv: Uint8Array | null; seed: NoteSeedState }>,
  ): Promise<void> {
    const hook = this.host?.noteSeeded;
    // The server has answered for every one of these: it holds the state we
    // sent. Settling is one note at a time and each does disk work, so a batch
    // of 40 took several seconds, and a file deleted meanwhile was refused as
    // "never confirmed" and came back for everyone.
    for (const { docId } of list) this.seedAnswered.add(docId);
    for (const { docId, sv, seed } of list) {
      try {
        if (hook) await hook.call(this.host, docId, sv, seed);
        else {
          this.markPushed(docId);
          if (sv) this.recordAck(docId, sv);
        }
      } catch (e) {
        console.warn(`[registry] settling the one-step create of ${docId} failed`, e);
      } finally {
        this.seedAnswered.delete(docId);
      }
    }
  }

  /** Notes whose one-step create the server answered, not yet settled here. */
  private readonly seedAnswered = new Set<string>();
  /**
   * Notes this device created on the server in this session WITHOUT state (not
   * indexed yet, or the state could not be built): the server row is empty and
   * nothing else holds content for it, so deleting it loses nothing. Refused as
   * "never confirmed", the file came back empty on every device.
   */
  private readonly registeredBlank = new Set<string>();

  /**
   * Notes this device registered in this session whose file no later pass has
   * seen yet. A file renamed or deleted while its create was being answered
   * sent its removal before the note was mapped, and it was dropped; the next
   * pass then "restored" the old name as an empty note for everyone. For these
   * a missing file IS that removal.
   */
  private readonly bornHere = new Set<string>();

  /**
   * What the previous pass of this session found on disk (path keys). A pass can
   * read the disk in the moment between a file leaving it and the watcher saying
   * so (a teammate's change asks for a pass at any time): it took the note for
   * one missing since before the start and wrote it back, and the delete was
   * lost for everyone. Something that was here a pass ago was removed just now:
   * it is handed to the session like the watcher's own report, once.
   */
  private seenOnDisk: { notes: ReadonlySet<string>; folders: ReadonlySet<string> } | null = null;
  /** Folders this pass handed over that way: nothing under them is written back. */
  private leftFolders = new Set<string>();

  /** Is `rp` one of {@link leftFolders}, or inside one? */
  private inLeftFolder(rp: string): boolean {
    if (this.leftFolders.size === 0) return false;
    const segs = pathKey(rp).split("/");
    for (let i = segs.length; i > 0; i--) if (this.leftFolders.has(segs.slice(0, i).join("/"))) return true;
    return false;
  }

  /**
   * Does the server hold this note's content? {@link isPushed}, or a one-step
   * create the server has answered and this device is still settling. Only for
   * the disk-delete gate: a delete of such a note is a real delete.
   */
  serverHoldsContent(docId: string): boolean {
    return this.pushed.has(docId) || this.seedAnswered.has(docId) || this.registeredBlank.has(docId);
  }

  /**
   * The server answered a create with ANOTHER note: a teammate made one under
   * this name a moment earlier. Bound to it, the file here would be replaced by
   * their text, so it stays unbound and the next pass keeps both
   * ({@link resolveSamePathConflicts}). False on a first sync, where the same
   * files are adopted by path on purpose, and for a note with nothing in it.
   */
  private async clashedAtCreate(relPath: string, localDocId: string | null, answeredId: string): Promise<boolean> {
    if (this.baselineDocs.size === 0 || !localDocId || localDocId === answeredId) return false;
    if (this.baselineDocs.has(answeredId) || this.byDocId.has(answeredId)) return false;
    if (await this.isEmptyOnDisk(relPath)) return false;
    const key = pathKey(relPath);
    // Asked for once: a second answer means the pass did not see their note.
    if (!this.createClashes.has(key)) this.host?.pullSoon?.();
    this.createClashes.add(key);
    return true;
  }

  /** Hand the session the ids that need an HTTP pull-then-merge. */
  private announceMerge(docIds: readonly string[], loserIds: readonly string[] = []): void {
    if (docIds.length === 0) return;
    try {
      this.host?.noteNeedsMerge?.(docIds, loserIds);
    } catch (e) {
      console.warn("[registry] noteNeedsMerge listener threw", e);
    }
  }

  private async registerNotesBatched(
    vaultId: string,
    notes: TreeNode[],
    ctx: {
      titleByPath: Map<string, string>;
      idByPath: Map<string, string>;
      resolvedNotePaths: Set<string>;
      resolvedNotePathsCi: Set<string>;
      checkpoint: Checkpointer<VaultSyncConfig>;
      /** Send each note's Yjs state with its registration (see `seedRegister.ts`). */
      oneStep?: boolean;
    },
  ): Promise<boolean> {
    let mutated = false;
    const oneStep = ctx.oneStep === true;
    const outer = chunked(notes, oneStep ? SEED_BATCH_MAX_ITEMS : BATCH_MAX_NOTES);
    await runPool(
      outer,
      async (outerGroup) => {
        if (this.noteLimitFull && !this.noteLimitFull.probing) {
          for (const n of outerGroup) {
            this.holdForNoteLimit({ kind: "note", path: n.path, docId: ctx.idByPath.get(n.path) ?? null, reason: NOTE_LIMIT_HELD_REASON, code: "note_limit_reached" });
            this.sink.item("failed");
          }
          return;
        }
        // States are built per outer group, so memory stays at
        // REGISTRY_CONCURRENCY × 100 notes rather than the whole import.
        if (this.host?.renamesUndecided?.() === true) {
          for (const _ of outerGroup) this.sink.item("ok");
          return;
        }
        const gone = new Set<string>();
        const seeds = oneStep ? await this.buildSeeds(outerGroup, ctx.idByPath, gone) : new Map<string, NoteSeedState>();
        // A file deleted between the listing and its state build is not a new
        // note. Registered without state it became an EMPTY note on the server,
        // its disk delete was refused as "never confirmed", and every teammate
        // got an empty copy of a file that no longer existed anywhere.
        for (const _ of gone) this.sink.item("ok");
        const live = gone.size > 0 ? outerGroup.filter((n) => !gone.has(n.path)) : outerGroup;
        if (live.length === 0) return;
        const groups = oneStep
          ? packSeedChunks(
              live.map((n) => ({ n, stateBytes: seeds.get(n.path)?.state.byteLength ?? 0 })),
            ).map((c) => c.map((x) => x.n))
          : [live];
        for (const group of groups) {
          if (this.stopRun()) return;
          // Refused for the note limit by an earlier group: the rest would be too.
          if (this.noteLimitFull && !this.noteLimitFull.probing) {
            for (const n of group) {
              this.holdForNoteLimit({ kind: "note", path: n.path, docId: ctx.idByPath.get(n.path) ?? null, reason: NOTE_LIMIT_HELD_REASON, code: "note_limit_reached" });
              this.sink.item("failed");
            }
            continue;
          }
          if (await this.sendNoteGroup(vaultId, group, seeds, ctx)) mutated = true;
        }
      },
      { concurrency: REGISTRY_CONCURRENCY, shouldStop: () => this.stopRun() },
    );
    return mutated;
  }

  /** Is the server taking state with registrations? Cached per server URL. */
  private async oneStepCreates(): Promise<boolean> {
    try {
      const features = await this.host?.serverFeatures?.();
      return !!features && features.has(NOTES_WITH_STATE);
    } catch {
      return false; // unknown ⇒ old flow, which a new server still accepts
    }
  }

  /**
   * Build the one-step state for each note with a local doc_id. A note over
   * the per-note ceiling, or one whose state cannot be built, registers
   * WITHOUT state and takes today's path (where the pusher reports the size).
   */
  private async buildSeeds(
    group: TreeNode[],
    idByPath: Map<string, string>,
    gone?: Set<string>,
  ): Promise<Map<string, NoteSeedState>> {
    const seeds = new Map<string, NoteSeedState>();
    const build = this.host?.buildNoteState;
    if (!build) return seeds;
    await runPool(
      group,
      async (n) => {
        const docId = idByPath.get(n.path);
        if (!docId) {
          // Not indexed yet (a file written a moment ago): it registers without
          // state and its text follows later. Unless it is already gone again.
          if (gone && !(await ipc.noteExists(n.path, this.epoch()).catch(() => true))) gone.add(n.path);
          return;
        }
        try {
          const seed = await build.call(this.host, docId, n.path);
          if (seed && seed.state.byteLength > 0 && seed.state.byteLength <= SEED_SINGLE_MAX_BYTES) {
            seeds.set(n.path, seed);
          }
        } catch (e) {
          // Gone from disk since the listing: nothing to register (see the caller).
          if (gone && !(await ipc.noteExists(n.path, this.epoch()).catch(() => true))) {
            gone.add(n.path);
            return;
          }
          console.warn(`[registry] couldn't build state for ${n.path}; registering without it`, e);
        }
      },
      { concurrency: 4, shouldStop: () => this.stopRun() },
    );
    return seeds;
  }

  /**
   * One `notes/batch` request and its settle. Returns whether it mapped
   * anything. With seeds, also settles content per item (`classifySeedResult`).
   */
  private async sendNoteGroup(
    vaultId: string,
    group: TreeNode[],
    seeds: Map<string, NoteSeedState>,
    ctx: {
      titleByPath: Map<string, string>;
      idByPath: Map<string, string>;
      resolvedNotePaths: Set<string>;
      resolvedNotePathsCi: Set<string>;
      checkpoint: Checkpointer<VaultSyncConfig>;
    },
  ): Promise<boolean> {
    let mutated = false;
    {
      {
        const items: NoteBatchItem[] = group.map((n) => {
          const seed = seeds.get(n.path);
          return {
            relPath: n.path,
            title: ctx.titleByPath.get(n.path) ?? n.name,
            folderPath: parentDir(n.path) || null,
            // The local index's doc_id, so one note has ONE identity across the
            // `.md`, the CRDT store and the server (see the single-note path).
            ...(ctx.idByPath.get(n.path) ? { docId: ctx.idByPath.get(n.path)! } : {}),
            ...(seed ? { state: bytesToBase64(seed.state), textSha256: seed.textSha256 } : {}),
          };
        });
        for (const n of group) {
          const docId = ctx.idByPath.get(n.path);
          if (docId) this.sink.doc(docId, "queued");
        }
        // Only an answer to a probe says the vault has room again: a request sent
        // before the vault filled can come back "created" after another was refused.
        const probe = this.noteLimitFull?.probing === true;
        // Read before the request: a refusal below forgets the folder's id.
        const parentIds = new Map(group.map((n) => [n.path, this.folderByPath.get(parentDir(n.path)) ?? null] as const));
        const out = await withRetry(() => this.api.batchCreateNotes(vaultId, items), {
          isTerminal: isTerminalApiError,
          shouldStop: () => this.stopRun(),
        });
        if (!out.ok) {
          for (const n of group) {
            this.sink.item(this.recordFailure({
              kind: "note",
              path: n.path,
              docId: ctx.idByPath.get(n.path) ?? null,
              reason: reasonOf(out.error),
              code: errorCode(out.error),
            }, { holdTransient: true }));
          }
          return mutated;
        }
        // The server echoes the path it was given, so results join on it; the
        // CANONICAL spelling it registered is in the same row and is what the
        // alias check below compares against.
        const byPath = new Map<string, (typeof out.value)[number]>();
        for (let i = 0; i < out.value.length; i++) {
          const res = out.value[i];
          // Positional fallback for a server that echoes only the canonical
          // spelling: the contract is order-preserving, so index i is item i.
          const sent = items[i]?.relPath;
          byPath.set(res.relPath, res);
          if (sent && !byPath.has(sent)) byPath.set(sent, res);
        }
        // Ids the server MADE in this chunk — announced once, after the loop
        // has mapped them all (see `InboundHost.noteServerCreated`).
        const createdInChunk: string[] = [];
        const toMerge: string[] = [];
        const mergeLosers: string[] = [];
        const seededNow: Array<{ docId: string; sv: Uint8Array | null; seed: NoteSeedState }> = [];
        for (const n of group) {
          const rp = n.path;
          const localDocId = ctx.idByPath.get(rp) ?? null;
          const res = byPath.get(rp);
          if (!res) {
            this.sink.item(this.recordFailure({
              kind: "note",
              path: rp,
              docId: localDocId,
              reason: "the server did not answer for this note",
              code: null,
            }, { holdTransient: true }));
            continue;
          }
          if (res.status === "created" || res.status === "adopted") {
            // Same #129 guard as the single path: an echo at a DIFFERENT path
            // means the docId we supplied already names a row elsewhere, so the
            // file here is a stale second copy of a registered note.
            if (res.relPath && !samePath(res.relPath, rp)) {
              this.aliasPaths.add(rp);
              this.recordFailure({
                kind: "note",
                path: rp,
                docId: null,
                reason: `already registered at ${res.relPath}, so it was left on disk and not synced`,
                code: null,
              });
              this.sink.item("failed");
              continue;
            }
            if (!res.docId) {
              this.sink.item(this.recordFailure({
                kind: "note",
                path: rp,
                docId: localDocId,
                reason: "the server registered this note without an id",
                code: null,
              }, { holdTransient: true }));
              continue;
            }
            if (res.status === "adopted" && (await this.clashedAtCreate(rp, localDocId, res.docId))) {
              this.recordFailure({
                kind: "note",
                path: rp,
                docId: localDocId,
                reason: "a teammate's note has the same name; this one gets a new name in a moment",
                code: null,
              }, { holdTransient: true });
              this.sink.item("ok");
              continue;
            }
            // Keep `rp` (the local spelling) even when the server adopted a
            // case-variant and answered with its own — see `resolveNote`.
            this.setMapping(rp, res.docId, vaultId);
            ctx.resolvedNotePaths.add(rp);
            ctx.resolvedNotePathsCi.add(pathKey(rp));
            // `created` only — an ADOPTED row may already hold content, and
            // seeding one is the split-brain pull-before-seed exists to prevent.
            const seed = seeds.get(rp);
            const next = classifySeedResult(
              res.status,
              res,
              !!seed,
              !!localDocId && res.docId === localDocId,
            );
            if (res.status === "created") this.bornHere.add(res.docId);
            if (!seed && res.status === "created" && !this.pushed.has(res.docId)) {
              this.registeredBlank.add(res.docId);
            }
            if (next === "seeded" && seed) {
              seededNow.push({ docId: res.docId, sv: base64ToBytes(res.sv), seed });
            } else if (next === "merge") {
              toMerge.push(res.docId);
              if (localDocId && localDocId !== res.docId) {
                // Adopted onto ANOTHER id: re-key the local index row to the
                // winner BEFORE the merge, so the merge's write re-indexes under
                // ONE id (as the pull's materialize does). Refused (false) when
                // the winner already names another path; the mapping above
                // still points this path at the winner either way.
                mergeLosers.push(localDocId);
                try {
                  if (!(await ipc.rebindNoteId(rp, res.docId, this.epoch()))) {
                    console.warn(`[registry] couldn't rebind ${rp} to ${res.docId} (id taken?)`);
                  }
                } catch (e) {
                  console.warn(`[registry] rebinding ${rp} to ${res.docId} failed`, e);
                }
              }
            } else if (res.status === "created") {
              // Old server (no `seeded`), or no state sent: today's flow.
              if (seed && typeof res.seeded !== "boolean") {
                console.info(`[registry] server ignored state for ${rp}; pushing the old way`);
              }
              createdInChunk.push(res.docId);
            }
            ctx.checkpoint.touch();
            mutated = true;
            this.sink.item("ok");
            if (res.status === "created" && probe) this.noteLimitLifted();
            continue;
          }
          if (res.code === "path_folder_mismatch") this.folderByPath.delete(parentDir(rp));
          this.sink.item(this.recordFailure({
            kind: "note",
            path: rp,
            docId: localDocId,
            reason: res.error ?? res.code ?? "the server refused this note",
            code: res.code ?? null,
          }, { holdTransient: true, parentId: parentIds.get(rp) ?? null }));
        }
        this.announceCreated(createdInChunk);
        await this.settleSeeded(seededNow);
        this.announceMerge(toMerge, mergeLosers);
      }
    }
    return mutated;
  }

  /**
   * PR4: write the placeholders a pull deferred to a bootstrap download that
   * did NOT deliver them — the docs the server holds no state for (its
   * `emptyDocs`, the `ready.empty` class: they still need a file so the sidebar
   * shows them and the user can type into them), plus anything a cancelled,
   * failed or interrupted download never reached.
   *
   * Same batched, create-only `materialize_notes_batch` as the pull (chunks of
   * `BATCH_MAX_NOTES`), so a path the bootstrap DID create comes back
   * `created: false` and is left byte-for-byte alone; each path it creates owes
   * one watcher echo (`markMaterialized`). The host calls this when the
   * download ends however it ends; calling it with nothing pending is free.
   * Returns whether it created anything.
   */
  materializePendingFromBootstrap(): Promise<boolean> {
    if (this.pendingFromBootstrap.size === 0) return Promise.resolve(false);
    // In pull order, like a rules change. Run beside a pull, it resolved a
    // doc's path while that pull was deleting the doc: the pull found no file
    // to remove and unmapped it, then this create-only write landed, leaving
    // an empty orphan at the old name until the next pass (a teammate's note
    // created, renamed and deleted within ~2 s). After the pull, a deleted or
    // moved doc resolves to nothing or to its new path.
    const step = () => this.materializePendingNow();
    const run = this.pullChain.then(step, step);
    this.pullChain = run.then(
      () => false,
      () => false,
    );
    return run;
  }

  private async materializePendingNow(): Promise<boolean> {
    if (this.pendingFromBootstrap.size === 0) return false;
    const epoch = this.pendingFromBootstrapEpoch;
    const docIds = [...this.pendingFromBootstrapByDoc.keys()];
    this.pendingFromBootstrap.clear();
    this.pendingFromBootstrapByDoc.clear();
    // Recorded in another vault: its paths name nothing here.
    if (epoch !== this.epoch()) return false;
    const held = this.host?.heldDocIds?.() ?? null;
    // Re-resolve by doc id: a rename or delete may have landed meanwhile, and
    // a doc no longer mapped is not owed a file.
    const paths: string[] = [];
    for (const docId of docIds) {
      if (held?.has(docId)) continue;
      const rp = this.pathForDocId(docId);
      if (rp) paths.push(rp);
    }
    if (paths.length === 0) return false;
    this.sink.addTotal(paths.length);
    return this.materializeBatched(paths);
  }

  /**
   * Materialize server-only notes with ONE `materialize_notes_batch` per chunk.
   *
   * Identical semantics to the per-note loop it replaces: every write is
   * create-only (`write_note_if_missing`, never an overwrite — which is why the
   * 428-note incident cost nothing), each created path is remembered for exactly
   * one watcher echo, and the server's doc_id is bound onto the row BEFORE
   * anything can open the note. What changes is the cost: the per-note version
   * paid 2–3 IPC round trips each, and each `rebind_note_id` carried a whole
   * `links` scan plus an O(vault) `resolve_links` map rebuild (~88 ms on a
   * 1,560-note vault ⇒ ~7 minutes of map rebuilds alone on 5,000 notes).
   */
  private async materializeBatched(paths: string[]): Promise<boolean> {
    let mutated = false;
    const chunks = chunked(paths, BATCH_MAX_NOTES);
    for (const group of chunks) {
      if (this.stopRun()) break;
      let outcomes: ipc.MaterializeOutcome[];
      try {
        outcomes = await ipc.materializeNotesBatch(
          group.map((rp) => ({ relPath: rp, docId: this.byPath.get(rp)?.docId ?? null })),
          this.epoch(),
        );
      } catch (e) {
        if (ipc.isVaultMismatch(e)) return mutated; // the vault moved on
        for (const rp of group) {
          this.sink.item(this.recordFailure({
            kind: "materialize",
            path: rp,
            docId: this.byPath.get(rp)?.docId ?? null,
            reason: reasonOf(e),
            code: null,
          }));
        }
        continue;
      }
      const byPath = new Map(outcomes.map((o) => [o.relPath, o]));
      const created: string[] = [];
      for (const rp of group) {
        const out = byPath.get(rp);
        // A link at the path is refused per item by Rust (#216) and must be
        // said, not counted "ok". Other per-item write errors keep their
        // existing quiet behaviour here.
        if (out?.error && isSymlinkRefusal(out.error)) {
          this.sink.item(
            this.recordFailure(materializeFailure(rp, this.byPath.get(rp)?.docId ?? null, out.error)),
          );
          continue;
        }
        if (out?.created) {
          mutated = true;
          // One owed watcher echo, so the sync layer does not treat our own
          // placeholder as an external edit worth pushing.
          this.markMaterialized(rp);
          this.noteRestored(rp);
          created.push(rp);
        }
        this.sink.item("ok");
      }
      // Fill the placeholders in from THIS device's local CRDT where it has one.
      // Still per-note: it is a bridge write, not an index write. Best effort —
      // a failure leaves the 0-byte placeholder, which is today's behaviour.
      const host = this.host;
      if (host) {
        await runPool(
          created,
          async (rp) => {
            const docId = this.byPath.get(rp)?.docId ?? null;
            if (!docId) return;
            try {
              await host.materializeContent(docId, rp);
            } catch (e) {
              console.warn(`[registry] hydrating ${rp} from local CRDT failed`, e);
            }
          },
          { concurrency: REGISTRY_CONCURRENCY, shouldStop: () => this.stopRun() },
        );
      }
    }
    return mutated;
  }

  /**
   * Register a single newly-created note on demand (e.g. after ⌘N) and return
   * its mapping, or null if the vault isn't reconciled yet.
   *
   * O(1) amortized: it updates the in-memory maps and `touch()`es the
   * checkpointer. It used to read config.json, merge one key and rewrite the
   * whole file per note — O(N) bytes each, O(N²) for a vault being filled in.
   */
  /**
   * Did the server say this user cannot see what sits at `relPath`
   * (`not_readable`)? The UI must not open such a file from its local copy:
   * whatever is on disk there is content this user was refused.
   */
  isHiddenPath(relPath: string): boolean {
    const key = pathKey(relPath);
    return this.hiddenPaths.has(key) || this.revokedKept.has(key);
  }

  // ---- Sync rules (#401) --------------------------------------------------
  //
  // One vault-wide setting (owners/admins) for which paths no device syncs.
  // An item the rules hide is PARKED: it leaves `byPath`/`byDocId`/`fileByPath`
  // and the baseline, so no step of a pull, the delete drain, the content run
  // or the vault channel can act on it — never deleted, revoked, materialized
  // or pushed. Its file stays on disk exactly as it was and its local CRDT
  // stays in SQLite; when the rule goes, it returns under the SAME doc_id
  // (`rebindNoteId`) and any edit made meanwhile goes up through the ordinary
  // external-edit route. The server copy is untouched for everyone.

  /**
   * Install the rules Rust walks with. The caller then calls
   * {@link parkExcluded} BEFORE Rust starts hiding the paths (a mapped note
   * that vanishes from the tree while still mapped would read as missing), and
   * pulls only after Rust installed them (an un-parked note needs its index
   * row back for `rebindNoteId`). `docSession.applySyncRules` keeps that order.
   */
  setSyncRules(rules: SyncRuleSet): void {
    this.rules = rules;
    // What every "does this format sync?" question reads (formats.ts).
    setEnabledOptIns(
      (Object.keys(rules.types) as OptInGroup[]).filter((g) => rules.types[g]),
    );
    // And what every "may this folder name sync?" question reads.
    setFolderSwitches(rules.folders);
  }

  syncRules(): SyncRuleSet {
    return this.rules;
  }

  /**
   * Swap the rules in pull order: no pull runs between "TS parks what the new
   * rules hide" and "Rust hides it" (`install`). A failed install puts the old
   * rules back, so the two layers never disagree about what is visible.
   */
  changeRules(rules: SyncRuleSet, install: () => Promise<void>): Promise<void> {
    const previous = this.rules;
    const step = async () => {
      this.setSyncRules(rules);
      this.parkExcluded();
      try {
        await install();
      } catch (e) {
        this.setSyncRules(previous);
        throw e;
      }
    };
    const run = this.pullChain.then(step, step);
    this.pullChain = run.then(
      () => false,
      () => false,
    );
    return run;
  }

  /** Does the vault's rules hide this path (as a file or a folder)? */
  isExcludedPath(relPath: string): boolean {
    if (!relPath) return false;
    if (this.typeHidden(relPath)) return true;
    // A dot or build folder the vault switched off again: what synced under
    // it is parked, never read as deleted.
    if (hasHiddenSegment(relPath, this.rules.folders)) return true;
    if (this.rules.isEmpty) return false;
    return this.rules.excludes(relPath, false) || this.rules.excludes(relPath, true);
  }

  /**
   * A file of an optional type whose group this vault has not switched on
   * (formats.ts `optIn`). Treated exactly like a hidden path, so turning a
   * group OFF parks what synced under it instead of reading as deletes.
   * Never the root `attachments/` store: an embedded drop of any openable
   * type syncs there as before.
   */
  private typeHidden(relPath: string): boolean {
    if (relPath.toLowerCase().startsWith("attachments/")) return false;
    const group = formatFor(relPath)?.optIn;
    return !!group && !this.rules.types[group];
  }

  /** Is anything at all hidden beyond the fixed floor? The fast paths below
   *  skip their walk only when not. An optional group left off counts: a file
   *  of that type may still be mapped from when it was on. */
  private rulesHideNothing(): boolean {
    return (
      this.rules.isEmpty &&
      this.rules.types.code &&
      this.rules.types.extra &&
      this.rules.folders.hidden &&
      this.rules.folders.build
    );
  }

  /** Is this note or `files` id set aside by the rules? Every receiver that
   *  is handed ids by the server (`ready.empty/behind/revoked`, tombstones)
   *  asks this before acting. */
  isParked(id: string): boolean {
    return this.parkedDocs.has(id) || this.parkedFiles.has(id) || this.frozenFiles.has(id);
  }

  /** How much the rules set aside on this computer. */
  parkedCount(): { notes: number; files: number } {
    return { notes: this.parkedDocs.size, files: this.parkedFiles.size + this.frozenFiles.size };
  }

  /** Folders kept on this disk after access to them ended, because they still
   *  hold files that never synced (`revokedFolders`): the sidebar tags them Local. */
  keptFolderPaths(): string[] {
    return [...this.revokedFolders.keys()];
  }

  /** Visible binaries kept here unsynced because a teammate moved them into a
   *  hidden folder: the sidebar tags them Local. */
  frozenFilePaths(): string[] {
    return [...this.frozenFiles.values()];
  }

  isFrozenPath(relPath: string): boolean {
    if (this.frozenFiles.size === 0) return false;
    const key = pathKey(relPath);
    for (const p of this.frozenFiles.values()) if (pathKey(p) === key) return true;
    return false;
  }

  private adoptParked(rec: VaultSyncConfig["parked"]): void {
    const take = (src: Record<string, string> | undefined, into: Map<string, string>) => {
      for (const [id, rp] of Object.entries(src ?? {})) {
        if (typeof rp === "string" && rp && typeof id === "string" && id) into.set(id, rp);
      }
    };
    take(rec?.docs, this.parkedDocs);
    take(rec?.files, this.parkedFiles);
    take(rec?.frozenFiles, this.frozenFiles);
    // A config can name the same note in `docs` too (written before the park
    // reached disk): parked wins, the mapping goes.
    for (const [docId, rp] of this.parkedDocs) {
      if (this.byDocId.get(docId) === rp) {
        this.byPath.delete(rp);
        this.byDocId.delete(docId);
      }
    }
  }

  private parkDoc(docId: string, relPath: string): void {
    if (this.byPath.get(relPath)?.docId === docId) this.byPath.delete(relPath);
    const at = this.byDocId.get(docId);
    if (at !== undefined) {
      if (this.byPath.get(at)?.docId === docId) this.byPath.delete(at);
      this.byDocId.delete(docId);
    }
    this.byPathCi = null;
    // Out of the baseline too: a baseline doc absent from the (filtered)
    // listing with no tombstone is exactly what inbound reads as a revocation.
    this.baselineDocs.delete(docId);
    this.parkedDocs.set(docId, relPath);
    void this.host?.releaseDoc(docId);
    this.host?.noteParked?.(docId, relPath);
  }

  /**
   * Set aside every mapped note and binary the current rules hide. Synchronous
   * and offline: no server call, no disk write. Returns how many moved.
   */
  parkExcluded(): number {
    if (this.rulesHideNothing()) return 0;
    let n = 0;
    for (const [rp, m] of [...this.byPath]) {
      if (!this.isExcludedPath(rp)) continue;
      this.parkDoc(m.docId, rp);
      n++;
    }
    for (const [rp, id] of [...this.fileByPath]) {
      if (!this.isExcludedPath(rp)) continue;
      this.fileByPath.delete(rp);
      this.parkedFiles.set(id, rp);
      n++;
    }
    for (const rp of [...this.folderByPath.keys()]) {
      if (this.isExcludedPath(rp)) this.folderByPath.delete(rp);
    }
    if (n > 0) {
      this.persist();
      this.notifyMapChanged();
    }
    return n;
  }

  /** A mapped note was moved on THIS disk into a hidden folder (the delete
   *  drain paired it by content): park it at its new path, no server call. */
  parkMovedOut(docId: string, from: string, to: string): void {
    if (this.byDocId.get(docId) !== from && this.byPath.get(from)?.docId !== docId) return;
    this.parkDoc(docId, to);
    this.persist();
    this.notifyMapChanged();
  }

  /** The binary twin of {@link parkMovedOut}. False when `from` maps no file. */
  parkMovedFile(from: string, to: string): boolean {
    const id = this.fileByPath.get(from);
    if (!id) return false;
    this.fileByPath.delete(from);
    this.fileMovedListener?.(from, to, id);
    this.parkedFiles.set(id, to);
    this.persist();
    this.notifyMapChanged();
    return true;
  }

  /** Notes whose listing entry this pass keeps despite a hidden server path:
   *  a teammate's move into a hidden folder this device could not follow, so
   *  inbound skips the move (as for a path Windows cannot hold) and the note
   *  stays where it is. Reset per partition. */
  private rulesKeep = new Set<string>();
  /** Listing paths this pass rewrote after telling the server about a move
   *  made while the note was hidden. Reset per partition. */
  private rulesPathOverride = new Map<string, string>();

  /** The note listing as this device may act on it. */
  private filterServerNotes(notes: RegisteredNote[]): RegisteredNote[] {
    if (this.rulesHideNothing() && this.parkedDocs.size === 0 && this.rulesPathOverride.size === 0) {
      return notes;
    }
    const out: RegisteredNote[] = [];
    for (const n of notes) {
      const id = noteDocId(n);
      const override = this.rulesPathOverride.get(id);
      if (override) {
        out.push({ ...n, relPath: override, rel_path: override } as RegisteredNote);
        continue;
      }
      if (this.parkedDocs.has(id)) continue;
      const rp = noteRelPath(n);
      if (rp && this.isExcludedPath(rp) && !this.rulesKeep.has(id)) continue;
      out.push(n);
    }
    return out;
  }

  /**
   * The blob listing as this device may act on it (the file-sync pass and the
   * binary delete queue both read through this). A binary a teammate moved
   * into a hidden folder is FROZEN: this device keeps its copy at the visible
   * path, stops syncing it and tags it Local; it thaws when the rules stop
   * hiding the server path, and the ordinary three-way pass follows the move.
   */
  filterBlobListing<T extends ServerBlobLike>(blobs: T[]): T[] {
    if (this.rulesHideNothing() && this.parkedFiles.size === 0 && this.frozenFiles.size === 0) {
      return blobs;
    }
    const out: T[] = [];
    let changed = false;
    for (const b of blobs) {
      const id = b.docId ?? null;
      const hidden = !!b.relPath && this.isExcludedPath(b.relPath);
      if (id && this.frozenFiles.has(id)) {
        if (hidden) continue;
        const kept = this.frozenFiles.get(id)!;
        this.frozenFiles.delete(id);
        if (!this.fileByPath.has(kept)) this.fileByPath.set(kept, id);
        changed = true;
        out.push(b);
        continue;
      }
      if (id && this.parkedFiles.has(id)) continue;
      if (!hidden) {
        out.push(b);
        continue;
      }
      if (id) {
        for (const [rp, fid] of this.fileByPath) {
          if (fid !== id || this.isExcludedPath(rp)) continue;
          this.fileByPath.delete(rp);
          this.frozenFiles.set(id, rp);
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      this.persist();
      this.notifyMapChanged();
    }
    return out;
  }

  /**
   * The rules step at the top of every pull: park what the rules now hide,
   * return what they stopped hiding, follow a teammate's move INTO a hidden
   * folder (then park it), and hand back the listings with every hidden or
   * parked entry taken out — so nothing below this point ever sees them.
   */
  private async partitionByRules(
    vaultId: string,
    tree: FullTree,
    serverFolders: FolderRegistry["folders"],
    serverNotes: RegisteredNote[],
  ): Promise<{ serverFolders: FolderRegistry["folders"]; serverNotes: RegisteredNote[]; changedDisk: boolean }> {
    this.rulesKeep = new Set();
    this.rulesPathOverride = new Map();
    if (
      this.rulesHideNothing() &&
      this.parkedDocs.size === 0 &&
      this.parkedFiles.size === 0
    ) {
      return { serverFolders, serverNotes, changedDisk: false };
    }
    this.parkExcluded();
    let changedDisk = false;
    let dirty = false;
    const onDisk = new Set(flattenTree(tree).notes.map((n) => pathKey(n.path)));
    const serverPathOf = new Map<string, string | undefined>(
      serverNotes.map((n) => [noteDocId(n), noteRelPath(n)] as const),
    );
    const epoch = this.epoch();

    // 1. Return what the rules no longer hide, under the same doc_id.
    for (const [docId, rp] of [...this.parkedDocs]) {
      if (this.isExcludedPath(rp)) continue;
      this.parkedDocs.delete(docId);
      dirty = true;
      // Gone from disk while hidden: the server row materializes as usual.
      if (!onDisk.has(pathKey(rp)) || this.byPath.has(rp)) continue;
      try {
        await ipc.rebindNoteId(rp, docId, epoch);
      } catch (e) {
        console.warn(`[registry] could not restore the id of ${rp}`, e);
      }
      if (this.stale()) return { serverFolders, serverNotes: [], changedDisk };
      const sp = serverPathOf.get(docId);
      if (sp && !samePath(sp, rp) && !onDisk.has(pathKey(sp))) {
        // Moved on THIS disk while hidden (e.g. into the hidden folder in
        // Finder, then the rule went): tell the server, like a Finder rename.
        this.setMapping(sp, docId, vaultId);
        this.baselineDocs.set(docId, sp);
        const moved = await this.moveOnServer(sp, rp, { reportRefusal: true });
        if (this.stale()) return { serverFolders, serverNotes: [], changedDisk };
        if (moved.ok) {
          this.baselineDocs.set(docId, rp);
          this.rulesPathOverride.set(docId, rp);
        }
      } else {
        this.setMapping(rp, docId, vaultId);
        this.baselineDocs.set(docId, rp);
      }
      // Whatever was typed into it while hidden goes up now.
      this.host?.parkedReturned?.(docId, this.byDocId.get(docId) ?? rp);
    }
    for (const [id, rp] of [...this.parkedFiles]) {
      if (this.isExcludedPath(rp)) continue;
      this.parkedFiles.delete(id);
      if (!this.fileByPath.has(rp)) this.fileByPath.set(rp, id);
      dirty = true;
    }

    // 2. A teammate moved a note this device maps into a hidden folder:
    //    follow it there (id kept, marked our own move), then park it. Left
    //    alone, the old file would read as a new note on the next pass.
    for (const n of serverNotes) {
      const rp = noteRelPath(n);
      const id = noteDocId(n);
      if (!rp || !this.isExcludedPath(rp)) continue;
      const from = this.byDocId.get(id);
      if (!from || this.isExcludedPath(from) || !onDisk.has(pathKey(from))) continue;
      // Never into a dot or build folder, or under a name that is no note:
      // other programs read their settings there, and nobody here would see
      // the file arrive. It stays where it is, like a move that can't be made.
      if (hasHiddenSegment(rp, NO_FOLDERS) || !isNoteFile(rp) || rp.includes("\\")) {
        this.rulesKeep.add(id);
        continue;
      }
      await this.host?.releaseDoc(id);
      if (this.stale()) return { serverFolders, serverNotes: [], changedDisk };
      this.noteOwnMove(from, rp);
      try {
        await ipc.renamePath(from, rp, epoch, { allowExcludedTarget: true });
      } catch (e) {
        // Could not follow (the target exists, say): keep it where it is,
        // still mapped. Inbound skips the move like a path Windows can't hold.
        console.warn(`[registry] could not follow ${from} into a folder that doesn't sync`, e);
        this.rulesKeep.add(id);
        continue;
      }
      if (this.stale()) return { serverFolders, serverNotes: [], changedDisk };
      changedDisk = true;
      this.parkDoc(id, rp);
      dirty = true;
    }
    if (dirty) {
      this.persist();
      this.notifyMapChanged();
    }
    // Access ended for team files the rules hide: they leave this disk like
    // any other revoked file (membership loss already removed them).
    if (await this.revokeParked(vaultId, serverNotes)) changedDisk = true;
    if (this.stale()) return { serverFolders, serverNotes: [], changedDisk };
    return {
      serverFolders: serverFolders.filter((f) => !this.isExcludedPath(f.path)),
      serverNotes: this.filterServerNotes(serverNotes),
      changedDisk,
    };
  }

  /**
   * Rule-hidden copies of TEAM notes and files whose access ended. Parking
   * keeps them out of every step that could delete, so without this a person
   * set to No access kept the team's `.github/` workflows, `node_modules`
   * leftovers and the like on disk. Three locks, each one enough to keep a
   * file: a fresh access change on a live session (`revocationAuthority`), the
   * listing no longer naming a parked note, and the server's own resolver
   * (`access-check`, different SQL) answering `none` for it. Any failed check
   * keeps everything; a failed removal keeps that file and its parking.
   */
  /**
   * The server's own resolver (`access-check`) on ids this device knows: the
   * subset this user can no longer read. Used by the file pass before it
   * uploads a known file the server stopped listing. A throw means "no answer".
   */
  async noAccessIds(ids: readonly string[]): Promise<Set<string>> {
    const vaultId = this.serverVaultId;
    if (!vaultId) throw new Error("no vault");
    const none = new Set<string>();
    for (let i = 0; i < ids.length; i += ACCESS_CHECK_MAX) {
      for (const id of await this.api.accessCheck(vaultId, ids.slice(i, i + ACCESS_CHECK_MAX))) none.add(id);
    }
    return none;
  }

  private async revokeParked(vaultId: string, listed: RegisteredNote[]): Promise<boolean> {
    if (this.parkedDocs.size + this.parkedFiles.size + this.frozenFiles.size === 0) return false;
    if (this.host?.revocationAuthority?.() !== true) return false;
    const listedIds = new Set(listed.map((n) => noteDocId(n)));
    const ids = [
      ...[...this.parkedDocs.keys()].filter((id) => !listedIds.has(id)),
      ...this.parkedFiles.keys(),
      // Kept at its old place while its new one is hidden: a team file all the same.
      ...this.frozenFiles.keys(),
    ];
    if (ids.length === 0) return false;
    const none = new Set<string>();
    try {
      for (let i = 0; i < ids.length; i += ACCESS_CHECK_MAX) {
        for (const id of await this.api.accessCheck(vaultId, ids.slice(i, i + ACCESS_CHECK_MAX))) none.add(id);
        if (this.stopRun()) return false;
      }
    } catch (e) {
      console.warn("[sync] could not confirm access for rule-hidden files; kept them", reasonOf(e));
      return false;
    }
    // A rule-hidden file never uploads, so any of these may hold edits made
    // here: the same second look a revoked note with unsent work gets, after
    // `REVOKE_UNSENT_SETTLE_MS`, so a quick No access flip back keeps them
    // all. Unanswered or readable again ⇒ kept. A binary whose bytes this
    // device never confirmed upstream is kept too (`removeRevokedBinary`).
    const first = ids.filter((id) => none.has(id) && (this.parkedDocs.has(id) || this.filesConfirmed.has(id)));
    if (first.length === 0) return false;
    const { kept } = await this.recheckUnsentRevocations(
      vaultId,
      first.map((docId) => ({ docId }) as InboundTrash),
    );
    if (this.stopRun()) return false;
    const pathOf = (id: string) => this.parkedDocs.get(id) ?? this.parkedFiles.get(id) ?? this.frozenFiles.get(id);
    const gone = first
      .filter((id) => !kept.has(id) && pathOf(id) !== undefined)
      .map((id) => ({ id, doc: this.parkedDocs.has(id), path: pathOf(id)! }));
    if (gone.length === 0) return false;
    let removedCount = 0;
    const removed: typeof gone = [];
    for (let i = 0; i < gone.length; i += 64) {
      const chunk = gone.slice(i, i + 64);
      // BEFORE the removal: the watcher's echo is ours, never a user delete.
      this.markOwnRemovals(chunk.map((g) => g.path));
      for (const g of chunk) if (!g.doc) this.host?.suppressBinaryDelete?.(g.path);
      let outcomes: Array<{ path: string; error: string | null }>;
      try {
        outcomes = await ipc.deleteFilesBatch(
          chunk.map((g) => ({ path: g.path, docId: g.doc ? g.id : null })),
          this.epoch(),
          { allowExcluded: true },
        );
      } catch (e) {
        for (const g of chunk) this.forgetOwnRemoval(g.path);
        if (ipc.isVaultMismatch(e) || this.stale()) break;
        console.warn("[sync] could not remove rule-hidden files after access ended; kept them", reasonOf(e));
        continue;
      }
      if (this.stale()) break;
      const byPath = new Map(outcomes.map((o) => [o.path, o]));
      for (const g of chunk) {
        const out = byPath.get(g.path);
        if (!out || out.error) {
          this.forgetOwnRemoval(g.path);
          console.warn(`[sync] ${g.path} stays: ${out?.error ?? "no result"}`);
          continue;
        }
        removedCount++;
        removed.push(g);
        this.authoredDocs.delete(g.id);
        if (g.doc) {
          this.parkedDocs.delete(g.id);
          this.baselineDocs.delete(g.id);
          this.host?.noteRemoved(g.id, g.path, null, "revoked", true);
        } else {
          this.parkedFiles.delete(g.id);
          this.frozenFiles.delete(g.id);
          this.host?.fileRemoved?.(g.id, g.path, null);
        }
      }
    }
    if (removedCount === 0) return false;
    // The folders those files emptied go too, deepest first and only when
    // empty: the rule hides them from the folder pass, which is how a whole
    // hidden tree of empty folders used to stay behind. A folder that still
    // holds anything (this person's own files) stays.
    const dirs = new Set<string>();
    for (const g of removed) {
      const parts = g.path.split("/");
      for (let i = parts.length - 1; i > 0; i--) dirs.add(parts.slice(0, i).join("/"));
    }
    const ordered = [...dirs].sort((a, b) => b.split("/").length - a.split("/").length);
    let foldersRemoved = 0;
    for (const dir of ordered) {
      if (this.stale()) break;
      try {
        if (await ipc.deleteFolderIfEmpty(dir, this.epoch(), { allowExcluded: true })) foldersRemoved++;
      } catch (e) {
        if (ipc.isVaultMismatch(e)) break;
      }
    }
    console.info(
      `[sync] access ended: removed ${removedCount} rule-hidden file(s) the team holds and ${foldersRemoved} emptied folder(s)`,
    );
    this.persist();
    this.notifyMapChanged();
    return true;
  }

  registerNote(
    relPath: string,
    title: string | null,
    docId?: string,
  ): Promise<DocMapping | null> {
    return this.trackRegistration(this.registerNoteNow(relPath, title, docId));
  }

  private async registerNoteNow(
    relPath: string,
    title: string | null,
    docId?: string,
  ): Promise<DocMapping | null> {
    if (this.stale()) return null;
    const vaultId = this.serverVaultId;
    if (!vaultId) return null;
    // Case-insensitive, because on macOS/Windows a case-variant of a path we
    // already track is the SAME FILE — registering it would map one file to two
    // doc_ids and start the ping-pong (see `canonicalNotePath`).
    const mappedAs = this.canonicalNotePath(relPath);
    if (mappedAs) return this.byPath.get(mappedAs) ?? null;
    // Deleted on the server (see `deletedPaths`): opening the local copy must
    // not ask again — the answer is known, and it stays a local-only note.
    if ((docId && this.deletedDocIds.has(docId)) || this.deletedPaths.has(pathKey(relPath))) {
      return null;
    }
    // The vault is full: a note made now waits with the others, unasked; the
    // pass sends it once there is room. Only the pass's own check asks, so a
    // check still out (or one whose answer never came) lets nothing else through.
    if (this.noteLimitFull) {
      this.holdForNoteLimit({ kind: "note", path: relPath, docId: docId ?? null, reason: NOTE_LIMIT_HELD_REASON, code: "note_limit_reached" });
      return null;
    }
    // The server refuses a note whose folder it does not have.
    const dir = parentDir(relPath);
    if (dir && !this.canonicalFolderPath(dir)) {
      // Hidden by the rules, refused a moment ago, or a note the server took
      // away: nothing to ask, now or by a pass.
      if (this.isExcludedPath(dir) || this.isHeldRefusal(dir) || this.inboundSuppressed.has(relPath)) return null;
      // The folder's own failure is the row to show; the note goes with it.
      if (!(await this.makeFolderChain(dir)) || this.serverVaultId !== vaultId) return null;
      // A pass running beside this may have sent the note meanwhile.
      const sent = this.canonicalNotePath(relPath);
      if (sent) return this.byPath.get(sent) ?? null;
    }
    try {
      const folderId = this.folderByPath.get(this.canonicalFolderPath(dir) ?? dir) ?? null;
      // One-step create (`notes-with-state`): the same state the batch path
      // sends, built by the same host hook. Null ⇒ register without state.
      const seed = await this.eagerSeed(docId, relPath);
      const created = await this.api.createNote({
        vaultId,
        relPath,
        title,
        folderId,
        // Reuse the local index doc_id so the server doesn't fork a second
        // identity for this note (see reconcile's idByPath note).
        docId,
        ...(seed ? { state: bytesToBase64(seed.state), textSha256: seed.textSha256 } : {}),
      });
      if (this.stale() || this.serverVaultId !== vaultId) return null;
      if (!created.created && (await this.clashedAtCreate(relPath, docId ?? null, noteDocId(created)))) return null;
      const mapping = { vaultId, docId: noteDocId(created) };
      // Key by the path the SERVER says this doc lives at. It adopts by path
      // case-insensitively, so when its spelling differs from ours this is how
      // the two converge — keying by our own `relPath` instead would leave the
      // server's spelling unmapped and re-register it on every pass.
      this.setMapping(noteRelPath(created) ?? relPath, mapping.docId, vaultId);
      // The server stamps `created_by` = this user; know it now rather than
      // on the next pull, so the sidebar can offer Delete on a note just made.
      this.claimAuthorship(mapping.docId);
      this.checkpoint?.touch();
      // Settle the content exactly like a batch item: applied/covered ⇒
      // settled + acked, conflict/adopted-elsewhere ⇒ the merge queue, no
      // `seeded` (old server) or no state sent ⇒ today's flow, untouched.
      if (seed && mapping.docId) {
        const next = classifySeedResult(
          created.created ? "created" : "adopted",
          created,
          true,
          !!docId && mapping.docId === docId,
        );
        if (next === "seeded") {
          await this.settleSeeded([{ docId: mapping.docId, sv: base64ToBytes(created.sv), seed }]);
        } else if (next === "merge") {
          this.announceMerge([mapping.docId]);
        }
      }
      return mapping;
    } catch (e) {
      // The folder moved or went on the server since the last listing. Only a
      // pass can tell which: it re-reads the folders and then sends the note.
      // Recorded here, the refusal kept the note back long after that.
      if (errorCode(e) === "path_folder_mismatch" && this.host?.pullSoon) {
        if (!this.stale()) this.host.pullSoon();
        return null;
      }
      this.recordFailure({
        kind: "note",
        path: relPath,
        docId: docId ?? null,
        reason: reasonOf(e),
        code: errorCode(e),
      });
      return null;
    }
  }

  /**
   * Is making `dir` on the server a decision only a pass can take? While a
   * removed file or folder is still being judged it may be where that went, and
   * made now it would be a second folder without the first one's sharing. A
   * folder deleted, moved away or no longer shared must not come back either.
   */
  private folderIsForThePass(dir: string): boolean {
    // No pass yet this session: a folder renamed while the app was closed has
    // not been paired with its old name.
    if (!this.seenOnDisk) return true;
    if (this.leftFolders.size > 0 || this.swapCheckOwed() || this.isOwnDelete(dir)) return true;
    for (let p = dir; p; p = parentDir(p)) {
      if (this.hiddenPaths.has(pathKey(p)) || this.revokedFolders.has(p)) return true;
    }
    if (this.unmaterializable.skipShadow(dir, strippedServerIndex(this.folderByPath.keys()))) return true;
    return this.host?.renamesUndecided?.() === true;
  }

  /** Make `dir` and its missing parents now, or leave it to a pass asked for
   *  here. False: `dir` is not on the server yet. */
  private async makeFolderChain(dir: string): Promise<boolean> {
    if (!this.folderIsForThePass(dir)) {
      await this.ensureFolderChain(dir);
      if (this.stale()) return false;
      if (this.canonicalFolderPath(dir)) return true;
      if (this.isHeldRefusal(dir)) return false; // refused, not failed
    }
    this.host?.pullSoon?.();
    return false;
  }

  /**
   * The one-step state for the eager single `registerNote`, built the way
   * {@link buildSeeds} builds it for the batch path. Null (send no state) on an
   * old server, without a local doc_id, when the host cannot build one, past
   * the per-note ceiling, or for an EMPTY note (created empty in-app): that
   * registers exactly as it always has.
   */
  private async eagerSeed(
    docId: string | undefined,
    relPath: string,
  ): Promise<NoteSeedState | null> {
    const build = this.host?.buildNoteState;
    if (!docId || !build) return null;
    if (!(await this.oneStepCreates())) return null;
    try {
      const seed = await build.call(this.host, docId, relPath);
      if (!seed || seed.state.byteLength === 0 || seed.state.byteLength > SEED_SINGLE_MAX_BYTES) {
        return null;
      }
      // A fresh seed of an empty file carries no text: nothing to send.
      if (seed.fresh && seed.textSha256 === EMPTY_SHA256) return null;
      return seed;
    } catch (e) {
      console.warn(`[registry] couldn't build state for ${relPath}; registering without it`, e);
      return null;
    }
  }

  /**
   * Register a newly-created folder on the server so teammates see it live and
   * it can be shared. Idempotent (the server adopts an existing path). No-op if
   * the vault isn't reconciled yet.
   */
  registerFolder(relPath: string, name: string): Promise<string | null> {
    return this.trackRegistration(this.registerFolderAndParents(relPath, name));
  }

  /** A folder made inside one the server does not have yet is refused like a
   *  note is: its parents go first. */
  private async registerFolderAndParents(relPath: string, name: string): Promise<string | null> {
    const parent = parentDir(relPath);
    if (parent && !this.stale() && this.serverVaultId && !this.canonicalFolderPath(parent)) {
      if (this.isExcludedPath(parent) || this.isHeldRefusal(parent)) return null;
      if (!(await this.makeFolderChain(parent))) return null;
    }
    return this.registerFolderNow(relPath, name);
  }

  /**
   * Registers the folders above `relPath` the server does not know yet, so a
   * FILE can be registered or moved into a folder made a moment ago — the rule
   * a note move already follows (#410). Without it the server answered
   * `path_folder_mismatch` until the watcher's pull registered the folder,
   * which a braked pull put off for up to a minute.
   */
  ensureParentFolders(relPath: string): Promise<void> {
    return this.ensureFolderChain(parentDir(relPath));
  }

  /** Registers every folder of `dir` the server does not know yet, top-down. */
  private async ensureFolderChain(dir: string): Promise<void> {
    if (!dir) return;
    const parts = dir.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const path = parts.slice(0, i).join("/");
      if (this.canonicalFolderPath(path)) continue;
      if (!(await this.registerFolderNow(path, parts[i - 1]))) return;
    }
  }

  private async registerFolderNow(relPath: string, name: string): Promise<string | null> {
    if (this.stale()) return null;
    const vaultId = this.serverVaultId;
    if (!vaultId) return null;
    // Case-insensitive for the same reason as `registerNote`: one directory on
    // disk must not become two folder rows whose subtrees then fork.
    const mappedAs = this.canonicalFolderPath(relPath);
    if (mappedAs) return this.folderByPath.get(mappedAs) ?? null;
    try {
      const parent = parentDir(relPath);
      const parentId = this.folderByPath.get(this.canonicalFolderPath(parent) ?? parent) ?? null;
      const created = await this.api.createFolder({
        vaultId,
        name,
        path: relPath,
        parentId,
      });
      if (this.stale() || this.serverVaultId !== vaultId) return null;
      // The server's canonical spelling, as in `registerNote`.
      this.folderByPath.set(created.path ?? relPath, created.id);
      this.persist();
      markAccessTreeStale();
      return created.id;
    } catch (e) {
      this.recordFailure({
        kind: "folder",
        path: relPath,
        docId: null,
        reason: reasonOf(e),
        code: errorCode(e),
      });
      return null;
    }
  }

  /**
   * Propagate a local rename/move to the server. Handles both a folder (with its
   * whole subtree of paths) and a single note. doc_ids never change — only the
   * path columns move — so open docs and backlinks survive (spec invariant).
   */
  /** A present folder changed on disk: look for a swap on the next pass. */
  hintFolderSwapCheck(): void {
    this.swapHints = true;
    this.swapHintAt = Date.now();
  }

  /** A swap check is due and no pass has run it yet (bounded: 15 s). Local
   *  pushes and the disk-delete drain wait for it, or each note of a swapped
   *  pair would go up as an edit or a move of its own first. */
  swapCheckOwed(): boolean {
    // While a check runs too: it spends the hint before its server call, and a
    // teammate's update landing in that call must still wait for the remap, or
    // it is written at the old path, over the other folder's same-named note.
    return this.swapChecking || (this.swapHints && Date.now() - this.swapHintAt < 15_000);
  }

  /** A swap check is between reading the hint and finishing its remap. */
  private swapChecking = false;

  /**
   * Two mapped folders that traded names on this disk become ONE server swap
   * (`POST /api/folders/swap`), so each folder id, and the sharing on it,
   * stays with its own notes. Refused, the two folders are put back where the
   * team has them. True when the maps changed.
   */
  private async pairFolderSwaps(
    folders: ReadonlyArray<{ path: string }>,
    serverFolders: RegisteredFolder[],
    serverNotes: RegisteredNote[],
    titles: () => Promise<ipc.NoteTitle[]>,
  ): Promise<boolean> {
    const owed = this.swapHints || !this.swapCheckedOnce;
    // Spent only once the check has really looked, or can never look. A pass
    // that bailed out before that (a stale pass, the index or the health call
    // failing for a moment) used to spend it anyway, and the swapped notes then
    // went up one by one: each folder's sharing stayed with its NAME, so a
    // member read the other folder's notes. A kept hint asks for another pass a
    // second later, at most SWAP_CHECK_MAX_RETRIES times.
    const spend = () => {
      this.swapHints = false;
      this.swapCheckedOnce = true;
      this.swapCheckRetries = 0;
      return false;
    };
    const keep = (why: string) => {
      if (++this.swapCheckRetries > SWAP_CHECK_MAX_RETRIES) {
        console.warn(`[registry] folder swap check given up: ${why}`);
        return spend();
      }
      console.info(`[registry] folder swap check deferred: ${why}`);
      this.host?.pullAfter?.(1_000);
      return false;
    };
    if (!owed || this.folderByPath.size < 2) return spend();
    const diskCi = new Set(folders.map((f) => pathKey(f.path)));
    const serverPathById = new Map(serverFolders.map((f) => [f.id, f.path] as const));
    const present = [...this.folderByPath]
      .filter(([p, id]) => diskCi.has(pathKey(p)) && samePath(serverPathById.get(id) ?? "", p))
      .map(([path, id]) => ({ id, path }));
    if (present.length < 2) return this.swapHints ? keep("a folder is not where the server has it") : spend();
    const features = await this.host?.serverFeatures?.();
    if (this.stale()) return keep("the pass ended");
    // An empty answer is "unknown" (the health call failed): look again.
    if (!features || features.size === 0) return keep("server features unknown");
    if (!features.has(FOLDER_SWAP)) return spend();
    let rows: ipc.NoteTitle[];
    try {
      rows = await titles();
    } catch {
      return keep("the index could not be read");
    }
    if (this.stale()) return keep("the pass ended");
    const at = new Map(rows.map((r) => [r.id, r.path] as const));
    const notes = [...this.byPath].map(([relPath, m]) => ({ relPath, docId: m.docId }));
    let evidence: { bases: Array<[string, string]>; files: Array<[string, string]> } | null = null;
    try {
      evidence = await ipc.contentEvidence(notes.map((n) => n.docId), this.epoch());
    } catch (e) {
      if (ipc.isVaultMismatch(e)) return keep("the vault changed");
    }
    // Files count like notes, or two folders holding only videos were never seen
    // to trade: each folder's sharing stayed with its name. One the two sides
    // never agreed on says nothing, nor does a big one nobody has read yet.
    const files = [...this.fileByPath]
      .filter(([, id]) => this.fileBases.has(id))
      .map(([relPath, id]) => ({ relPath, docId: id }));
    let local: Map<string, string | null> | null = null;
    if (files.length > 0) {
      try {
        local = new Map((await ipc.listBinaries(this.epoch())).map((f) => [pathKey(f.relPath), f.sha256] as const));
      } catch (e) {
        if (ipc.isVaultMismatch(e)) return keep("the vault changed");
      }
    }
    if (this.stale()) return keep("the pass ended");
    spend();
    const bases = new Map(evidence?.bases ?? []);
    const shas = new Map((evidence?.files ?? []).map(([p, s]) => [pathKey(p), s] as const));
    if (local) {
      for (const [k, sha] of local) if (sha) shas.set(k, sha);
      for (const { relPath, docId } of files) {
        bases.set(docId, this.fileBases.get(docId)!);
        // Gone from its place: that is what "moved out of here" looks like.
        if (!local.has(pathKey(relPath))) shas.set(pathKey(relPath), "");
      }
    }
    const rings = findFolderRings({
      folders: present,
      notes: local ? [...notes, ...files] : notes,
      indexPathOf: (id) => at.get(id),
      baseOf: (id) => bases.get(id),
      fileShas: shas,
    }).filter((r) => r.length === 2 || features.has(FOLDER_CYCLE));
    console.info(`[registry] folder swap check: ${present.length} folders, ${rings.length} ring(s)`);
    let changed = false;
    for (const ring of rings) {
      if (this.stopRun() || this.stale()) break;
      // ring[i]'s notes now sit where ring[i + 1] was.
      const n = ring.length;
      const within = (p: string, root: string) => pathKey(p) === pathKey(root) || pathKey(p).startsWith(pathKey(root) + "/");
      const move = (p: string) => {
        const i = ring.findIndex((f) => within(p, f.path));
        return i < 0 ? p : ring[(i + 1) % n]!.path + p.slice(ring[i]!.path.length);
      };
      const label = ring.map((f) => f.path).join(n === 2 ? " ⇄ " : " → ");
      const moving = [...this.byPath]
        .filter(([rp]) => ring.some((f) => within(rp, f.path)))
        .map(([rp, m]) => ({ rp, docId: m.docId }));
      try {
        if (n === 2) await this.api.swapFolders(ring[0]!.id, ring[1]!.id);
        else await this.api.cycleFolders(ring.map((f) => f.id));
      } catch (e) {
        if (ipc.isVaultMismatch(e) || this.stale()) return changed;
        if (!isMoveRefusal(e)) {
          console.warn(`[registry] ${label}: couldn't move the folders on the server`, e);
          continue;
        }
        // Refused (view only, not the creator): the team keeps its folders, so
        // this disk puts them back. Index rows first: a note named alike in
        // them kept its row at its old path, and the renames below carry rows
        // with their folders, so each would end up naming another file.
        try {
          await ipc.swapNoteIds(moving.map((m) => ({ docId: m.docId, path: move(m.rp) })), this.epoch());
        } catch (e2) {
          if (ipc.isVaultMismatch(e2)) return changed;
        }
        try {
          // ring[i]'s content is at ring[i + 1]'s path: everything out of the
          // way first, then each back home.
          const temps = ring.map((f) => swapTempPath(f.path, f.id));
          for (let i = 0; i < n; i++) await ipc.renamePath(ring[(i + 1) % n]!.path, temps[i]!, this.epoch());
          for (let i = 0; i < n; i++) await ipc.renamePath(temps[i]!, ring[i]!.path, this.epoch());
          changed = true;
          this.swapPutBack = true;
        } catch (e2) {
          if (!ipc.isVaultMismatch(e2)) console.warn(`[registry] couldn't put ${label} back`, e2);
          this.swapPutBack = true;
        }
        console.info(`[registry] ${label}: the server refused the folder moves; all put back`);
        toast(renameRefusedMessage(ring[0]!.path, true, errorCode(e), e instanceof ApiError ? e.status : null), "error");
        continue;
      }
      // Let go of every moved note WITHOUT a write: the disk already swapped,
      // so each path names the other folder's note now (see
      // `SyncManager.releaseDoc`). Only now the server took the swap: refused,
      // the disk is put back and every note stays where it is, open (its
      // writes waited out the check, `swapWriteHold`) and never reopened.
      for (const m of moving) await this.host?.releaseDoc(m.docId, { write: false });
      if (this.stale()) return changed;
      const remap = <V,>(map: Map<string, V>): Map<string, V> => {
        const out = new Map<string, V>();
        for (const [k, v] of map) out.set(move(k), v);
        return out;
      };
      const movedFiles = [...this.fileByPath]
        .filter(([rp]) => ring.some((f) => within(rp, f.path)))
        .map(([rp, id]) => ({ from: rp, to: move(rp), id }));
      this.folderByPath = new VersionedMap(remap(this.folderByPath));
      this.byPath = remap(this.byPath);
      this.fileByPath = remap(this.fileByPath);
      // The blob mirror keeps its own path → id cache: untold, its next pass
      // wrote each same-named file's old id back over the swap.
      for (const m of movedFiles) this.fileMovedListener?.(m.from, m.to, m.id);
      for (const [id, rp] of this.baselineDocs) this.baselineDocs.set(id, move(rp));
      this.rebuildByDocId();
      // What the rest of this pass reads: the server's answer, applied here.
      const places = ring.map((f) => {
        const s = serverFolders.find((x) => x.id === f.id);
        return { parent: s ? (s.parentId ?? s.parent_id ?? null) : null, name: baseName(f.path) };
      });
      for (const f of serverFolders) {
        const i = ring.findIndex((r) => r.id === f.id);
        if (i >= 0) {
          const place = places[(i + 1) % n]!;
          f.parentId = place.parent;
          f.parent_id = place.parent;
          f.name = place.name;
        }
        f.path = move(f.path);
      }
      for (const sn of serverNotes) {
        const rp = noteRelPath(sn);
        if (!rp) continue;
        if (sn.relPath !== undefined) sn.relPath = move(rp);
        if (sn.rel_path !== undefined) sn.rel_path = move(rp);
      }
      // A note named alike in them kept its index row at its old path: each
      // row now names another file. Trade the ids back.
      try {
        await ipc.swapNoteIds(moving.map((m) => ({ docId: m.docId, path: move(m.rp) })), this.epoch());
      } catch (e) {
        if (!ipc.isVaultMismatch(e)) console.warn("[registry] couldn't re-key the moved notes' index rows", e);
      }
      const moves = moving.map((m) => ({ docId: m.docId, from: m.rp, to: move(m.rp) }));
      if (this.host?.notePathsChanged) this.host.notePathsChanged(moves);
      else for (const m of moves) this.host?.notePathChanged(m.docId, m.from, m.to);
      changed = true;
      console.info(`[registry] ${label}: folders traded names; moved on the server in one step, each keeps its notes and sharing`);
    }
    if (changed) {
      this.persist();
      this.notifyMapChanged();
    }
    return changed;
  }

  /**
   * Capitals-only renames (`caseSpelling.ts`): a note or folder renamed here
   * only in its capitals goes to the server; one a teammate renamed that way
   * is renamed on this disk. Judged against `spellings`, so a mismatch nobody
   * made (old vaults, two devices' folders) is never touched. True when the
   * disk changed.
   */
  private async settleSpellings(
    folders: ReadonlyArray<{ path: string }>,
    notes: ReadonlyArray<{ path: string }>,
    serverFolders: RegisteredFolder[],
    serverNotes: RegisteredNote[],
    listingStartedAt: number,
  ): Promise<boolean> {
    // A listing fetched before this device's last spelling change still shows
    // the old capitals; judged by it, the next step would rename them back.
    if (listingStartedAt < this.spellingActedAt) {
      void this.pull();
      return false;
    }
    const serverFolderById = new Map(serverFolders.map((f) => [f.id, f] as const));
    // A case-sensitive disk (Linux) can hold `a` and `A` as two items: one
    // whose own spelling is mapped exactly is never respelled by its twin.
    const diskFolders = new Set(folders.map((f) => f.path));
    const diskNotes = new Set(notes.map((n) => n.path));
    const folderItems: SpellingItem[] = [];
    for (const f of folders) {
      const key = this.canonicalFolderPath(f.path);
      if (key && key !== f.path && diskFolders.has(key)) continue;
      const id = key ? this.folderByPath.get(key) : undefined;
      const sf = id ? serverFolderById.get(id) : undefined;
      if (id && sf) folderItems.push({ id, disk: f.path, server: sf.path });
    }
    const serverNoteById = new Map(serverNotes.map((n) => [noteDocId(n), n] as const));
    const noteItems: SpellingItem[] = [];
    for (const n of notes) {
      if (this.inboundSuppressed.has(n.path) || this.pendingFromBootstrap.has(pathKey(n.path))) continue;
      const m = this.getMappingCi(n.path);
      const mappedAt = m ? this.byDocId.get(m.docId) : undefined;
      if (mappedAt && mappedAt !== n.path && diskNotes.has(mappedAt)) continue;
      const sn = m ? serverNoteById.get(m.docId) : undefined;
      const sp = sn ? noteRelPath(sn) : undefined;
      if (m && sp) noteItems.push({ id: m.docId, disk: n.path, server: sp });
    }
    const plan = planSpellings({ folders: folderItems, notes: noteItems, agreed: this.spellings, refused: this.spellingRefused });
    const recordChanged = plan.agreed.size !== this.spellings.size ||
      [...plan.agreed].some(([id, name]) => this.spellings.get(id) !== name);
    this.spellings = plan.agreed;
    if (plan.actions.length === 0) {
      if (recordChanged) this.persist();
      return false;
    }
    let changedDisk = false;
    let acted = false;
    const itemOf = new Map([...folderItems, ...noteItems].map((i) => [i.id, i] as const));
    for (const a of plan.actions) {
      if (this.stopRun()) break;
      const item = itemOf.get(a.id);
      if (!item) continue;
      const nameNow = (p: string) => p.slice(p.lastIndexOf("/") + 1);
      if (a.dir === "toDisk") {
        if (await this.respellOnDisk(a.kind, a.id, a.from, a.to)) {
          this.spellings.set(a.id, nameNow(a.to));
          console.info(`[registry] ${a.from} → ${nameNow(a.to)}: renamed by a teammate (capitals only)`);
          changedDisk = true;
        } else {
          this.spellingRefused.add(`${a.id}\u0000${nameNow(item.server)}`);
        }
        acted = true;
        continue;
      }
      // toServer
      try {
        if (a.kind === "folder") {
          const sf = serverFolderById.get(a.id);
          await this.api.updateFolder(a.id, {
            name: nameNow(a.to),
            path: a.to,
            parentId: sf?.parentId ?? sf?.parent_id ?? null,
          });
          const under = (p: string) => pathKey(p) === pathKey(a.from) || pathKey(p).startsWith(pathKey(a.from) + "/");
          for (const f of serverFolders) {
            if (!under(f.path)) continue;
            if (f.id === a.id) f.name = nameNow(a.to);
            f.path = a.to + f.path.slice(a.from.length);
          }
          for (const n of serverNotes) {
            const rp = noteRelPath(n);
            if (!rp || !under(rp)) continue;
            const np = a.to + rp.slice(a.from.length);
            if (n.relPath !== undefined) n.relPath = np;
            if (n.rel_path !== undefined) n.rel_path = np;
          }
        } else {
          const sn = serverNoteById.get(a.id);
          await this.api.updateNote(a.id, { relPath: a.to, folderId: sn?.folderId ?? sn?.folder_id ?? null });
          if (sn) {
            if (sn.relPath !== undefined) sn.relPath = a.to;
            if (sn.rel_path !== undefined) sn.rel_path = a.to;
          }
        }
        this.spellings.set(a.id, nameNow(a.to));
        this.rekeyLocal(item.disk, item.disk);
        console.info(`[registry] ${a.from} → ${nameNow(a.to)}: sent (capitals only)`);
        acted = true;
      } catch (e) {
        if (ipc.isVaultMismatch(e) || this.stale()) return changedDisk;
        if (!isMoveRefusal(e)) {
          console.warn(`[registry] couldn't send the new capitals of ${item.disk}`, e);
          continue;
        }
        // Refused (view only, not the creator): put the team's capitals back
        // here, once, and say so.
        this.spellingRefused.add(`${a.id}\u0000${nameNow(item.disk)}`);
        const back = item.disk.slice(0, item.disk.length - nameNow(item.disk).length) + nameNow(item.server);
        console.info(`[registry] ${item.disk}: the server refused the new capitals (${errorCode(e) ?? "refused"}); the team's name is back`);
        if (await this.respellOnDisk(a.kind, a.id, item.disk, back)) changedDisk = true;
        toast(renameRefusedMessage(item.disk, a.kind === "folder", errorCode(e), e instanceof ApiError ? e.status : null), "error");
        acted = true;
      }
    }
    if (acted) {
      this.spellingActedAt = Date.now();
      this.persist();
      this.notifyMapChanged();
      // The next depth (or the notes under a respelled folder) waits for a
      // pass that sees this one's result.
      if (plan.more) void this.pull();
    }
    return changedDisk;
  }

  /** Rename `from` → `to` on disk where only capitals differ, carrying
   *  every map, open tab and the index with it. No own-move mark: both
   *  spellings are one key, and the watcher drops the old spelling's echo. */
  private async respellOnDisk(kind: "folder" | "note", id: string, from: string, to: string): Promise<boolean> {
    const under = (p: string) => pathKey(p) === pathKey(from) || pathKey(p).startsWith(pathKey(from) + "/");
    const notesUnder = [...this.byPath].filter(([rp]) => under(rp)).map(([rp, m]) => ({ rp, docId: m.docId }));
    if (kind === "note" && notesUnder.length === 0) notesUnder.push({ rp: from, docId: id });
    for (const n of notesUnder) await this.host?.releaseDoc(n.docId);
    if (this.stale()) return false;
    try {
      await ipc.renamePath(from, to, this.epoch());
    } catch (e) {
      if (!ipc.isVaultMismatch(e)) console.warn(`[registry] couldn't rename ${from} to ${to}`, e);
      return false;
    }
    if (this.stale()) return false;
    this.rekeyLocal(from, to);
    for (const n of notesUnder) this.host?.notePathChanged(n.docId, n.rp, to + n.rp.slice(from.length));
    return true;
  }

  /** Re-key every local map entry at or under `from` (compared ignoring case)
   *  to `to`'s spelling. */
  private rekeyLocal(from: string, to: string): void {
    const want = pathKey(from);
    const move = <V,>(map: Map<string, V>): Map<string, V> => {
      const out = new Map<string, V>();
      for (const [k, v] of map) {
        const pk = pathKey(k);
        if (pk === want || pk.startsWith(want + "/")) out.set(to + k.slice(from.length), v);
        else out.set(k, v);
      }
      return out;
    };
    this.folderByPath = new VersionedMap(move(this.folderByPath));
    this.byPath = move(this.byPath);
    const files = this.fileByPath;
    this.fileByPath = move(files);
    this.tellFilesMoved(files);
    for (const [id, rp] of this.baselineDocs) {
      const pk = pathKey(rp);
      if (pk === want || pk.startsWith(want + "/")) this.baselineDocs.set(id, to + rp.slice(from.length));
    }
    this.rebuildByDocId();
  }

  async renamePath(oldPath: string, newPath: string): Promise<boolean> {
    return (await this.moveOnServer(oldPath, newPath, { reportRefusal: true })).ok;
  }

  /**
   * {@link renamePath} with the server's answer kept apart: a REFUSAL (the
   * person can only view the item, a lock, a frozen root, …) is returned as
   * `refused` so the caller can move the files back on disk. Left moved, the
   * new name is a folder or note the server never heard of: it shows as local,
   * can't sync, and the old one comes back on the next pull. A refusal is not
   * recorded as a sync failure unless `reportRefusal` (the caller that cannot
   * put it back) asks for it.
   */
  async moveOnServer(
    oldPath: string,
    newPath: string,
    opts: { reportRefusal?: boolean } = {},
  ): Promise<ServerMoveResult> {
    const fail = (e: unknown | null): ServerMoveResult =>
      e === null
        ? { ok: false, refused: false, code: null, status: null }
        : {
            ok: false,
            refused: isMoveRefusal(e),
            code: errorCode(e),
            status: e instanceof ApiError ? e.status : null,
          };
    if (this.stale()) return fail(null);
    const vaultId = this.serverVaultId;
    if (!vaultId) return fail(null);
    const folderId = this.folderByPath.get(oldPath);
    if (folderId) {
      // Folder move: rewrite the server subtree, then the local prefix maps.
      // Into a parent made in the same breath, as a note move does (#410):
      // without its row the server answers `path_folder_mismatch`.
      await this.ensureFolderChain(parentDir(newPath));
      if (this.stale() || this.serverVaultId !== vaultId) return fail(null);
      const parentId =
        this.folderByPath.get(this.canonicalFolderPath(parentDir(newPath)) ?? parentDir(newPath)) ?? null;
      try {
        try {
          await this.api.updateFolder(folderId, { name: baseName(newPath), path: newPath, parentId });
        } catch (e) {
          // The folder twin of the note retry below: a rename in place racing
          // a teammate's move of the PARENT names the parent where it was.
          const inPlace = samePath(parentDir(newPath), parentDir(oldPath));
          if (!(inPlace && parentId && errorCode(e) === "path_folder_mismatch")) throw e;
          const listing = await this.api.listFolderRegistry(vaultId);
          if (this.stale() || this.serverVaultId !== vaultId) throw e;
          const now = listing.folders.find((f) => f.id === parentId)?.path;
          if (!now || samePath(now, parentDir(newPath))) throw e;
          console.info(`[registry] ${oldPath} → ${newPath}: its parent is now ${now} on the server; renaming there`);
          await this.api.updateFolder(folderId, { name: baseName(newPath), path: `${now}/${baseName(newPath)}`, parentId });
        }
      } catch (e) {
        // REPORTED, not just logged. The server can refuse this move on its
        // merits — dragging a folder out to a frozen root is the common one —
        // and a console line is invisible to the person who made the move. The
        // local directory has already moved on disk by the time we get here, so
        // swallowing the refusal left the two sides disagreeing with nothing
        // said. `recordFailure` owns the one-toast-per-path explanation.
        console.error("[registry] updateFolder failed", oldPath, e);
        if (!isMoveRefusal(e) || opts.reportRefusal) {
          this.recordFailure({
            kind: "folder",
            path: newPath,
            docId: null,
            reason: reasonOf(e),
            code: errorCode(e),
          });
        }
        return fail(e);
      }
      // The maps may belong to a different vault by now — remapping them would
      // rewrite that vault's paths with this one's move.
      if (this.stale() || this.serverVaultId !== vaultId) return fail(null);
      this.folderByPath = new VersionedMap(remapPrefix(this.folderByPath, oldPath, newPath));
      this.byPath = remapPrefix(this.byPath, oldPath, newPath);
      // The server moved the subtree's `files` rows too (`planFolderMove`), so
      // the binaries under it keep their registrations at the new paths.
      const files = this.fileByPath;
      this.fileByPath = remapPrefix(files, oldPath, newPath);
      this.tellFilesMoved(files);
      this.rebuildByDocId();
      this.persist();
      this.notifyMapChanged();
      return { ok: true };
    }
    const mapping = this.byPath.get(oldPath);
    if (mapping) {
      // A move into a folder made in the same breath (`mkdir done && mv …`):
      // the watcher's folder registration may not have landed yet, and the
      // server refuses a path whose folder it does not know. Register the
      // missing folders first, top-down; before this, every such move was
      // refused, the notes went back to their old paths and the moved files
      // were left unsynced (#410).
      await this.ensureFolderChain(parentDir(newPath));
      if (this.stale() || this.serverVaultId !== vaultId) return fail(null);
      const newFolderId =
        this.folderByPath.get(this.canonicalFolderPath(parentDir(newPath)) ?? parentDir(newPath)) ?? null;
      try {
        try {
          await this.api.updateNote(mapping.docId, { relPath: newPath, folderId: newFolderId });
        } catch (e) {
          // A rename in place racing a teammate's move of the folder (five-app
          // test, 2026-11-28): our path still names the folder where it WAS, so
          // the server refuses the pair as a mismatch, and the rename used to be
          // lost while the note followed the folder under its old name. The
          // folder id is the truth: rename under its CURRENT path, once; the
          // next pull carries the local directory after it.
          const inPlace = samePath(parentDir(newPath), parentDir(oldPath));
          if (!(inPlace && newFolderId && errorCode(e) === "path_folder_mismatch")) throw e;
          const listing = await this.api.listFolderRegistry(vaultId);
          if (this.stale() || this.serverVaultId !== vaultId) throw e;
          const now = listing.folders.find((f) => f.id === newFolderId)?.path;
          if (!now || samePath(now, parentDir(newPath))) throw e;
          console.info(`[registry] ${oldPath} → ${newPath}: its folder is now ${now} on the server; renaming there`);
          await this.api.updateNote(mapping.docId, { relPath: `${now}/${baseName(newPath)}`, folderId: newFolderId });
        }
      } catch (e) {
        // Same reason as the folder branch above. This one is the path an
        // EXTERNAL rename takes (`docSession.applyDiskRename`), which treats a
        // silent return as success and carries on to rebind the note's id and
        // push its content — so a refused move out to a frozen root used to end
        // with the note quietly back in its old folder and not a word to the
        // user about why.
        console.error("[registry] updateNote failed", oldPath, e);
        if (!isMoveRefusal(e) || opts.reportRefusal) {
          this.recordFailure({
            kind: "note",
            path: newPath,
            docId: mapping.docId,
            reason: reasonOf(e),
            code: errorCode(e),
          });
        }
        return fail(e);
      }
      if (this.stale() || this.serverVaultId !== vaultId) return fail(null);
      this.byPath.delete(oldPath);
      this.byPath.set(newPath, mapping);
      this.byDocId.set(mapping.docId, newPath);
      this.persist();
      this.notifyMapChanged();
      return { ok: true };
    }
    return fail(null);
  }

  /**
   * Put a refused rename back on disk: `to` → `from`, marked as this device's
   * own move so the watcher's echo is never read as a delete or a new rename.
   * True when the old name is back.
   */
  async revertRefusedMove(from: string, to: string): Promise<boolean> {
    // The file goes `to` → `from`: `to` is the side it leaves.
    this.noteOwnMove(to, from);
    try {
      await ipc.renamePath(to, from, this.epoch());
      return true;
    } catch (e) {
      if (ipc.isVaultMismatch(e)) return false;
      console.warn(`[registry] couldn't put ${to} back to ${from}`, e);
      // Couldn't put it back (something already took the old name): at least
      // say why the new name isn't syncing, as before. (A tree binary has no
      // failure row of its own; the mirror keeps it unregistered.)
      if (this.fileByPath.has(from)) return false;
      const docId = this.byPath.get(from)?.docId ?? null;
      this.recordFailure({
        kind: docId ? "note" : "folder",
        path: to,
        docId,
        reason: `The server refused renaming ${from}, and the old name couldn't be restored: ${reasonOf(e)}`,
        code: "rename_refused",
      });
      return false;
    }
  }

  /**
   * Did THIS signed-in user create the item at `path`?
   *
   * A note or tree binary answers from the authorship ids learned from the
   * listing's `createdBy` (and claimed on our own registrations); a folder is
   * "mine" only when every mapped note and binary beneath it is. A path the
   * server does not know yet is local-only and therefore ours. A missing or
   * null `createdBy` is never ours. Purely local: no request.
   */
  isAuthoredByMe(path: string, isDir: boolean): boolean {
    const me = this.host?.localUserId?.() ?? null;
    const mine = (id: string) => me !== null && this.authoredBy === me && this.authoredDocs.has(id);
    if (!isDir) {
      const mapping = this.byPath.get(path);
      if (mapping) return mine(mapping.docId);
      const fileId = this.fileByPath.get(path);
      if (fileId) return mine(fileId);
      return true;
    }
    const root = pathKey(path);
    const beneath = (candidate: string) => {
      const value = pathKey(candidate);
      return value === root || value.startsWith(root + "/");
    };
    for (const [p, m] of this.byPath) if (beneath(p) && !mine(m.docId)) return false;
    for (const [p, id] of this.fileByPath) if (beneath(p) && !mine(id)) return false;
    return true;
  }

  /**
   * Put back a note whose disk delete the server refused on the creator rule.
   *
   * The same create-only path inbound materialisation takes: an empty
   * placeholder (`write_note_if_missing`, its one watcher echo owed via
   * {@link markMaterialized}), then this device's local CRDT written through
   * it. The mapping was never dropped, so nothing is re-registered and the
   * delete is not retried. Reported once per note per session.
   */
  async restoreRefusedDelete(
    relPath: string,
    docId: string,
    detail: string = NOT_CREATOR_DETAIL,
  ): Promise<boolean> {
    if (this.stale()) return false;
    let created = false;
    try {
      // With the note's id: a put-back placeholder is that note, and indexed
      // without it the file got a fresh id the server never knew, so a later
      // delete of the real id found no local note and the file came back.
      created = await ipc.writeNoteIfMissing(relPath, "", this.epoch(), docId);
    } catch (e) {
      if (ipc.isVaultMismatch(e)) return false;
      console.warn(`[registry] putting back ${relPath} failed`, e);
      return false;
    }
    if (created) this.markMaterialized(relPath);
    const host = this.host;
    if (host) {
      try {
        await host.materializeContent(docId, relPath);
      } catch (e) {
        console.warn(`[registry] hydrating ${relPath} from local CRDT failed`, e);
      }
    }
    const noticeKey = `not-creator:${docId}`;
    if (!this.restoreNoticed.has(noticeKey)) {
      this.restoreNoticed.add(noticeKey);
      reconcileReport.record({
        kind: "restoredFromServer",
        docId,
        path: relPath,
        detail,
      });
    }
    return true;
  }

  /**
   * Propagate a delete of a folder subtree or a note to the server.
   *
   * BINARIES are not its business: a tree file has no `notes` row and no folder
   * row, so this is a no-op for one — deliberately, because the delete that
   * matters for a binary is its blob's, and that runs off the watcher event the
   * disk delete produces (`binaryDeletes.ts`). One path, not two.
   *
   * THROWS when the server refused (offline, 403): callers run server-first —
   * `deletePaths` only removes the local files once the server rows are gone —
   * so a swallowed failure here would let the local delete proceed and the next
   * pull resurrect the item as an empty ghost. A 404 is treated as success: the
   * row is already gone, which is the goal state.
   */
  async deletePath(path: string): Promise<void> {
    if (this.stale()) return;
    if (!this.serverVaultId) return;
    // Not on the server yet — but maybe only because its registration is still
    // in flight (a note created a moment ago). Let that land first, then delete
    // it there too; see `registrations`.
    if (!this.isMappedPath(path) && (await this.settleRegistrations()) && this.stale()) return;
    const vaultId = this.serverVaultId;
    if (!vaultId) return;
    // Marked BEFORE the request: the server broadcasts `registry-changed` as
    // it commits, and the pull that triggers must already see this as ours.
    this.markOwnDeletes([path]);
    try {
      await this.deletePathOnServer(path, vaultId);
    } catch (e) {
      this.unmarkOwnDelete(path);
      throw e;
    }
    // A note gone may have made room in a full vault.
    this.probeNoteLimitSoon();
  }

  /** Every registered folder path (the sidebar's dot on an empty folder). */
  mappedFolderPaths(): string[] {
    return [...this.folderByPath.keys()];
  }

  /** Changes whenever {@link mappedFolderPaths} may answer differently. */
  mappedFoldersVersion(): number {
    return this.folderByPath.version;
  }

  /** Changes whenever {@link heldRefusals}, {@link frozenFilePaths} or
   *  {@link keptFolderPaths} may answer differently. */
  localOnlyVersion(): string {
    return `${this.heldRefused.version}.${this.frozenFiles.version}.${this.revokedFolders.version}`;
  }

  /** Registered folder paths at or under `path`, deepest first. */
  mappedFoldersUnder(path: string): string[] {
    const root = pathKey(path);
    return [...this.folderByPath.keys()]
      .filter((p) => {
        const k = pathKey(p);
        return k === root || k.startsWith(root + "/");
      })
      .sort((a, b) => b.split("/").length - a.split("/").length || b.localeCompare(a));
  }

  /**
   * Remove the server row of a registered folder that vanished from disk.
   *
   * A folder deleted outside the app reaches the server item by item: its notes
   * through the disk-delete drain, its files through the binary queue. The
   * folder row itself had no path at all, so every app (the deleting one too)
   * re-created it empty on the next pull. This is that last step, and it is
   * deliberately narrow: only once nothing beneath it is still mapped here
   * (`busy` otherwise: a file delete still settling, or a refused delete that
   * is being put back), and only with `?ifEmpty=1`, so the server never
   * cascades over an item this device did not delete or cannot see (`kept`).
   */
  async deleteVanishedFolder(path: string): Promise<"deleted" | "busy" | "kept" | "skipped"> {
    if (this.stale()) return "skipped";
    const vaultId = this.serverVaultId;
    const folderId = this.folderByPath.get(path);
    if (!vaultId || !folderId) return "skipped";
    const root = pathKey(path);
    const beneath = (p: string) => {
      const k = pathKey(p);
      return k === root || k.startsWith(root + "/");
    };
    if (
      [...this.byPath.keys(), ...this.fileByPath.keys()].some(beneath) ||
      [...this.folderByPath.keys()].some((p) => p !== path && beneath(p))
    ) {
      return "busy";
    }
    this.markOwnDeletes([path]);
    try {
      await this.api.deleteFolder(folderId, { ifEmpty: true });
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) {
        this.unmarkOwnDelete(path);
        if (e instanceof ApiError && (e.status === 409 || notCreatorCodeOf(e) || e.status === 403)) {
          return "kept";
        }
        throw e;
      }
    }
    if (this.stale() || this.serverVaultId !== vaultId) return "skipped";
    this.folderByPath.delete(path);
    this.persist();
    this.notifyMapChanged();
    return "deleted";
  }

  private async deletePathOnServer(path: string, vaultId: string): Promise<void> {
    const folderId = this.folderByPath.get(path);
    if (folderId) {
      try {
        await this.api.deleteFolder(folderId);
      } catch (e) {
        if (notCreatorCodeOf(e)) throw creatorRefusal(e);
        if (!(e instanceof ApiError && e.status === 404)) {
          if (!(e instanceof ApiError && e.status === 403)) throw e;
          // Revocation can leave a folder around its local-only files. Its
          // stale/adopted server identity must not prevent deleting that local
          // remainder, but a readable, read-only folder still stays protected.
          const beneath = (candidate: string) => {
            const root = pathKey(path);
            const value = pathKey(candidate);
            return value === root || value.startsWith(root + "/");
          };
          const hasMappedContent = () =>
            [...this.byPath.keys(), ...this.fileByPath.keys()].some(beneath);
          if (hasMappedContent()) throw e;
          const listing = await this.api.listFolderRegistry(vaultId);
          if (this.stale() || this.serverVaultId !== vaultId) throw e;
          if (listing.tombstones === null || hasMappedContent() || listing.folders.some((folder) =>
            folder.id === folderId || beneath(folder.path),
          )) throw e;
        }
      }
      if (this.stale() || this.serverVaultId !== vaultId) return;
      this.folderByPath = new VersionedMap(dropPrefix(this.folderByPath, path));
      this.byPath = dropPrefix(this.byPath, path);
      this.rebuildByDocId();
      this.prunePushed();
      this.persist();
      this.notifyMapChanged();
      return;
    }
    const mapping = this.byPath.get(path);
    if (mapping) {
      try {
        await this.api.deleteNote(mapping.docId);
      } catch (e) {
        if (notCreatorCodeOf(e)) throw creatorRefusal(e);
        if (!(e instanceof ApiError && e.status === 404)) throw e;
      }
      if (this.stale() || this.serverVaultId !== vaultId) return;
      this.forgetNote(path, mapping.docId);
      this.persist();
      this.notifyMapChanged();
    }
  }

  /**
   * Local bookkeeping for ONE deleted note: the map entries and the push
   * checkpoint, nothing else.
   *
   * Shared by {@link deletePath} and {@link deletePaths} so the single and the
   * batched route cannot drift — a batch of N must leave this registry in the
   * state N single deletes would (`registryDeleteBatch.test.ts` pins it).
   * Deliberately does NOT persist or notify: the batch does both once, at the
   * end, instead of N times.
   */
  private forgetNote(path: string, docId: string): void {
    this.byPath.delete(path);
    this.byDocId.delete(docId);
    this.pushed.delete(docId);
    this.ackedSvs.delete(docId);
  }

  /**
   * Propagate MANY note deletes — one request per {@link BATCH_MAX_NOTES}
   * chunk instead of one per note.
   *
   * The batched twin of {@link deletePath}, and the same soft delete: the server
   * stamps `deleted_at`, keeps the doc_id and the Yjs doc, and broadcasts ONE
   * `registry-changed` per request rather than one per note (500 sidebar deletes
   * used to be 500 requests and 500 whole-vault re-pulls on every peer).
   *
   * Per item it is exactly what the single route does, which is why the outcome
   * is reported per path rather than thrown:
   *  · `deleted` — the row is gone (or `unknown_note`: already gone, the batch's
   *    404, which the single path also treats as success) and the mapping with it;
   *  · `denied`  — no edit grant. The mapping SURVIVES, so the next pull
   *    re-materializes the file instead of leaving a half-deleted ghost;
   *  · `failed`  — offline, or the server refused. Mapping survives too.
   *
   * Two paths deliberately stay single-item: a FOLDER path (already one
   * cascading request, batching it would be a regression), and a whole chunk on
   * a server that answers 404 `server_too_old` — an older self-hosted instance
   * that has the per-note route and not this one.
   */
  async deletePaths(paths: readonly string[]): Promise<NoteDeleteOutcome[]> {
    const unique = [...new Set(paths)];
    // Default `deleted`: the no-op cases (stale registry, no server vault, an
    // unmapped path) are exactly the ones `deletePath` returns silently from,
    // and the caller reads that as done. Same verdict, same bookkeeping.
    const out = new Map<string, NoteDeleteOutcome>(
      unique.map((p) => [p, { path: p, status: "deleted" as const, reason: null, code: null }]),
    );
    const answer = () => unique.map((p) => out.get(p)!);
    const fail = (path: string, e: unknown) =>
      out.set(path, { path, status: "failed", reason: reasonOf(e), code: errorCode(e) });

    if (this.stale()) return answer();
    if (!this.serverVaultId) return answer();
    // As in `deletePath`: a path not registered YET may be mid-registration.
    if (unique.some((p) => !this.isMappedPath(p)) && (await this.settleRegistrations())) {
      if (this.stale()) return answer();
    }
    const vaultId = this.serverVaultId;
    if (!vaultId) return answer();
    // Before any request, as in `deletePath`; refusals are unmarked at the end.
    this.markOwnDeletes(unique);
    const result = await this.deletePathsOnServer(unique, vaultId, out, fail, answer);
    for (const o of result) if (o.status !== "deleted") this.unmarkOwnDelete(o.path);
    if (result.some((o) => o.status === "deleted")) this.probeNoteLimitSoon();
    return result;
  }

  private async deletePathsOnServer(
    unique: string[],
    vaultId: string,
    out: Map<string, NoteDeleteOutcome>,
    fail: (path: string, e: unknown) => void,
    answer: () => NoteDeleteOutcome[],
  ): Promise<NoteDeleteOutcome[]> {
    const notes: Array<{ path: string; docId: string }> = [];
    // One folder is one cascading request already — see the doc comment. Two
    // of the same depth can't hold one another, so those go side by side.
    const folders = new Map<number, string[]>();
    for (const path of unique) {
      if (!this.folderByPath.has(path)) continue;
      const depth = path.split("/").length;
      folders.set(depth, [...(folders.get(depth) ?? []), path]);
    }
    for (const depth of [...folders.keys()].sort((a, b) => b - a)) {
      await runPool(
        folders.get(depth)!,
        async (path) => {
          try {
            await this.deletePath(path);
          } catch (e) {
            fail(path, e);
          }
        },
        { concurrency: REGISTRY_CONCURRENCY },
      );
    }
    for (const path of unique) {
      if (folders.get(path.split("/").length)?.includes(path)) continue;
      const mapping = this.byPath.get(path);
      if (mapping) notes.push({ path, docId: mapping.docId });
    }
    if (notes.length === 0) return answer();

    let mutated = false;
    for (const group of chunked(notes, BATCH_MAX_NOTES)) {
      if (this.stale()) break;
      let results: NoteDeleteResult[];
      try {
        results = await this.api.deleteNotesBatch(
          vaultId,
          group.map((g) => g.docId),
        );
      } catch (e) {
        if (isServerTooOld(e)) {
          // The one fallback: this server has `DELETE /api/notes/:id` and not
          // the batch route. Per note, pooled — the same call, N times.
          await runPool(
            group,
            async (g) => {
              try {
                await this.deletePath(g.path);
              } catch (err) {
                fail(g.path, err);
              }
            },
            { concurrency: REGISTRY_CONCURRENCY, shouldStop: () => this.stale() },
          );
          continue;
        }
        for (const g of group) fail(g.path, e);
        continue;
      }
      // The vault may have moved on while the request was in flight; mutating
      // the maps now would rewrite ANOTHER vault's mapping (see `deletePath`).
      if (this.stale() || this.serverVaultId !== vaultId) return answer();
      const byDocId = new Map<string, NoteDeleteResult>();
      results.forEach((r, i) => {
        // Positional fallback for a server that answers without echoing the id:
        // the contract is order-preserving, so result i is item i.
        byDocId.set(r.docId || group[i]?.docId || `#${i}`, r);
      });
      for (const g of group) {
        const res = byDocId.get(g.docId);
        if (!res) {
          out.set(g.path, {
            path: g.path,
            status: "failed",
            reason: "the server did not answer for this note",
            code: null,
          });
          continue;
        }
        // `unknown_note` is this route's 404: no LIVE row with that id here, so
        // the delete's goal state already holds.
        if (res.status === "deleted" || res.code === "unknown_note") {
          this.forgetNote(g.path, g.docId);
          mutated = true;
          continue;
        }
        out.set(g.path, {
          path: g.path,
          status: res.status === "denied" || isNotCreatorCode(res.code) ? "denied" : "failed",
          reason: isNotCreatorCode(res.code)
            ? NOT_CREATOR_MESSAGE
            : (res.error ?? res.code ?? "the server refused this delete"),
          code: res.code ?? null,
        });
      }
    }
    if (mutated) {
      this.persist();
      this.notifyMapChanged();
    }
    return answer();
  }

  /** Rebuild byDocId from byPath after a bulk prefix remap/drop. */
  private rebuildByDocId(): void {
    this.byDocId.clear();
    for (const [rp, m] of this.byPath) this.byDocId.set(m.docId, rp);
  }

  /** Drop push-checkpoint entries for docs we neither track nor remember in the
   *  baseline (see the pass-end prune in `syncStructure` for why the baseline
   *  keeps a confirmation alive until the file actually leaves). */
  private prunePushed(): void {
    // A doc a rule hides (parked) keeps both, like its CRDT (`crdtKeepIds`):
    // dropped, un-hiding read everything it had received as this device's
    // own unsent work, and a later access change said "your unsent changes
    // went" about nothing.
    const kept = (docId: string) =>
      this.byDocId.has(docId) || this.baselineDocs.has(docId) || this.parkedDocs.has(docId);
    for (const docId of [...this.pushed]) {
      if (!kept(docId)) this.pushed.delete(docId);
    }
    for (const docId of [...this.ackedSvs.keys()]) {
      if (!kept(docId)) this.ackedSvs.delete(docId);
    }
  }

  /** Queue a write of the current in-memory maps to `.context/config.json`.
   *  Batched by the checkpointer — never a synchronous read-modify-write. */
  /** Restore `revokedFolders` from config; malformed entries are skipped. */
  private adoptRevokedFolders(raw: Record<string, string> | undefined): void {
    if (!raw || typeof raw !== "object") return;
    for (const [rp, id] of Object.entries(raw)) {
      if (typeof id === "string" && id && typeof rp === "string" && rp) this.revokedFolders.set(rp, id);
    }
  }

  /**
   * Remove EMPTY folders the server just refused to register with
   * `no_write_access`: an account that cannot create there cannot sync them,
   * and an empty directory loses nothing. This is what clears shells stranded
   * before `revokedFolders` existed (their ids were already forgotten).
   *
   * Each refused folder's local subtree goes bottom-up through the empty-only,
   * non-recursive `deleteFolderIfEmpty` (Rust refuses ignored paths first), so
   * any file anywhere below keeps it and its ancestors. Mapped descendants are
   * never touched. Runs only when the host says the session is live and the
   * vault root is present. Returns the paths removed.
   */
  private async removeRefusedEmptyFolders(localFolders: readonly string[]): Promise<string[]> {
    const removed: string[] = [];
    if (this.noWriteFolderRefusals.size === 0) return removed;
    if (this.host?.mayRemoveRefusedEmptyFolders?.() !== true) return removed;
    const refused = this.noWriteFolderRefusals;
    const targets = localFolders.filter((p) => {
      if (this.folderByPath.has(p)) return false;
      let key = pathKey(p);
      for (;;) {
        if (refused.has(key)) return true;
        const cut = key.lastIndexOf("/");
        if (cut < 0) return false;
        key = key.slice(0, cut);
      }
    });
    // Deepest first, so a parent is judged only after its children went.
    targets.sort((a, b) => b.split("/").length - a.split("/").length);
    for (const path of targets) {
      if (this.stopRun()) break;
      try {
        if (await ipc.deleteFolderIfEmpty(path, this.epoch())) {
          this.markMaterialized(path); // our removal; one watcher echo to swallow
          removed.push(path);
        }
      } catch (e) {
        if (ipc.isVaultMismatch(e)) break;
        // Left in place; the refusal row already says why it does not sync.
      }
    }
    if (removed.length > 0) {
      const gone = new Set(removed.map((p) => pathKey(p)));
      this.failed = this.failed.filter((f) => !(f.kind === "folder" && gone.has(pathKey(f.path))));
      for (const key of gone) this.heldRefused.delete(key);
    }
    return removed;
  }

  private persist(): void {
    if (this.stale()) return;
    if (!this.serverVaultId) return;
    this.checkpoint?.touch();
  }
}

/** Is `err` the server's doc-id-belongs-to-another-vault conflict? */
function isConflict(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409;
}

/** basename of a vault-relative path. */
function baseName(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? path : path.slice(i + 1);
}

/** Rewrite every key at `oldPrefix` (exact or `oldPrefix/…`) to `newPrefix`. */
function remapPrefix<V>(map: Map<string, V>, oldPrefix: string, newPrefix: string): Map<string, V> {
  const out = new Map<string, V>();
  for (const [k, v] of map) {
    if (k === oldPrefix) out.set(newPrefix, v);
    else if (k.startsWith(oldPrefix + "/")) out.set(newPrefix + k.slice(oldPrefix.length), v);
    else out.set(k, v);
  }
  return out;
}

/** Drop every key at `prefix` (exact or `prefix/…`). */
function dropPrefix<V>(map: Map<string, V>, prefix: string): Map<string, V> {
  const out = new Map<string, V>();
  for (const [k, v] of map) {
    if (k === prefix || k.startsWith(prefix + "/")) continue;
    out.set(k, v);
  }
  return out;
}
