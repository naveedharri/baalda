// Doc-session coordinator: ties the local-first bridge (Y.Doc + disk) to the
// network provider, enforcing the startup-ordering rule (spec 03 §5) and owning
// presence for the currently-open note.
//
// Flow when signed in with an active, reconciled vault:
//   1. Open the bridge WITHOUT seeding (deferred).
//   2. Connect the provider and wait for the initial server sync.
//   3. Seed from local markdown only if the doc is still empty (orphan).
//   4. Bind the editor to the provider's awareness; read-only if the grant is view.
// When signed out / offline / unmapped, it falls back to a local Awareness and
// the bridge's normal seed-from-file (pure local-first).

import { enableRetryDelayMs, isTransientEnableFailure } from "./enableRetry";
import { localBatchRetryDelayMs } from "./localChangeRetry";
import { markAccessTreeStale } from "../accessTreeStale";
import { isAttachmentWanted, onAttachmentWanted } from "../attachmentArrivals";
import type { VaultAppearanceSettings } from "../appearanceSettings";
import {
  NOT_CREATOR_DETAIL,
  NOT_CREATOR_MESSAGE,
  VIEW_ONLY_DELETE_DETAIL,
  VIEW_ONLY_DELETE_MESSAGE,
  isNoEditDeleteRefusal,
  isNotCreatorCode,
  notCreatorCodeOf,
} from "./deletePolicy";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import type { NoteBridge } from "../bridge";
import { bridgeManager, createTauriBridgeIO, setBridgeWriteHold, sha256Hex } from "../bridge/adapter";
import {
  ACCESS_CHECK_MAX,
  VAULT_KEY_HEADER,
  isServerTooOld,
  type NoteLastEdited,
  type SessionInfo,
} from "../api";
import * as ipc from "../ipc";
import { runClosedAppEdits, runUntilAnswered } from "./closedAppEdits";
import { hintUpdateAvailable } from "../updateHint";
import { isNoteExt } from "../formats";
import { markOnce } from "../perf";
import { api, authManager } from "../auth/authManager";
import { normalizeFolders, normalizeTypes, patternsProblem, SyncRuleSet } from "../syncRules/match";
import {
  BAALDAIGNORE_FEATURE,
  DEFAULT_BAALDAIGNORE,
  isUsableRulesFile,
  MORE_FILE_TYPES_FEATURE,
  rulesDocFor,
  rulesTextOf,
  sameRulesText,
} from "../syncRules/baaldaignore";
import {
  isVaultKeyBlocked,
  onVaultKeyEvent,
  VAULT_KEY_PAUSE_REASON,
  vaultKeysClosed,
  vaultKeysNudge,
  vaultKeysFrameNudge,
  vaultKeysOpened,
} from "../vaultKeys/runtime";
import { colorForUser, presenceUser } from "../presence/color";
import { viewingDocId } from "../presence/viewingDocId";
import { statusToWire, type ActivityStatus } from "../prefs";
import { toast } from "../toast";
import { renameRefusedMessage } from "../renameGate";
import {
  AttachmentSync,
  BATCHED_TRANSFER_LANES,
  findEmbedReferences,
  routesToAttachmentSync,
  type BigFileCounts,
} from "./attachments";
import { DOWNLOAD_PIECE_BYTES, KEEP_FREE_BYTES, LARGE_FILE_BYTES, UPLOAD_PART_BYTES } from "./largeFiles";
import { applySkippingUnsafe } from "./windowsPaths";
import { EmbedArrivalFetcher } from "./embedArrival";
import { BinaryDeleteQueue } from "./binaryDeletes";
import { BootstrapRunner } from "./bootstrap";
import {
  DocBatchPusher,
  type DocBatchPushResult,
  type DocPushWork,
} from "./docBatchPush";
import { ContentUploader, mergeFileAfterPull, type UploadFailure } from "./contentUpload";
import { decodeBootstrapPage } from "./bootstrapCodec";
import { SEED_BATCH_MAX_ITEMS } from "./seedRegister";
import {
  BOOTSTRAP_ONLY,
  BLOB_BATCH,
  RESUMABLE_FILES,
  serverHealth,
  FILES_WITH_BYTES,
  EMPTY_FILES,
  FOLDER_DELETE_IF_EMPTY,
  serverFeatures as cachedServerFeatures,
} from "../serverFeatures";
import { collectCrdtGarbage } from "./crdtGc";
import { healForkedIds } from "./forkHeal";
import { pickUniqueEmptyRename } from "./emptyRename";
import {
  IPC_CONCURRENCY,
  REGISTRY_CONCURRENCY,
  runPool,
  useBulkPath,
} from "./pool";
import { SyncProgressReporter } from "./progress";
import { decideSeed } from "./startup";
import { SessionRejectionGuard } from "./sessionGuard";
import { DocSync, type SyncStatus } from "./syncManager";
import {
  VaultRegistry,
  type InboundHost,
  type NoteSeedState,
  type RegistryFailure,
} from "./registry";
import { VaultDocStore, createIpcManifestStore } from "./vaultDocStore";
import {
  isBulkPhase,
  vaultScopes,
  type DocSyncState,
  type SyncProgress,
  type SyncProgressPhase,
  type VaultScope,
} from "./vaultScope";
import { SyncLog } from "./syncLog";
import { linkRefusals, resetLinkRefusals, SYMLINK_REFUSAL_REASON } from "./linkRefusals";
import { attributeRecoveryCopies, reconcileReport } from "./reconcileReport";
import { samePathKey } from "../pathIdentity";
import type { SyncLogEntry, SyncLogLevel } from "../health/types";
import {
  VaultSyncEngine,
  type VaultPeer,
  type VaultSyncStatus,
} from "./vaultSyncEngine";
import { bytesToBase64, type VoiceFrame } from "./vaultProtocol";
import { svCovers, svFromBase64 } from "./ackedSv";
import { ReadOnlyRejections } from "./readOnlyRejections";
import { setEmptyFileRefiller, setReadOnlyCopyKeeper } from "../bridge/readOnlyDocs";
import { SyncPauseTracker, type SyncPause } from "./syncPause";
import {
  createDeferredWithContent,
  DeferredArrivalFlush,
  liveArrivalPredicate,
} from "./deferredArrival";
import { CAPTURE_FORMAT, startCapture } from "../voice/capture";
import { VoicePlayer } from "../voice/playback";
import { VoiceRoster, type VoiceSpeaker } from "../voice/roster";
import { FailureGrace } from "./failureGrace";
import { RetryBackoff } from "./retryBackoff";
import { defaultRefusalStore, scopedRefusalStore } from "./blobRefusals";

/** The server URL that scopes remembered upload refusals; "" when unknown
 *  (test doubles of `authManager` may not carry it). */
function refusalServerScope(): string {
  try {
    return authManager.getServerUrl() ?? "";
  } catch {
    return "";
  }
}

export type { VoiceSpeaker };

/** Basename of a vault-relative path (for the upload's x-file-name hint). */
function baseName(relPath: string): string {
  const i = relPath.lastIndexOf("/");
  return i === -1 ? relPath : relPath.slice(i + 1);
}

/** Human-readable cause, for a failure the UI will show. */
function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Coalescing window for the {relPath → docId} mirror pushed to the UI.
 *
 * The registry fires its map listener once per adopted/created note, so a
 * 500-note reconcile fires it 500 times; each publish rebuilds a 500-key object
 * and re-renders the sidebar. Same budget as `SyncProgressReporter` (~10 store
 * writes/second) for the same reason.
 */
const REGISTRY_MAP_PUBLISH_MS = 100;

/** How long a note's file must stay EXACTLY empty, while its doc holds text,
 *  before the doc's text is written back over it (see `setEmptyFileRefiller`). */
const EMPTY_FILE_REFILL_MS = 5_000;

/**
 * Coalescing window for the presence re-announce a registry map change earns.
 *
 * The map listener fires once per adopted/created note, and resolving the open
 * note's id can rebuild the registry's case-folded index on a miss — doing that
 * per note would be quadratic over a big reconcile. One timer per burst keeps it
 * to a handful of lookups, and the re-announce itself only goes on the wire when
 * the RESOLVED id actually changed.
 */
const PRESENCE_REPUSH_MS = 150;

/**
 * Quiet window before pushing locally-changed (externally-written) notes. Long
 * enough that an AI writing a batch of files coalesces into one run; short
 * enough that a single saved file is on the server within ~a second.
 */
const LOCAL_CHANGE_DEBOUNCE_MS = 800;
/**
 * The same wait for a plain edit after a quiet spell: nothing is there to
 * gather, so it goes as soon as the save has settled (the watcher's own 150 ms,
 * then this: what the open note waits too). See `externalEditDelay`.
 */
const LOCAL_EDIT_SETTLE_MS = 150;
/** More queued notes than this is a burst, which gathers. */
const LOCAL_EDIT_BURST = 5;
/** A program that never stops saving is still sent this often. */
const LOCAL_CHANGE_MAX_WAIT_MS = 3_000;
/** How long after a file or folder came, went or moved every edit gathers. */
const LOCAL_STRUCTURE_QUIET_MS = 5_000;
/** How long an HTTP merge waits for a busy content run before handing over (#406). */
const MERGE_PUSH_WAIT_MS = 60_000;
/** How long a merge lets a run that is already sending finish before it starts. */
const MERGE_START_WAIT_MS = 5 * 60_000;
const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** How long a new note's incoming updates wait for the answer to its create. */
const SEED_HOLD_MS = 30_000;
/** Re-check interval while a bulk run holds the uploader slot. */
const LOCAL_CHANGE_RETRY_MS = 2_000;
/** A local change whose push failed for a reason a retry can fix (timeout,
 *  5xx, a dropped socket) goes back on the queue this long after, at most
 *  {@link LOCAL_CHANGE_MAX_RETRIES} times. Offline is not a retry: the queue
 *  simply waits for the channel (`localChangesAwaitChannel`). */
const LOCAL_CHANGE_FAILURE_RETRY_MS = 15_000;
const LOCAL_CHANGE_MAX_RETRIES = 5;
/**
 * Grace window before a disk-observed delete is propagated to the server.
 *
 * A vanished `.md` is not yet a delete. Three ordinary things look exactly like
 * one for a moment: an editor that saves by unlinking and rewriting, a rename
 * (which arrives as an unpaired `removed` + `modified` in the same batch), and a
 * `git checkout` that is about to put the file back. All three resolve in
 * milliseconds, so a window measured in seconds turns them into no-ops — while
 * still being far below the point where a user would notice their delete
 * "taking a while" to reach a teammate.
 */
export const DISK_DELETE_GRACE_MS = 2_500;
/** How long a present-folder event counts toward a possible folder swap. */
const SWAP_WATCH_MS = 3_000;
/**
 * Minimum spacing of the idle CRDT sweep (`requestCrdtSweep`), and the quiet
 * period a completed pull waits before it sweeps.
 */
export const CRDT_SWEEP_INTERVAL_MS = 5_000;
/**
 * Cap on how many notes ONE grace window may delete on the server: a fifth of
 * the vault, never fewer than five.
 *
 * The failure this exists for is not a user deleting notes — it is the vault
 * folder going away underneath us: an unmounted volume, a Dropbox/iCloud
 * eviction, `git checkout` of a branch without that folder, a sync client
 * mid-repair. Those arrive as hundreds of removals in one batch, and every one
 * of them looks individually legitimate. Past the cap nothing is propagated.
 * With the vault root gone the batch is refused outright; with the root present
 * in a live session the user is ASKED — delete for everyone, or restore — and
 * until they answer the notes are neither deleted nor put back (#221).
 */
function diskDeleteCap(mappedCount: number): number {
  return Math.max(5, Math.ceil(mappedCount * 0.2));
}
/**
 * The share of a vanished folder's notes (and tree binaries, #266) that must
 * reappear, byte-identical, at the same sub-path under ONE new folder before
 * the pair is treated as a folder move (#221). High enough that an unrelated folder never qualifies; low enough
 * that editing a handful of notes in the same breath as the move keeps it one.
 */
const FOLDER_MOVE_MIN_RATIO = 0.8;
/** The Health row reason for a note held by an unanswered bulk delete. */
export const DELETE_DECISION_REASON =
  "removed from this folder in a bulk delete. It stays for your team and will be restored here";
/** How long an appeared folder stays a candidate for a move's new half. */
const FOLDER_CANDIDATE_TTL_MS = 10_000;
/** How long after an over-cap note batch a vanished file beside it is refused
 *  too (see `binaryBesideNoteDeletes`): long enough for the pull that puts
 *  the folder back. */
const HELD_BINARY_REFUSE_MS = 60_000;
/** How long the text pass reuses one read of the lock view. */
const READ_ONLY_TEXT_TTL_MS = 10_000;

/** `path` is `folder` or inside it. */
function isUnder(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder + "/");
}

/** What the sync layer wants on screen about the vault's structure (#221). */
export interface StructureNotice {
  /** The vault folder moved, was renamed or unmounted while open. */
  rootMissing: boolean;
  /** A live bulk delete is waiting for "delete for everyone" or "restore". */
  pendingDelete: { count: number } | null;
  /** Renames, moves or deletes were made while the app was closed. */
  closedAppChanges: boolean;
}
/**
 * How long the download phase may wait for the vault channel's `ready` before
 * the run stops reporting "Syncing…" and admits the channel is unreachable.
 * Generous: a cold 5k-note backfill legitimately takes a while, but its frames
 * flip the engine to `synced`-in-progress long before this elapses; only a
 * socket that never opens gets here.
 */
const CHANNEL_WATCHDOG_MS = 30_000;

/**
 * Past this many bytes, a note's file is "not empty" without reading it.
 *
 * 1 KiB: the question `settleServerEmpty` asks is whether a file is blank or
 * whitespace-only, and a kilobyte of pure whitespace is not a thing a vault
 * contains. See {@link SyncManager.fileIsEmpty}.
 */
const EMPTY_PROBE_MAX_BYTES = 1024;

/**
 * Longest a burst of `registry`/`reauth` frames may push the debounced pull back.
 *
 * The 250ms debounce coalesces, but on its own it also STARVES: every frame
 * cleared and re-armed the timer, and the server coalesces its own structural
 * broadcasts into ~8 windows a second (see `REGISTRY_COALESCE_MS`), so a delete
 * drain or a bulk register kept the pull permanently 250ms away and it ran only
 * once the storm stopped. Past this cap the armed timer is left to fire, so a
 * burst of N frames is exactly one pull — promptly.
 */
const REGISTRY_PULL_MAX_WAIT_MS = 1_000;
/** How long after filling a new vault the server's "download it all" is about our own notes. */
const NEW_COLLECTION_MS = 10_000;
/** `pendingWork`'s line for a booked names-and-dates pull. */
export const DETAILS_DUE = "details due";

/**
 * Minimum gap between the last registry pull and one asked for by a META-only
 * frame (#262) — the server's "last edited by" stamp, which moves no row and
 * grants nothing. Each note connection that pushes ops stamps its note, so a
 * returning device catching up, or a user opening notes in a row, used to make
 * every app in the vault re-pull the whole tree once per note. The stamp is
 * already up to 60 s behind server-side, so 30 s here costs nothing a person
 * can see. Structural frames (create/rename/move/delete) never wait on this:
 * they keep the immediate, debounced path.
 */
export const REGISTRY_META_PULL_MIN_MS = 30_000;

/**
 * Minimum gap between the END of one registry pull and the start of the next
 * one a teammate's `registry` frame asks for. A full pull re-reads the whole
 * listing (an 11k-note vault is three paged `GET /api/notes` plus folders and
 * files, several MB), and under steady churn — a teammate and AI agents
 * creating notes all day — every app in the vault used to re-pull back to back,
 * one cycle every 0.4–2 s. Frames that land inside the gap, or while a pull is
 * running, ride ONE trailing pull. Only frame-driven pulls wait: this device's
 * own structural changes, reconnects, ACL changes and retries keep the 250ms
 * path, and an urgent request re-arms a gap-delayed timer sooner.
 */
export const REGISTRY_FRAME_PULL_MIN_GAP_MS = 2_000;

/** Reasons that are only "a teammate's structure moved" and so may wait for
 *  {@link REGISTRY_FRAME_PULL_MIN_GAP_MS}. */
const GAP_DELAYED_PULL_REASONS: ReadonlySet<RegistryPullReason> = new Set<RegistryPullReason>([
  "registry-frame",
  "meta-frame",
]);

/**
 * The idle-pull brake (defence in depth against a client-local loop). After
 * {@link REGISTRY_PULL_BRAKE_AFTER} consecutive pulls that changed nothing, a
 * locally-caused re-arm (watcher, reauth, a retry) waits 2 s → 4 s → … → 30 s
 * after the last pull ended instead of 250ms. A watcher batch with a real file
 * change waits at most 2 s so a new local file still registers promptly;
 * folder-only batches take the full backoff. Teammate frames and
 * user actions are not braked; any pull that changes something releases it.
 */
export const REGISTRY_PULL_BRAKE_AFTER = 3;
export const REGISTRY_PULL_BRAKE_MAX_MS = 30_000;

/**
 * At most one re-ask of the creates the server refused for access per this gap,
 * for access changes made for someone else (see `reaskHeldRefusals`). A change
 * for this member, a Sync now or their own access edit still asks at once.
 */
export const HELD_REASK_GAP_MS = 5 * 60_000;
const REGISTRY_PULL_BRAKE_BASE_MS = 2_000;
const BRAKED_PULL_REASONS: ReadonlySet<RegistryPullReason> = new Set<RegistryPullReason>([
  "watcher",
  "reauth",
  "register-failed",
]);
const USER_PULL_REASONS: ReadonlySet<RegistryPullReason> = new Set<RegistryPullReason>([
  "delete-restore",
  "delete-confirmed",
  "import",
  "revert",
  "shared-navigation",
  "rules",
]);

/**
 * Consecutive failed registry pulls before Health and the pill say so. The pull
 * is the only path that registers a NEW note or folder; content edits ride
 * their own sockets, so a pull that keeps failing used to look like "edits sync,
 * new notes never appear" with nothing on screen but a console line.
 */
export const PULL_FAILURE_THRESHOLD = 3;
/** …or a failing streak this old, whatever its count (pulls can be rare). */
export const PULL_FAILURE_PERSIST_MS = 5 * 60_000;
/** The code on the Health row for a failing registry pull. */
export const PULL_FAILED_CODE = "registry_pull_failed";

/**
 * How long the server's `acl-changed` frame keeps a pull authorised to remove
 * files wholesale (see {@link SyncManager.revocationAuthority}).
 *
 * Not "the very next pull": the pull is debounced and coalesced, a burst of
 * frames folds into one, and the pass that finally reads the new listing may be
 * two or three triggers downstream of the one that announced the change. A
 * window is what survives that without having to thread a reason through the
 * coalescing. A minute is far longer than the 250ms debounce needs and far
 * shorter than the gap between two unrelated permission changes.
 */
const ACL_AUTHORITY_WINDOW_MS = 60_000;

/**
 * Does an `acl-changed` frame stamped at `aclChangedAt` still authorise a
 * wholesale removal at `now`? `0` means no frame has ever arrived for this
 * vault.
 *
 * Exported only so the window itself can be pinned by a test; the decision
 * belongs to {@link SyncManager.revocationAuthority}, which pairs it with
 * liveness. A negative age (a clock that moved backwards) is not freshness.
 */
export function aclSignalIsFresh(aclChangedAt: number, now: number): boolean {
  if (aclChangedAt === 0) return false;
  const age = now - aclChangedAt;
  return age >= 0 && age <= ACL_AUTHORITY_WINDOW_MS;
}

/**
 * Why a registry pull was asked for. Named rather than inferred from a stack
 * frame: the debounced pull is the one place in the sync layer where several
 * unrelated triggers converge, so "which one is firing over and over" is the
 * first question a loop raises — and a transformed stack frame answers it in
 * line numbers nobody can read.
 *
 *  - `channel-synced`     the vault channel reached `synced` (every (re)connect)
 *  - `registry-frame`     the server's `registry` control frame — a real structural change
 *  - `reauth`             the server's `reauth` frame (ACL moved; the readable SET may have too)
 *  - `acl-revoked`        the server NAMED docs we hold that we may no longer read (`ready.revoked`)
 *  - `watcher`            a local batch held an unmapped path or a `tree` event
 *  - `disk-delete-drain`  the delete drain deferred a batch's pull until it had decided
 *  - `register-failed`    a note opened unregistered, so nothing of it reaches the server yet
 *  - `revert`             a checkpoint revert re-pathed/restored rows server-side
 */
export type RegistryPullReason =
  | "channel-synced"
  | "registry-frame"
  | "shared-navigation"
  | "reauth"
  | "acl-revoked"
  | "watcher"
  | "disk-delete-drain"
  | "register-failed"
  // Files or folders were just imported or dropped into the sidebar.
  | "import"
  // A note waits for its folder, which only a pass can make.
  | "folder-first"
  // The last pull failed for a passing reason (server busy, a restart, a
  // timeout): asked again by itself, backing off (`enableRetry.ts`).
  | "pull-retry"
  | "revert"
  // #221: the user answered a held bulk delete.
  | "delete-restore"
  // #401: the vault's sync rules changed (this device saved them, or a frame).
  | "rules"
  | "delete-confirmed"
  // The attachment pass removed files a teammate deleted: their emptied
  // folders are the registry's to remove.
  | "deleted-files-removed"
  // A pass released the claim on a deleted note's path that a new file holds
  // now: the next pass registers it (`InboundHost.claimsReleased`).
  | "claims-released"
  // A file held back by a recent own delete of its path: asked again once the
  // mark ages out (`InboundHost.pullAfter`).
  | "own-delete-expired"
  // #262: a `meta` frame (last-edited stamps only), after its throttle.
  | "meta-frame";

export interface OpenedDoc {
  awareness: Awareness;
  sync: DocSync | null;
  readOnly: boolean;
  status: SyncStatus;
}

/** The vault a sync session is being enabled for. */
export interface VaultTarget {
  /** Better Auth organization id (the user-facing vault). */
  orgId: string;
  /** Display name — used when a brand-new server note collection is created. */
  name: string;
  /** Absolute local folder bound to this vault. */
  path: string;
  /** Rust `vault_epoch` this folder was opened under (`ipc.VaultInfo.epoch`). */
  epoch: number | null;
  /** True only when the vault was JUST created by the user — permits the
   *  reconcile to write first-run starter content into an empty vault.
   *  Enabling sync on an adopted/joined/reopened vault never seeds. */
  seedIfEmpty?: boolean;
}

/**
 * Should the open note's provider state reach its sidebar badge?
 *
 * Pure so the rule is pinned by a test rather than by a socket. `confirmed` is
 * `registry.isPushed(docId)` — the durable "the server has this note's content"
 * checkpoint. See {@link SyncManager.reportOpenDocState} for why a confirmed
 * doc's badge must not follow the provider down.
 */
export function shouldReportOpenDocState(state: DocSyncState, confirmed: boolean): boolean {
  return state === "synced" || !confirmed;
}

/**
 * The open note's statuses that speak for the WHOLE app, not just that note.
 *
 * Each is something the vault channel has no way to express and the user has to
 * know: a view-only grant, a doc the server refused or no longer has, one over
 * the size cap. Everything outside this set ("connecting", "offline", "synced")
 * is one note's socket doing ordinary work and belongs on its own row — see
 * `effectiveStatus`.
 */
/** How long a drop out of a settled state must persist before it is painted. */
const STATUS_HOLD_MS = 400;

/** The states worth protecting from a blink — see `emitStatus`. */
const STATUS_IS_GOOD: ReadonlySet<SyncStatus> = new Set<SyncStatus>(["synced", "read-only"]);

const DOC_STATUS_OWNS_BADGE: ReadonlySet<SyncStatus> = new Set<SyncStatus>([
  "read-only",
  "no-access",
  "deleted",
  "too-large",
]);

/** How long a folder deleted on disk waits for its contents' deletes. */
export const GONE_FOLDER_SETTLE_MS = 60_000;

/**
 * The delay before asking again whether a vanished folder is empty enough to
 * delete on the server, or null to give up. Its notes and files go first, each
 * by its own queue, and a big file's delete can take a while: the old fixed 4
 * tries at the 2.5 s grace gave up after about 10 s, so a folder holding a
 * 120 MB video stayed on the server and came back, empty, on every device
 * (the deleting one too). Now: 2.5 s, 5 s, then 10 s, for up to
 * {@link GONE_FOLDER_SETTLE_MS}. Registry pulls wait meanwhile (`goneFolders`),
 * so nothing re-creates the folder while it waits.
 */
export function goneFolderRetryDelay(attempt: number, elapsedMs: number): number | null {
  if (elapsedMs >= GONE_FOLDER_SETTLE_MS) return null;
  return Math.min(DISK_DELETE_GRACE_MS * 2 ** Math.max(0, attempt - 1), 10_000);
}

/** Two presence entries that say exactly the same thing (every field). */
function samePeer(a: VaultPeer, b: VaultPeer): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof VaultPeer>;
  for (const k of keys) if (a[k] !== b[k]) return false;
  return true;
}

/** Why a file left this disk ({@link SyncManager.setRemovalListener}). */
export type RemovalReason = "deleted" | "revoked" | "gone";

export class SyncManager implements InboundHost {
  registry = new VaultRegistry(api);

  constructor() {
    this.configureRegistry();
    // The open note's (and every resident's) writes wait out a swap check that
    // covers their path: see `BridgeIO.writeHold`.
    setBridgeWriteHold((path) => this.swapWriteHold(path));
    // A vault that becomes keyed while its sockets are up (this device just
    // converted it, restored the key, or a teammate sealed it to us) left the
    // vault channel and the open note connected WITHOUT the key: the server now
    // refuses them. Reconnect both once, so the fresh `hello` / token carries
    // the key. Only on the transition into "ready", never on every 2-min run.
    // A vault first seen already "ready" connected with its key: no reconnect.
    const lastState = new Map<string, string>();
    onVaultKeyEvent((e) => {
      if (e.kind !== "vault") return;
      const prev = lastState.get(e.vaultId);
      lastState.set(e.vaultId, e.state.state);
      if (e.state.state !== "ready" || prev === undefined || prev === "ready") return;
      if (e.vaultId !== this.vaultEngineId) return;
      this.vaultEngine?.reconnect({ liveOnly: this.vaultEngineLiveOnly });
      this.current?.refreshAccess();
    });
  }

  private configureRegistry(): void {
    // Every confirmed push, on every path (batch, per-doc uploader, one-step
    // create, open-note confirm), clears that doc's failure rows: the sidebar
    // badge and the failure list must never disagree.
    // Optional call: test doubles of the registry may not carry it.
    this.registry.setPushedListener?.((docId) => {
      this.failureGrace.settle(docId);
      this.retryBackoff.clear(docId);
      this.accessRetryBackoff.clear(docId);
    });
    // The registry owns the only {relPath → docId} map there is, and the sidebar
    // needs it to badge a row (every sync fact is keyed by docId). Mirror it out
    // reactively — coalesced — instead of letting the UI read it imperatively
    // during render, which never re-rendered when the mapping changed.
    this.registry.setMapListener(() => {
      this.scheduleRegistryMapPublish();
      // The open note's server doc_id may only now exist. Presence is announced
      // by PATH-resolution at send time, so this is the edge that gets a frame
      // out without the user having to switch notes (#125).
      this.schedulePresenceRepush();
    });
    // Who last edited each note, refreshed by the same registry pull. Not
    // coalesced like the map above: it fires once per pull, not once per note.
    this.registry.setNoteMetaListener((meta) => this.publishNoteMeta(meta));
    // Item colors are a vault-wide fact and ride the same pull (see
    // `VaultRegistry.publishColors`).
    this.registry.setColorListener((colors) => this.publishColors(colors));
    // Every structural refusal, as it happens, in the vault's timeline. The
    // accumulated list (`registry.failures()`) answers "what is broken"; this
    // answers "when, and after what" — which is the half the Health page needs
    // to explain a failure rather than just count it.
    this.registry.setFailureListener((f) => this.logRegistryFailure(f));
    // Inbound reconciliation mutates files the editor and the background doc store
    // may be holding, so it has to be able to make them let go first.
    this.registry.setInboundHost(this);
  }

  private current: DocSync | null = null;
  /** docId of the open networked note (null when none) — the key its per-doc sync
   *  state is reported under. Keyed by docId, never by path. */
  private currentDocId: string | null = null;
  /** relPath the open networked note was opened at (an adopt can re-key its id). */
  private currentRelPath: string | null = null;
  private currentLocalAwareness: Awareness | null = null;
  /** Docs already reported as "you edited this but cannot send it" — one trash
   *  copy and one failure line per doc per session, however often it is
   *  reopened (see `keepUnsendableOpenEdit`). */
  private readonly unsendableReported = new Set<string>();
  /**
   * Docs whose current 0-byte file was created by registry materialization and
   * could not yet be filled from local CRDT state. This is session provenance,
   * not an empty-file heuristic: a subsequent real watcher edit clears it.
   */
  private readonly unhydratedPlaceholders = new Set<string>();
  private enabled = false;
  /**
   * The registry has been primed from `.context/config.json`: this device
   * already knows every mapped note's doc_id, so opening one can connect a
   * provider (pull-before-seed) while the structural reconcile is still running.
   *
   * Deliberately NOT `enabled`. That flag also gates the watcher pipeline
   * (`handleLocalFilesChanged`), the debounced registry pull
   * (`handleRegistryChanged`) and attachments — none of which may run alongside
   * a reconcile: `pull()` is serialized through `pullChain` but `reconcile()` is
   * not, so two `syncStructure` passes would mutate the path maps and the shared
   * progress reporter at once (the "Syncing 585/164" class of bug).
   */
  private primed = false;
  private presence: { id: string; name: string } | null = null;
  /** The local user's chosen activity status, broadcast via awareness. */
  private status: ActivityStatus = "online";
  private onStatus?: (status: SyncStatus) => void;
  private onSessionRejected?: () => void;
  /**
   * The one place a 401 at token mint is turned into a verdict about the
   * SESSION. Every mint path below reports into it — the open note's provider,
   * the bulk uploader's per-doc providers, the vault channel — and it re-checks
   * the session before anything acts, at most once per episode. See
   * `sessionGuard.ts` for why a single 401 is never enough.
   */
  private readonly sessionGuard = new SessionRejectionGuard({
    probe: () => authManager.revalidateSession(),
    onSessionGone: () => this.onSessionRejected?.(),
  });
  private onPending?: (pending: boolean) => void;
  private onFlushed?: () => void;
  private onRegistryChanged?: () => void;
  private onVaultSettingsMayHaveChanged?: () => void;
  private onAclChangedListener?: () => void;
  private onNotePathChanged?: (docId: string, from: string, to: string) => void;
  private onNotePathsChanged?: (moves: ReadonlyArray<{ docId: string; from: string; to: string }>) => void;
  private onAccessGranted?: (info: { count: number; paths: string[] }) => void;
  private onNoteRemoved?: (
    docId: string,
    path: string,
    trashedTo: string | null,
    reason: "deleted" | "revoked",
  ) => void;
  private onMemberJoined?: (name: string) => void;
  private onMemberRemoved?: (change: { orgId: string; userId: string; reason: "removed" | "left" }) => void;
  private onOrgChanged?: (change: { name?: string; logo?: string | null }) => void;
  private onAppearanceChanged?: (change: { orgId?: string; settings: VaultAppearanceSettings }) => void;
  private onSkillsChanged?: (orgId: string) => void;
  /** Mirrors the registry's {relPath → docId} map to the UI (coalesced). */
  private onRegistryMap?: (map: Record<string, string>) => void;
  /** Mirrors the registry's {docId → last-edit} stamps to the UI. */
  private onNoteMeta?: (meta: Record<string, NoteLastEdited>) => void;
  /** Mirrors the vault's shared {relPath → color id} map to the UI. */
  private onColors?: (colors: Record<string, string>) => void;
  private mapPublishTimer: ReturnType<typeof setTimeout> | null = null;
  private registryPullTimer: ReturnType<typeof setTimeout> | null = null;
  /** The current streak of failed registry pulls (see
   *  {@link PULL_FAILURE_THRESHOLD}); reset by the next pull that succeeds. */
  private pullFailures: { count: number; since: number; reason: string } | null = null;
  /** When the currently-armed pull's burst started (see
   *  {@link REGISTRY_PULL_MAX_WAIT_MS}); 0 when no pull is armed. */
  private registryPullBurstAt = 0;
  /** When the last registry pull was started (any reason). A meta-only frame
   *  inside {@link REGISTRY_META_PULL_MIN_MS} of it is deferred, not dropped. */
  private lastRegistryPullAt = 0;
  /** When the armed registry pull timer is due (ms epoch); 0 when none. */
  private registryPullDueAt = 0;
  /** True while every reason folded into the armed timer is gap-delayed
   *  ({@link GAP_DELAYED_PULL_REASONS}); one urgent reason clears it. */
  private registryPullGapOnly = false;
  /** Registry pulls currently running (any caller of `pullRegistry`). */
  private registryPullsInFlight = 0;
  /** When the last registry pull finished (any outcome); 0 before the first. */
  private registryPullEndedAt = 0;
  /** A frame-driven pull asked for while one was running: armed (with the
   *  gap) the moment the running pull ends. */
  private registryPullTrailing = false;
  /** A teammate's `registry` frame landed since the last completed pull. Such
   *  a frame also announces a blob that became ready (an embedded image under
   *  `attachments/`, a file's new bytes), which changes NO registry row, so
   *  the pull after it must run the blob mirror even when it changed nothing. */
  private attachmentsOwedByFrame = false;
  /** Refused file deletes already reported this session (`onNotCreator`). */
  private readonly refusedFileDeleteNoticed = new Set<string>();
  /** Consecutive completed pulls that changed nothing (the idle-pull brake). */
  private registryPullIdleStreak = 0;
  private registryPullBrakeLogged = false;
  /** The deferred meta-only pull, if one is waiting. At most one. */
  private metaPullTimer: ReturnType<typeof setTimeout> | null = null;
  /** UI subscribes here to refetch the Activity feed when the server says the
   *  vault's Trash / shrink listings may have moved (#260). */
  private onActivityChanged?: () => void;
  /** UI subscribes here for "Sync paused" (the server's shrink burst brake,
   *  #252). */
  private onSyncPause?: (pause: SyncPause | null) => void;
  /**
   * This device's view of a shrink-brake hold on our own writes in this vault.
   * A notice only: while it lasts, local edits stay exactly where they are, and
   * when it lifts the notes it held are queued again like any other edit.
   */
  private readonly syncPause = new SyncPauseTracker({
    onChange: (next, prev, reason) => {
      try {
        this.onSyncPause?.(next);
      } catch (e) {
        console.warn("[sync] pause listener threw", e);
      }
      if (next) {
        if (!prev) this.note("warn", "sync-paused", "Sync paused: many notes were emptied at once");
      } else if (prev && reason === "lifted") {
        this.note("info", "sync-resumed", "Sync resumed");
        const scope = this.scope;
        if (scope?.isCurrent()) this.requeueShrinkHeld(scope);
      }
    },
  });
  private attachments: AttachmentSync | null = null;
  /** Fetches the open note's newly embedded `attachments/` files the moment a
   *  teammate's edit names them (`embedArrival.ts`). Lives with `attachments`. */
  private embedArrivals: EmbedArrivalFetcher | null = null;
  /** Detaches the open note's remote-change observer that feeds it. */
  private embedObserverOff: (() => void) | null = null;
  /** Detaches the fetcher from image widgets asking for a missing file. */
  private embedWantOff: (() => void) | null = null;
  /** Disk deletes for BINARIES — the blob mirror's own `drainDiskDeletes`
   *  (`binaryDeletes.ts`). Built and torn down beside the mirror it guards. */
  private binaryDeletes: BinaryDeleteQueue | null = null;
  /** The vault generation everything below belongs to; null while disabled. */
  private scope: VaultScope | null = null;
  /** One per `enable` call; tells a replaced attempt from one merely turned off. */
  private enableAttempt = 0;

  // Vault-wide background sync (spec 05): the engine (one WS to /vault-sync)
  // feeds the store, which keeps every authorized doc current on disk without
  // opening it. Present only while sync is enabled.
  private docStore: VaultDocStore | null = null;
  private vaultEngine: VaultSyncEngine | null = null;
  /** Rebases read-only docs whose pushes the server rejected (see `readOnlyRejections.ts`). */
  private readOnlyRejections: ReadOnlyRejections | null = null;
  /** Read-only docs whose differing file already has its quiet copy this session. */
  private readonly readOnlyCopied = new Set<string>();
  /** Docs whose empty file is waiting to be written back (see the refiller). */
  private readonly emptyRefills = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * The collection id {@link vaultEngine} was started for.
   *
   * `startVaultEngine` is called TWICE per enable — once during the prime window
   * and once after the reconcile (see `enable`) — so it needs to recognise a
   * channel it already owns. Restarting a live one would discard precisely the
   * head start the early call exists to buy.
   */
  private vaultEngineId: string | null = null;
  /** The last status actually handed to the UI, so `emitStatus` can tell a real
   *  change from a repaint and know what it is protecting. */
  private emittedStatus: SyncStatus | null = null;
  private statusHoldTimer: ReturnType<typeof setTimeout> | null = null;
  private onVaultStatus?: (status: VaultSyncStatus) => void;

  // ---- the vault's sync timeline (Health page) ----------------------------
  //
  // Everything below already existed as `console.info` lines nobody outside a
  // dev build can read. The log is the same facts, in sentences, kept in a
  // bounded ring so the page can answer "what happened before this note stopped
  // syncing" without a terminal.
  //
  // ONE instance for the manager's lifetime, CLEARED per vault rather than
  // re-created: a subscriber (the Health hook) holds an unsubscribe from
  // whatever instance it saw, and swapping the object under it would leave it
  // listening to a log nothing writes to. A line about the vault you left
  // explains nothing about the one you are looking at, so teardown empties it.
  private readonly log = new SyncLog();
  /**
   * The bulk-run phase the log has already reported.
   *
   * The progress mirror emits ~10×/second while a run moves; only its PHASE
   * transitions are events. Without this the timeline would be one line per
   * emission, which is a progress bar rendered as prose.
   */
  private loggedPhase: SyncProgressPhase | null = null;

  // ---- push-to-talk voice ----
  //
  // Entirely ephemeral: the player holds only what is scheduled to play in the
  // next second or so, and `voiceNames` is a display cache keyed by speaker.
  // Nothing here is written to disk, the CRDT, or the index.
  private readonly voiceRoster = new VoiceRoster((id) => colorForUser(id));
  private onVoiceSpeakers?: (speaking: VoiceSpeaker[]) => void;
  private readonly voicePlayer = new VoicePlayer({
    onSpeakingChange: (userId, speaking) => {
      if (this.voiceRoster.setSpeaking(userId, speaking)) this.emitVoiceSpeakers();
    },
  });

  // ---- bulk sync run (phase 2) ----
  //
  // One run per vault scope: register structure → push content → drain the
  // inbound backfill → report a terminal phase. Everything here is allocated in
  // `enable` and released in `teardown`, so a run can never outlive its vault.
  /** Throttled progress mirror for the store (`syncProgress`/`docSyncState`). */
  private cleanupProgress: SyncProgressReporter | null = null;
  private progress: SyncProgressReporter | null = null;
  private onSyncProgress?: (progress: SyncProgress | null) => void;
  private onDocState?: (patch: Record<string, DocSyncState | null>) => void;
  /** Whole-map mirror of the attachment mirror's per-file state
   *  (`store.fileSyncState`), keyed by path. */
  private onFileState?: (states: Record<string, DocSyncState>) => void;
  /** Explicit server verdict that this vault's attachments stay local. */
  private onAttachmentEntitlement?: (blocked: boolean) => void;
  /** How the line of big files stands (the sync badge). */
  private onBigFiles?: (counts: BigFileCounts) => void;
  /** The content upload for the current scope, while one is running. */
  private uploader: ContentUploader | null = null;
  /**
   * True while the BULK engine owns the vault's content: the bootstrap download
   * and the batched push, in that order.
   *
   * It is what keeps the two engines from running at once. The vault channel is
   * live-only during this window, so its `ready` lands with a settled (empty)
   * backfill and would otherwise start the per-doc content run over the very
   * docs the bulk push is about to send — two writers per doc, and the doubling
   * risk that comes with them. The bulk phase re-enters `startContentRunIfNeeded`
   * itself when it finishes, for whatever it deliberately left behind.
   */
  private bulkPhase = false;
  /** The bulk download/push for the current scope, so teardown can cancel them. */
  private bootstrapRunner: BootstrapRunner | null = null;
  private batchPusher: DocBatchPusher | null = null;
  /**
   * A batched content push is in flight.
   *
   * The twin of `uploader.isRunning()`: every guard that asks "is a content run
   * happening?" has to get the same answer whichever path the run took, or a
   * `ready` frame arriving mid-batch starts a second run over the same docs.
   */
  private batchPushing = false;
  /**
   * Notes the bulk engine could not get through, this scope, by docId.
   *
   * `completeRun` reads it beside `uploader.failedDocs()`: a bootstrap page that
   * refused a doc, or a batch item the server denied, is exactly as much "this
   * vault is not fully synced" as a failed per-doc push, and stamping `done`
   * over it would be the lie every counter here exists to prevent.
   */
  private bulkFailures = new Map<string, UploadFailure>();
  /**
   * The server does not have the bulk sync engine (404 on one of its routes).
   *
   * Terminal for the session and deliberately NOT a silent fallback to the
   * per-note path: that path is what takes 22 minutes on a 5,000-note vault, and
   * "it worked, slowly, forever" is not a diagnosis anyone can act on. The
   * structure reconcile and the vault channel still run, so the vault is
   * populated and never empty — only the content phase reports the error.
   */
  private serverTooOld = false;
  /**
   * Did we start the current vault channel in LIVE-ONLY mode?
   *
   * Tracked here rather than read back off the engine because it is OUR
   * decision (the doc count at the moment the channel was started), and because
   * the answer has to survive a `stopVaultEngine`/`startVaultEngine` pair. It is
   * what decides whether the bulk phase owes the channel a reconnect — and, when
   * the reconcile turns out to disagree with the prime window about the vault's
   * size, whether one is owed immediately.
   */
  private vaultEngineLiveOnly = false;
  /** `enable` has judged {@link bulkNeeded} for the running channel. */
  private bulkSettled = false;
  /** Locally-changed MAPPED notes awaiting a content push (docId → relPath):
   *  the watcher saw an external writer (an AI, another editor) change their
   *  .md on disk. Drained by {@link runLocalChangePush}, debounced so a burst
   *  (an AI writing many files) coalesces into one run. */
  private localChanges = new Map<string, string>();
  /** The local-change drain found the channel down and kept its queue. */
  private localChangesAwaitChannel = false;
  /** Failed-push retries per doc for the local-change queue. */
  private localChangeAttempts = new Map<string, number>();
  /** Resolvers waiting for the next local-change drain to finish (#284). */
  private localDrainWaiters: Array<() => void> = [];
  /** The closed-app edits pass ran for this vault open (#284). */
  private closedEditsScanned = false;
  /** The closed-app edits pass is running (see {@link pendingWork}). */
  private closedEditsRunning = false;
  /** Batches of local changes the server failed in a row (localChangeRetry.ts). */
  private localBatchFailedRounds = 0;
  /** The editor's lock view, supplied by the store (#284). */
  private readOnlyPathCheck?: () => Promise<(relPath: string) => boolean>;
  private localChangeTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the queue last went from empty to not, last ran, and when the disk
   *  last changed in shape (`externalEditDelay`). */
  private localQueuedAt = 0;
  private localDrainRanAt = 0;
  private structureChangedAt = 0;
  /**
   * Disk deletes seen by the watcher, awaiting {@link DISK_DELETE_GRACE_MS}
   * (docId → the path that vanished). Drained by {@link drainDiskDeletes}.
   *
   * Nothing here is committed to: an entry is cancelled by a `modified` event
   * for the same path (an atomic save, a rename-back), by the file simply being
   * there again at drain time, and by pairing with a rename.
   */
  private pendingDiskDeletes = new Map<string, { relPath: string; seenAt: number }>();
  /** Reverse index of {@link pendingDiskDeletes}: the watcher cancels by PATH. */
  private pendingDeleteByPath = new Map<string, string>();
  private diskDeleteTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Unmapped paths that appeared while a delete was pending — the other half of
   * a possible rename (`relPath → seenAt`).
   *
   * `notify` exposes no rename pairing (measured: two `Modify(Name(Any))`
   * events, one per path, nothing linking them), so the pair is reconstructed by
   * content hash at drain time. Until then the new path is only a candidate.
   */
  private renameCandidates = new Map<string, number>();
  /**
   * Registered folders whose path left the disk as ONE event (#221) — the old
   * half of a folder moved outside the app (path → seenAt). macOS reports a
   * folder move for the folder alone, never per child, so the per-note pairing
   * above never sees one. Drained with the disk deletes.
   */
  private goneFolders = new Map<string, number>();
  /** Unregistered paths that appeared as `tree` changes — possibly the new half
   *  of a folder move (path → seenAt). Pruned by age; verified at drain time. */
  private folderCandidates = new Map<string, number>();
  /** {@link drainFolderMoves} is deciding: `goneFolders` was already taken. */
  private pairingFolders = false;
  /** Paths removed on disk while a folder move was being paired, which no
   *  mapping named yet (the notes were still recorded under the old folder).
   *  Judged again once the move has re-pointed them (path → seenAt). */
  private removedWhilePairing = new Map<string, number>();
  /** {@link drainDiskDeletes} is running: it took `goneFolders` and the pending
   *  deletes at its start, so they no longer show that a pull must wait. */
  private diskDeleteDrainsInFlight = 0;
  /** Folders of the last over-cap note batch (held or refused), and when. The
   *  binary delete queue refuses files under them for a while: before, a folder
   *  deleted in Finder came back with its notes and without its files, which
   *  had already been deleted for everyone. */
  private heldDeleteDirs: { dirs: string[]; at: number } | null = null;
  /** The text pass's cached lock view (see `readOnlyPaths` in the attachment wiring). */
  private readOnlyForText: { at: number; check: Promise<(relPath: string) => boolean> } | null = null;
  /** Docs the running disk-delete drain is judging (rename or delete). Their
   *  incoming updates are held like those of a pending delete. */
  private drainingDocs = new Set<string>();
  /**
   * The vault root folder is gone while the app is open (#221): renamed, moved
   * or unmounted. Latched until the vault is reopened (teardown clears it);
   * while it holds, nothing structural runs — see `InboundHost.structurePaused`.
   */
  private rootMissing = false;
  /**
   * > 0 while the app itself removes and recreates the vault root (#228, Reset
   * local copy). The folder is briefly absent on purpose, so the root check
   * must not latch "missing" and raise the banner for it.
   */
  private deliberateRootChange = 0;
  /**
   * A live disk delete above the blast-radius cap, waiting for the user
   * (#221): "delete for everyone" or "restore". Until answered these docs are
   * neither re-materialized nor deleted. Memory only: a restart falls back to
   * the old behaviour (the notes come back), which is the safe direction.
   */
  private deleteDecision: Array<{ docId: string; relPath: string }> | null = null;
  private deleteDecisionIds = new Set<string>();
  /** The closed-app change notice was evaluated for this open (#221). */
  private closedChangesChecked = false;
  private closedChangesNotice = false;
  private onStructureNotice?: (notice: StructureNotice) => void;
  /** A batch asked for a registry pull but also queued a disk delete, so the
   *  pull waits for the drain: pulling first would register the new half of a
   *  rename as a brand-new note (a fresh doc_id, forked history, lost backlinks)
   *  seconds before the drain could recognise the rename. */
  private pullAfterDiskDeletes = false;
  /**
   * When this session became LIVE: the vault channel has reached `synced` AND a
   * structure pull has completed. Null until then, and on teardown.
   *
   * Only a live session may propagate a disk delete. A file missing at the FIRST
   * reconcile is a different animal — an unmounted drive, a fresh clone, a
   * `.context/` restored from backup — and those re-materialize (with content,
   * see {@link materializeContent}) rather than deleting a team's notes.
   */
  private liveSince: number | null = null;
  private channelSynced = false;
  private pulledOnce = false;
  /**
   * When the server last told us THIS vault's access rules moved (`acl-changed`
   * → the `reauth` frame). 0 = never, or a different vault.
   *
   * The only thing that makes a shrunken readable set worth acting on. See
   * {@link revocationAuthority}.
   */
  private aclChangedAt = 0;
  /**
   * Every doc the server has NAMED as no longer readable in this vault session:
   * the `ready.revoked` list from each connect, UNIONED with the live `drop`
   * frames that accompany a `reauth`.
   *
   * Where {@link aclChangedAt} only says "access moved", this says WHICH docs
   * moved — and the cap lifts for those docs only.
   *
   * It is a union and it never expires, on purpose. An announcement that names
   * nothing (a lock toggle, a view↔edit flip, a share granted to a third person
   * — all of which send `reauth` to every connected client) must never be able
   * to WIDEN an authority that was correctly narrow. Clearing it on such an
   * event is what would let an unrelated permission change plus one transient
   * short listing take a whole vault off disk.
   *
   * It shrinks only on evidence the doc is readable: the access-check round
   * trip contradicts an entry, or a registry pull finds the note or file in its
   * listing again (both through {@link revocationRefused}). Emptied, it reads as
   * null, the same as a fresh session that was never told anything.
   */
  private serverRevoked = new Set<string>();
  /** When each {@link serverRevoked} id was named, so a listing taken BEFORE
   *  that cannot un-name it (see {@link revocationRefused}). */
  private serverRevokedAt = new Map<string, number>();
  /** Docs holding local-only ops from an out-of-band merge (a resident bridge
   *  or a cold apply ingested an external edit). For these, "file == doc" does
   *  NOT mean "nothing to send", so the push must connect regardless. Cleared
   *  per doc when a push confirms it, wholesale on teardown. */
  private divergedDocs = new Set<string>();
  /** Docs that took such a merge since their state was last read for sending. An
   *  answer to THAT send says nothing about ops merged while it was on its way:
   *  clearing the mark on it left the newer line on this computer until the next
   *  connect (a script that writes a note twice within a second or two). */
  private mergedSinceSend = new Set<string>();

  private markDiverged(docId: string): void {
    this.divergedDocs.add(docId);
    this.mergedSinceSend.add(docId);
  }

  /** The server confirmed a send of `docId`. */
  private settleDiverged(docId: string): void {
    if (!this.mergedSinceSend.has(docId)) this.divergedDocs.delete(docId);
  }

  /** Whether the doc holds ops past what the server is KNOWN to have. False when
   *  nothing was ever recorded for it: the other marks decide then. */
  private holdsUnsent(docId: string, doc: Y.Doc): boolean {
    const acked = this.registry.ackedSvOf?.(docId) ?? null;
    return acked !== null && !svCovers(acked, Y.encodeStateVector(doc));
  }
  /**
   * docIds the SERVER says it holds no CRDT state for (`ready.empty`), replaced
   * on every vault-channel `ready`.
   *
   * The authority on what still needs uploading. `registry.isPushed` is a local
   * optimisation and can be wrong in the one direction that matters — claiming a
   * note the server never received (613 of them in prod) — so the run's work list
   * is "not confirmed locally OR named here", and these go first.
   */
  private serverEmpty = new Set<string>();
  /** The server truncated `ready.empty`: more empty docs exist than one frame
   *  names, so another `hello` is owed once this run drains them. */
  private serverEmptyTruncated = false;
  /**
   * docIds the SERVER says this device is AHEAD on (`ready.behind`): our
   * manifest carries ops it has never received. Replaced on every `ready`.
   *
   * The second authority the run keys off, for the opposite failure of
   * `serverEmpty`: the server HAS content, but not all of ours. `pushed` cannot
   * see this either — an edit typed offline and never flushed, a push cut short
   * by a failed mint — so the doc sat "synced" with local-only bytes while every
   * connect re-delivered a 2-byte empty diff for it (the "40 notes syncing on
   * every reload"). Named docs are queued exactly like `serverEmpty` ones; the
   * per-doc socket's sync then carries the missing ops up.
   */
  private serverBehind = new Set<string>();
  /**
   * Docs named by `ready.empty` whose LOCAL file is empty too — nothing anywhere.
   *
   * `ready.empty` is the authority on what the server lacks, but it cannot know
   * that this device has nothing to give: a 0-byte `.md` is a legitimate note (an
   * index stub, a placeholder someone meant to fill in). Pushing one seeds no
   * text, the server keeps holding nothing, and the NEXT connect names it again —
   * so a vault with 307 empty files "re-synced 307 notes" on every reload and
   * every vault switch, a token mint and a WebSocket apiece, for nothing. These
   * are settled here instead: marked pushed, badged synced, never queued. A
   * watcher event for the file drops it from this set so real bytes still push.
   */
  private emptyEverywhere = new Set<string>();
  /** The in-flight disk probe behind {@link handleServerEmpty}, if any. The
   *  content run waits for it, so a run never starts from a half-filtered list. */
  private emptyProbe: Promise<void> | null = null;
  /**
   * Docs the uploader gave up on PERMANENTLY (over the size ceiling): re-queuing
   * them on every `ready` would only re-fail them. They stay unsynced — and the
   * run stays `error` — until the file changes, which is when the watcher lets
   * them back in. Keyed by docId like everything else here.
   */
  private permanentFailures = new Map<string, UploadFailure>();
  /** Doc failures invalidated after that local incarnation was removed. This
   * also hides rows retained by an already-finished uploader object. */
  private invalidatedFailures = new Set<string>();
  /** Holds transient push failures back until retries run out, and drops any
   *  failure of a doc a later push confirmed (see `failureGrace.ts`). */
  private failureGrace = new FailureGrace();
  /** Spaces out the BACKGROUND re-queue of a doc whose push keeps failing
   *  transiently (see `retryBackoff.ts`); cleared by any confirmed push, a
   *  user retry, an access change and a vault switch. */
  private retryBackoff = new RetryBackoff();
  /** Spaces out the access-change re-check of a doc refused for ACCESS: a
   *  `reauth` also follows a teammate's create, so a still-refused doc must not
   *  re-mint on every one. Cleared by a confirmed push, a user retry and a vault
   *  switch — never by the access change itself, which is what it rations. */
  private accessRetryBackoff = new RetryBackoff();
  /** A `reauth` that found refused docs still backed off re-checks them when
   *  the earliest wait ends, so a grant arriving inside the wait is not lost. */
  private accessRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private backedOff(docId: string): boolean {
    return this.retryBackoff.isWaiting(docId, Date.now());
  }
  /** True while the run is reporting the vault channel's inbound queue. */
  private downloadPhase = false;
  /**
   * The channel watchdog. The content run waits for the vault channel's `ready`
   * (download before upload), so a channel that never connects — WS blocked by a
   * proxy, server down — would otherwise leave the pill on "Syncing…" forever.
   * When this fires with no `ready` in sight, the run is stamped `error` so the
   * pill reads "Retrying…"; the next `ready` clears the stall and resumes.
   */
  private channelWatchdog: ReturnType<typeof setTimeout> | null = null;
  private channelStalled = false;
  private lastInboundDone = 0;
  private lastInboundTotal = 0;
  /**
   * Files the blob mirror has announced and not yet settled — the byte half of
   * the same counter the note backfill drives (see {@link handleBinaryDownloads}).
   *
   * Also a gate on the terminal phase: a vault is not "done" while a 50 MB
   * `.docx` is still coming down, and the wave's last settle is what re-enters
   * {@link startContentRunIfNeeded} to stamp it.
   */
  private binaryDownloads = 0;
  /** True while the progress phase belongs to a binary wave rather than to a
   *  note run — i.e. this manager stamped `downloading` for the mirror. */
  private binaryDownloadPhase = false;
  /** Resolves when the current bulk run finishes (tests). */
  private bulkRun: Promise<void> | null = null;
  private bulkDownloadPending = false;
  /** Until when this session counts as filling a vault it has just made. */
  private newCollectionUntil = 0;
  /**
   * True only while `enable`'s first reconcile runs. A pull that materializes
   * `BULK_THRESHOLD_DOCS`+ notes there is always followed by `runBulkEngine`
   * (its gate, `mappedNotes()`, is a superset of what the pull materializes),
   * which is what lets {@link bootstrapWillDeliver} defer placeholders (PR4).
   */
  private enableReconciling = false;
  /**
   * The idle CRDT sweep ({@link requestCrdtSweep}): armed by a completed pull,
   * a delete drain or a revocation, fired at most once per
   * {@link CRDT_SWEEP_INTERVAL_MS}. Cleared on teardown.
   */
  private crdtSweepTimer: ReturnType<typeof setTimeout> | null = null;
  private lastCrdtSweepAt = 0;

  // The UI shows ONE connection indicator, but two things can drive it: the
  // open note's provider (authoritative for that doc, incl. read-only grants)
  // and the always-on vault channel (connects the instant a vault opens,
  // before any note). We track both and emit the effective status so switching
  // vaults lights up presence immediately — not only once a note is opened.
  /** Latest per-note provider status; null when no networked note is open. */
  private docStatus: SyncStatus | null = null;
  /** Latest vault-channel status (the always-on background feed). */
  private vaultStatus: VaultSyncStatus = "idle";
  /**
   * The vault channel WAS synced and has dropped since (offline, server down).
   * Disk deletes made meanwhile wait for it instead of failing: a network error
   * used to count as a refusal, so the next pull after reconnecting put the
   * deleted note back (and a binary came back after three listing failures).
   * Never set before a first `synced`, so a startup is still judged by
   * `isLive`, never by this.
   */
  private channelDown = false;
  private deletesAwaitChannel = false;

  // Vault-wide presence: which teammate is viewing which note. Keyed by userId
  // (last-write-wins across a user's devices), fed by the engine's presence
  // frames, surfaced to the sidebar. `viewingDocId` is our own current note.
  private vaultPresence = new Map<string, VaultPeer>();
  /**
   * The note THIS client is looking at, held as a PATH (plus the local index id
   * that proves a note is open) rather than as a resolved doc id.
   *
   * The id used to be resolved once, in `store.openNoteByPath`, and replayed
   * from then on — so a note opened while the post-join reconcile was still
   * running announced whatever was true in that instant (nothing, or a local
   * id) for the rest of the session, and the owner never saw the joiner
   * (#125). Resolution now happens at SEND time, in `pushLocalPresence`.
   */
  private viewing: { path: string; localId: string | null } | null = null;
  /** The docId the last presence frame carried, so a registry map change only
   *  re-announces when the RESOLVED id actually moved. */
  private announcedDocId: string | null = null;
  /** Paths already complained about (see `warnUnmapped`) — once each, per vault. */
  private warnedUnmapped = new Set<string>();
  private presenceRepushTimer: ReturnType<typeof setTimeout> | null = null;
  private onVaultPresence?: (peers: VaultPeer[]) => void;

  /** UI subscribes here to render the connection indicator. */
  /** True while the open note's last known grant is view-only. A reconnect
   *  does not clear it; only an editable token does. */
  get openDocReadOnly(): boolean {
    return this.current?.readOnly === true;
  }

  setStatusListener(cb: ((status: SyncStatus) => void) | undefined): void {
    this.onStatus = cb;
  }

  /**
   * The store subscribes here to learn that the server has REFUSED this app's
   * session — checked, not guessed (see {@link sessionGuard}).
   *
   * Fires at most once per session: the handler flips `authStatus` to
   * `signed-out` and tears sync down, which is what finally makes a session that
   * lapsed mid-run look different from being offline (#145). Until it does, a
   * 401 at mint is indistinguishable from a dropped connection — the app keeps
   * accepting edits that go nowhere, and only the NEXT launch notices.
   */
  setSessionRejectedListener(cb: (() => void) | undefined): void {
    this.onSessionRejected = cb;
  }

  /** A token mint (a note's or the vault channel's) came back 401. */
  private noteSessionRejected(): void {
    void this.sessionGuard.reject();
  }

  // ---- sync timeline ------------------------------------------------------

  /**
   * This vault's recent sync events, oldest first — the Health page's
   * timeline. A copy, so a React snapshot held across a later event is stable.
   */
  syncLog(): SyncLogEntry[] {
    return this.log.entries();
  }

  /** Subscribe to sync-log changes. Returns the unsubscribe. */
  onSyncLog(cb: () => void): () => void {
    return this.log.subscribe(cb);
  }

  /**
   * Record one line of the timeline.
   *
   * Every message here is read by a person who did not write this code, so it
   * says what happened to their notes — never what happened to a data
   * structure. No state vectors, no CRDTs, no hello manifests.
   */
  private note(
    level: SyncLogLevel,
    event: string,
    message: string,
    where?: { docId?: string | null; path?: string | null },
  ): void {
    this.log.push({
      level,
      event,
      message,
      docId: where?.docId ?? null,
      path: where?.path ?? null,
    });
  }

  /** The server this vault talks to, for a message a user can recognise.
   *  Defensive: the timeline is never worth throwing for. */
  private serverHost(): string {
    try {
      const url = authManager.getServerUrl();
      return new URL(url).host || url;
    } catch {
      return "the server";
    }
  }

  /**
   * One status transition, as the user would describe it.
   *
   * Called from {@link publishStatus} — the single place a status actually
   * reaches the UI — so the timeline and the pill can never disagree. The
   * in-between states the pill deliberately swallows (`connecting`, and the
   * blink `emitStatus` holds back) are not events and are not recorded.
   */
  private logStatus(s: SyncStatus): void {
    // With no vault there is no timeline to write to. `disable()` deliberately
    // re-emits the status AFTER teardown (so a note-less disable still drops to
    // offline), and that line describes the vault we just left — logging it
    // would put one stale entry into a log we had just emptied.
    if (!this.scope) return;
    switch (s) {
      case "synced":
        this.note("info", "connect", `Connected to ${this.serverHost()}`);
        return;
      case "offline":
        this.note("warn", "offline", "Connection lost. Reconnecting");
        return;
      case "read-only":
        this.note(
          "info",
          "read-only",
          "You have view-only access here. Your edits stay on this device",
        );
        return;
      case "no-access":
        this.note("error", "no-access", this.vaultStatus === "no-access"
          ? "The server refused access to this vault"
          : "The server refused access to the open note");
        return;
      case "deleted":
        this.note("warn", "deleted", "The open note no longer exists on the server");
        return;
      case "too-large":
        this.note("error", "too-large", "The open note is too large for the server to accept");
        return;
      case "error":
        this.note("warn", "error", "The server could not be reached. Retrying");
        return;
      default:
        // "connecting" — a handshake in progress is not news.
        return;
    }
  }

  /**
   * The bulk run's lifecycle, from the phase the progress mirror is emitting.
   *
   * Taps the mirror rather than each call site because the phases already
   * converge there: the registry, the download watchdog, the uploader and
   * `completeRun` all write through one reporter, so one tap cannot miss a
   * transition and cannot invent one.
   */
  private logRunPhase(p: SyncProgress | null): void {
    const phase = p?.phase ?? null;
    if (phase === this.loggedPhase) return;
    const prev = this.loggedPhase;
    this.loggedPhase = phase;
    if (phase == null || phase === "idle") return;
    if (phase === "removing") {
      this.note("info", "run-start", "Updating access: checking local copies");
      return;
    }
    if (phase === "registering" || phase === "uploading" || phase === "downloading") {
      // One start per run, not one per phase: a run walks registering →
      // downloading → uploading and all three are the same wave of work.
      if (prev === "registering" || prev === "uploading" || prev === "downloading") return;
      this.note("info", "run-start", "Checking every note against the server");
      return;
    }
    if (phase === "done") {
      const confirmed = p ? Math.max(0, p.done - p.failed) : 0;
      this.note("info", "run-done", `Sync finished: ${confirmed} notes confirmed`);
      return;
    }
    // "error" — the run ended without getting everything through.
    const failed = p?.failed ?? 0;
    if (failed > 0) {
      this.note("error", "run-failed", `Sync finished with ${failed} notes not synced`);
    } else {
      this.note(
        "error",
        "run-failed",
        "Sync could not finish. The app never reached the server",
      );
    }
  }

  /** One note the content push could not get to the server. */
  private logUploadFailure(f: UploadFailure): void {
    this.invalidatedFailures.delete(f.docId);
    this.failureGrace.record(f, Date.now());
    // A plain transient failure (no permanent verdict, no typed kind such as the
    // shrink hold) backs the doc off the automatic re-queue.
    if (!f.permanent && !f.kind) this.retryBackoff.record(f.docId, Date.now());
    this.note(
      // A note the shrink brake holds is waiting, not broken (#274).
      f.kind === "shrink-held" ? "warn" : "error",
      // A permanent refusal is a different fact from a failed attempt: nothing
      // retries it, so the page offers a different remedy.
      f.kind === "too-large"
        ? "too-large"
        : f.kind === "no-write-access"
          ? "no-write-access"
          : f.kind === "shrink-held"
            ? "shrink-held"
            : "push-failed",
      `${f.relPath}: ${f.reason}`,
      { docId: f.docId, path: f.relPath },
    );
  }

  /** One folder/note the registry could not create, move or remove. */
  private logRegistryFailure(f: RegistryFailure): void {
    this.note(
      "error",
      "register-failed",
      `${f.path}: ${f.reason}${f.code ? ` (${f.code})` : ""}`,
      { docId: f.docId, path: f.path },
    );
  }

  /**
   * UI subscribes here for the current vault's bulk-sync progress
   * (`store.setSyncProgress`). Emitted at most ~10×/second; `null` means no run
   * is in flight for the open vault.
   *
   * The sync layer never imports the store — it pushes through listeners, exactly
   * like `setStatusListener`/`setRegistryListener`.
   */
  setSyncProgressListener(cb: ((progress: SyncProgress | null) => void) | undefined): void {
    this.onSyncProgress = cb;
  }

  /**
   * UI subscribes here for per-document sync state transitions
   * (`store.patchDocSyncState`). Batched: one patch per progress emission, keyed
   * by docId — never by path.
   */
  setDocStateListener(
    cb: ((patch: Record<string, DocSyncState | null>) => void) | undefined,
  ): void {
    this.onDocState = cb;
  }

  /**
   * UI subscribes here for the sync state of the vault's FILES — the binaries
   * that ride the attachment mirror instead of the CRDT (`store.fileSyncState`).
   *
   * The whole map each time, keyed by vault-relative path — never by docId: a
   * blob's identity is its bytes, and its `files` row may have been refused.
   */
  setFileStateListener(
    cb: ((states: Record<string, DocSyncState>) => void) | undefined,
  ): void {
    this.onFileState = cb;
  }

  setAttachmentEntitlementListener(cb: ((blocked: boolean) => void) | undefined): void {
    this.onAttachmentEntitlement = cb;
  }

  setBigFilesListener(cb: ((counts: BigFileCounts) => void) | undefined): void {
    this.onBigFiles = cb;
  }

  /** Where a big file stands, in words for the sidebar's hover. */
  bigFileNote(relPath: string): string | null {
    return this.attachments?.bigFileNote(relPath) ?? null;
  }

  /** Map the vault channel's status onto the app-wide SyncStatus vocabulary.
   *  The vault channel has no per-note "read-only" notion — that only applies
   *  once a view-only note is open, and then the note's provider takes over. */
  private vaultStatusAsSync(): SyncStatus {
    switch (this.vaultStatus) {
      case "synced":
        return "synced";
      case "connecting":
        return "connecting";
      case "no-access":
        return "no-access";
      case "error":
        return "error";
      default:
        return "offline"; // "idle"
    }
  }

  /**
   * Push the effective status to the UI.
   *
   * The vault channel is the app's connection; ONE note's provider is not. The
   * open note used to own this indicator outright, which meant every note you
   * opened repainted the vault-wide pill "connecting" while its provider did its
   * own handshake — the app reported itself as re-syncing on every single file
   * open, and a provider bounce (a token re-mint, a reauth) strobed the pill on
   * a vault that had never actually disconnected.
   *
   * So the note only speaks for the whole app when it has something to say that
   * the channel cannot express: permissions and per-doc terminal failures. Its
   * ordinary connect churn stays on the note's own sidebar row, where
   * `reportOpenDocState` already puts it.
   */
  private emitStatus(): void {
    const next = this.effectiveStatus();
    if (next === this.emittedStatus) return;
    // Settling INTO a good state is always immediate — nobody wants green held
    // back. Only the drop OUT of one waits, and only briefly: a reconnect that
    // resolves inside the window never reaches the UI at all, which is what turns
    // a token re-mint or a server blip from a visible strobe into nothing. The
    // status is still correct the moment it matters; it is simply not repainted
    // for a blink that is already over.
    const leavingGood =
      (this.emittedStatus === "synced" || this.emittedStatus === "read-only") &&
      !STATUS_IS_GOOD.has(next);
    if (!leavingGood) {
      this.clearStatusHold();
      this.publishStatus(next);
      return;
    }
    if (this.statusHoldTimer) return; // a hold is already running
    this.statusHoldTimer = setTimeout(() => {
      this.statusHoldTimer = null;
      const settled = this.effectiveStatus();
      if (settled !== this.emittedStatus) this.publishStatus(settled);
    }, STATUS_HOLD_MS);
  }

  private publishStatus(s: SyncStatus): void {
    this.emittedStatus = s;
    this.logStatus(s);
    this.onStatus?.(s);
  }

  private clearStatusHold(): void {
    if (!this.statusHoldTimer) return;
    clearTimeout(this.statusHoldTimer);
    this.statusHoldTimer = null;
  }

  private effectiveStatus(): SyncStatus {
    const vault = this.vaultStatusAsSync();
    if (!this.current) return vault;
    const doc = this.docStatus ?? this.current.status;
    // Permissions and terminal per-doc failures must reach the pill: nothing
    // else in the UI tells the user this note is view-only, gone, or too big.
    if (DOC_STATUS_OWNS_BADGE.has(doc)) return doc;
    // Otherwise a healthy channel means the app IS connected, whatever this one
    // note's socket is doing. Only when the channel itself is unhealthy does the
    // note's view of the world add anything.
    //
    // A view-only grant outlives one socket. Every re-mint (the token refresh
    // ~9 min, any `reauth` in the vault, a network blip) drops the doc to
    // "connecting" until the new token lands, and reporting the channel's
    // "synced" for that window told the editor the note was editable: the
    // view-only banner vanished and keystrokes were accepted for up to ~2 s.
    if (vault === "synced") return this.current.readOnly ? "read-only" : "synced";
    return doc;
  }

  /** Record the open note's provider status and re-emit the effective status.
   *  Also mirrors it into the open note's per-doc sync state, so the sidebar badge
   *  for the note you're editing stays as honest as the bulk run's badges. */
  private handleDocStatus(s: SyncStatus): void {
    this.docStatus = s;
    this.emitStatus();
    const docId = this.currentDocId;
    if (docId) {
      const state: DocSyncState =
        s === "synced" || s === "read-only"
          ? "synced"
          : s === "no-access" || s === "deleted" || s === "too-large" || s === "error"
            ? "error"
            : "syncing";
      this.reportOpenDocState(docId, state);
    }
  }

  /**
   * Mirror the OPEN note's provider state into the sidebar badge — but never
   * downgrade a note whose content the server already has.
   *
   * `DocSyncState` answers "is this note safe on the server?" (see
   * `DOC_SYNC_TITLES`), not "is a socket handshaking right now". Opening a note
   * spins up its own provider, which reports `connecting` for a few hundred
   * milliseconds; mapping that to `syncing` knocked exactly one doc out of
   * `synced`, and a folder rolls up as `synced` only when EVERY note under it is.
   * So clicking a file inside a settled green folder made it flash "83%" — which
   * reads as "my data isn't safe" and is precisely the opposite of the truth.
   *
   * For a confirmed doc the only honest badge is `synced`: a dropped socket or a
   * revoked grant changes what you can DO with the note, not whether the server
   * has it. Those belong to the vault-level indicator ("Retrying…", "No access"),
   * which reports them already. An unconfirmed doc still reports everything —
   * there, `syncing` and `error` are the truth.
   */
  private reportOpenDocState(docId: string, state: DocSyncState): void {
    if (!this.progress) return;
    if (!shouldReportOpenDocState(state, this.registry.isPushed(docId))) return;
    this.progress.doc(docId, state);
  }

  /**
   * UI subscribes here for the live save/sync activity of the open note:
   * `onPending(true)` the instant a local edit is made, `onFlushed()` once the
   * server has acked everything. Drives "Saving…" → "Synced · just now".
   */
  setActivityListeners(cbs: {
    onPending?: (pending: boolean) => void;
    onFlushed?: () => void;
  }): void {
    this.onPending = cbs.onPending;
    this.onFlushed = cbs.onFlushed;
  }

  /**
   * UI subscribes here to refresh the sidebar tree after the registry catches up
   * to a teammate's structural change (folder/note create/rename/move/delete).
   */
  setRegistryListener(cb: (() => void) | undefined): void {
    this.onRegistryChanged = cb;
  }

  /**
   * UI subscribes here to re-read the vault's settings (Freeze vault root) when
   * the server announced a change but the pull found no note or folder moved.
   * A settings change is sent as that same announcement, and the registry
   * listener stays quiet for a pull that changed nothing.
   */
  setVaultSettingsListener(cb: (() => void) | undefined): void {
    this.onVaultSettingsMayHaveChanged = cb;
  }

  /**
   * UI subscribes here to refresh its lock/share overlay when a teammate
   * changes the vault's ACL (lock/unlock, grant/revoke). Kept separate from the
   * registry listener because a pure share change often leaves the listing
   * untouched, so the registry pull would never poke that one.
   */
  setAclListener(cb: (() => void) | undefined): void {
    this.onAclChangedListener = cb;
  }

  /** Doc ids whose disk delete THIS session sent to the server and the server
   *  accepted: the only evidence that a note is "removed for the team". */
  private readonly deletedForTeam = new Set<string>();
  private onDeletedForTeam: ((docId: string) => void) | undefined;

  /** Did the server accept this session's delete of that doc? */
  wasDeletedForTeam(docId: string): boolean {
    return this.deletedForTeam.has(docId);
  }

  /** UI subscribes here to re-word the open note's "deleted on disk" banner
   *  once the delete actually reached the team (never before the server said so:
   *  a refused delete or move is put back, and the banner used to say "removed
   *  for the team" anyway). */
  setDeletedForTeamListener(cb: ((docId: string) => void) | undefined): void {
    this.onDeletedForTeam = cb;
  }

  /**
   * UI subscribes here for the open vault's {relPath → docId} index
   * (`store.docIdByPath`) — the bridge between rows, which the sidebar knows by
   * path, and sync state, which is keyed by docId. Emitted at most ~10×/second;
   * an empty object means "no vault is synced" (sync off, or teardown).
   *
   * Fires immediately with the current map so a late subscriber isn't blind until
   * the next change.
   */
  setRegistryMapListener(cb: ((map: Record<string, string>) => void) | undefined): void {
    this.onRegistryMap = cb;
    if (cb) this.publishRegistryMap();
  }

  async downloadMissingFiles(paths: readonly string[], epoch: number): Promise<void> {
    const scope = this.scope;
    if (!scope?.isCurrent() || scope.vaultEpoch !== epoch || !this.attachments) {
      throw new Error("Connect this vault to the server before downloading files.");
    }
    await this.attachments.downloadMissing(paths);
  }

  /** Vault Health's Retry for files on this computer the server lacks. */
  async retryLocalFiles(paths: readonly string[], epoch: number): Promise<void> {
    const scope = this.scope;
    if (!scope?.isCurrent() || scope.vaultEpoch !== epoch || !this.attachments) {
      throw new Error("Connect this vault to the server before retrying files.");
    }
    await this.attachments.retryFiles(paths);
  }

  async removeMissingServerFile(path: string, epoch: number): Promise<void> {
    const scope = this.scope;
    if (!scope?.isCurrent() || scope.vaultEpoch !== epoch) throw new Error("The open vault changed.");
    const id = this.registry.getFileId(path);
    if (!id) throw new Error("This file is no longer in the accessible server inventory. Check again.");
    if (!this.attachments) throw new Error("Connect this vault before removing a server file.");
    await this.attachments.removeMissingFile(path, id);
    if (!scope.isCurrent()) return;
    this.registry.forgetFileId(path);
    this.attachments?.forgetFile(path);
    await this.pullRegistry(scope);
    if (scope.isCurrent()) this.onRegistryChanged?.();
  }

  /** Billing refresh confirmed a plan change; let the binary mirror ask again. */
  recheckAttachmentEntitlement(): void {
    this.attachments?.resetEntitlement();
    this.attachments?.scheduleReconcile();
  }

  /** Ask the server again without clearing an existing refusal. Billing
   * refreshes use this to learn a policy change in a running client; a blocked
   * mirror remains blocked until a confirmed Team transition resets it. */
  checkAttachmentEntitlement(): void {
    this.attachments?.scheduleReconcile();
  }

  /** Coalesce a burst of per-note mapping changes into one publish. */
  private scheduleRegistryMapPublish(): void {
    if (!this.onRegistryMap || this.mapPublishTimer) return;
    this.mapPublishTimer = setTimeout(
      () => this.publishRegistryMap(),
      REGISTRY_MAP_PUBLISH_MS,
    );
  }

  /**
   * Push the registry's path→docId index out now.
   *
   * Publishes an EMPTY map unless a live, current scope owns the registry: this
   * class is a process singleton, so a coalesced publish can land after a vault
   * switch, and the registry it reads would then describe the vault we left. An
   * empty map is the honest answer there — the store also clears the field on
   * every switch (`vaultScopedSyncReset`), which is the second line of defence.
   */
  private publishRegistryMap(): void {
    if (this.mapPublishTimer) {
      clearTimeout(this.mapPublishTimer);
      this.mapPublishTimer = null;
    }
    const cb = this.onRegistryMap;
    if (!cb) return;
    const map: Record<string, string> = {};
    // Gated on the SCOPE, not on `enabled`: the scope exists from the first line
    // of `enable()`, so notes badge progressively as the reconcile maps them —
    // `enabled` only flips once the whole (multi-minute) reconcile is done.
    if (this.scope?.isCurrent()) {
      for (const { docId, relPath } of this.registry.mappedNotes()) map[relPath] = docId;
    }
    cb(map);
  }

  /**
   * UI subscribes here for the open vault's {docId → last-edit} stamps
   * (`store.noteLastEdited`) — who last changed each note's *content*, and when.
   *
   * Refreshed by the registry pull, which the server already triggers when it
   * stamps an edit, so the sidebar's "edited by" tags converge on the existing
   * `registry-changed` round trip rather than a channel of their own.
   */
  setNoteMetaListener(cb: ((meta: Record<string, NoteLastEdited>) => void) | undefined): void {
    this.onNoteMeta = cb;
  }

  /**
   * Push per-note last-edit stamps out. Same scope gate as
   * {@link publishRegistryMap}: a pull that lands after a vault switch describes
   * the vault we left, and an empty map is the honest answer there.
   */
  private publishNoteMeta(meta: Record<string, NoteLastEdited>): void {
    this.onNoteMeta?.(this.scope?.isCurrent() ? meta : {});
  }

  /**
   * UI subscribes here for the vault's shared item colors, keyed by
   * vault-relative path (`store.itemColors`).
   */
  setColorListener(cb: ((colors: Record<string, string>) => void) | undefined): void {
    this.onColors = cb;
  }

  /** Same scope gate as {@link publishNoteMeta}. */
  private publishColors(colors: Record<string, string>): void {
    if (this.scope?.isCurrent()) this.onColors?.(colors);
  }

  /**
   * Persist an item color to the server so every member sees it. Silently does
   * nothing on a local (unsynced) vault — the store has already written the
   * local copy, which is the whole behaviour there.
   */
  async setItemColor(relPath: string, colorId: string | null): Promise<void> {
    if (!this.enabled) return;
    await this.registry.setColor(relPath, colorId);
  }

  /**
   * UI subscribes here to react when a new teammate joins the vault: refresh
   * the roster (so the member list updates without a reload) and celebrate.
   */
  setMemberJoinedListener(cb: ((name: string) => void) | undefined): void {
    this.onMemberJoined = cb;
  }

  /** UI subscribes here for `member-removed`: a user lost membership of this
   *  vault. The store checks it is the signed-in user before acting. */
  setMemberRemovedListener(
    cb: ((change: { orgId: string; userId: string; reason: "removed" | "left" }) => void) | undefined,
  ): void {
    this.onMemberRemoved = cb;
  }

  /** UI subscribes here to patch the open vault's name/icon live (#306). */
  /** UI subscribes here for live vault appearance defaults (same path as #306). */
  setAppearanceChangedListener(
    cb: ((change: { orgId?: string; settings: VaultAppearanceSettings }) => void) | undefined,
  ): void {
    this.onAppearanceChanged = cb;
  }

  /** The skills sync (`lib/skills/syncHost.ts`) refetches its manifest on this. */
  setOnSkillsChanged(cb: ((orgId: string) => void) | undefined): void {
    this.onSkillsChanged = cb;
  }

  setOrgChangedListener(
    cb: ((change: { name?: string; logo?: string | null }) => void) | undefined,
  ): void {
    this.onOrgChanged = cb;
  }

  /**
   * A `registry` signal arrived from the vault channel. Debounce a re-pull (a
   * burst of changes — e.g. a folder move rewriting many rows — coalesces into
   * one), then tell the UI to refresh the tree.
   *
   * This 250ms timer is the one that corrupted vaults: it outlived a vault
   * switch, then pulled with vault A's `serverVaultId` against vault B's tree.
   * It is now both cleared by `disable()` and scope-guarded (the timer captures
   * the scope it was armed under and drops if that scope is no longer current).
   *
   * Public like `handleAttachmentChanged` — both are "an external signal for this
   * vault arrived"; the vault engine wires this one in `startVaultEngine`.
   */
  handleRegistryChanged(reason: RegistryPullReason, opts?: { fileChange?: boolean }): void {
    // A reconnect, a registry frame or an ACL change may mean the server now
    // holds an embed this device is still waiting for: ask for it now.
    this.embedArrivals?.nudge();
    // An access change or a reconnect may have lifted a refusal of this
    // device's own pasted images: ask for them again too.
    if (reason === "reauth" || reason === "acl-revoked" || reason === "channel-synced") {
      this.attachments?.recheckEmbedUploads();
    }
    // Only a real access change (not a plain reconnect) re-offers extracted
    // text the server refused with a 403.
    if (reason === "reauth" || reason === "acl-revoked") {
      this.attachments?.forgetTextRefusals();
      this.attachments?.forgetAccessRefusals();
    }
    // Which trigger asked for this pull. A pull that keeps re-arming itself is
    // invisible without this line — the badge just blinks "Syncing" — and the
    // NAME is the whole value: `reauth` vs `registry-frame` is what separated
    // "the server told us the structure moved" from "the server told us to
    // re-mint a token, and we pulled anyway" in #93.
    console.info(`[sync] registry pull requested (${reason})`);
    // A reconnect may have missed a `sync-rules-changed` frame (#401).
    if (reason === "channel-synced") {
      const scope = this.scope;
      if (scope?.isCurrent() && scope.orgId) void this.refreshSyncRules(scope, scope.orgId);
    }
    // A reconnect owes the blob mirror a pass too: downloads cut off by the drop
    // are retried even when the catch-up pull finds no registry change.
    if (reason === "registry-frame" || reason === "channel-synced") this.attachmentsOwedByFrame = true;
    this.armRegistryPull(reason, opts?.fileChange === true);
  }

  /**
   * Arm (or re-arm) the debounced registry pull. Split from
   * {@link handleRegistryChanged} so the trailing pull a running one owes can
   * re-arm without repeating that method's side effects and log line.
   */
  /** A pull, teammate change or user action changed something: full speed again. */
  /** When an owed swap check last got its pass past the brake. */
  private swapUnbrakedAt = -Infinity;

  private releasePullBrake(): void {
    this.registryPullIdleStreak = 0;
    this.registryPullBrakeLogged = false;
  }

  private armRegistryPull(reason: RegistryPullReason, fileChange = false): void {
    // A signal that arrives once sync is down (or for the vault we just left) must
    // not even ARM the timer — an armed timer is the thing that outlived the switch
    // in the first place. Requiring a live, current scope is strictly stronger than
    // checking `isCurrent()` on a possibly-null one.
    const scope = this.scope;
    if (!this.enabled || !scope || !scope.isCurrent()) return;
    const now = Date.now();
    const gapDelayed = GAP_DELAYED_PULL_REASONS.has(reason);
    // A teammate's frame waits until the last pull ended at least
    // REGISTRY_FRAME_PULL_MIN_GAP_MS ago; everything else keeps the 250ms path.
    let delay = gapDelayed
      ? Math.max(250, this.registryPullEndedAt + REGISTRY_FRAME_PULL_MIN_GAP_MS - now)
      : 250;
    if (USER_PULL_REASONS.has(reason)) this.releasePullBrake();
    const idle = this.registryPullIdleStreak;
    // A folder swap check is owed (two registered folders changed at once): its
    // pass is the only thing that can run it, and until it has, teammates'
    // updates under both folders are parked and local pushes wait. Braked, a
    // swap reached teammates seconds later than it does unbraked (6 s vs 3.5 s
    // in the five-app test). Bounded by the hint's own 15 s window, so this is
    // no way round the brake for a loop.
    // One unbraked pass per 15 s at most: a teammate's swap landing here (or
    // any write of this device's own into two folders) raises the hint too.
    const swapExempt = this.swapCheckPending() && now - this.swapUnbrakedAt >= 15_000;
    const braked = BRAKED_PULL_REASONS.has(reason) && idle >= REGISTRY_PULL_BRAKE_AFTER && !swapExempt;
    if (swapExempt && BRAKED_PULL_REASONS.has(reason) && idle >= REGISTRY_PULL_BRAKE_AFTER) this.swapUnbrakedAt = now;
    if (braked) {
      let wait = Math.min(
        REGISTRY_PULL_BRAKE_MAX_MS,
        REGISTRY_PULL_BRAKE_BASE_MS * 2 ** Math.min(idle - REGISTRY_PULL_BRAKE_AFTER, 8),
      );
      // A watcher batch holding a real file change stays within ~2 s; a
      // folder-only batch (a self-echo's shape) takes the full backoff.
      if (reason === "watcher" && fileChange) wait = Math.min(wait, REGISTRY_PULL_BRAKE_BASE_MS);
      delay = Math.max(delay, this.registryPullEndedAt + wait - now);
      if (!this.registryPullBrakeLogged) {
        this.registryPullBrakeLogged = true;
        console.warn(`[sync] ${idle} registry pulls in a row changed nothing; slowing ${reason} pulls`);
      }
    }
    const dueAt = now + delay;
    if (this.registryPullTimer && braked && dueAt > this.registryPullDueAt) {
      // A braked request never pushes back a pull already due sooner: it rides
      // that pull, which answers it too. Without this, a teammate's new note
      // (a registry frame, due in ~2 s) followed by the `reauth` the server
      // sends with it waited out the brake instead: 4, 8, 16, 30 s for a member
      // whose pulls change nothing (2026-11-28 five-app test).
      if (!gapDelayed) this.registryPullGapOnly = false;
      return;
    }
    if (this.registryPullTimer) {
      // Already armed. Re-arming is the coalescing, but only up to a point: past
      // REGISTRY_PULL_MAX_WAIT_MS the frames are a storm, not a burst, and
      // pushing the pull back again would starve it for the storm's duration.
      // Leave the armed timer alone and let this frame ride the pull it will run
      // — unless this request is more urgent than the armed (gap-delayed) one.
      if (now - this.registryPullBurstAt >= REGISTRY_PULL_MAX_WAIT_MS && dueAt >= this.registryPullDueAt) {
        if (!gapDelayed) this.registryPullGapOnly = false;
        return;
      }
      clearTimeout(this.registryPullTimer);
      this.registryPullTimer = null;
      this.registryPullGapOnly = this.registryPullGapOnly && gapDelayed;
    } else {
      this.registryPullBurstAt = now;
      this.registryPullGapOnly = gapDelayed;
    }
    if (this.rootMissing || isVaultKeyBlocked(this.registry.vaultId)) return;
    this.registryPullDueAt = dueAt;
    this.registryPullTimer = setTimeout(() => {
      const gapOnly = this.registryPullGapOnly;
      this.registryPullTimer = null;
      this.registryPullBurstAt = 0;
      this.registryPullDueAt = 0;
      this.registryPullGapOnly = false;
      if (!scope.isCurrent() || this.structurePaused()) return;
      // Only teammates' frames asked, and a pull is already running: it may
      // have started before their change, so one more is owed — but after it
      // ends (plus the gap), never queued behind it back to back.
      if (gapOnly && this.registryPullsInFlight > 0) {
        this.registryPullTrailing = true;
        return;
      }
      // A registered folder vanished and the drain has not paired it yet
      // (#221), or a note did (a rename's departure half, inside its 2.5 s
      // grace): pulling now would register the moved notes as brand-new ones
      // and re-materialize the old paths. The frame that lands here is often
      // OURS — the server announces `registry-changed` after a content edit,
      // and an agent that edits one note and renames another in the same
      // second sends both — so this hold is what keeps a live rename paired.
      // The drain runs this pull when done.
      // The same holds while a drain is running: it already took both maps.
      if (
        this.goneFolders.size > 0 ||
        this.pendingDiskDeletes.size > 0 ||
        this.diskDeleteDrainsInFlight > 0
      ) {
        this.pullAfterDiskDeletes = true;
        return;
      }
      this.lastRegistryPullAt = Date.now();
      // This pull carries whatever a deferred meta-only one was waiting for.
      if (this.metaPullTimer) {
        clearTimeout(this.metaPullTimer);
        this.metaPullTimer = null;
      }
      void this.pullRegistry(scope)
        .then((changed) => {
          if (!scope.isCurrent()) return;
          // A completed structure pull is half of "this session is live" (the
          // other half is the channel reaching `synced`). Until both hold, a
          // missing file is a disk that isn't ready, not a delete.
          this.pulledOnce = true;
          this.clearPullRetry();
          if (changed) this.releasePullBrake();
          else this.registryPullIdleStreak++;
          this.markLive();
          this.maybeNoticeClosedChanges();
          // Only poke the sidebar when the pull actually changed something it
          // can see. A refresh replaces the tree's row objects, which reads as
          // a flicker under the pointer — needless on the common "nothing new"
          // pull (e.g. the catch-up pull every reconnect now makes).
          // Read before the branch: a pull that changed nothing still owes the
          // blob mirror a pass when a teammate's frame asked for it (a ready
          // `attachments/` blob has no registry row to change).
          const framed = this.attachmentsOwedByFrame;
          this.attachmentsOwedByFrame = false;
          if (!changed && framed) {
            this.attachments?.scheduleReconcile();
            this.onVaultSettingsMayHaveChanged?.();
          }
          if (changed) {
            this.onRegistryChanged?.();
            // The structure moved, so the set of BINARIES this device should
            // hold may have moved with it — a teammate's new `.docx`, a file
            // that came back into a folder we can read. The blob mirror has no
            // pull of its own to ride on and was driven by local disk events
            // alone, so a server-side arrival waited for an unrelated watcher
            // event or an app restart. Debounced (400ms) and coalesced with
            // whatever the watcher already armed.
            this.attachments?.scheduleReconcile();
          }
          this.settleAfterPull(scope);
        })
        .catch((e) => {
          console.warn("[sync] registry pull failed", e);
          this.retryFailedPull(scope, e);
        });
    }, delay);
  }

  private pullRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private pullRetryAttempt = 0;

  /**
   * A pull that failed for a passing reason (503 `server_busy`, a server
   * restarting, a timeout) is asked again by itself, 5 s doubling to a minute.
   * Before, nothing asked again until the next frame or file change, so the
   * teammate's change that pull was for stayed missing on this computer.
   */
  private retryFailedPull(scope: VaultScope, e: unknown): void {
    if (!scope.isCurrent() || !this.enabled || this.pullRetryTimer || !isTransientEnableFailure(e)) return;
    const wait = enableRetryDelayMs(this.pullRetryAttempt++);
    this.pullRetryTimer = setTimeout(() => {
      this.pullRetryTimer = null;
      if (!scope.isCurrent() || !this.enabled) return;
      this.handleRegistryChanged("pull-retry");
    }, wait);
  }

  private clearPullRetry(): void {
    if (this.pullRetryTimer) clearTimeout(this.pullRetryTimer);
    this.pullRetryTimer = null;
    this.pullRetryAttempt = 0;
  }

  /**
   * A `registry` frame flagged `meta`: only "last edited by" stamps moved
   * (#262). Nothing structural changed and nothing was granted or revoked, so
   * there is no delete or rename this pull could be the first to hear about —
   * those always arrive as ordinary frames and take {@link handleRegistryChanged}
   * at once. All this pull refreshes is the sidebar's "edited by" line, so it
   * rides an armed pull when there is one, and otherwise waits until
   * {@link REGISTRY_META_PULL_MIN_MS} has passed since the last pull started.
   * Deferred, never dropped: one timer, shared by every frame that lands while
   * it waits.
   */
  handleRegistryMetaChanged(): void {
    const scope = this.scope;
    if (!this.enabled || !scope || !scope.isCurrent()) return;
    if (this.registryPullTimer || this.metaPullTimer) return;
    const wait = this.lastRegistryPullAt + REGISTRY_META_PULL_MIN_MS - Date.now();
    if (wait <= 0) {
      this.handleRegistryChanged("meta-frame");
      return;
    }
    this.metaPullTimer = setTimeout(() => {
      this.metaPullTimer = null;
      if (scope.isCurrent()) this.handleRegistryChanged("meta-frame");
    }, wait);
  }

  /** UI hook for the Activity feed's push refetch (#260). */
  setActivityChangedListener(cb: (() => void) | undefined): void {
    this.onActivityChanged = cb;
  }

  /** UI hook for the "Sync paused" notice (#252). Fires with the current
   *  state at once, so a late subscriber is never stale. */
  setSyncPauseListener(cb: ((pause: SyncPause | null) => void) | undefined): void {
    this.onSyncPause = cb;
    cb?.(this.syncPause.current());
  }

  /** The current shrink-brake pause on our writes in this vault, if any. */
  syncPauseState(): SyncPause | null {
    return this.syncPause.current();
  }

  /**
   * The pause lifted: queue every note a batch push left `shrink-held` so its
   * ops go up now, through the ordinary per-note drain — like {@link retryDoc}
   * without the "user asked" note. Nothing local is touched: these docs were
   * never pushed, so the drain pulls the server state first and merges.
   */
  private requeueShrinkHeld(scope: VaultScope): void {
    let queued = 0;
    const requeue = (docId: string, failure: UploadFailure): void => {
      const relPath = this.registry.pathForDocId(docId) ?? failure.relPath;
      this.invalidatedFailures.add(docId);
      this.markDiverged(docId);
      this.localChanges.set(docId, relPath);
      queued++;
    };
    for (const [docId, failure] of [...this.bulkFailures]) {
      if (failure.kind !== "shrink-held") continue;
      this.bulkFailures.delete(docId);
      requeue(docId, failure);
    }
    // …and the ones the per-note uploader held: its missing acks during the
    // pause are reported the same way (#274). The failure stays in that run's
    // list, so `invalidatedFailures` + the queue entry are what retire it.
    for (const failure of this.uploader?.failedDocs() ?? []) {
      if (failure.kind !== "shrink-held" || this.localChanges.has(failure.docId)) continue;
      requeue(failure.docId, failure);
    }
    if (queued > 0) this.armLocalChangeDrain(scope, LOCAL_CHANGE_DEBOUNCE_MS);
  }

  /** The server said Trash / shrink listings may have moved: an `activity`
   *  frame, or a structural `registry` frame (every soft delete is one). */
  private notifyActivityChanged(scope: VaultScope): void {
    if (!scope.isCurrent()) return;
    try {
      this.onActivityChanged?.();
    } catch (e) {
      console.warn("[sync] activity listener threw", e);
    }
  }

  /** True while a debounced registry pull is still armed (teardown assertions). */
  hasPendingRegistryPull(): boolean {
    return this.registryPullTimer != null;
  }

  /** True while a meta-only pull is deferred (tests / teardown assertions). */
  hasPendingMetaPull(): boolean {
    return this.metaPullTimer != null;
  }

  /** True while the blob mirror has a debounced pass armed — the binary half of
   *  {@link hasPendingRegistryPull} (teardown assertions / tests). */
  /** Tree binaries on this disk the server does not hold and no pass sends,
   *  with why (`AttachmentSync.localOnlyPaths`). */
  localOnlyFilePaths(): Array<[path: string, why: "unsynced" | "kept"]> {
    return this.attachments?.localOnlyPaths() ?? [];
  }

  /** Files the server refused for good (`AttachmentSync.refusedPaths`). */
  refusedFilePaths(): string[] {
    return this.attachments?.refusedPaths() ?? [];
  }

  /** Changes whenever {@link localOnlyFilePaths} may answer differently. */
  localOnlyFilesVersion(): number {
    return this.attachments?.localOnlyVersion() ?? -1;
  }

  hasPendingAttachmentReconcile(): boolean {
    return this.attachments?.hasPendingReconcile() ?? false;
  }

  /**
   * What this session still owes the server or the disk right now, as short
   * reasons; empty = nothing. A run that syncs once and stops (the command
   * line's `baalda sync`) waits for this to stay empty, never for a fixed quiet
   * time: the engine's own waits (delete grace, folder settle, retries, the
   * deferred arrivals) are longer than any guess. Timers that only tidy up
   * (CRDT sweep, held re-asks every few minutes, presence) don't count.
   */
  pendingWork(): string[] {
    const out: string[] = [];
    if (!this.isLive()) out.push("not live yet");
    if (this.vaultStatus !== "synced") out.push(`vault channel ${this.vaultStatus}`);
    if (this.registryPullTimer || this.ownDeletePullTimer) out.push("pull due");
    // Names and dates only, up to half a minute away: nothing a single run of
    // the command line has to wait for (`onlyDetailsDue`).
    if (this.metaPullTimer) out.push(DETAILS_DUE);
    if (this.registry.isPulling()) out.push("pulling");
    if (this.pullRetryTimer) out.push("pull retry due");
    if (this.rulesFileTimer) out.push("rules file due");
    if (this.localChanges.size || this.localChangeTimer) out.push(`local changes ${this.localChanges.size}`);
    if (this.pendingDiskDeletes.size || this.diskDeleteTimer) out.push(`deletes ${this.pendingDiskDeletes.size}`);
    if (this.binaryDeletes?.hasQueued()) out.push("file deletes");
    if (this.divergedDocs.size) out.push(`diverged ${this.divergedDocs.size}`);
    if (this.serverBehind.size) out.push(`server behind ${this.serverBehind.size}`);
    if (this.pendingMerge.size) out.push(`merges ${this.pendingMerge.size}`);
    if (this.contentRunInFlight()) out.push("sending notes");
    if (this.accessRetryTimer) out.push("access check due");
    if (this.attachments?.isBusy()) out.push("files");
    if (this.bulkPhase || this.bulkDownloadPending || this.enableReconciling || this.ownGrantChecks) out.push("first download");
    if (this.deferredArrivalFlush.armed()) out.push("arrivals due");
    if (this.deleteDecision) out.push(`held deletes ${this.deleteDecision.length}`);
    if (this.closedEditsRunning || (this.isLive() && !this.closedEditsScanned && !this.rootMissing)) {
      out.push("edits made while stopped");
    }
    if (this.swapReplay != null || this.swapCheckPending()) out.push("folder swap check");
    if (this.emptyRefills.size) out.push(`empty files ${this.emptyRefills.size}`);
    const lagging = this.docStore?.laggingCount() ?? 0;
    if (lagging) out.push(`disk writes ${lagging}`);
    return out;
  }

  /**
   * Promote the session to LIVE once the vault channel is `synced` AND a
   * structure pull has completed — the point from which a watcher event is
   * genuinely news rather than the app catching up with the disk.
   *
   * One-way: a later disconnect does not un-live the session. A delete observed
   * while the channel is down simply fails to reach the server and is recorded
   * as a failure, which is the same treatment every other write gets.
   */
  private markLive(): void {
    if (this.liveSince != null) return;
    if (!this.channelSynced || !this.pulledOnce) return;
    this.liveSince = Date.now();
    const scope = this.scope;
    if (scope) {
      void this.scanClosedAppEdits(scope).catch((e) =>
        console.warn("[sync] closed-app edits pass failed", e),
      );
    }
  }

  /**
   * Push edits made to mapped, unopened notes while the app was closed (#284).
   * Runs once per vault open, the moment the session goes live. A running app
   * needs no second pass after a long offline gap or a sleep: the watcher keeps
   * running and queues the same notes through `handleLocalFilesChanged`.
   */
  private async scanClosedAppEdits(scope: VaultScope): Promise<void> {
    if (this.closedEditsScanned || this.rootMissing) return;
    this.closedEditsScanned = true;
    this.closedEditsRunning = true;
    try {
      // Until it was answered: one refused request used to end it for the session.
      await runUntilAnswered(() => this.closedEditsPass(scope), {
        isCurrent: () => scope.isCurrent() && this.enabled,
        wait: (attempt) => new Promise((resolve) => setTimeout(resolve, enableRetryDelayMs(attempt))),
      });
    } finally {
      this.closedEditsRunning = false;
    }
  }

  /** Registered folders still on disk that a `tree` event named: their files
   *  may be other files now (a swap), which no file event reported. */
  private presentFolderSweeps = new Set<string>();

  /**
   * After a folder-move drain: the mapped notes under a registered folder that
   * a `tree` event named while it was still there. A whole directory moved is
   * ONE event, so a path under a folder that stayed can hold other bytes now
   * (`mv A t; mv B A; mv t B`) and no file event says so; the watcher re-hashed
   * the index rows under it and the closed-app pass pushes what drifted from
   * its disk base, with every gate it applies (view-only, equal to the CRDT,
   * the open note, empty files). Run after the drain, never before: a rotation
   * reads B's notes against B's CRDT, and ingesting A's bytes into them first
   * made the rotation unreadable (2026-11-28 five-app swap test: the owner's
   * disk showed both notes swapped while the server and every teammate kept
   * the old text, with no error).
   */
  private async sweepPresentFolders(scope: VaultScope): Promise<void> {
    if (this.presentFolderSweeps.size === 0 || !scope.isCurrent() || this.rootMissing) return;
    if (this.diskDeleteTimer || this.channelDown || this.liveSince == null) return; // the next drain takes them
    const folders = [...this.presentFolderSweeps];
    this.presentFolderSweeps.clear();
    // Two of these may have swapped names: a pull settles that FIRST, so the
    // edit check below reads each note's file where the swap put it.
    if (this.registry.swapCheckOwed?.()) {
      await this.registry.pull();
      if (!scope.isCurrent()) return;
    }
    const under = (p: string) => folders.some((f) => isUnder(p, f));
    this.filesUnderChanged(under);
    await this.closedEditsPass(scope, under);
  }

  /** Resolves false when the pass stopped without an answer (run it again). */
  private async closedEditsPass(scope: VaultScope, only?: (relPath: string) => boolean): Promise<boolean> {
    let answered = true;
    const result = await runClosedAppEdits({
      onUnanswered: () => {
        answered = false;
      },
      isLive: () => this.liveSince != null,
      isCurrent: () => scope.isCurrent() && this.enabled,
      mappedNotes: () => (only ? this.registry.mappedNotes().filter((n) => only(n.relPath)) : this.registry.mappedNotes()),
      listDrift: (entries) => ipc.listDiskDrift(entries, scope.vaultEpoch),
      openDocId: () => this.docStore?.suppressedDoc() ?? null,
      isPermanentFailure: (docId) => this.permanentFailures.has(docId),
      pathForDocId: (docId) => this.registry.pathForDocId(docId),
      readOnlyPaths: this.readOnlyPathCheck,
      // The same per-doc resolver answer the editor's read-only mode comes from.
      canEdit: async (docId) => {
        const token = await api.syncToken(docId);
        return !token.readOnly && token.permission === "edit";
      },
      canEditMany: (docIds) => {
        const vaultId = this.registry.vaultId;
        return vaultId ? api.editableDocs(vaultId, docIds) : Promise.resolve(null);
      },
      docText: (docId) => this.localText(docId),
      fileText: (relPath) => ipc.readNote(relPath, scope.vaultEpoch),
      recordBase: (docId, sha256) => ipc.setDiskBase(docId, sha256, scope.vaultEpoch),
      // Still exactly empty right now, and only from a CRDT that holds text.
      refillEmpty: async (docId, relPath) => {
        if ((await ipc.readNote(relPath, scope.vaultEpoch).catch(() => null)) !== "") return false;
        if (!scope.isCurrent()) return false;
        return this.materializeContent(docId, relPath);
      },
      enqueue: (chunk) => {
        for (const n of chunk) {
          this.emptyEverywhere.delete(n.docId);
          if (!this.localChanges.has(n.docId)) this.localChanges.set(n.docId, n.relPath);
        }
        this.armLocalChangeDrain(scope, 0);
      },
      waitForDrain: () => new Promise<void>((resolve) => this.localDrainWaiters.push(resolve)),
      log: (message) => this.note("info", "closed-app-edits", message),
    });
    if (result && result.queued > 0) {
      if (only) console.info(`[sync] ${result.queued} notes under a folder changed on disk are going out`);
      else this.note("info", "closed-app-edits-done", `Queued ${result.queued} notes edited while closed`);
    }
    return answered;
  }

  /**
   * Supply the editor's lock view (locks + Read-only posture, minus lifts) for
   * the closed-app edits pass. The store owns that state; the sync layer must
   * not import it.
   */
  setReadOnlyPathCheck(check: (() => Promise<(relPath: string) => boolean>) | undefined): void {
    this.readOnlyPathCheck = check;
  }

  private settleLocalDrainWaiters(): void {
    const waiters = this.localDrainWaiters;
    this.localDrainWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /** True once a disk delete would be propagated (tests / diagnostics). */
  isLive(): boolean {
    return this.liveSince != null;
  }

  /**
   * May THIS pass remove files wholesale because they left the readable set?
   *
   * Inbound asks before it lifts its revocation caps (`InboundInput.authoritative`).
   * Two conditions, and both are needed:
   *
   *  - the session is LIVE — vault channel `synced` plus a completed structure
   *    pull — so "absent from the listing" cannot still mean "this device hasn't
   *    caught up yet"; and
   *  - the server itself announced an access change in the last
   *    {@link ACL_AUTHORITY_WINDOW_MS} (`acl-changed` → `reauth`), so the empty
   *    listing is the *answer to something that happened* rather than a listing
   *    that merely came back small.
   *
   * The second condition is what keeps a server-side regression from being
   * destructive. Without it, one bad deploy of the readable-set filter would
   * make every routine pull — and there is one on every reconnect — delete every
   * member's local copies. A change nobody announced is not a revocation; it
   * stays under the ordinary 50% cap and is reported as a refusal instead.
   */
  /** {@link InboundHost.mayRemoveRefusedEmptyFolders}: live, root present. */
  mayRemoveRefusedEmptyFolders(): boolean {
    return this.isLive() && !this.structurePaused();
  }

  /** Is this local note on its way out of the readable set (#408)? */
  private noteIsLeaving(indexId: string, path: string): boolean {
    const mapped = this.registry.getMapping(path)?.docId ?? null;
    if (this.serverRevoked.has(indexId) || (mapped !== null && this.serverRevoked.has(mapped))) return true;
    return this.registry.isHiddenNotePath(path);
  }

  revocationAuthority(): boolean {
    return this.isLive() && aclSignalIsFresh(this.aclChangedAt, Date.now());
  }

  /**
   * WHICH docs this pass may remove past the revocation cap: every doc the
   * server has NAMED in this vault session, whether on a `ready.revoked` list or
   * as a live `drop`. `null` only when it has never named any — an older server,
   * where `reauth` keeps the wholesale lift it always had.
   *
   * A non-null set makes the pass STRICTER, and the strictness is real but
   * modest: `ready.revoked` and the listing absences both come from the SAME
   * server function (`listReadableDocsInVault`), so this is one resolver read
   * twice, at different moments over different transports. It catches a
   * transient or racy short answer on one of them. It does NOT catch a bug
   * inside that function, which would produce both readings together.
   *
   * The answer that could genuinely disagree is `effectivePermission`, and the
   * registry asks it — `POST /api/vaults/:id/access-check` — before it deletes
   * anything the cap lift saved. See `InboundPlan.needsAccessCheck`.
   *
   * Docs the server did NOT name are not exempted from removal; they simply stay
   * under the ordinary 50% cap, which the small residue of a real revocation
   * fits under comfortably.
   *
   * A TRUNCATED `ready.revoked` still contributes its 2000 ids and still
   * narrows: the residue rides the ordinary cap and the next connect names the
   * next batch, so a very large revocation converges over a few connects instead
   * of taking one uncorroborated swing at the whole disk. The largest vaults
   * would otherwise have been the ones with no cross-check at all.
   */
  authoritativeRevoked(): ReadonlySet<string> | null {
    return this.serverRevoked.size === 0 ? null : this.serverRevoked;
  }

  /**
   * The server's resolver contradicted these removals, so forget we were ever
   * told they were revoked. Without this the same ids would be re-offered on
   * every later authoritative pass, each one paying for a round trip to be told
   * the same thing.
   */
  revocationRefused(docIds: string[], listedAt?: number): void {
    for (const docId of docIds) {
      // A listing that started before the server named this doc still showed
      // the access that was then taken away. Read after the naming, it un-named
      // the whole revocation, and the next pass kept every note on disk under
      // the plain safety limit (access removed while its download was landing).
      if (listedAt !== undefined && (this.serverRevokedAt.get(docId) ?? 0) > listedAt) continue;
      this.serverRevoked.delete(docId);
      this.serverRevokedAt.delete(docId);
    }
  }

  accessSignalAt(): number {
    return this.aclChangedAt;
  }

  /** Would an access change reach this computer right now? True while the
   *  vault channel is up and synced once: the server's `acl-changed` /
   *  `revoked` frames then stamp {@link accessSignalAt} within moments.
   *  Dashboards reuse a readable listing longer only while this holds. */
  hearsAccessChanges(): boolean {
    return this.liveSince != null && !this.channelDown;
  }

  /**
   * The inbound plan is about to remove a revoked TREE BINARY from disk.
   *
   * Claims the watcher echo for the delete queue, which otherwise reads "gone
   * from disk, present on the server" as the user deleting the file and answers
   * with `DELETE /api/files/:id` — destroying the owner's copy of something they
   * only stopped sharing. See `BinaryDeleteQueue.suppressNext`.
   */
  suppressBinaryDelete(relPath: string): void {
    // The registry's mark too: the queue's own claim is spent by the FIRST
    // event for the path, and a second report of the same removal must not
    // become a server delete either.
    this.registry.markOwnRemovals?.([relPath]);
    this.binaryDeletes?.suppressNext(relPath);
  }

  /**
   * A revoked tree binary has left this disk.
   *
   * The binary half of {@link noteRemoved}: no doc to drop, no CRDT rows to
   * clear (a binary never entered the pipeline that would hold any), so all that
   * is owed is the sidebar — the row's dot goes now, and the mirror re-reads
   * both listings so nothing tries to download the file back. `registry`
   * already forgot the `files` id, which is what takes it out of the next
   * `hello` and stops the server naming it revoked forever.
   */
  fileRemoved(docId: string, path: string, trashedTo: string | null): void {
    this.tellRemoved(path, "gone");
    this.attachments?.forgetFile(path, docId);
    this.attachments?.scheduleReconcile();
    this.note(
      "warn",
      "revoked",
      trashedTo
        ? `Access to ${path} was removed. A copy is in .context/trash`
        : `Access to ${path} was removed. It was taken off this device`,
      { docId, path },
    );
  }

  /** The signed-in user, used to scope legacy authorship metadata. */
  localUserId(): string | null {
    return this.presence?.id ?? null;
  }

  /**
   * One `drop` frame: the server took this doc out of our readable set while we
   * were connected.
   *
   * Recorded as a NAMED revocation, exactly like a `ready.revoked` entry. It is
   * what makes the live path as narrow as the cold one: the `reauth` that
   * follows announces "access moved" without saying about what, and on its own
   * it would have to lift the cap for everything.
   *
   * No pull is requested here — the `reauth` right behind these frames asks for
   * one, and a burst of drops must not each arm their own.
   */
  handleServerDrop(docId: string, scope: VaultScope): void {
    if (!scope.isCurrent()) return;
    this.serverRevoked.add(docId);
    this.serverRevokedAt.set(docId, Date.now());
  }

  /** Last time held create refusals were re-asked for an access change. */
  private heldReaskAt = 0;
  private heldReaskTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Re-ask held create refusals for an access change: at once when `named` (the
   * change was for this member, or moved what they may read) or when the last
   * re-ask is `HELD_REASK_GAP_MS` old; otherwise once, when that gap is up.
   */
  private reaskHeldRefusals(scope: VaultScope, named: boolean): void {
    const now = Date.now();
    if (named || now - this.heldReaskAt >= HELD_REASK_GAP_MS) {
      if (this.heldReaskTimer) {
        clearTimeout(this.heldReaskTimer);
        this.heldReaskTimer = null;
      }
      this.heldReaskAt = now;
      this.registry.retryHeldRefusals();
      return;
    }
    if (this.heldReaskTimer) return;
    this.heldReaskTimer = setTimeout(() => {
      this.heldReaskTimer = null;
      if (!this.enabled || !scope.isCurrent()) return;
      this.heldReaskAt = Date.now();
      if (this.registry.retryHeldRefusals()) this.handleRegistryChanged("reauth");
    }, HELD_REASK_GAP_MS - (now - this.heldReaskAt));
  }

  /**
   * This user just changed access in this vault (the Access panel saved). The
   * server's `reauth` frame does the same thing when it arrives; this covers
   * the window before it, and a server that does not echo it to the author.
   */
  retryHeldRegistrations(): void {
    const scope = this.scope;
    if (!this.enabled || !scope || !scope.isCurrent()) return;
    if (this.registry.retryHeldRefusals()) this.handleRegistryChanged("reauth");
  }

  /** The server says the vault has room for notes again: send the held-back ones. */
  retryNoteLimitHolds(): void {
    const scope = this.scope;
    if (!this.enabled || !scope || !scope.isCurrent()) return;
    if (this.registry.retryNoteLimitRefusals()) this.handleRegistryChanged("reauth");
  }

  /**
   * The `reauth` frame: the server says access in this vault moved.
   *
   * That statement is what authorises the pull below to act on a loss of access
   * — a listing that shrinks with no such frame behind it is treated as a glitch
   * and stays under the ordinary cap (see {@link revocationAuthority}).
   *
   * What it deliberately does NOT do is clear {@link serverRevoked}. `reauth`
   * goes to every connected client on every ACL change in the vault, including
   * ones that change nothing for this user — a lock toggled on a note they
   * cannot see, a share granted to someone else — and it names nothing. Clearing
   * would let one of those turn a correctly narrow three-note authority into a
   * whole-vault one for the next minute, which is the opposite of what an
   * announcement about something else should do. The docs a live change actually
   * took away arrive as `drop` frames just ahead of this one, and those name
   * themselves ({@link handleServerDrop}).
   */
  handleServerReauth(scope: VaultScope, opts: { readableChanged?: boolean } = {}): void {
    if (!scope.isCurrent()) return;
    // What this user may read moved (a server that says so): the pull below is
    // real news, never braked like a re-pull of other people's access changes.
    if (opts.readableChanged) this.releasePullBrake();
    this.aclChangedAt = Date.now();
    this.note("info", "reauth", "Permissions changed. Re-checking access");
    // An access change can be exactly what was failing: retry everything now.
    this.retryBackoff.clearAll();
    // Re-ask the creates the server refused for access. A change named for this
    // member asks at once; anyone else's access change in the vault (an admin
    // working through the access board sends many) asks at most once per
    // `HELD_REASK_GAP_MS`. Asked on every one, each member's app sent its whole
    // refused batch again every few seconds.
    this.reaskHeldRefusals(scope, opts.readableChanged === true);
    // Two things follow from "the ACL moved". The open note re-mints its token so
    // a view<->edit flip lands live...
    this.current?.refreshAccess();
    // ...and the registry gets re-pulled, because the readable SET may have
    // changed too. That pull is what removes a note this user just lost access to
    // from their disk, and without it the removal would wait for the next
    // structural change or an app restart - long enough to look like the
    // revocation hadn't worked. When the creates refused for access were just
    // released (above), it is also the pass that re-asks them: a grant that
    // lifts the refusal lets those new notes register by themselves.
    // Notes whose push was refused for access are re-asked too: a grant is
    // exactly what lifts that refusal. Rationed per doc, since `reauth` also
    // arrives for changes that grant nothing.
    this.releaseAccessRefusals(scope, { rationed: true });
    this.handleRegistryChanged("reauth");
    // ...and the BINARIES are re-diffed against the server. This is the file
    // half of that same pull, and it has to be asked for separately: the pull
    // plans notes (`planInbound` materializes one the moment access returns),
    // while a `.pdf`/`.docx` comes back only through the blob mirror, which
    // nothing but a local disk event ever scheduled. Without this line a
    // re-granted file sat missing until some unrelated binary changed on disk
    // or the app was restarted, while a re-granted note was back in seconds.
    this.attachments?.scheduleReconcile();
    // ...and the UI's lock overlay refreshes, so the NEXT open of a just-locked
    // note starts read-only from its first frame.
    this.onAclChangedListener?.();
  }

  /**
   * The vault channel's `ready` named docs we hold that we may no longer read.
   *
   * Two effects, and the first is the point of the whole frame: it stamps the
   * ACL-authority clock, so the registry pull that follows is allowed to act on
   * a wholesale loss of access. Unlike the live `reauth` frame this one arrives
   * on EVERY connect, which is what covers a revocation made while this app was
   * closed — until now those files stayed on disk until some unrelated access
   * change happened to announce itself.
   *
   * The second is the pull itself. The channel's own `synced` transition already
   * asks for one, but that is armed AFTER this callback, and asking again costs
   * nothing: `handleRegistryChanged` debounces and both requests fold into the
   * same pass.
   *
   * Public like `handleRegistryChanged` and `handleAttachmentChanged` — all three
   * are "an external signal for this vault arrived", and the vault engine wires
   * this one in `startVaultEngine`. `scope` is the one that engine was started
   * under, deliberately rather than `this.scope`: a frame from a socket left over
   * from the previous vault must not stamp the new vault's authority.
   *
   * `truncated` changes nothing about how the list is used — the 2000 ids it did
   * carry still narrow the pass, and the residue rides the ordinary cap until a
   * later connect names it. Treating truncation as a reason to lift the cap
   * wholesale would have left the biggest revocations as the only ones with no
   * cross-check at all.
   */
  /**
   * `ready.tombstones`: docs this device holds that a teammate DELETED. Fed to
   * the registry as tombstones for the next pull (exactly what the listing's
   * last page would say), and taken OUT of the named-revocation set, so a
   * deletion can never be executed as a revocation (the D1 recovery copy and
   * the server-trash push only happen on the deletion path).
   */
  handleServerTombstones(docIds: string[], scope: VaultScope): void {
    if (!scope.isCurrent() || docIds.length === 0) return;
    for (const docId of docIds) {
      this.serverRevoked.delete(docId);
      this.serverRevokedAt.delete(docId);
    }
    this.registry.noteServerTombstones?.(docIds);
    console.info(`[sync] server says ${docIds.length} doc(s) we hold were deleted`);
    this.handleRegistryChanged("registry-frame"); // a server-stated structural change
  }

  handleServerRevoked(docIds: string[], truncated: boolean, scope: VaultScope): void {
    // A note the sync rules hide is outside sync: what happens to its access
    // changes nothing on this disk (#401).
    docIds = docIds.filter((id) => !this.registry.isParked(id));
    if (!scope.isCurrent() || docIds.length === 0) return;
    this.aclChangedAt = Date.now();
    // Unioned, never replaced: a later connect's list is bounded by whatever is
    // still in the manifest, and a doc already removed from disk has left it.
    // Replacing would quietly widen the authority back out for the rest.
    for (const docId of docIds) {
      if (this.registry.isServerTombstoned?.(docId)) continue;
      this.serverRevoked.add(docId);
      this.serverRevokedAt.set(docId, this.aclChangedAt);
    }
    console.info(
      `[sync] server revoked ${docIds.length} doc(s) we hold${truncated ? " (truncated)" : ""}`,
    );
    this.note(
      "warn",
      "revoked",
      // "item", not "note": the list carries tree binaries too now, and a PDF
      // reported as a note is the kind of small lie that costs a support round.
      `Access to ${docIds.length} ${docIds.length === 1 ? "item" : "items"} was removed`,
    );
    this.handleRegistryChanged("acl-revoked");
    // The cold-start ACL signal, so the binary half is re-diffed on a launch
    // whose `ready` carries an access change — the same reason the live `reauth`
    // asks for one. A pass here also re-publishes the file dots against what the
    // server will actually serve us now.
    this.attachments?.scheduleReconcile();
  }

  /**
   * One watcher `files-changed` BATCH, including the open note's own events
   * (App routes those into its bridge as well, and the uploader's suppressed-doc
   * guard keeps the open note out of the content-push queue).
   *
   * This is what makes an external writer a first-class editor: people open the
   * vault folder in an AI tool (Claude, Cursor, a script) that creates and edits
   * `.md` files directly on disk. Before this hook, those files reached the
   * server only when a human opened each note — or at the next sign-in's full
   * reconcile, which is why "sign out and back in" appeared to find unsynced
   * files. Now:
   *
   *  - a path the registry doesn't map (a NEW note), or any structural change
   *    (`tree`: folders, non-md note files) → the same debounced registry pull a
   *    teammate's change triggers, which registers it and — via `settleAfterPull`
   *    — uploads its content;
   *  - a change to a note we DO map → a debounced content push that diff-merges
   *    the file into the note's CRDT and sends it (`runLocalChangePush`);
   *  - a removal of a mapped, confirmed note in a LIVE session → a real server
   *    delete, after a {@link DISK_DELETE_GRACE_MS} grace window and under a
   *    blast-radius cap (`drainDiskDeletes`). Deleting a note in Finder, or with
   *    `rm`, or by telling an AI to tidy the vault, now means what it says.
   *    Everything that merely LOOKS like a delete for a moment — an editor's
   *    unlink-and-rewrite save, a rename, `git checkout` churn, an unmounted
   *    volume — is filtered inside that window instead.
   */
  /** Registered folders the watcher just saw change while still present. */
  private swapWatch = new Map<string, number>();
  private swapHeld: Array<{ path: string; kind: "modified" | "removed" | "tree"; unchanged?: boolean; gone?: boolean }> = [];
  private swapReplay: Promise<void> | null = null;

  /**
   * Two registered folders changed at once while both stay: maybe they swapped
   * names. A note named alike in both then holds the OTHER note's bytes, and
   * reading them in now (a resident bridge ingests at once) would hand each
   * note the other's text. So file changes under those folders wait for one
   * pull, whose swap check (`registry.pairFolderSwaps`) runs first, and are
   * then replayed against the settled mapping. Returns what goes on now.
   */
  /** Note which registered folders this batch names while still present.
   *  Called by `App.tsx` before the open note reads its file, and again here. */
  noteSwapCandidates(changes: ReadonlyArray<{ path: string; kind: string; gone?: boolean }>): void {
    const now = Date.now();
    for (const [f, at] of this.swapWatch) if (now - at > SWAP_WATCH_MS) this.swapWatch.delete(f);
    if (this.liveSince == null || !this.enabled) return;
    for (const c of changes) {
      if (c.kind === "tree" && c.gone !== true && c.path && this.registry.getFolderId?.(c.path)) {
        this.swapWatch.set(c.path, now);
      }
    }
    // Only two folders changing together can be a swap: one alone costs no check.
    if (this.swapWatch.size >= 2) {
      console.info(`[sync] ${this.swapWatch.size} folders changed together: checking for a swap`);
      this.registry.hintFolderSwapCheck?.();
      this.retireSwapResidents();
    }
  }

  /** Docs retired by {@link retireSwapResidents}, written out once the check settles. */
  private swapRetired = new Set<string>();
  /** Docs whose held update was already logged for the current check. */
  private swapHeldLogged = new Set<string>();

  /** A swap check is due and the folders it watches are fresh. */
  private swapCheckPending(): boolean {
    return this.swapWatch.size >= 2 && this.registry.swapCheckOwed?.() === true;
  }

  /**
   * Background bridges under folders that may have traded names stop touching
   * their files now. Each still names its OLD path, which after a swap holds
   * the other folder's same-named note: a teammate's edit arriving in that
   * second made it write there, its compare-and-swap then merged the other
   * note's text in, and both notes ended up with the wrong text. Retired
   * without a write (their ops are persisted), and written out where they live
   * once the check has settled.
   */
  private retireSwapResidents(): void {
    const store = this.docStore;
    if (!store) return;
    const open = store.suppressedDoc();
    for (const id of store.residentIds()) {
      if (id === open || this.swapRetired.has(id)) continue;
      const p = this.registry.pathForDocId(id);
      if (!p || !this.swapHolds(p)) continue;
      this.swapRetired.add(id);
      void store.releaseWithoutWrite(id).catch((e) => console.warn("[sync] couldn't retire a bridge for the swap check", e));
    }
  }

  /** The registry ran (or gave up) a due swap check: what waited for it goes now. */
  swapCheckSettled(): void {
    const scope = this.scope;
    if (!scope?.isCurrent()) return;
    this.settleParkedDocs(scope, null, 0);
  }

  /** Folder events name no file: the video side looks when mapped files lie there. */
  private filesUnderChanged(under: (relPath: string) => boolean): void {
    if (this.attachments && this.registry.mappedFiles?.().some((f) => under(f.relPath))) {
      this.attachments.scheduleReconcile();
    }
  }

  private writeOutSwapRetired(store: VaultDocStore): void {
    if (this.swapCheckPending()) return;
    this.swapHeldLogged.clear();
    if (this.swapRetired.size === 0) return;
    const ids = [...this.swapRetired];
    this.swapRetired.clear();
    for (const id of ids) void store.writeOut(id).catch((e) => console.warn("[sync] couldn't write a note out after the swap check", e));
  }

  /**
   * A write to `path` waits while a swap check covering it is owed, running or
   * replaying (bounded at 15 s, the hint's own window). The open note's bridge
   * is not a resident `retireSwapResidents` can let go of, and a teammate's
   * edit arriving on its socket in that window was written at its old path,
   * over the other folder's same-named note, whose text the compare-and-swap
   * then merged in. Null: write now.
   */
  swapWriteHold(path: string): Promise<void> | null {
    const waiting = () => this.swapHolds(path) && (this.swapCheckPending() || this.swapReplay != null);
    if (!waiting()) return null;
    return (async () => {
      const until = Date.now() + 15_000;
      while (waiting() && Date.now() < until) await new Promise<void>((r) => setTimeout(r, 100));
    })();
  }

  /** Is a change to this path held for the swap check? (The open note's own
   *  read waits too: `afterSwapCheck`.) */
  swapHolds(path: string): boolean {
    return this.swapWatch.size >= 2 && [...this.swapWatch.keys()].some((f) => isUnder(path, f));
  }

  private afterSwap: Array<() => void> = [];
  /** Run once the held changes have been replayed (at once when none are). */
  afterSwapCheck(fn: () => void): void {
    this.afterSwap.push(fn);
    setTimeout(() => {
      if (!this.swapReplay) this.afterSwap.splice(0).forEach((f) => f());
    }, 0);
  }

  private holdForSwapCheck<C extends { path: string; kind: "modified" | "removed" | "tree"; gone?: boolean }>(
    scope: VaultScope,
    changes: ReadonlyArray<C>,
  ): C[] {
    this.noteSwapCandidates(changes);
    if (this.swapWatch.size < 2) return [...changes];
    const watched = [...this.swapWatch.keys()];
    const held: C[] = [];
    const rest: C[] = [];
    for (const c of changes) {
      if (c.kind === "modified" && watched.some((f) => isUnder(c.path, f))) held.push(c);
      else rest.push(c);
    }
    if (held.length === 0) return rest;
    this.swapHeld.push(...held);
    if (!this.swapReplay) {
      this.swapReplay = (async () => {
        try {
          // Bounded: a pull that can't run (paused, offline) never strands them.
          await Promise.race([this.registry.pull(), new Promise<void>((r) => setTimeout(r, 10_000))]);
        } catch {
          // the replay below still runs: nothing held is ever dropped
        }
        this.swapReplay = null;
        this.swapWatch.clear();
        const replay = this.swapHeld.splice(0);
        if (replay.length > 0 && scope.isCurrent()) this.handleLocalFilesChanged(replay);
        if (scope.isCurrent()) this.afterSwap.splice(0).forEach((f) => f());
        else this.afterSwap.length = 0;
      })();
    }
    return rest;
  }

  handleLocalFilesChanged(
    changes: ReadonlyArray<{
      path: string;
      kind: "modified" | "removed" | "tree";
      /** The indexer found the file's sha256 equal to the index's — the bytes did
       *  not move (`ipc.FileChanged.unchanged`). Bookkeeping still runs; the push
       *  does not. Never set on `removed`/`tree`. */
      unchanged?: boolean;
      /** The path left the disk (`ipc.FileChanged.gone`). On `tree` it is what
       *  tells the old half of a folder move from the new one (#221). */
      gone?: boolean;
    }>,
  ): void {
    const scope = this.scope;
    if (!this.enabled || !scope || !scope.isCurrent()) {
      // A local-only vault syncs nothing, but its root can still vanish, and
      // the watcher saying so is the moment to find out (#228).
      if (changes.some((c) => c.path === "" && c.kind === "tree" && c.gone === true)) {
        void this.checkVaultRoot();
      }
      return;
    }
    // The vault root itself vanished (#221): Rust reports it as one entry for
    // the empty path and plans nothing else. Every other batch still asks the
    // disk, cheaply and off the hot path, because a renamed root may report
    // nothing at all — and a vault already known to be gone takes no events.
    if (this.rootMissing) return;
    const rootGone = changes.some((c) => c.path === "" && c.kind === "tree" && c.gone === true);
    void this.checkVaultRoot(scope);
    if (rootGone) return;
    // Binaries are the blob mirror's business and nothing of this path's.
    // `App.tsx` already routes them to `handleAttachmentChanged`; this is the
    // same rule stated where the damage would be done, because everything below
    // reads an unmapped file as "a note nobody registered yet" — which is how a
    // `.docx` in a folder used to earn a registry pull per watcher event, and
    // would earn a `notes` row the moment anything downstream stopped checking.
    changes = changes.filter((c) => !routesToAttachmentSync(c.path));
    if (changes.length === 0) return;
    if (changes.some((c) => c.kind !== "modified" || !this.registry.getMapping(c.path))) {
      this.structureChangedAt = Date.now();
    }
    changes = this.holdForSwapCheck(scope, changes);
    if (changes.length === 0) return;
    // ONE registry pull for the whole batch, however many items ask for it. The
    // watcher already debounces into batches, and an AI writing 200 new files
    // used to re-enter `handleRegistryChanged` 200 times per batch — 200 timer
    // teardowns for the single pull that was always going to happen.
    let pullRegistry = false;
    // A real file (note or tree binary) asked for the pull, not only a folder
    // `tree` event (which is what a self-echo looks like): kept responsive
    // under the idle-pull brake.
    let pullFileChange = false;
    let queuedDelete = false;
    // REMOVALS FIRST, in their own pass. The watcher sorts a batch by path, so
    // whether a rename's `removed` half arrives before its `modified` half is
    // pure alphabetical luck ("New.md" sorts before "Old.md") — and the second
    // pass below decides what a `modified` means by asking whether a delete is
    // pending. Deciding that against half a batch is how an external rename
    // would randomly propagate as a delete plus a brand-new note.
    let forgotHeld = false;
    for (const { path: relPath, kind, gone } of changes) {
      // A new note or folder the server refused for access left the disk:
      // nothing is stranded there any more (see `VaultRegistry.heldRefused`).
      if (
        (kind === "removed" || (kind === "tree" && gone === true)) &&
        this.registry.forgetHeldRefusal?.(relPath)
      ) {
        forgotHeld = true;
      }
      // A registered folder that is no longer on disk: the old half of a folder
      // moved outside the app, or a folder removed as ONE event (Finder's Move
      // to Trash is a rename). Held for the drain, which pairs it with a folder
      // that appeared (#221); on its own it changes nothing it did not before.
      if (kind === "tree" && gone === true) {
        // A folder the registry removed itself (an access change, a teammate's
        // delete) is not one the user deleted on disk.
        if (relPath && this.registry.getFolderId?.(relPath) && !this.registry.isOwnRemoval?.(relPath)) {
          this.goneFolders.set(relPath, Date.now());
          this.armDiskDeleteDrain(scope, DISK_DELETE_GRACE_MS);
          queuedDelete = true;
          // The pull this used to trigger runs after the drain instead.
          this.pullAfterDiskDeletes = true;
        }
        continue;
      }
      if (kind !== "removed") continue;
      if (this.queueDiskDelete(scope, relPath)) queuedDelete = true;
    }
    // No pull follows an unregistered file's removal, so re-judge the finished
    // run here or the pill and banner keep counting a file that is gone.
    if (forgotHeld && !this.contentRunInFlight() && this.progress?.snapshot().phase === "error") {
      this.completeRun(scope);
    }
    for (const { path: relPath, kind, unchanged, gone } of changes) {
      if (kind === "removed") continue; // handled above
      if (kind === "tree") {
        // Folders are NOT handled here, deliberately.
        //
        // `notify` is configured for file-level events, so removing a folder full
        // of notes reports the notes themselves and each one arrives as its own
        // `removed` above — which is also the only way the blast-radius cap can
        // see how much actually disappeared. Driving deletes off the folder event
        // instead would mean expanding a directory into "every note under this
        // prefix", i.e. deciding to delete notes no event ever mentioned.
        //
        // The case that reports ONLY the directory is a folder rename/move, where
        // the children never vanish at all. The removal pass above holds a
        // registered folder that went away, and the drain pairs it with the one
        // that appeared (`drainFolderMoves`, #221) before any pull can register
        // the moved notes as new ones.
        //
        // …unless the directory is one the pull itself just created or removed.
        // That echo is not an external change, and treating it as one is how a
        // pull that (wrongly) created a folder its successor removed became a
        // self-sustaining loop: every pass's own disk write requested the next
        // pass, ~1.5 s apart, for days (#98). The plan bug is fixed too, but no
        // planner asymmetry may ever be able to chain pulls through us again.
        if (this.registry.consumeMaterialized(relPath)) continue;
        // A registered folder still there: what is inside may be other files
        // now (see `sweepPresentFolders`), checked once the drain has run.
        if (gone !== true && relPath && this.registry.getFolderId?.(relPath) && this.liveSince != null) {
          this.presentFolderSweeps.add(relPath);
          if (!this.diskDeleteTimer) this.armDiskDeleteDrain(scope, DISK_DELETE_GRACE_MS);
        }
        // A path that APPEARED and that no registered folder owns yet: possibly
        // the new half of a folder move. Recorded either way; the drain checks
        // that it really is a folder before pairing anything with it.
        if (gone !== true && relPath && !this.registry.getFolderId?.(relPath)) {
          this.folderCandidates.set(relPath, Date.now());
          if (this.goneFolders.size > 0 || this.pendingDiskDeletes.size > 0) queuedDelete = true;
        }
        if (gone === true && this.goneFolders.has(relPath)) continue; // held above
        pullRegistry = true;
        continue;
      }
      // Our own materialized placeholder echoing back. NOT an external edit:
      // pushing it is how a 0-byte file came to be merged into a populated doc
      // as a delete-all (#93). Only an unchanged event may spend the claim as
      // an echo. If a user edits before that echo is delivered (or the watcher
      // coalesces both writes), `unchanged: false` is real new data and must
      // clear placeholder provenance and enter the normal upload path.
      const materializedEcho = this.registry.consumeMaterialized(relPath);
      if (materializedEcho && unchanged === true) continue;
      // New bytes at a path with a delete pending: the second half of an atomic
      // save, or a rename-back. The delete is off — this single line is what
      // makes third-party editors safe.
      this.cancelDiskDelete(relPath);
      this.releaseFromDeleteDecision(relPath);
      const mapping = this.registry.getMapping(relPath);
      if (!mapping) {
        // Possibly the arrival half of a rename whose departure half is pending.
        // Recorded either way; `drainDiskDeletes` decides by content hash.
        // Only the path an own move put a file ONTO is skipped (a conflict
        // copy, the name a followed move gave the note): pairing it renamed a
        // teammate's note on the server. The name a move took a file FROM is
        // the person's again at once, like `queueDiskDelete`: a note a
        // teammate moved and this person moved straight back must pair as a
        // rename, or its old path went out as a delete for everyone and the
        // words came back as a new note (2026-11-28 five-app test).
        const ownMoveTarget =
          this.registry.isOwnMove?.(relPath) === true && this.registry.isOwnMoveSource?.(relPath) !== true;
        if ((this.pendingDiskDeletes.size > 0 || this.goneFolders.size > 0) && !ownMoveTarget) {
          this.renameCandidates.set(relPath, Date.now());
          queuedDelete = true; // hold the pull until the drain has decided
        }
        pullRegistry = true;
        pullFileChange = true; // a real file, not a folder echo
        continue;
      }
      // Belt and braces with the uploader's own `skip`: the open note's editor
      // session owns its provider, and its bridge already ingests watcher events.
      if (this.docStore?.suppressedDoc() === mapping.docId) continue;
      // Same bytes as the index already held, so there is nothing new to send
      // (#155). Everything ABOVE this line still ran, and each of those lines is
      // kept deliberately:
      //  - `consumeMaterialized`: the one-echo-per-materialized-path contract is
      //    spent by the event, not by what the event turned out to contain — a
      //    placeholder's echo IS an unchanged `modified`, and leaving the claim
      //    unspent would make the note's FIRST real edit look like an echo;
      //  - `cancelDiskDelete`: an editor that saves by unlinking and rewriting
      //    identical bytes (a revert, a `git checkout` back to HEAD) still owes
      //    its pending delete a cancellation — the delete is real, the rewrite
      //    is what proves the file is still there;
      //  - the unmapped branch: a file nobody maps still has to be REGISTERED,
      //    however old its bytes are. "Unchanged" says the index knew them, not
      //    that the server does.
      // What an unchanged entry must never do is queue an upload: no verdict to
      // clear, no drain to arm, no resident doc to re-ingest, and no log line —
      // an idle vault emitting these by the hundred used to read as work.
      if (unchanged) continue;
      // The file has new bytes, so two verdicts about its OLD bytes are void: an
      // empty placeholder may now hold text, and an oversized file may have been
      // trimmed under the ceiling. Both get a fresh push.
      this.emptyEverywhere.delete(mapping.docId);
      this.unhydratedPlaceholders.delete(mapping.docId);
      this.registry.clearUnhydratedPlaceholder?.(mapping.docId);
      this.permanentFailures.delete(mapping.docId);
      this.retryBackoff.clear(mapping.docId);
      this.invalidatedFailures.delete(mapping.docId);
      if (this.localChanges.size === 0) this.localQueuedAt = Date.now();
      this.localChanges.set(mapping.docId, relPath);
      this.note("info", "push-queued", "Changed on disk while closed. Checking it against the server", {
        docId: mapping.docId,
        path: relPath,
      });
      this.armLocalChangeDrain(scope, this.externalEditDelay());
      // A doc resident in the hot tier has a LIVE bridge, and its next egest (a
      // remote update landing) would overwrite the file's new bytes before the
      // drain runs — merge them into the doc NOW. A genuine merge goes into the
      // diverged set: the drain's own ingest will then find file == doc, and only
      // this marker tells it the doc still holds unsent ops.
      const resident = this.docStore?.peekResident(mapping.docId);
      if (resident) {
        void resident
          .ingestNow()
          .then((changed) => {
            if (changed && scope.isCurrent()) this.markDiverged(mapping.docId);
          })
          .catch((e) => console.warn("[sync] resident ingest failed", e));
      }
    }
    if (pullRegistry) {
      // A pull that runs BEFORE the drain would register the new half of a
      // rename as a brand-new note — a second doc_id for the same file, and a
      // 0-byte ghost materialized back at the old path. The drain re-arms it.
      if (queuedDelete) this.pullAfterDiskDeletes = true;
      else this.handleRegistryChanged("watcher", { fileChange: pullFileChange });
    }
  }

  /**
   * A `.md` vanished. Queue it as a candidate delete, and say whether we did.
   *
   * Four gates, each of which is a way to destroy something that must not be
   * destroyed:
   *  - unmapped ⇒ the server has no note to delete;
   *  - not `isPushed` ⇒ this device never confirmed the content upstream, so the
   *    only copy of that work may be local (the same rule the inbound trash
   *    executor applies before it takes a file away);
   *  - not live ⇒ startup, where a missing file means "the disk isn't ready",
   *    not "the user deleted it" (see {@link liveSince});
   *  - no session/scope ⇒ nothing to propagate to.
   */
  private queueDiskDelete(scope: VaultScope, relPath: string): boolean {
    if (this.liveSince == null) return false;
    // The registry removed this file itself: a revocation or a teammate's
    // delete applied here, never this user deleting it (#419, #420).
    if (this.registry.isOwnRemoval?.(relPath)) return false;
    // The registry moved this file AWAY from here itself (a same-path conflict
    // copy, a refused rename put back): the path is still the teammate's note
    // or about to hold the file again. Neither a delete nor half of a rename —
    // pairing it renamed their note on the server. The path a move put a file
    // ONTO is not skipped: deleting it right after is a real delete.
    if (this.registry.isOwnMoveSource?.(relPath) ?? this.registry.isOwnMove?.(relPath)) return false;
    // The file a move put here is gone again: a later arrival here is the
    // person's own (a move straight back), so it may pair as a rename.
    this.registry.releaseOwnMoveTarget?.(relPath);
    const mapping = this.registry.getMapping(relPath);
    if (!mapping) {
      // Inside a folder that just moved on disk, before the move is paired: the
      // note is still mapped at its old path. Dropped here, the next pull wrote
      // it back as an empty file and the delete was lost.
      if (this.pairingFolders || this.goneFolders.size > 0 || this.diskDeleteDrainsInFlight > 0) {
        if (this.removedWhilePairing.size > 50_000) this.removedWhilePairing.clear();
        this.removedWhilePairing.set(relPath, Date.now());
      }
      return false;
    }
    if (!(this.registry.serverHoldsContent?.(mapping.docId) ?? this.registry.isPushed(mapping.docId))) {
      console.info(
        `[sync] ${relPath} was deleted on disk but its content was never confirmed on the server — not propagating`,
      );
      return false;
    }
    this.pendingDiskDeletes.set(mapping.docId, { relPath, seenAt: Date.now() });
    this.pendingDeleteByPath.set(relPath, mapping.docId);
    this.armDiskDeleteDrain(scope, DISK_DELETE_GRACE_MS);
    return true;
  }

  /** The file is back at `relPath` — drop any delete pending for it. */
  private cancelDiskDelete(relPath: string): void {
    const docId = this.pendingDeleteByPath.get(relPath);
    if (docId === undefined) return;
    this.pendingDeleteByPath.delete(relPath);
    this.pendingDiskDeletes.delete(docId);
    // The file is back: anything held for it applies there now.
    const scope = this.scope;
    if (scope?.isCurrent()) this.settleParkedDocs(scope, null, 0);
  }

  private armDiskDeleteDrain(scope: VaultScope, delayMs: number): void {
    if (this.diskDeleteTimer) clearTimeout(this.diskDeleteTimer);
    this.diskDeleteTimer = setTimeout(() => {
      this.diskDeleteTimer = null;
      if (!scope.isCurrent()) return;
      void this.drainDiskDeletes(scope)
        .catch((e) => console.warn("[sync] disk delete drain failed", e))
        .then(() => this.sweepPresentFolders(scope))
        .catch((e) => console.warn("[sync] present-folder sweep failed", e));
    }, delayMs);
  }

  /**
   * Propagate the disk deletes that survived their grace window.
   *
   * Ordered so that nothing irreversible happens before everything reversible:
   *
   *   1. re-verify on DISK. The watcher's report is seconds old; anything that
   *      put the file back (a save, a checkout, a re-create) wins.
   *   2. cap the blast radius (see {@link diskDeleteCap}) — as early as the
   *      numbers allow, which is BEFORE any per-note work. A batch that cannot
   *      fit under the cap however the renames pair off is abandoned here, so an
   *      unmounted volume costs one pooled existence check and nothing else.
   *   3. pair renames. A pending delete whose text hashes equal to an unmapped
   *      file that appeared in the same window IS that file: the mapping moves
   *      (`registry.renamePath` + `ipc.rebindNoteId`) and no delete happens, so
   *      the doc_id — and with it the note's history and its backlinks —
   *      survives a rename done outside the app. Then the cap again, on what the
   *      pairing actually left.
   *   4. tell the server — `registry.deletePath`, or `registry.deletePaths` once
   *      the batch is worth a request of its own (see
   *      {@link SyncManager.propagateDiskDeletes}). Either way it is the SAME
   *      soft delete the sidebar's delete makes (the row, doc_id and Yjs state
   *      survive) and the same broadcast, so every teammate's device removes its
   *      own copy through the existing inbound path. Never `ipc.deletePath`: the
   *      file is already gone, and the registry bookkeeping this does is what
   *      stops the next pull materializing the path back as a ghost.
   */
  private async drainDiskDeletes(scope: VaultScope): Promise<void> {
    if (!this.enabled || !scope.isCurrent()) return;
    // Offline: decide nothing and drop nothing. The pending maps stay as they
    // are (which also keeps the registry pull waiting, see
    // `pullAfterDiskDeletes`), and the drain runs again the moment the channel
    // is back, ahead of the reconnect pull.
    if (this.channelDown) {
      this.deletesAwaitChannel = true;
      return;
    }
    // Two present folders may have swapped names: the pull that settles it
    // goes first, or their notes would leave one by one as moves (bounded by
    // `swapCheckOwed`'s 15 s).
    if (this.registry.swapCheckOwed?.()) {
      void this.registry.pull().catch(() => undefined);
      this.armDiskDeleteDrain(scope, 1000);
      return;
    }
    // A path the registry removed itself never leaves as a user delete, however
    // it got here (the second rail behind `queueDiskDelete`, #419).
    const ownRemoval = (relPath: string) => this.registry.isOwnRemoval?.(relPath) === true;
    let pending = [...this.pendingDiskDeletes]
      .map(([docId, e]) => ({ docId, relPath: e.relPath }))
      .filter((p) => !ownRemoval(p.relPath));
    this.pendingDiskDeletes.clear();
    this.pendingDeleteByPath.clear();
    for (const p of pending) this.drainingDocs.add(p.docId);
    // Notes under a vanished folder too: a resident bridge keeps the path it
    // was promoted at, so it is retired with the drained notes at the end.
    const goneAtStart = [...this.goneFolders.keys()];
    // Whether this drain decides any NOTE delete, or only asks again whether a
    // folder whose notes already went is empty yet (see binaryBesideNoteDeletes).
    this.drainDecidesNotes = pending.length > 0 || goneAtStart.some((f) => !this.goneFolderAttempts.has(f));
    const underGone =
      goneAtStart.length === 0
        ? []
        : this.registry
            .mappedNotes()
            .filter((n) => goneAtStart.some((f) => isUnder(n.relPath, f)))
            .map((n) => n.docId);
    for (const id of underGone) this.drainingDocs.add(id);
    const drained = [...new Set([...pending.map((p) => p.docId), ...underGone])];
    let candidates = [...this.renameCandidates.keys()];
    this.renameCandidates.clear();
    const goneFolders = [...this.goneFolders.keys()].filter((f) => !ownRemoval(f));
    this.goneFolders.clear();
    /** Vanished registered folders this drain may remove from the server once
     *  their contents are gone (see {@link propagateGoneFolders}): not the ones
     *  paired as moves, and none at all for a refused or held window. */
    let foldersToRemove: string[] = goneFolders;
    let folderStep = false;
    const folderCandidates = this.takeFolderCandidates();
    /** sha256 of files this drain already read itself (folder candidates that
     *  the index has not seen yet), for the per-note pairing below. */
    let knownShas = new Map<string, string>();
    this.diskDeleteDrainsInFlight++;
    try {
      // 0. The vault root is still a folder (#221). A root that vanished makes
      //    every path below read as deleted; nothing here may act on that.
      if (!(await this.checkVaultRoot(scope))) return;
      if (!scope.isCurrent()) return;
      folderStep = true;

      // 0b. Folder moves (#221), BEFORE anything per-note: a registered folder
      //     that vanished paired with an unregistered one that appeared.
      if (goneFolders.length > 0 && folderCandidates.length > 0) {
        this.pairingFolders = true;
        let out: Awaited<ReturnType<SyncManager["drainFolderMoves"]>>;
        try {
          out = await this.drainFolderMoves(goneFolders, folderCandidates, scope);
        } finally {
          this.pairingFolders = false;
        }
        if (!scope.isCurrent() || this.rootMissing) return;
        // Removed inside the new folder while the move was being paired: mapped
        // there now, so they are judged in this drain like any other delete.
        if (this.removedWhilePairing.size > 0) {
          const late = [...this.removedWhilePairing.keys()].filter((p) => out.movedTo.some((t) => isUnder(p, t)));
          this.removedWhilePairing.clear();
          const lateSet = new Set(late);
          for (const p of late) this.queueDiskDelete(scope, p);
          for (const [docId, e] of [...this.pendingDiskDeletes]) {
            if (!lateSet.has(e.relPath)) continue;
            this.pendingDiskDeletes.delete(docId);
            this.pendingDeleteByPath.delete(e.relPath);
            this.drainingDocs.add(docId);
            pending.push({ docId, relPath: e.relPath });
          }
        }
        foldersToRemove = foldersToRemove.filter((g) => !out.movedFrom.some((f) => isUnder(g, f)));
        pending = pending.filter((p) => !out.movedFrom.some((f) => isUnder(p.relPath, f)));
        candidates = candidates.filter((c) => !out.movedTo.some((t) => isUnder(c, t)));
        const pendingIds = new Set(pending.map((p) => p.docId));
        for (const e of out.fallbackDeletes) {
          if (!pendingIds.has(e.docId)) pending.push(e);
        }
        const candidateSet = new Set(candidates);
        for (const c of out.fallbackCandidates) if (!candidateSet.has(c)) candidates.push(c);
        knownShas = out.fileShas;
      }
      if (pending.length === 0) return;

      // 1. Still gone? Pooled: on a bulk delete this is N IPC calls, and they
      //    are independent questions about independent paths.
      const stillGone: Array<{ docId: string; relPath: string } | null> = new Array(
        pending.length,
      ).fill(null);
      await runPool(
        pending,
        async (item, index) => {
          let missing = false;
          try {
            missing = !(await ipc.noteExists(item.relPath, scope.vaultEpoch));
          } catch {
            missing = false; // couldn't ask ⇒ never assume a delete
          }
          if (missing) stillGone[index] = item;
        },
        // Order is preserved by the index, not by the pool: the drain's
        // reporting (and the rename pairing below) reads in watcher order.
        { concurrency: REGISTRY_CONCURRENCY, shouldStop: () => !scope.isCurrent() },
      );
      if (!scope.isCurrent()) return;
      let gone = stillGone.filter((x): x is { docId: string; relPath: string } => x != null);
      if (gone.length === 0) return;

      // 1b. Moved INTO a folder the vault's sync rules hide (#401), e.g. in
      //     Finder: the watcher never reports the new half as a change, only as
      //     `ignored`. Same text there ⇒ the note is parked, never deleted for
      //     everyone; the server copy stays where it was for the team.
      if (this.recentIgnored.size > 0) {
        const hidden = await this.hiddenArrivals(scope);
        if (!scope.isCurrent()) return;
        if (hidden.size > 0) {
          const kept: typeof gone = [];
          for (const item of gone) {
            const text = await this.docText(item.docId, item.relPath);
            if (!scope.isCurrent()) return;
            // An empty note pairs with an empty hidden file too: a wrong pairing
            // only keeps the server copy, the safe direction.
            const sha = text == null ? null : await sha256Hex(text);
            const to = sha ? hidden.get(sha)?.shift() : undefined;
            if (sha && to) {
              this.registry.parkMovedOut(item.docId, item.relPath, to);
              this.tellMovedToHidden(item.relPath);
              continue;
            }
            kept.push(item);
          }
          gone = kept;
          if (gone.length === 0) return;
        }
      }

      // 2. Blast radius FIRST (see {@link diskDeleteCap}) — but ONLY for a
      //    window that carries no rename candidates at all.
      //
      //    The late check (after step 3) is the real one. This early twin exists
      //    for the worst shape in the whole drain: an unmounted volume used to
      //    pay for N CRDT hydrations (a `load_yjs_state` IPC, a full decode and a
      //    demote apiece) and N `get_note_meta` calls, and THEN the batch was
      //    refused — maximum cost, zero result. An unmount, a `rm -rf` or a
      //    `git clean` produces pure disappearance and NOTHING new on disk, so
      //    `unpaired.size === 0` is exactly that shape and the perf win is intact.
      //
      //    It must NOT fire when a rename could be in play. `drainDiskDeletes`
      //    has already destructively drained `renameCandidates` at the top, so
      //    returning here would throw those candidates away for good: the renamed
      //    files would sit at new paths with no mapping while the registry still
      //    maps the old ones, and the next pull would re-materialize 150 ghosts
      //    at the old paths AND register the new paths as brand-new doc_ids —
      //    the 2026-08-25 fork shape, reached from an ordinary branch switch.
      //    A window WITH candidates therefore always falls through to step 3, so
      //    every pairing gets its `registry.renamePath` + `ipc.rebindNoteId` and
      //    keeps its doc_id, and only what the pairing actually left is judged.
      //    (That also keeps the refusal's count honest — see
      //    {@link SyncManager.refuseBulkDiskDelete}: it never reports a note that
      //    was moved, not deleted.)
      const cap = diskDeleteCap(this.registry.mappedNotes().length);
      const unpaired = new Set(candidates);
      if (unpaired.size === 0 && gone.length > cap) {
        folderStep = false;
        await this.holdBulkDiskDelete(gone, cap, scope);
        return;
      }

      // 3. Renames. Each candidate pairs with at most one pending delete.
      const deletes: Array<{ docId: string; relPath: string }> = [];
      if (unpaired.size === 0) {
        // Nothing appeared in this window, so nothing can pair. The source file
        // is already gone and its text is not retained elsewhere.
        deletes.push(...gone);
      } else {
        // The index rows for everything that appeared, in ONE pooled pass rather
        // than a nested serial loop per pending delete (`matchRename` used to
        // re-ask for every candidate, for every deleted note).
        const metas = await this.candidateMetas(unpaired, scope);
        if (!scope.isCurrent()) return;
        // Files under a folder that moved in one event were never indexed by
        // the watcher, so their rows carry no hash; the folder pass read them.
        for (const [path, sha] of knownShas) {
          if (!unpaired.has(path) || metas.get(path)?.sha256) continue;
          metas.set(path, { ...(metas.get(path) ?? {}), path, sha256: sha } as ipc.NoteMeta);
        }
        // Texts first: an EMPTY note pairs only when it is the window's one
        // empty delete against its one empty candidate (`pickUniqueEmptyRename`
        // — every empty file hashes the same, so the hash alone names none).
        const movedTo = await this.indexedElsewhere(gone, unpaired, metas, scope);
        if (!scope.isCurrent()) return;
        // Those files are spoken for: never another note's rename.
        for (const to of movedTo.values()) unpaired.delete(to);
        for (const c of [...unpaired]) {
          const id = metas.get(c)?.id;
          if (id && this.registry.pathForDocId(id)) unpaired.delete(c);
        }
        const texts: Array<string | null> = [];
        for (const item of gone) {
          texts.push(movedTo.has(item.docId) ? null : await this.docText(item.docId, item.relPath));
          if (!scope.isCurrent()) return;
        }
        const emptyGone = texts.filter((t) => t === "").length;
        for (const [i, item] of gone.entries()) {
          const text = texts[i];
          // The index followed the file itself (`note_file_identity`: same
          // filesystem identity, now at a new path): that is a move whatever
          // the text became, e.g. a script that moves a note and rewrites it in
          // the same breath (#410). Text matching alone deleted those notes on
          // the server and then removed the moved files with them.
          const renamedTo = movedTo.get(item.docId) ??
            (text == null
              ? null
              : ((text === ""
                  ? pickUniqueEmptyRename(item.relPath, emptyGone, unpaired, (p) => metas.get(p)?.sha256)
                  : null) ?? (await this.matchRename(text, item.relPath, unpaired, metas, scope))));
          if (!scope.isCurrent()) return;
          if (renamedTo) {
            unpaired.delete(renamedTo);
            await this.applyDiskRename(item.docId, item.relPath, renamedTo, scope);
            if (!scope.isCurrent()) return;
            continue;
          }
          deletes.push({ docId: item.docId, relPath: item.relPath });
        }
      }
      if (deletes.length === 0) return;

      // …and the same cap again on what the pairing actually left, which is the
      // check this has always made.
      if (deletes.length > cap) {
        folderStep = false;
        await this.holdBulkDiskDelete(deletes, cap, scope);
        return;
      }

      // 4. The user already removed these files from disk. Propagate that final
      //    choice without manufacturing another retained copy. Asked once more
      //    right before the request: the pairing above awaited, and a removal
      //    pass may have started meanwhile.
      const finalDeletes = deletes.filter((d) => !ownRemoval(d.relPath));
      if (finalDeletes.length === 0) return;
      await this.propagateAndForget(finalDeletes, scope);
    } finally {
      if (folderStep && foldersToRemove.length > 0 && scope.isCurrent() && !this.rootMissing) {
        try {
          await this.propagateGoneFolders(foldersToRemove, scope);
        } catch (e) {
          console.warn("[sync] removing deleted folders from the server failed", e);
        }
      }
      this.diskDeleteDrainsInFlight = Math.max(0, this.diskDeleteDrainsInFlight - 1);
      // Updates held while these were judged land now, at the path the drain
      // left them (a rename's new path; a deleted doc no longer resolves).
      // A resident bridge keeps the path it was promoted at, so retire it
      // first: the held update then takes the cold path, which asks the
      // registry and writes at the renamed path, never the old one.
      if (drained.length > 0 && scope.isCurrent()) {
        const store = this.docStore;
        if (store) await Promise.all(drained.map((id) => store.release(id).catch(() => {})));
      }
      for (const id of drained) this.drainingDocs.delete(id);
      if (drained.length > 0 && scope.isCurrent()) this.settleParkedDocs(scope, null, 0);
      // Whatever happened above, a batch that asked for a pull gets one now —
      // unless the vault root is gone, when no pull may run at all.
      if (this.pullAfterDiskDeletes && scope.isCurrent() && !this.rootMissing) {
        this.pullAfterDiskDeletes = false;
        this.handleRegistryChanged("disk-delete-drain");
      }
    }
  }

  /** Does the running disk-delete drain decide any note delete (or only
   *  re-ask a vanished folder that waits for its contents)? */
  private drainDecidesNotes = false;

  /** Retries per vanished folder whose contents were still settling, and when
   *  the first one was made (see {@link goneFolderRetryDelay}). */
  private readonly goneFolderAttempts = new Map<string, { n: number; since: number }>();

  /**
   * The last step of a disk-delete window: a registered folder that vanished
   * from disk (and was not paired as a move) leaves the server too, deepest
   * first, once everything it held is gone. Without this the folder row
   * outlived its notes and files, and every app, the deleting one included,
   * re-created it empty on the next pull.
   *
   * Same rails as the notes: a live session, a folder still missing when the
   * window closes, the blast-radius cap, and a server that removes only an
   * EMPTY folder (`?ifEmpty=1`), so nothing this device did not delete (or
   * cannot see) is ever cascaded away. A folder whose files are still being
   * deleted is asked again a few windows later; a refused one simply stays,
   * and the pull puts it back with whatever kept it.
   */
  private async propagateGoneFolders(tops: readonly string[], scope: VaultScope): Promise<void> {
    if (!this.isLive()) return;
    if (!(await this.serverFeatures()).has(FOLDER_DELETE_IF_EMPTY)) return;
    if (!scope.isCurrent()) return;
    const stillGone: string[] = [];
    for (const top of tops) {
      let exists = true;
      try {
        exists = await ipc.folderExists(`${scope.vaultPath.replace(/[\\/]+$/, "")}/${top}`);
      } catch {
        exists = true; // couldn't ask ⇒ never assume a delete
      }
      if (!exists) stillGone.push(top);
    }
    if (!scope.isCurrent() || stillGone.length === 0) return;
    // Dragged out of the vault (Finder's Move to Trash too), a folder goes as
    // ONE event that names nothing inside: no delete queue ever heard of its
    // notes and files, while the folder waited a minute for them to go. It is no
    // move (the pairing has run), so each is queued like the watcher's own
    // report, notes first: both queues ask the disk and keep their caps.
    const fresh = stillGone.filter((t) => !this.goneFolderAttempts.has(t));
    const inside = (p: string) => fresh.some((t) => isUnder(p, t));
    for (const { relPath } of this.registry.mappedNotes?.() ?? []) {
      if (inside(relPath) && !this.pendingDeleteByPath.has(relPath)) this.queueDiskDelete(scope, relPath);
    }
    for (const { relPath } of this.registry.mappedFiles?.() ?? []) {
      if (inside(relPath) && !this.binaryDeletes?.isPending(relPath)) this.binaryDeletes?.noteChanged(relPath);
    }
    const all = [...new Set(stillGone.flatMap((t) => this.registry.mappedFoldersUnder(t)))]
      // A subfolder the registry removed itself (an access change) is not part
      // of what the user deleted (#419).
      .filter((p) => !this.registry.isOwnRemoval?.(p))
      .sort(
      (a, b) => b.split("/").length - a.split("/").length || b.localeCompare(a),
    );
    if (all.length === 0) return;
    const cap = diskDeleteCap(this.registry.healthInventory().folderPaths.length);
    if (all.length > cap) {
      console.info(`[sync] ${all.length} folders vanished at once; not removing them from the server`);
      return;
    }
    const stayed: string[] = [];
    const busyTops = new Set<string>();
    for (const path of all) {
      if (!scope.isCurrent()) return;
      // A parent of a folder that stayed is not empty on the server either.
      if (stayed.some((s) => isUnder(s, path))) continue;
      const result = await this.registry.deleteVanishedFolder(path);
      if (result === "deleted") {
        this.note("info", "disk-delete", `${path} was deleted on this device and removed from the server`, { path });
        continue;
      }
      if (result === "skipped") continue;
      stayed.push(path);
      if (result === "busy") for (const t of stillGone) if (isUnder(path, t)) busyTops.add(t);
    }
    for (const top of stillGone) {
      if (!busyTops.has(top)) {
        this.goneFolderAttempts.delete(top);
        continue;
      }
      const now = Date.now();
      const prev = this.goneFolderAttempts.get(top);
      const n = (prev?.n ?? 0) + 1;
      const since = prev?.since ?? now;
      const delay = goneFolderRetryDelay(n, now - since);
      if (delay === null) {
        this.goneFolderAttempts.delete(top);
        console.warn(`[sync] ${top}: its contents were still being deleted after ${Math.round((now - since) / 1000)} s; the folder stays on the server`);
        continue;
      }
      this.goneFolderAttempts.set(top, { n, since });
      this.goneFolders.set(top, now);
      this.armDiskDeleteDrain(scope, delay);
    }
  }

  /**
   * Step 4 of the drain, shared with the "Delete for everyone" answer to a held
   * bulk delete: tell the server, then forget everything this device still says
   * about the notes that went.
   */
  private async propagateAndForget(
    deletes: ReadonlyArray<{ docId: string; relPath: string }>,
    scope: VaultScope,
  ): Promise<void> {
    {
      const propagated = await this.propagateDiskDeletes(deletes, scope);
      if (!scope.isCurrent()) return;
      for (const d of propagated) {
        this.note(
          "info",
          "disk-delete",
          `${d.relPath} was deleted on this device and removed from the server for everyone`,
          { docId: d.docId, path: d.relPath },
        );
        this.deletedForTeam.add(d.docId);
        this.onDeletedForTeam?.(d.docId);
        // The OPEN note keeps its bridge deliberately. The editor is still
        // mounted (the banner offers to close it), and destroying the Y.Doc
        // under CodeMirror throws on the next keystroke — which is why the
        // inbound trash path closes the note in the store FIRST. If the user
        // does type into a note they deleted from disk, the egest recreates the
        // file and the next pull registers it as a new note: a resurrection they
        // asked for, with no ghost and nothing lost.
        //
        // Its network PROVIDER is a different matter and must go. The server has
        // just tombstoned this doc, so `POST /api/sync-token` answers 404 for it
        // from now on (`sync-token.ts` filters `deleted_at IS NULL`); the mint
        // fails, the provider's token function falls back to `""`, and the server
        // rejects every connect — a reject/reconnect cycle that outlived the note
        // for as long as it stayed open, flooding the server log with
        // `[onAuthenticate] rejected … (token length 0)` and strobing the sync
        // badge, which follows the open note's provider. `closeCurrent` takes down
        // the DocSync and its awareness only; the bridge, the editor and the
        // banner are untouched.
        if (this.currentDocId === d.docId) this.closeCurrent();
        //
        // Its badge, its queue entries and its empty-doc verdicts all describe a
        // note that no longer exists here.
        this.localChanges.delete(d.docId);
        this.divergedDocs.delete(d.docId);
        this.serverEmpty.delete(d.docId);
        this.serverBehind.delete(d.docId);
        this.emptyEverywhere.delete(d.docId);
        this.permanentFailures.delete(d.docId);
        this.progress?.forgetDoc(d.docId);
      }
      this.progress?.flush();
      await this.registry.flushCheckpoint();
      if (propagated.length > 0 && scope.isCurrent()) this.requestCrdtSweep(scope, { immediate: true });
    }
  }

  /**
   * The doc's current text, from whichever bridge already owns it.
   *
   * Never opens a SECOND bridge for a doc that has one: two bridges on one
   * doc_id both persist, both egest, and their histories merge into doubled
   * text. Falls back to a transient promote (hydrating from the local CRDT log)
   * for a doc nothing holds, and to null when there is no store at all.
   */
  /**
   * Step 4 of the drain: remove from the SERVER the notes already deleted from
   * disk, and answer with the ones that actually went.
   *
   * One request per {@link BATCH_MAX_NOTES} chunk once the batch is worth it
   * ({@link useBulkPath}, 25) — a 500-note `git clean` was 500 serial DELETEs,
   * each re-resolving the permission algebra and each broadcasting a
   * `registry-changed` every peer re-pulled on. Below the threshold the per-note
   * call stays: the saving is sub-second there and a rarely-exercised safety
   * path IS the bug.
   *
   * Both paths make the SAME call the sidebar's Delete makes (a soft delete —
   * never `ipc.deletePath`, the file is already gone) and refuse in the same
   * way: a note the server would not remove keeps its mapping, so the next pull
   * re-materializes it WITH its content rather than leaving a ghost.
   */
  private async propagateDiskDeletes(
    deleted: ReadonlyArray<{ docId: string; relPath: string }>,
    scope: VaultScope,
  ): Promise<Array<{ docId: string; relPath: string }>> {
    const propagated: Array<{ docId: string; relPath: string }> = [];
    if (deleted.length === 0) return propagated;
    const refused = (d: { docId: string; relPath: string }, reason: string, code: string | null) =>
      this.registry.recordFailure({
        kind: "inbound",
        path: d.relPath,
        docId: d.docId,
        reason: `deleted on disk, but the server refused to remove it (${reason})`,
        code,
      });

    if (useBulkPath(deleted.length)) {
      let outcomes;
      try {
        outcomes = await this.registry.deletePaths(deleted.map((d) => d.relPath));
      } catch (e) {
        // `deletePaths` reports per path and does not throw, so this is the
        // registry itself failing. Report every note: none of them went.
        for (const d of deleted) refused(d, reasonOf(e), null);
        return propagated;
      }
      if (!scope.isCurrent()) return propagated;
      const byPath = new Map(outcomes.map((o) => [o.path, o]));
      const putBack: Array<{ docId: string; relPath: string }> = [];
      const viewOnly: Array<{ docId: string; relPath: string }> = [];
      for (const d of deleted) {
        const out = byPath.get(d.relPath);
        if (out?.status === "deleted") {
          propagated.push(d);
          continue;
        }
        if (isNotCreatorCode(out?.code)) {
          putBack.push(d);
          continue;
        }
        if (out?.status === "denied") {
          viewOnly.push(d);
          continue;
        }
        refused(d, out?.reason ?? "the server did not answer for this note", out?.code ?? null);
      }
      await this.putBackNotCreator(putBack, scope);
      await this.putBackNotCreator(viewOnly, scope, VIEW_ONLY_DELETE_MESSAGE);
      return propagated;
    }

    await runPool(
      deleted,
      async (d) => {
        if (!scope.isCurrent()) return;
        try {
          await this.registry.deletePath(d.relPath);
        } catch (e) {
          if (notCreatorCodeOf(e)) {
            await this.putBackNotCreator([d], scope);
            return;
          }
          if (isNoEditDeleteRefusal(e)) {
            await this.putBackNotCreator([d], scope, VIEW_ONLY_DELETE_MESSAGE);
            return;
          }
          // Offline, or the server refused (no edit grant). The mapping is
          // untouched, so a later pull re-materializes the file WITH its
          // content — the delete simply did not happen, which is the honest
          // outcome.
          refused(d, reasonOf(e), null);
          return;
        }
        if (!scope.isCurrent()) return;
        propagated.push(d);
      },
      { concurrency: REGISTRY_CONCURRENCY, shouldStop: () => !scope.isCurrent() },
    );
    return propagated;
  }

  /**
   * A disk delete the server refused on the creator rule (403
   * `delete_not_creator` / `folder_has_others_items`: a member may delete only
   * what they created). The file must not stay gone on this device only, so it
   * is put back from this device's CRDT (`registry.restoreRefusedDelete`), one
   * plain-words reconcile entry is recorded, and the delete is never retried —
   * the mapping was never dropped, so nothing re-registers.
   */
  private async putBackNotCreator(
    items: ReadonlyArray<{ docId: string; relPath: string }>,
    scope: VaultScope,
    why: string = NOT_CREATOR_MESSAGE,
  ): Promise<void> {
    const detail = why === VIEW_ONLY_DELETE_MESSAGE ? VIEW_ONLY_DELETE_DETAIL : NOT_CREATOR_DETAIL;
    for (const d of items) {
      if (!scope.isCurrent()) return;
      await this.registry.restoreRefusedDelete(d.relPath, d.docId, detail);
      this.note(
        "info",
        "disk-delete",
        `${d.relPath} was put back: ${why.charAt(0).toLowerCase()}${why.slice(1)}`,
        { docId: d.docId, path: d.relPath },
      );
    }
  }

  /**
   * Abandon a whole window of disk deletes and say so, loudly and per note.
   *
   * The WHOLE batch, never a prefix: "the disk just lost a fifth of the vault"
   * is never a delete a person meant, and propagating the first `cap` of them
   * would be the same accident with a smaller blast radius. Shared by the two
   * places that can reach the verdict — the cheap bound taken before any per-note
   * work, and the exact count once renames have been paired off.
   */
  private refuseBulkDiskDelete(
    items: ReadonlyArray<{ docId: string; relPath: string }>,
    cap: number,
  ): void {
    console.warn(
      `[sync] ${items.length} notes disappeared from disk at once (cap ${cap}) — not removed from the server`,
      items.map((d) => d.relPath).slice(0, 10),
    );
    toast(
      `${items.length} notes disappeared from disk at once. They were NOT removed from the server. ` +
        `If the folder was unmounted or checked out, reopening the vault restores them.`,
      "error",
    );
    this.note(
      "warn",
      "bulk-delete-refused",
      `${items.length} notes vanished from this folder at once. They were left on the server ` +
        `in case the folder was unmounted or checked out`,
    );
    for (const d of items) {
      this.registry.recordFailure({
        kind: "inbound",
        path: d.relPath,
        docId: d.docId,
        reason:
          `${items.length} notes vanished from disk in one window (cap ${cap}), so they were ` +
          `left on the server deliberately`,
        code: null,
      });
    }
  }

  /**
   * The index rows for every file that appeared in this window, in one pooled
   * pass.
   *
   * `matchRename` asks about the SAME candidate set for every deleted note, so
   * reading them once turns an N×M serial IPC loop into M parallel reads. A row
   * that cannot be read is recorded as `null` (the caller's basename fallback),
   * never skipped, so the map answers for every candidate.
   */
  private async candidateMetas(
    candidates: ReadonlySet<string>,
    scope: VaultScope,
  ): Promise<Map<string, Awaited<ReturnType<typeof ipc.getNoteMeta>>>> {
    const metas = new Map<string, Awaited<ReturnType<typeof ipc.getNoteMeta>>>();
    await runPool(
      [...candidates],
      async (candidate) => {
        try {
          metas.set(candidate, await ipc.getNoteMeta(candidate));
        } catch {
          metas.set(candidate, null);
        }
      },
      { concurrency: REGISTRY_CONCURRENCY, shouldStop: () => !scope.isCurrent() },
    );
    return metas;
  }

  /**
   * Where the index followed each vanished note's FILE to (`note_file_identity`),
   * asked before any text is compared. All of them first: judged one by one, a
   * note took the file of one still waiting its turn. Several new, still empty
   * notes named in the same moment all look alike, and one then got another's
   * name, and its text in place of its own.
   * A file that already left the candidates (a pull met it first) is found too.
   */
  private async indexedElsewhere(
    gone: ReadonlyArray<{ docId: string; relPath: string }>,
    candidates: ReadonlySet<string>,
    metas: ReadonlyMap<string, Awaited<ReturnType<typeof ipc.getNoteMeta>>>,
    scope: VaultScope,
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const waiting = new Map(gone.map((g) => [g.docId, g.relPath] as const));
    for (const c of candidates) {
      const id = metas.get(c)?.id;
      if (id && waiting.delete(id)) out.set(id, c);
    }
    if (waiting.size === 0) return out;
    let rows: ipc.NoteTitle[];
    try {
      rows = await ipc.listNoteTitles(scope.vaultEpoch);
    } catch {
      return out;
    }
    for (const row of rows) {
      const from = waiting.get(row.id);
      if (from === undefined || samePathKey(row.path, from)) continue;
      if (this.registry.getMapping?.(row.path)) continue;
      if (await ipc.noteExists(row.path, scope.vaultEpoch).catch(() => false)) out.set(row.id, row.path);
      if (!scope.isCurrent()) return out;
    }
    return out;
  }

  private async docText(docId: string, relPath: string): Promise<string | null> {
    const open = bridgeManager.currentBridge();
    if (open && open.docId === docId) return open.serialize();
    const store = this.docStore;
    if (!store) return null;
    const resident = store.peekResident(docId);
    if (resident) return resident.serialize();
    try {
      const bridge = await store.promote(docId, relPath, {
        seedFromFile: false, // the file is gone; the CRDT is all there is
        markRecent: false,
        pin: true,
      });
      try {
        return bridge.serialize();
      } finally {
        await store.demote(docId);
      }
    } catch (e) {
      console.warn(`[sync] couldn't read the doc behind ${relPath}`, e);
      return null;
    }
  }

  /**
   * Which candidate path (if any) holds exactly this text?
   *
   * By content hash, against the sha256 the Rust index already computed when it
   * indexed the new file — the watcher indexes a batch BEFORE it emits the event
   * that got us here, so the row is there. A file over the index's size cap
   * stores no hash; those fall back to basename equality, which paired with "a
   * note of the same name vanished in this very window" is decisive enough for
   * the only alternative on offer (delete it and register a twin).
   */
  private async matchRename(
    text: string,
    from: string,
    candidates: Set<string>,
    metas: ReadonlyMap<string, Awaited<ReturnType<typeof ipc.getNoteMeta>>>,
    scope: VaultScope,
  ): Promise<string | null> {
    if (candidates.size === 0) return null;
    const wanted = await sha256Hex(text);
    if (!scope.isCurrent()) return null;
    let byName: string | null = null;
    for (const candidate of candidates) {
      const meta = metas.get(candidate) ?? null;
      if (meta?.sha256) {
        if (meta.sha256 === wanted) return candidate;
        continue;
      }
      // No hash stored (oversized file): basename equality is the only signal.
      if (baseName(candidate) === baseName(from)) byName = candidate;
    }
    return byName;
  }

  /**
   * A rename done outside the app: move the mapping instead of deleting a note.
   *
   * Both halves matter. `registry.renamePath` moves the SERVER row (and the
   * local path map) by doc_id, and `ipc.rebindNoteId` puts that doc_id back on
   * the index row the watcher minted a fresh uuid for. Without the second, the
   * same file carries one identity in `.context/config.json` and another in
   * `index.sqlite`, and the next pass registers it a second time.
   */
  private async applyDiskRename(
    docId: string,
    from: string,
    to: string,
    scope: VaultScope,
  ): Promise<void> {
    console.info(`[sync] ${from} → ${to} (renamed on disk; keeping doc ${docId})`);
    try {
      const res = await this.registry.moveOnServer(from, to);
      if (!res.ok && res.refused) {
        // The server will not take this rename (the person can only view the
        // note, a lock, …). Put the old name back rather than leave a renamed
        // copy the server never heard of beside the note the next pull restores.
        if (scope.isCurrent() && (await this.registry.revertRefusedMove(from, to))) {
          // The index met the file at `to` and may have minted it a fresh
          // id; give the old path its kept id back.
          try {
            await ipc.rebindNoteId(from, docId, scope.vaultEpoch);
          } catch (e) {
            if (!ipc.isVaultMismatch(e)) console.warn(`[sync] couldn't rebind ${from} to ${docId}`, e);
          }
          toast(renameRefusedMessage(from, false, res.code, res.status), "error");
          this.note("warn", "rename-refused", `${to} was renamed back to ${from}: the server refused the rename`, { docId, path: from });
          // Edits made under the refused name came back with the file, but the
          // put-back is an own move, so the watcher never reads them: queue the
          // note like a successful rename does, or they wait for a relaunch.
          if (scope.isCurrent()) {
            this.localChanges.set(docId, from);
            this.armLocalChangeDrain(scope, LOCAL_CHANGE_DEBOUNCE_MS);
          }
        }
        return;
      }
    } catch (e) {
      console.warn(`[sync] couldn't move the mapping ${from} → ${to}`, e);
      return;
    }
    if (!scope.isCurrent()) return;
    try {
      await ipc.rebindNoteId(to, docId, scope.vaultEpoch);
    } catch (e) {
      if (!ipc.isVaultMismatch(e)) console.warn(`[sync] couldn't rebind ${to} to ${docId}`, e);
    }
    if (!scope.isCurrent()) return;
    // The file at the new path may hold edits made in the same breath as the
    // rename, and the note's row moved, so both surfaces need telling.
    this.localChanges.set(docId, to);
    this.note("info", "push-queued", "Renamed on disk. Re-sending it under the new name", {
      docId,
      path: to,
    });
    this.armLocalChangeDrain(scope, LOCAL_CHANGE_DEBOUNCE_MS);
    this.onNotePathChanged?.(docId, from, to);
  }

  // ---- #221: structure changes made outside the app, while it is open ------

  /** Folder candidates seen recently enough to be the new half of a move. */
  private takeFolderCandidates(): string[] {
    const now = Date.now();
    const out: string[] = [];
    for (const [path, seenAt] of this.folderCandidates) {
      if (now - seenAt <= FOLDER_CANDIDATE_TTL_MS) out.push(path);
    }
    this.folderCandidates.clear();
    return out;
  }

  /**
   * Pair registered folders that vanished with unregistered folders that
   * appeared, and apply each pair as ONE server folder move (#221).
   *
   * The rule, per topmost gone folder G (a nested gone folder travels with its
   * parent) against each topmost appeared folder C:
   *  - N = the mapped notes under G, plus the registered tree binaries under it
   *    whose bytes this device last agreed with the server on (`fileBases`,
   *    #266). With N = 0 there is no evidence, and G is left to the pull
   *    exactly as before.
   *  - a note PAIRS when `C/<its sub-path under G>` is a note on disk whose
   *    text hashes (sha256, the same `sha256Hex` the per-note `matchRename`
   *    compares) equal to the doc's current text; a binary pairs when the file
   *    at its sub-path hashes to that agreed base. A binary with no base is no
   *    evidence either way and counts on neither side.
   *  - pairs >= {@link FOLDER_MOVE_MIN_RATIO} x N — or, as before, the notes
   *    alone reach the ratio of the notes — => G moved to C: one
   *    `registry.renamePath(G, C)` (`PATCH /folders/:id`, which keeps every doc
   *    id under it, exactly like a sidebar drag), then every mapped note that
   *    has a file at its sub-path is re-indexed under its KEPT doc id — the
   *    edited-and-moved ones included, and those get a content push. Binaries
   *    under it move with the folder row on the server.
   *  - below the ratio: G's notes are handed to the per-note pairing and then
   *    the delete drain (with every gate `queueDiskDelete` applies), and the
   *    unregistered notes under the other appeared folders become rename
   *    candidates.
   * A move the server refuses changes nothing locally and falls back to
   * today's behaviour (the next pull), never to deletes.
   */
  private async drainFolderMoves(
    goneFolders: readonly string[],
    candidateFolders: readonly string[],
    scope: VaultScope,
  ): Promise<{
    movedFrom: string[];
    movedTo: string[];
    fallbackDeletes: Array<{ docId: string; relPath: string }>;
    fallbackCandidates: string[];
    fileShas: Map<string, string>;
  }> {
    const out = {
      movedFrom: [] as string[],
      movedTo: [] as string[],
      fallbackDeletes: [] as Array<{ docId: string; relPath: string }>,
      fallbackCandidates: [] as string[],
      fileShas: new Map<string, string>(),
    };
    let tree: ipc.TreeNode;
    try {
      tree = await ipc.listTree(scope.vaultEpoch);
    } catch (e) {
      if (!ipc.isVaultMismatch(e)) console.warn("[sync] folder move: couldn't list the vault", e);
      return out;
    }
    if (!scope.isCurrent()) return out;
    const dirs = new Set<string>();
    const notesOnDisk = new Set<string>();
    const walk = (n: ipc.TreeNode) => {
      if (n.isDir) {
        if (n.path) dirs.add(n.path);
        for (const c of n.children ?? []) walk(c);
      } else if (isNoteExt(n.path)) {
        notesOnDisk.add(n.path);
      }
    };
    walk(tree);
    const dirsCi = new Set([...dirs].map((d) => d.toLowerCase()));
    const topmost = (paths: readonly string[]) =>
      paths.filter((p) => !paths.some((q) => q !== p && isUnder(p, q)));
    // Gone for real (a case-only rename is the same folder on macOS), and
    // still registered.
    const gone = topmost(
      goneFolders.filter((g) => !dirsCi.has(g.toLowerCase()) && this.registry.getFolderId?.(g)),
    );
    const unregistered = (d: string) => !this.registry.getFolderId?.(d);
    const tops = topmost(candidateFolders.filter((c) => dirs.has(c) && unregistered(c)));
    // A folder moved into a NEW parent (Finder's "New Folder with Selection",
    // `mkdir -p dst && mv src dst/`) shows up as that parent alone; the moved
    // folder sits below it. Judged against the parent only, nothing matched,
    // every note went over as a separate rename and its binaries stayed behind
    // at the old path on the server (2026-11-28 five-app test). Every
    // unregistered folder under a candidate is a candidate too; the parent
    // still comes first, so a plain rename to it wins a tie.
    const cands = [
      ...new Set([...tops, ...[...dirs].filter((d) => unregistered(d) && tops.some((t) => isUnder(d, t)))]),
    ];
    if (gone.length === 0 || cands.length === 0) return out;

    const mapped = this.registry.mappedNotes();
    // Binaries with an agreed base only: that sha is the proof this device had
    // these very bytes, the same proof the mirror's offline rename asks for.
    const mappedFiles = (this.registry.mappedFiles?.() ?? []).flatMap((f) => {
      const base = this.registry.getFileBase?.(f.fileId) ?? null;
      return base ? [{ ...f, base }] : [];
    });
    /** Local binary sha by path, read once and only when a gone folder holds
     *  binaries; `null` = the disk could not be listed (no binary evidence). */
    let binaryShas: Map<string, string> | null | undefined;
    const localBinaryShas = async (): Promise<Map<string, string> | null> => {
      if (binaryShas !== undefined) return binaryShas;
      try {
        const list = await ipc.listBinaries(scope.vaultEpoch);
        // A big file not read yet says nothing about where it came from.
        binaryShas = new Map(list.flatMap((b) => (b.sha256 ? [[b.relPath, b.sha256] as const] : [])));
      } catch (e) {
        if (!ipc.isVaultMismatch(e)) console.warn("[sync] folder move: couldn't list binaries", e);
        binaryShas = null;
      }
      return binaryShas;
    };
    const docShas = new Map<string, string | null>();
    const docSha = async (docId: string, relPath: string): Promise<string | null> => {
      if (docShas.has(docId)) return docShas.get(docId) ?? null;
      const text = await this.docText(docId, relPath);
      const sha = text == null ? null : await sha256Hex(text);
      docShas.set(docId, sha);
      return sha;
    };
    const fileSha = async (path: string): Promise<string | null> => {
      if (out.fileShas.has(path)) return out.fileShas.get(path) ?? null;
      try {
        const sha = await sha256Hex(await ipc.readNote(path, scope.vaultEpoch));
        out.fileShas.set(path, sha);
        return sha;
      } catch {
        return null;
      }
    };
    const usedCands = new Set<string>();

    // The watcher names only the TOPMOST vanished folder, so the registered
    // folders below it that are gone too are read off the items they held.
    const goneBelow = (g: string): string[] => {
      const found = new Set<string>();
      for (const p of [...mapped.map((n) => n.relPath), ...mappedFiles.map((f) => f.relPath)]) {
        if (!isUnder(p, g) || p === g) continue;
        for (let d = parentDirOf(p); d && d !== g && isUnder(d, g); d = parentDirOf(d)) {
          if (!dirsCi.has(d.toLowerCase()) && this.registry.getFolderId?.(d)) found.add(d);
        }
      }
      return topmost([...found]);
    };

    // PLAN deepest first, so a sub-folder renamed or moved in the same breath as
    // its parent (`mv P/Sub P/Sub2 && mv P P2`, a git checkout, an agent's two
    // `mv`s) is already paired when the parent is judged: its items count for
    // the parent when their new place lies under the parent's candidate, and are
    // no evidence either way when they went elsewhere ("move Sub out, delete the
    // emptied P"). Judged by position alone, the renamed sub-folder sank the
    // parent below the ratio; its other notes went over one by one into a NEW
    // folder and the old one, emptied, was deleted with its sharing rows
    // (2026-11-28 five-app test). Then MOVE parents first.
    type Plan = {
      g: string;
      to: string;
      under: Array<{ docId: string; relPath: string }>;
      matched: Set<string>;
      matchedFiles: Set<string>;
      files: number;
      filesTotal: number;
    };
    const plans: Plan[] = [];
    /** The TOPMOST planned folder strictly below `g` that holds `p`: the one
     *  whose own landing says where `p` went relative to `g`. */
    const ownerBelow = (p: string, g: string): Plan | undefined => {
      let best: Plan | undefined;
      for (const pl of plans) {
        if (pl.g === g || !isUnder(pl.g, g) || !isUnder(p, pl.g)) continue;
        if (!best || pl.g.length < best.g.length) best = pl;
      }
      return best;
    };
    /** A paired sub-folder is evidence for `g` → `c` only when it landed where
     *  its parent would be under `c` (renamed in place or carried along). Any
     *  candidate ABOVE that spot also "contains" it; counted there, a folder two
     *  levels down paired with the renamed top folder and scrambled every id
     *  beneath it (2026-11-28 scale test). */
    const landsUnder = (o: Plan, g: string, c: string): boolean => {
      const rel = o.g.slice(g.length + 1);
      const i = rel.lastIndexOf("/");
      const want = i === -1 ? c : c + "/" + rel.slice(0, i);
      return (parentDirOf(o.to) ?? "") === want;
    };
    const planFor = async (g: string): Promise<boolean> => {
      for (const s of goneBelow(g)) if (!(await planFor(s))) return false;
      const under = mapped.filter((n) => isUnder(n.relPath, g));
      const filesUnder = mappedFiles.filter((f) => isUnder(f.relPath, g));
      // no evidence either way — the pull decides, as before
      if (under.length === 0 && filesUnder.length === 0) return true;
      const shas = filesUnder.length > 0 ? await localBinaryShas() : null;
      if (!scope.isCurrent()) return false;
      let best: (Plan & { score: number }) | null = null;
      for (const c of cands) {
        if (usedCands.has(c)) continue;
        let notesTotal = 0;
        let filesTotal = 0;
        const matched = new Set<string>();
        const matchedFiles = new Set<string>();
        const present: Array<{ docId: string; relPath: string }> = [];
        const filesPresent: typeof filesUnder = [];
        for (const n of under) {
          const o = ownerBelow(n.relPath, g);
          if (!o) {
            notesTotal++;
            if (notesOnDisk.has(c + n.relPath.slice(g.length))) present.push(n);
          } else if (landsUnder(o, g, c)) {
            notesTotal++;
            if (o.matched.has(n.docId)) matched.add(n.docId);
          }
        }
        for (const f of filesUnder) {
          const o = ownerBelow(f.relPath, g);
          if (!o) {
            filesTotal++;
            if (shas?.has(c + f.relPath.slice(g.length))) filesPresent.push(f);
          } else if (landsUnder(o, g, c)) {
            filesTotal++;
            if (o.matchedFiles.has(f.relPath)) matchedFiles.add(f.relPath);
          }
        }
        const total = notesTotal + filesTotal;
        if (total === 0) continue;
        const need = Math.ceil(total * FOLDER_MOVE_MIN_RATIO);
        // The notes-only rule this replaced still qualifies on its own, so adding
        // binaries to the evidence can only ever turn a fallback into a move.
        const needNotes = notesTotal > 0 ? Math.ceil(notesTotal * FOLDER_MOVE_MIN_RATIO) : Infinity;
        // cannot reach the ratio: no hashing at all
        const known = matched.size + matchedFiles.size;
        if (matched.size + present.length < needNotes && known + present.length + filesPresent.length < need) continue;
        for (const n of present) {
          const a = await docSha(n.docId, n.relPath);
          if (!scope.isCurrent()) return false;
          const b = await fileSha(c + n.relPath.slice(g.length));
          if (!scope.isCurrent()) return false;
          if (a != null && a === b) matched.add(n.docId);
        }
        for (const f of filesPresent) if (shas!.get(c + f.relPath.slice(g.length)) === f.base) matchedFiles.add(f.relPath);
        const score = matched.size + matchedFiles.size;
        if ((matched.size >= needNotes || score >= need) && (!best || score > best.score)) {
          best = { g, to: c, under, matched, matchedFiles, files: matchedFiles.size, filesTotal: filesUnder.length, score };
        }
      }
      if (best) {
        usedCands.add(best.to);
        plans.push(best);
      }
      return true;
    };
    for (const g of gone) if (!(await planFor(g))) return out;

    // A ROTATION (`mv B C && mv A B`: "rename Plan to Plan 2025, then Draft to
    // Plan"). A vanished, but its items sit in B, a folder still on disk and
    // registered, so no NEW folder matched. By name alone B's notes went over
    // one by one into C and A's into B: B's sharing reached A's notes (a leak),
    // B's own notes left it, and A's were deleted and made again (2026-11-28
    // five-app test). A registered folder is A's target only when A's items
    // match there AND its own items no longer match at their own paths but do
    // match under a new folder (or under the next folder of such a chain); it
    // moves first, then A takes its path. Never a target at or around its own
    // source, so `mkdir C; mv B/* C/` and `mv B/*.md B/Old/` stay as before.
    // A straight swap of two folders that both stay has no vanished side and
    // is not covered.
    const regDirs = [...dirs].filter((d) => !unregistered(d));
    const notesOf = (g: string) => mapped.filter((n) => isUnder(n.relPath, g));
    const filesOf = (g: string) => mappedFiles.filter((f) => isUnder(f.relPath, g));
    const crdtShas = new Map<string, string | null>();
    /** The CRDT's own text, read without a bridge: a bridge on a path that now
     *  holds another folder's file would ingest that file into this note. */
    const crdtSha = async (docId: string): Promise<string | null> => {
      if (crdtShas.has(docId)) return crdtShas.get(docId) ?? null;
      let sha: string | null = null;
      try {
        const text = await this.localText(docId);
        sha = text == null ? null : await sha256Hex(text);
      } catch {
        sha = null;
      }
      crdtShas.set(docId, sha);
      return sha;
    };
    const scoreAt = async (g: string, c: string) => {
      const notes = notesOf(g);
      const files = filesOf(g);
      const total = notes.length + files.length;
      const need = Math.ceil(total * FOLDER_MOVE_MIN_RATIO);
      const shas = files.length > 0 ? await localBinaryShas() : null;
      const matched = new Set<string>();
      const matchedFiles = new Set<string>();
      const present = notes.filter((n) => notesOnDisk.has(c + n.relPath.slice(g.length)));
      const filesPresent = shas ? files.filter((f) => shas.has(c + f.relPath.slice(g.length))) : [];
      if (total === 0 || present.length + filesPresent.length < need) return null;
      for (const n of present) {
        const a = await crdtSha(n.docId);
        const b = await fileSha(c + n.relPath.slice(g.length));
        if (a != null && a === b) matched.add(n.docId);
      }
      for (const f of filesPresent) if (shas!.get(c + f.relPath.slice(g.length)) === f.base) matchedFiles.add(f.relPath);
      const score = matched.size + matchedFiles.size;
      return score >= need ? { notes, files, matched, matchedFiles, score } : null;
    };
    /** Its own items no longer at home: missing, or holding other bytes. */
    const vacated = async (r: string): Promise<boolean> => {
      const notes = notesOf(r);
      const files = filesOf(r);
      const total = notes.length + files.length;
      if (total === 0) return false;
      const shas = files.length > 0 ? await localBinaryShas() : null;
      let home = 0;
      for (const n of notes) {
        if (!notesOnDisk.has(n.relPath)) continue;
        const a = await crdtSha(n.docId);
        if (a != null && a === (await fileSha(n.relPath))) home++;
      }
      for (const f of files) if (shas?.get(f.relPath) === f.base) home++;
      return total - home >= Math.ceil(total * FOLDER_MOVE_MIN_RATIO);
    };
    const claimed = (p: string) => plans.some((pl) => isUnder(p, pl.g) || isUnder(pl.g, p) || isUnder(p, pl.to) || isUnder(pl.to, p));
    const rotateFrom = async (src: string, chain: ReadonlySet<string>): Promise<Plan[] | null> => {
      for (const r of regDirs) {
        if (chain.has(r) || isUnder(r, src) || isUnder(src, r) || claimed(r)) continue;
        const here = await scoreAt(src, r);
        if (!scope.isCurrent()) return null;
        if (!here || !(await vacated(r))) continue;
        let next: Plan[] | null = null;
        let best: { c: string; s: NonNullable<Awaited<ReturnType<typeof scoreAt>>> } | null = null;
        for (const c of cands) {
          if (usedCands.has(c) || isUnder(c, r)) continue;
          const s = await scoreAt(r, c);
          if (s && (!best || s.score > best.s.score)) best = { c, s };
        }
        if (best) {
          next = [{ g: r, to: best.c, under: best.s.notes, matched: best.s.matched, matchedFiles: best.s.matchedFiles, files: best.s.matchedFiles.size, filesTotal: best.s.files.length }];
        } else {
          next = await rotateFrom(r, new Set([...chain, r]));
        }
        if (!next) continue;
        if (best) usedCands.add(best.c);
        return [
          ...next,
          { g: src, to: r, under: here.notes, matched: here.matched, matchedFiles: here.matchedFiles, files: here.matchedFiles.size, filesTotal: here.files.length },
        ];
      }
      return null;
    };
    for (const g of gone) {
      if (plans.some((p) => isUnder(p.g, g))) continue;
      const chain = await rotateFrom(g, new Set([g]));
      if (!scope.isCurrent()) return out;
      if (chain) {
        console.info(`[sync] folder rotation: ${chain.map((p) => `${p.g} → ${p.to}`).join(", ")}`);
        plans.push(...chain);
      }
    }

    // Below the ratio: the notes no plan carries go through the per-note
    // pairing and then the delete drain, with every gate `queueDiskDelete`
    // applies. Decided once the plan is whole: a sub-folder's notes are never
    // sent to the delete drain while a plan above or below still carries them.
    if (this.liveSince != null) {
      for (const g of gone) {
        for (const n of mapped) {
          if (!isUnder(n.relPath, g)) continue;
          if (plans.some((p) => isUnder(n.relPath, p.g))) continue;
          if (!(this.registry.serverHoldsContent?.(n.docId) ?? this.registry.isPushed(n.docId))) continue;
          out.fallbackDeletes.push({ docId: n.docId, relPath: n.relPath });
        }
      }
    }

    // MOVE parents first; a child moves from where its moved parent put it, and
    // not at all when that is already where it belongs. A parent that failed
    // or was put back leaves its children for the next pass, as before.
    const done: Plan[] = [];
    const failed: Plan[] = [];
    // Parents before children, and a folder whose path another plan takes over
    // before that plan (a rotation); a cycle leaves the rest for the next pass.
    const order: Plan[] = [];
    const waiting = [...plans].sort((a, b) => a.g.split("/").length - b.g.split("/").length);
    const blocks = (q: Plan, p: Plan) => q !== p && (isUnder(p.g, q.g) || isUnder(p.to, q.g));
    while (waiting.length > 0) {
      const i = waiting.findIndex((p) => !waiting.some((q) => blocks(q, p)));
      if (i < 0) break;
      order.push(waiting.splice(i, 1)[0]);
    }
    const deferIndex: Array<() => Promise<void>> = [];
    for (const p of order) {
      if (failed.some((f) => isUnder(p.g, f.g) || isUnder(p.to, f.g))) continue;
      let anc: Plan | undefined;
      for (const d of done) if (d.g !== p.g && isUnder(p.g, d.g) && (!anc || d.g.length > anc.g.length)) anc = d;
      const at = (q: string) => (anc ? anc.to + q.slice(anc.g.length) : q);
      const from = at(p.g);
      if (from !== p.to) console.info(`[sync] ${p.g} → ${p.to}: ${p.files}/${p.filesTotal} binaries matched their agreed bytes`);
      const res =
        from === p.to
          ? true
          : await this.applyFolderMove(
              from,
              p.to,
              p.under.map((n) => ({ docId: n.docId, relPath: at(n.relPath) })),
              p.matched,
              notesOnDisk,
              scope,
              deferIndex,
            );
      if (res) {
        out.movedFrom.push(p.g);
        out.movedTo.push(p.to);
      }
      if (res === true) done.push(p);
      else failed.push(p);
      if (!scope.isCurrent() || this.rootMissing) return out;
    }
    for (const reindex of deferIndex.reverse()) {
      await reindex();
      if (!scope.isCurrent()) return out;
    }
    // What appeared and was not a move target: its notes may still be renames.
    if (out.fallbackDeletes.length > 0) {
      const used = [...usedCands];
      const seen = new Set<string>();
      for (const c of tops) {
        for (const p of notesOnDisk) {
          if (seen.has(p) || !isUnder(p, c) || used.some((u) => isUnder(p, u))) continue;
          seen.add(p);
          if (!this.registry.getMapping(p)) out.fallbackCandidates.push(p);
        }
      }
    }
    return out;
  }

  /** One folder moved outside the app, applied as the sidebar applies a drag. */
  private async applyFolderMove(
    from: string,
    to: string,
    under: ReadonlyArray<{ docId: string; relPath: string }>,
    matched: ReadonlySet<string>,
    notesOnDisk: ReadonlySet<string>,
    scope: VaultScope,
    deferIndex?: Array<() => Promise<void>>,
  ): Promise<boolean | "reverted"> {
    console.info(
      `[sync] ${from} → ${to} (folder moved on disk; ${matched.size}/${under.length} notes matched, keeping every doc id)`,
    );
    // Nothing may still write to the OLD paths once they move — the same
    // release an inbound rename makes before it touches the disk.
    for (const n of under) {
      if (this.currentDocId === n.docId || this.docStore?.peekResident(n.docId)) {
        await this.releaseDoc(n.docId);
      }
    }
    if (!scope.isCurrent()) return false;
    let moved = false;
    try {
      const res = await this.registry.moveOnServer(from, to);
      moved = res.ok;
      if (!res.ok && res.refused && scope.isCurrent()) {
        // Refused (view-only folder, a lock, …): move it back on disk and call
        // the move handled, so nothing after this pairs, deletes or registers it.
        if (await this.registry.revertRefusedMove(from, to)) {
          // Re-index the notes back under their KEPT ids at the old paths.
          const back = under.filter((n) => notesOnDisk.has(to + n.relPath.slice(from.length)));
          if (back.length > 0) {
            try {
              await ipc.materializeNotesBatch(
                back.map((n) => ({ relPath: n.relPath, docId: n.docId })),
                scope.vaultEpoch,
                { indexOnly: true },
              );
            } catch (e) {
              if (!ipc.isVaultMismatch(e)) console.warn(`[sync] couldn't re-index ${from}`, e);
            }
          }
          toast(renameRefusedMessage(from, true, res.code, res.status), "error");
          this.note("warn", "rename-refused", `${to} was renamed back to ${from}: the server refused the move`, { path: from });
          // Same as a refused note rename: edits made inside the moved folder
          // came back with it and still have to go.
          if (back.length > 0 && scope.isCurrent()) {
            for (const n of back) this.localChanges.set(n.docId, n.relPath);
            this.armLocalChangeDrain(scope, LOCAL_CHANGE_DEBOUNCE_MS);
          }
          return "reverted";
        }
      }
    } catch (e) {
      console.warn(`[sync] couldn't move the folder ${from} → ${to}`, e);
      return false;
    }
    if (!moved || !scope.isCurrent()) return false;
    // The watcher pruned the old prefix from the index and never saw the new
    // files. Index them under their KEPT ids in one batch that never creates a
    // file: the listing above is seconds old by now, and a note deleted inside
    // the moved folder meanwhile was written back empty, which lost the delete
    // (`removedWhilePairing` judges those once this returns).
    const items = under
      .map((n) => ({ relPath: to + n.relPath.slice(from.length), docId: n.docId }))
      .filter((i) => notesOnDisk.has(i.relPath));
    const reindex = async () => {
      if (items.length > 0) {
        try {
          await ipc.materializeNotesBatch(items, scope.vaultEpoch, { indexOnly: true });
        } catch (e) {
          if (!ipc.isVaultMismatch(e)) console.warn(`[sync] couldn't re-index ${to}`, e);
        }
      }
      if (!scope.isCurrent()) return;
      // Edited in the same breath as the move: the new bytes still have to go.
      let edited = 0;
      for (const i of items) {
        if (matched.has(i.docId)) continue;
        this.localChanges.set(i.docId, i.relPath);
        edited++;
      }
      if (edited > 0) this.armLocalChangeDrain(scope, LOCAL_CHANGE_DEBOUNCE_MS);
    };
    // A batch of moves re-keys the index in REVERSE once every server move is
    // made: in a rotation (`mv B C && mv A B`) a path of B's still carries B's
    // note id until A's note takes it, and an id is never given to two rows.
    if (deferIndex) deferIndex.push(reindex);
    else await reindex();
    if (!scope.isCurrent()) return false;
    this.note("info", "folder-moved", `${from} was moved to ${to} on this device, kept as a move for everyone`, {
      path: to,
    });
    // The open note and the tabs are re-pointed by prefix, like an inbound move.
    this.onNotePathChanged?.("", from, to);
    this.attachments?.scheduleReconcile();
    return true;
  }

  /**
   * Ask the disk whether the vault root is still a folder, and pause every
   * structural step when it is not (#221). Answers true when it could not ask:
   * an IPC hiccup must never read as "the vault vanished".
   */
  async checkVaultRoot(
    // A local-only vault has no sync scope of its own, only the vault-wide one
    // every open claims (#228) — its root can vanish just the same.
    scope: VaultScope | null = this.scope ?? vaultScopes.current(),
  ): Promise<boolean> {
    if (this.rootMissing) return false;
    if (this.deliberateRootChange > 0) return true;
    if (!scope || !scope.isCurrent()) return true;
    let state: ipc.VaultRootState;
    try {
      state = await ipc.vaultRootState(scope.vaultEpoch);
    } catch {
      return true;
    }
    if (!scope.isCurrent() || this.deliberateRootChange > 0) return true;
    if (state === "dir" || state == null) return true;
    this.markRootMissing();
    return false;
  }

  private markRootMissing(): void {
    if (this.rootMissing) return;
    this.rootMissing = true;
    console.warn("[sync] the vault folder is gone (renamed, moved or unmounted) — structure sync paused");
    // Nothing queued against the old folder may run: every delete in it would
    // read the whole vault as removed, and every pull would re-create it.
    if (this.diskDeleteTimer) {
      clearTimeout(this.diskDeleteTimer);
      this.diskDeleteTimer = null;
    }
    if (this.registryPullTimer) {
      clearTimeout(this.registryPullTimer);
      this.registryPullTimer = null;
    }
    if (this.metaPullTimer) {
      clearTimeout(this.metaPullTimer);
      this.metaPullTimer = null;
    }
    this.pendingDiskDeletes.clear();
    this.pendingDeleteByPath.clear();
    this.renameCandidates.clear();
    this.goneFolders.clear();
    this.folderCandidates.clear();
    this.pullAfterDiskDeletes = false;
    // An unanswered bulk delete is now the unmounted case: never asked.
    this.deleteDecision = null;
    this.deleteDecisionIds = new Set();
    this.note("warn", "vault-root-missing", "The vault folder is missing. Restore it here or locate where it moved");
    this.emitStructureNotice();
  }

  /**
   * Run `fn` while the app itself removes and recreates the vault root (#228,
   * Reset local copy): the root check answers "present" for the duration, so a
   * deliberate reset never raises the folder-missing banner.
   */
  async withDeliberateRootChange<T>(fn: () => Promise<T>): Promise<T> {
    this.deliberateRootChange++;
    try {
      return await fn();
    } finally {
      this.deliberateRootChange--;
    }
  }

  /**
   * Notes this device holds changes for that the server has not confirmed
   * (#228, the Reset local copy warning): never pushed, a local edit still
   * queued, an out-of-band merge not yet sent, or the server named it behind.
   * Paths, sorted; empty when everything is on the server.
   */
  unsyncedNotePaths(): string[] {
    const out: string[] = [];
    for (const n of this.registry.mappedNotes()) {
      if (
        !this.registry.isPushed(n.docId) ||
        this.localChanges.has(n.docId) ||
        this.divergedDocs.has(n.docId) ||
        this.serverBehind.has(n.docId)
      ) {
        out.push(n.relPath);
      }
    }
    return out.sort();
  }

  /** True while the vault root is known to be gone (tests / diagnostics). */
  isVaultRootMissing(): boolean {
    return this.rootMissing;
  }

  /**
   * W3 open-time gate, injected (`setVaultKeyGate`) by the app's composition
   * root (`store.ts`); a SyncManager built without one (tests) has no gate.
   */
  private vaultKeyGateFn:
    | ((opts: { userId: string; vaultId: string; orgId: string }) => Promise<"proceed" | "paused">)
    | null = null;
  setVaultKeyGate(fn: typeof this.vaultKeyGateFn): void {
    this.vaultKeyGateFn = fn;
  }

  /**
   * May the vault channel open in the prime window, before the gate? Injected
   * with the gate (`vaultKeysEarlyChannel`); without one (tests, no key wiring)
   * the channel opens early exactly as it did before vault keys.
   */
  private earlyChannelFn: ((vaultId: string) => boolean | Promise<boolean>) | null = null;
  setEarlyVaultChannelCheck(fn: typeof this.earlyChannelFn): void {
    this.earlyChannelFn = fn;
  }

  /** The prime window's early channel start (see `enable`, PHASE A). */
  private earlyChannelOpen(scope: VaultScope, registry: VaultRegistry): void {
    const check = this.earlyChannelFn;
    const vaultId = registry.vaultId;
    if (!check || !vaultId) {
      this.startVaultEngine(scope);
      return;
    }
    let verdict: boolean | Promise<boolean>;
    try {
      verdict = check(vaultId);
    } catch {
      return; // unknown: the reconcile starts the channel after the gate
    }
    if (verdict === true) {
      this.startVaultEngine(scope);
      return;
    }
    if (verdict === false) return;
    void verdict.then(
      (ok) => {
        // Only while this prime window is still open: once the reconcile ends
        // (or the vault changes) the enable path owns the channel start.
        if (ok && this.primed && scope.isCurrent() && this.registry === registry && registry.vaultId === vaultId) {
          this.startVaultEngine(scope);
        }
      },
      () => undefined,
    );
  }

  /** The server collection id this vault opens with, for the key gate. */
  private async vaultKeyGate(session: SessionInfo, orgId: string): Promise<"proceed" | "paused"> {
    const gate = this.vaultKeyGateFn;
    if (!gate) return "proceed";
    let vaultId = this.registry.vaultId;
    if (!vaultId) {
      try {
        vaultId = (await this.registry.listVaultsEarly()).find((v) => v.organization_id === orgId)?.id ?? null;
      } catch {
        // The reconcile makes this same call and fails the same way: nothing
        // structural can run without it, so there is nothing to gate.
        return "proceed";
      }
    }
    // A collection the server does not have yet is created unkeyed.
    if (!vaultId) return "proceed";
    return gate({ userId: session.user.id, vaultId, orgId });
  }

  /** `InboundHost.structurePaused`: the registry's stop signal. Also held
   *  while this device knows it lacks the open (keyed) vault's key. */
  structurePaused(): boolean {
    return this.rootMissing || isVaultKeyBlocked(this.registry.vaultId);
  }

  /** `InboundHost.confirmVaultRoot`. */
  confirmVaultRoot(): Promise<boolean> {
    return this.checkVaultRoot(this.scope);
  }

  /**
   * `InboundHost.bootstrapWillDeliver` (PR4): may this pull skip the 0-byte
   * placeholders of server-only notes because a bootstrap download is
   * guaranteed to create them with content? Yes when one is about to start
   * (`enable`'s bulk engine, a pending `bootstrap` frame the pull will hand to
   * `settleAfterPull`) or is already running. Every one of those paths ends in
   * `runBulkEngine`, which calls `registry.materializePendingFromBootstrap()`
   * after its download phase AND once more when it finishes, however it ends —
   * so a deferred note is never left without a file in this session.
   *
   * The predicate says no for docs this device already holds CRDT for: the
   * session's `have` list (the store's durable manifest) excludes them from the
   * download, so they keep the pull's placeholder + `materializeContent`.
   *
   * Sidebar: a deferred note simply is not on disk yet, so it appears when its
   * page lands (no "downloading" row). Nothing can open it before then.
   */
  bootstrapWillDeliver(count: number): ((docId: string) => boolean) | null {
    if (this.serverTooOld) return null;
    const held = new Set(this.docStore?.knownDocs() ?? []);
    if (useBulkPath(count)) {
      const follows =
        this.bulkPhase ||
        this.enableReconciling ||
        (this.bulkDownloadPending && !this.contentRunInFlight());
      if (follows) return (docId) => !held.has(docId);
    }
    // Any other arrival (a teammate's new note, a small grant): the live vault
    // channel backfills it a moment later, so the first content frame creates
    // the file with its text (`createDeferred` in `startVaultEngine`). Bounded:
    // whatever has not arrived in DEFERRED_ARRIVAL_WAIT_MS gets its placeholder.
    const willDeliver = liveArrivalPredicate({
      serverTooOld: this.serverTooOld,
      channelSynced: this.docStore != null && this.vaultStatus === "synced",
      live: this.isLive(),
      liveOnly: this.vaultEngineLiveOnly,
      held,
      serverEmpty: this.serverEmpty,
    });
    if (willDeliver) this.deferredArrivalFlush.arm();
    return willDeliver;
  }

  /**
   * The bounded wait for deferred small arrivals: their placeholders are
   * written when it fires, on a vault-channel drop, and at the existing flush
   * points. Never while a bulk download is due, whose own end flush covers it.
   */
  private readonly deferredArrivalFlush = new DeferredArrivalFlush(() => {
    // A bulk download is running or about to: its end flush (`runBulkEngine`)
    // writes whatever it did not deliver, and flushing now would put 0-byte
    // files under every note it is about to create with content.
    if (this.bulkPhase || this.enableReconciling || this.bulkDownloadPending) return;
    const scope = this.scope;
    void this.materializeDeferred().then((created) => {
      if (created && scope?.isCurrent()) this.onRegistryChanged?.();
    });
  });

  /** `InboundHost.noteLeftDisk`. */
  noteLeftDisk(relPath: string): boolean {
    const scope = this.scope;
    if (!scope?.isCurrent() || !this.queueDiskDelete(scope, relPath)) return false;
    this.pullAfterDiskDeletes = true;
    return true;
  }

  /** `InboundHost.folderLeftDisk`: what the watcher's own report of it does. */
  folderLeftDisk(relPath: string): boolean {
    const scope = this.scope;
    if (!scope?.isCurrent() || this.liveSince == null) return false;
    if (this.goneFolders.has(relPath)) return true;
    if (!this.registry.getFolderId?.(relPath) || this.registry.isOwnRemoval?.(relPath)) return false;
    this.goneFolders.set(relPath, Date.now());
    this.armDiskDeleteDrain(scope, DISK_DELETE_GRACE_MS);
    this.pullAfterDiskDeletes = true;
    return true;
  }

  /** `InboundHost.renamesUndecided`: the drain re-arms the pull this holds back. */
  renamesUndecided(): boolean {
    if (this.pendingDiskDeletes.size === 0 && this.goneFolders.size === 0 && this.diskDeleteDrainsInFlight === 0) {
      return false;
    }
    this.pullAfterDiskDeletes = true;
    return true;
  }

  /** `InboundHost.heldDocIds`: the docs of a held bulk delete, until it is released. */
  heldDocIds(): ReadonlySet<string> {
    // Disk deletes still being decided too: a pull already asked for (it joins
    // the running one, past the hold in `handleRegistryChanged`) wrote them
    // back as placeholders and the delete was lost.
    if (this.pendingDiskDeletes.size === 0 && this.drainingDocs.size === 0) return this.deleteDecisionIds;
    return new Set([...this.deleteDecisionIds, ...this.pendingDiskDeletes.keys(), ...this.drainingDocs]);
  }

  /**
   * A live window removed more notes than the blast-radius cap allows. Such a
   * delete is never propagated from disk. With the vault root present and the
   * session live it is held briefly so the user is told (#221) before the pull
   * puts the notes back; with the root gone it is the unmounted case, and the
   * whole batch is refused silently, as before.
   */
  private async holdBulkDiskDelete(
    items: ReadonlyArray<{ docId: string; relPath: string }>,
    cap: number,
    scope: VaultScope,
  ): Promise<void> {
    this.heldDeleteDirs = {
      dirs: [...new Set(items.map((d) => parentDirOf(d.relPath) ?? ""))],
      at: Date.now(),
    };
    const rootPresent = await this.checkVaultRoot(scope);
    if (!scope.isCurrent()) return;
    if (!rootPresent || !this.isLive()) {
      this.refuseBulkDiskDelete(items, cap);
      return;
    }
    const merged = new Map((this.deleteDecision ?? []).map((d) => [d.docId, d] as const));
    for (const d of items) merged.set(d.docId, { docId: d.docId, relPath: d.relPath });
    this.deleteDecision = [...merged.values()];
    this.deleteDecisionIds = new Set(merged.keys());
    console.info(
      `[sync] ${items.length} notes removed from disk at once (cap ${cap}) — kept for the team, restoring here`,
    );
    this.note(
      "warn",
      "bulk-delete-held",
      `${this.deleteDecision.length} notes were removed from this folder at once. They stay for the team and will be restored here`,
    );
    this.emitStructureNotice();
  }

  /**
   * `BinaryDeleteDeps.noteDeleteVerdict`: may a vanished binary be deleted on
   * the server right now? A folder deleted on disk removes notes and files in
   * one go, and the two queues decide apart. Over the notes' cap the folder
   * comes back, so its files must not be deleted for everyone meanwhile.
   *  - `wait`: a note delete window is still open or being decided;
   *  - `held`: an over-cap note batch in the last {@link HELD_BINARY_REFUSE_MS}
   *    sat in this file's folder, above it or below it.
   */
  /** A vanished folder not yet judged as moved or deleted, or the judging. */
  private folderPairingUndecided(): boolean {
    return this.pairingFolders || [...this.goneFolders.keys()].some((f) => !this.goneFolderAttempts.has(f));
  }

  private binaryBesideNoteDeletes(relPath: string): "wait" | "held" | null {
    const dir = parentDirOf(relPath) ?? "";
    const within = (p: string, f: string) => f === "" || isUnder(p, f);
    const held = this.heldDeleteDirs;
    if (held && Date.now() - held.at < HELD_BINARY_REFUSE_MS) {
      if (held.dirs.some((d) => within(d, dir) || within(dir, d))) return "held";
    }
    // A vanished folder that is only waiting for its contents' deletes (its
    // notes already went: `goneFolderAttempts`) decides no note delete, so it
    // must not hold its own files back: it waited for them while they waited
    // for it, and a 120 MB video's delete went only once the folder gave up.
    const undecidedFolder = [...this.goneFolders.keys()].some((f) => !this.goneFolderAttempts.has(f));
    const deciding = this.pendingDiskDeletes.size > 0 || undecidedFolder;
    if (deciding || (this.diskDeleteDrainsInFlight > 0 && this.drainDecidesNotes)) {
      return "wait";
    }
    return null;
  }

  /** A held note's file is back on disk: it is no longer part of the question. */
  private releaseFromDeleteDecision(relPath: string): void {
    if (!this.deleteDecision) return;
    const next = this.deleteDecision.filter((d) => d.relPath !== relPath);
    if (next.length === this.deleteDecision.length) return;
    this.deleteDecision = next.length > 0 ? next : null;
    this.deleteDecisionIds = new Set(next.map((d) => d.docId));
    this.emitStructureNotice();
  }

  /** The held bulk delete, for the banner and Health (null when none). */
  pendingDeleteDecision(): ReadonlyArray<{ docId: string; relPath: string }> | null {
    return this.deleteDecision;
  }

  /**
   * Let go of the held bulk delete. Over the cap a disk delete is NEVER sent to
   * the team: deleting for everyone happens inside the app, where the
   * creator-only rule applies. Both answers the banner offers ("Restore now",
   * and "Dismiss" or its fade) release the hold and run the normal pull, which
   * no longer skips these docs and re-materializes them with their content.
   * Nothing is deleted on the server either way.
   */
  async releaseDeleteDecision(how: "restore" | "dismiss" = "restore"): Promise<void> {
    const scope = this.scope;
    const items = this.deleteDecision;
    this.deleteDecision = null;
    this.deleteDecisionIds = new Set();
    this.emitStructureNotice();
    if (!items || !scope || !scope.isCurrent() || !this.enabled) return;
    this.note(
      "info",
      "bulk-delete-restored",
      `Restoring ${items.length} notes from the server (${how === "restore" ? "restore now" : "dismissed"})`,
    );
    this.handleRegistryChanged("delete-restore");
  }

  /** Evaluate the closed-app change notice once per open (#221). */
  private maybeNoticeClosedChanges(): void {
    if (this.closedChangesChecked || this.rootMissing) return;
    this.closedChangesChecked = true;
    const drift = this.registry.lastPassDrift?.();
    if (!drift || drift.missingMapped === 0 || drift.unmappedLocal === 0) return;
    this.closedChangesNotice = true;
    this.note(
      "info",
      "closed-app-changes",
      `Files changed while Baalda was closed: ${drift.missingMapped} known notes were missing and ${drift.unmappedLocal} new files appeared`,
    );
    this.emitStructureNotice();
  }

  /** The user dismissed the closed-app change notice. */
  dismissClosedChangesNotice(): void {
    if (!this.closedChangesNotice) return;
    this.closedChangesNotice = false;
    this.emitStructureNotice();
  }

  structureNotice(): StructureNotice {
    return {
      rootMissing: this.rootMissing,
      pendingDelete: this.deleteDecision ? { count: this.deleteDecision.length } : null,
      closedAppChanges: this.closedChangesNotice,
    };
  }

  setStructureNoticeListener(cb: ((notice: StructureNotice) => void) | undefined): void {
    this.onStructureNotice = cb;
    cb?.(this.structureNotice());
  }

  private emitStructureNotice(): void {
    this.onStructureNotice?.(this.structureNotice());
  }

  /** Single-event form of {@link handleLocalFilesChanged}, for call sites that
   *  see one change at a time. */
  handleLocalFileChanged(
    relPath: string,
    kind: "modified" | "removed" | "tree",
    unchanged = false,
  ): void {
    this.handleLocalFilesChanged([{ path: relPath, kind, unchanged }]);
  }

  /**
   * How long an edit made outside the app waits before it is sent. One edit
   * after a quiet spell goes at once; saves that keep coming gather, up to
   * {@link LOCAL_CHANGE_MAX_WAIT_MS}. While files or folders are moving around,
   * the full wait stays: a note's file may be about to turn out another's.
   */
  private externalEditDelay(): number {
    const now = Date.now();
    if (
      this.localChanges.size <= LOCAL_EDIT_BURST &&
      now - this.localDrainRanAt >= LOCAL_CHANGE_DEBOUNCE_MS &&
      now - this.structureChangedAt >= LOCAL_STRUCTURE_QUIET_MS &&
      now - this.localQueuedAt < LOCAL_CHANGE_DEBOUNCE_MS
    ) {
      return LOCAL_EDIT_SETTLE_MS;
    }
    return Math.min(LOCAL_CHANGE_DEBOUNCE_MS, Math.max(0, this.localQueuedAt + LOCAL_CHANGE_MAX_WAIT_MS - now));
  }

  private armLocalChangeDrain(scope: VaultScope, delayMs: number): void {
    if (this.localChangeTimer) clearTimeout(this.localChangeTimer);
    this.localChangeTimer = setTimeout(() => {
      this.localChangeTimer = null;
      if (!scope.isCurrent()) return;
      // A bulk run (enable's backfill, or a settle pass) is single-writer on the
      // uploader slot AND may be about to push these very docs. Wait it out; the
      // queue survives, so nothing is dropped.
      if (this.contentRunInFlight()) {
        this.armLocalChangeDrain(scope, LOCAL_CHANGE_RETRY_MS);
        return;
      }
      void this.runLocalChangePush(scope)
        .catch((e) => console.warn("[sync] local change push failed", e))
        .finally(() => this.settleLocalDrainWaiters());
    }, delayMs);
  }

  /**
   * Push the queued locally-changed notes: same engine as the bulk backfill, but
   * `force` (these docs are already "pushed" — that checkpoint says nothing
   * about the new bytes) and `ingestFromFile` (the change lives in the file, not
   * the doc). The uploader's echo guard keeps this cheap: a file write that was
   * our own background egest merges to "no change" and never opens a socket.
   */
  private async runLocalChangePush(scope: VaultScope): Promise<void> {
    const vaultId = this.registry.vaultId;
    const store = this.docStore;
    const progress = this.progress;
    if (!vaultId || !store || !progress) {
      // The queue survives this guard (it is only cleared below), but nothing
      // re-armed the timer — so a drain that fired before the vault engine
      // existed parked its notes for good. Retry, exactly like the
      // uploader-busy branch in `armLocalChangeDrain`.
      if (this.localChanges.size > 0 && scope.isCurrent()) {
        this.armLocalChangeDrain(scope, LOCAL_CHANGE_RETRY_MS);
      }
      return;
    }
    // Offline (the channel was up and dropped): pushing now fails every note,
    // and nothing used to try again, so a file edited while offline (by an
    // editor, a script, an AI agent) reached nobody until the next launch.
    // Keep the queue; the channel's next `synced` drains it.
    if (this.channelDown) {
      if (this.localChanges.size > 0) this.localChangesAwaitChannel = true;
      return;
    }
    // A folder swap waiting to be settled: a note named alike in both folders
    // would otherwise go up holding the other one's bytes.
    if (this.registry.swapCheckOwed?.()) {
      void this.registry.pull().catch(() => undefined);
      this.armLocalChangeDrain(scope, LOCAL_CHANGE_RETRY_MS);
      return;
    }
    // The CURRENT path: a teammate may have moved the note (or its folder)
    // while this entry waited.
    const notes = [...this.localChanges]
      .filter(([docId]) => !this.mergingDocs.has(docId)) // read again once it is put together
      .map(([docId, relPath]) => ({
        docId,
        relPath: this.registry.pathForDocId(docId) ?? relPath,
      }));
    for (const n of notes) this.localChanges.delete(n.docId);
    if (this.localChanges.size > 0) this.armLocalChangeDrain(scope, LOCAL_CHANGE_RETRY_MS);
    if (notes.length === 0) return;
    this.localDrainRanAt = Date.now();

    // This run emptied `localChanges` up front, so every note it did not manage
    // to confirm is now owned by nobody: a doc that is already `isPushed` is not
    // in the bulk run's work list either, so it would sit there until the next
    // watcher event for that same file. Put the batch back before abandoning the
    // run and let the next drain retry it — a note whose bytes DID land ingests
    // to "no change" and costs no socket, so the retry is cheap (#104).
    const requeue = (subset: ReadonlyArray<{ docId: string; relPath: string }> = notes): void => {
      if (!scope.isCurrent()) return;
      for (const n of subset) {
        if (!this.localChanges.has(n.docId)) this.localChanges.set(n.docId, n.relPath);
      }
      this.armLocalChangeDrain(scope, LOCAL_CHANGE_RETRY_MS);
    };

    // ── Above the threshold this drain batches too ───────────────────────────
    //
    // An AI (or a `cp -r`) writing hundreds of `.md` into a running vault
    // arrives here, and one socket per note is the same 3.7 notes/second the
    // batch engine was built to kill. The ingest that makes this path different
    // from the backfill — the new text is in the FILE, not in the doc — moves
    // into the pusher, where it stays split-brain safe by running only on a doc
    // that already has content (`docBatchPush.ts`). Everything else is the same
    // batch: no token mint, no handshake, one request per 200 notes.
    let pending: Array<{ docId: string; relPath: string }> = notes;
    if (!this.serverTooOld && useBulkPath(notes.length)) {
      const result = await this.runDocBatchPush(
        scope,
        vaultId,
        store,
        notes.map((n) => ({
          docId: n.docId,
          relPath: n.relPath,
          serverEmpty: this.serverEmpty.has(n.docId),
          ingestFromFile: true,
          // "Nothing to send" for this drain means: the ingest found the file
          // and the doc already equal AND the server holds that state. A doc the
          // server named empty or behind, or one holding ops an out-of-band
          // merge folded in (`divergedDocs`), is none of those — its state goes
          // up even when the file changed nothing, which is what `mustConnect`
          // buys on the per-doc path.
          settledIfUnchanged:
            this.registry.isPushed(n.docId) &&
            !this.serverEmpty.has(n.docId) &&
            !this.serverBehind.has(n.docId) &&
            !this.divergedDocs.has(n.docId),
        })),
      );
      if (result == null) return requeue();
      if (isServerTooOld(result.transportError)) {
        // Terminal for the session, like every other bulk route (design §3.7).
        // Not requeued: the next drain would take the same 404.
        this.reportServerTooOld(scope);
        return;
      }
      if (result.cancelled) return requeue();

      // A transport failure fails EVERY item of its chunk — up to
      // `BATCH_MAX_DOCS` (100) notes on one 502 from a restarting server. Those
      // docs are `isPushed`, so they are not in `contentWorkList` either, and
      // their freshly-ingested text would sit in the local CRDT until a future
      // reconnect's `ready.behind` noticed it — hours on a healthy socket. The
      // old per-doc path retried within seconds because the update sat in the
      // provider's buffer, so put the retryable ones back in the queue and let
      // the debounced drain take them again. A note whose bytes DID land ingests
      // to "no change" and costs nothing, so an over-broad requeue is cheap.
      // Permanent failures (`too_large`) keep `recordBulkFailure` alone:
      // retrying them re-reports the same refusal forever. A denied batch item
      // is a leftover, not a failure: the per-doc pull still has to determine
      // whether there is any unsendable local edit at all.
      const retryable = result.failures.filter((f) => !f.permanent);
      if (retryable.length > 0 && scope.isCurrent()) {
        // Backing off, not every 2 s: see localChangeRetry.ts.
        for (const f of retryable) {
          if (!this.localChanges.has(f.docId)) this.localChanges.set(f.docId, f.relPath);
        }
        if (this.channelDown) this.localChangesAwaitChannel = true;
        else this.armLocalChangeDrain(scope, localBatchRetryDelayMs(this.localBatchFailedRounds++));
      } else if (retryable.length === 0) {
        this.localBatchFailedRounds = 0;
      }

      pending = this.batchLeftovers(result, notes);
      if (pending.length === 0) {
        this.completeRun(scope);
        return;
      }
    }

    const uploader: ContentUploader = new ContentUploader({
      vaultId,
      notes: pending,
      deps: {
        acquire: (docId, relPath) => {
          this.mergedSinceSend.delete(docId);
          return store.promote(docId, relPath, {
            seedFromFile: false, // pull-before-seed, exactly like the bulk run
            markRecent: true, // an externally-edited note is genuinely recent
            pin: true,
          });
        },
        release: (docId) => store.demote(docId),
        connect: ({ docId, vaultId: collectionId, doc }) =>
          new DocSync({
            api,
            doc,
            docId,
            vaultId: collectionId,
            // A run connects one provider per note, so a lapsed session refuses
            // a mint for every doc in the vault in seconds. The guard coalesces
            // that burst into ONE session check.
            onSessionRejected: () => this.noteSessionRejected(),
          }),
        readFile: (relPath) => ipc.readNote(relPath, scope.vaultEpoch),
        diskBase: (docId) => ipc.getDiskBase(docId, scope.vaultEpoch),
      },
      isPushed: (docId) => this.registry.isPushed(docId),
      markAcked: (docId, sv) => this.registry.recordAck?.(docId, sv),
      markPushed: (docId) => {
        this.registry.markPushed(docId);
        this.unhydratedPlaceholders.delete(docId);
        this.registry.clearUnhydratedPlaceholder?.(docId);
        this.settleDiverged(docId); // its local-only ops are now on the server
        this.serverBehind.delete(docId);
      },
      skip: (docId) => store.suppressedDoc() === docId || this.mergingDocs.has(docId),
      force: true,
      ingestFromFile: true,
      mustConnect: (docId) => this.divergedDocs.has(docId),
      holdsUnsent: (docId, doc) => this.holdsUnsent(docId, doc),
      isUnhydratedPlaceholder: (docId, _relPath, fileText) =>
        fileText.length === 0 &&
        (this.unhydratedPlaceholders.has(docId) ||
          this.registry.isUnhydratedPlaceholder?.(docId)),
      progress,
      // Most local-change runs are our own egest echoing back; the pill only
      // says "Syncing" once a note actually needs the server.
      lazyPhase: true,
      onFailure: (f) => this.logUploadFailure(f),
      shouldStop: (): boolean => !scope.isCurrent() || this.uploader !== uploader,
      // A missing ack during a shrink-brake hold is the hold, not a failure (#274).
      syncPaused: () => this.syncPause.current() != null,
    });
    this.uploader = uploader;

    const result = await uploader.run();
    if (!scope.isCurrent() || this.uploader !== uploader) return requeue(pending);
    this.recordPermanentFailures(uploader);
    // Retryable failures go back on the queue (bounded); the bulk path above
    // already does this, the per-note path used to only log them.
    {
      // A shrink-brake hold is lifted by its own path (#274), not by retrying.
      const failed = uploader.failedDocs().filter((f) => !f.permanent && f.kind !== "shrink-held");
      const failedIds = new Set(failed.map((f) => f.docId));
      for (const n of pending) if (!failedIds.has(n.docId)) this.localChangeAttempts.delete(n.docId);
      let again = 0;
      for (const f of failed) {
        const tries = (this.localChangeAttempts.get(f.docId) ?? 0) + 1;
        if (tries > LOCAL_CHANGE_MAX_RETRIES) {
          this.localChangeAttempts.delete(f.docId);
          continue;
        }
        this.localChangeAttempts.set(f.docId, tries);
        if (!this.localChanges.has(f.docId)) this.localChanges.set(f.docId, f.relPath);
        again++;
      }
      if (again > 0) {
        if (this.channelDown) this.localChangesAwaitChannel = true;
        else this.armLocalChangeDrain(scope, LOCAL_CHANGE_FAILURE_RETRY_MS);
      }
    }
    await this.registry.flushCheckpoint();
    if (!scope.isCurrent() || this.uploader !== uploader) return requeue(pending);
    if (result.cancelled) return requeue(pending);
    this.completeRun(scope);
  }

  // ---- InboundHost: letting go of a doc before its path moves --------------
  //
  // The registry is about to rename or remove a file. Anything still holding the
  // OLD path would egest to it afterwards and recreate the file — and because the
  // watcher already dropped that path from the index, the recreated file is indexed
  // under a FRESH doc_id, so the note comes back AND forks into a second server
  // row. There are three independent writers to stop, and missing any one of them
  // leaves that door open.

  async releaseDoc(docId: string, opts: { write?: boolean } = {}): Promise<void> {
    if (opts.write === false) {
      // A folder swap moved this doc's file away from under it: the path its
      // bridges hold names the other folder's same-named note now. Let go of
      // both without a write (ops persisted); the open note is written where it
      // lives once reopened, a resident by `writeOut` once the check settles.
      if (this.currentDocId === docId) {
        this.closeCurrent();
        await bridgeManager.closeCurrent({ write: false });
      }
      if (await this.docStore?.releaseWithoutWrite(docId)) this.swapRetired.add(docId);
      return;
    }
    // 1. The open editor. Kill the network provider FIRST so no further remote
    //    update can arrive and re-arm an egest, then flush + destroy the bridge.
    //    The flush writes any pending bytes to the OLD path, which is what we
    //    want: for a rename they then travel with the file; for a confirmed
    //    removal the subsequent delete takes the final bytes. Nothing is written
    //    back AFTER the move/removal.
    if (this.currentDocId === docId) {
      this.closeCurrent();
      await bridgeManager.closeCurrent();
    }
    // 2 & 3. The background hot bridge and any in-flight cold apply.
    await this.docStore?.release(docId);
  }

  notePathChanged(docId: string, from: string, to: string): void {
    this.onNotePathChanged?.(docId, from, to);
  }

  fileMayLag(docId: string): void {
    const store = this.docStore;
    if (!store) return;
    void store.catchUp(docId).catch((e) => console.warn("[sync] couldn't write a moved note out", e));
  }

  notePathsChanged(moves: ReadonlyArray<{ docId: string; from: string; to: string }>): void {
    if (this.onNotePathsChanged) this.onNotePathsChanged(moves);
    else for (const m of moves) this.onNotePathChanged?.(m.docId, m.from, m.to);
  }

  // ---- Sync rules (#401) --------------------------------------------------

  /** Hidden paths the watcher saw exist lately (path → when): the possible new
   *  half of a move into a folder that doesn't sync. */
  private recentIgnored = new Map<string, number>();
  private static readonly HIDDEN_ARRIVAL_MS = 30_000;

  /** The watcher's `ignored` list (App routes it here). */
  noteIgnoredPaths(paths: readonly string[]): void {
    if (paths.length === 0) return;
    const now = Date.now();
    for (const p of paths) this.recentIgnored.set(p, now);
    for (const [p, at] of this.recentIgnored) {
      if (now - at > SyncManager.HIDDEN_ARRIVAL_MS) this.recentIgnored.delete(p);
    }
  }

  /** sha256 → hidden paths (oldest first), for the files that appeared in
   *  hidden folders lately. Each pairing consumes one path. */
  private async hiddenArrivals(scope: VaultScope): Promise<Map<string, string[]>> {
    const now = Date.now();
    for (const [p, at] of this.recentIgnored) {
      if (now - at > SyncManager.HIDDEN_ARRIVAL_MS) this.recentIgnored.delete(p);
    }
    const out = new Map<string, string[]>();
    if (this.recentIgnored.size === 0) return out;
    try {
      const rows = await ipc.excludedHashes([...this.recentIgnored.keys()], scope.vaultEpoch);
      for (const r of rows) {
        const list = out.get(r.sha256);
        if (list) list.push(r.path);
        else out.set(r.sha256, [r.path]);
      }
    } catch (e) {
      console.warn("[sync-rules] could not read the hidden folder for a move", e);
    }
    return out;
  }

  /** The binary delete queue's question: did this file move into a hidden
   *  folder? Parks it (no server call) when it did. */
  private async binaryMovedToHidden(scope: VaultScope, relPath: string, sha256: string): Promise<boolean> {
    if (this.recentIgnored.size === 0 || !sha256) return false;
    const hidden = await this.hiddenArrivals(scope);
    const to = hidden.get(sha256)?.[0];
    if (!to || !scope.isCurrent()) return false;
    if (!this.registry.parkMovedFile(relPath, to)) return false;
    this.attachments?.forgetFile(relPath);
    this.tellMovedToHidden(relPath);
    return true;
  }

  private tellMovedToHidden(relPath: string): void {
    const name = relPath.split("/").pop() ?? relPath;
    toast(`${name} moved to a folder that doesn't sync. Your teammates keep their copy.`, "neutral");
  }

  private onNoteParked?: (docId: string, relPath: string) => void;
  private onSyncRulesApplied?: () => void;

  /** Registry host hook: the rules now hide this note. Its bridge is already
   *  released; the UI closes the tab (the file stays on disk). */
  noteParked(docId: string, relPath: string): void {
    this.onNoteParked?.(docId, relPath);
  }

  /** Registry host hook: a hidden note came back. Whatever was typed into the
   *  file meanwhile goes up through the external-edit route, and the forced
   *  connect also pulls what teammates wrote while it was hidden (those live
   *  updates were dropped here, never written into the old CRDT). */
  parkedReturned(docId: string, relPath: string): void {
    this.markDiverged(docId);
    this.handleLocalFileChanged(relPath, "modified");
  }

  /** The UI: refresh the sidebar (and close what is now hidden) after rules change. */
  setSyncRulesListeners(listeners: {
    onApplied?: () => void;
    onNoteParked?: (docId: string, relPath: string) => void;
  }): void {
    this.onSyncRulesApplied = listeners.onApplied;
    this.onNoteParked = listeners.onNoteParked;
  }

  /** The rules this session applies (what Rust walks with). */
  syncRulesSource(): string {
    return this.registry.syncRules().source;
  }

  /**
   * The vault's rules as this device last applied them, as `.baaldaignore`
   * text, and the server revision they came from. A `.baaldaignore` that
   * says something else was edited on this computer.
   */
  private appliedRules: { text: string; revision: number | null } | null = null;
  /** One rules reconcile at a time: a file save and a frame can race. */
  private rulesChain: Promise<void> = Promise.resolve();
  private rulesFileTimer: ReturnType<typeof setTimeout> | null = null;
  /** Editors save in bursts (write, rename, touch); read the file once they settle. */
  private static readonly RULES_FILE_SETTLE_MS = 700;

  /** Launch: what Rust already walks with, before anything else reads the tree. */
  private async loadLocalSyncRules(scope: VaultScope): Promise<void> {
    try {
      const doc = await ipc.getSyncRules(scope.vaultEpoch);
      if (scope.isCurrent()) {
        this.registry.setSyncRules(
          new SyncRuleSet(doc?.patterns ?? "", normalizeTypes(doc?.types), normalizeFolders(doc?.folders)),
        );
        this.appliedRules = doc
          ? { text: rulesTextOf(doc), revision: typeof doc.revision === "number" ? doc.revision : null }
          : null;
      }
    } catch (e) {
      console.warn("[sync-rules] could not read this vault's saved rules", e);
    }
  }

  /** The watcher saw the vault root's `.baaldaignore` change (App routes it here). */
  rulesFileChanged(): void {
    if (this.rulesFileTimer) clearTimeout(this.rulesFileTimer);
    this.rulesFileTimer = setTimeout(() => {
      this.rulesFileTimer = null;
      const scope = this.scope;
      if (scope?.isCurrent() && scope.orgId && this.enabled) void this.refreshSyncRules(scope, scope.orgId);
      else void this.applyLocalRulesFile();
    }, SyncManager.RULES_FILE_SETTLE_MS);
  }

  /**
   * Fetch the vault's rules, send this computer's `.baaldaignore` edit when
   * there is one, apply the result and write it back to the file. Never
   * throws. A server without the feature (404), or no answer, keeps what this
   * device already has and leaves the file alone: a rule never deletes, so the
   * only cost of a stale set is a file shown or hidden a little longer.
   */
  refreshSyncRules(
    scope: VaultScope,
    orgId: string,
    /** `answer`: the rules request, when it was already sent. */
    opts: { pull?: boolean; answer?: ReturnType<typeof api.getSyncRules> } = {},
  ): Promise<void> {
    const run = this.rulesChain.then(() => this.refreshSyncRulesNow(scope, orgId, opts));
    this.rulesChain = run.catch(() => undefined);
    return run;
  }

  private async refreshSyncRulesNow(
    scope: VaultScope,
    orgId: string,
    opts: { pull?: boolean; answer?: ReturnType<typeof api.getSyncRules> },
  ): Promise<void> {
    if (!scope.isCurrent()) return;
    let res: Awaited<ReturnType<typeof api.getSyncRules>>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      res = await Promise.race([
        opts.answer ?? api.getSyncRules(orgId),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timed out")), 8000);
        }),
      ]);
    } catch (e) {
      if ((e as { status?: number } | null)?.status !== 404) {
        console.warn("[sync-rules] could not fetch the vault's rules; keeping this device's", e);
      }
      return;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (!scope.isCurrent()) return;
    const features = await this.serverFeatures().catch(() => new Set<string>());
    if (!scope.isCurrent()) return;
    let text = rulesTextOf(res.rules);
    let revision = res.revision;
    let keepFile = false;
    const local = await this.localRulesEdit(scope, res);
    if (!scope.isCurrent()) return;
    if (local === "unreadable") {
      keepFile = true;
    } else if (local !== null) {
      const sent = await this.sendRulesEdit(orgId, local, res, features);
      if (!scope.isCurrent()) return;
      if (sent.kind === "kept") keepFile = true;
      else if (sent.kind === "saved") {
        text = sent.text;
        revision = sent.revision;
      }
    }
    const doc = rulesDocFor(text, revision, features.has(MORE_FILE_TYPES_FEATURE));
    const previous = this.appliedRules;
    const applied = await this.applySyncRules(scope, doc, opts);
    if (!scope.isCurrent()) return;
    // Same rules, newer revision: remember it, or a later edit made here reads
    // as based on an old revision and is replaced.
    if (!applied && previous?.revision !== revision) {
      await ipc.setSyncRules(doc, scope.vaultEpoch).catch(() => undefined);
    }
    this.appliedRules = { text, revision };
    if (!keepFile) await this.writeRulesFile(scope, text);
  }

  /**
   * The edit this computer's `.baaldaignore` holds, if any: it says something
   * real, other than the vault's rules and other than what this device last
   * applied (equal to that, the vault simply moved on and the file is stale).
   * A folder that had its own rules before the file existed (a local vault
   * turning sync on) offers those while the vault has none.
   */
  private async localRulesEdit(
    scope: VaultScope,
    res: { rules: { version: number; patterns: string }; revision: number },
  ): Promise<{ text: string; base: number | null } | null | "unreadable"> {
    let file: string | null;
    try {
      file = await ipc.readRulesFile(scope.vaultEpoch);
    } catch (e) {
      console.warn("[sync-rules] could not read .baaldaignore", e);
      toast(".baaldaignore couldn't be read, so this computer keeps the vault's current rules.", "neutral");
      return "unreadable";
    }
    const server = rulesTextOf(res.rules);
    const applied = this.appliedRules;
    if (isUsableRulesFile(file)) {
      if (sameRulesText(file, server)) return null;
      if (applied && sameRulesText(file, applied.text)) return null;
      return { text: file, base: applied?.revision ?? null };
    }
    if (res.revision === 0 && applied && !sameRulesText(applied.text, server)) {
      return { text: applied.text, base: null };
    }
    return null;
  }

  /** Send a `.baaldaignore` edit as the vault's rules. */
  private async sendRulesEdit(
    orgId: string,
    edit: { text: string; base: number | null },
    res: { revision: number },
    features: ReadonlySet<string>,
  ): Promise<{ kind: "saved"; text: string; revision: number } | { kind: "refused" } | { kind: "kept" }> {
    const problem = patternsProblem(edit.text);
    if (problem) {
      toast(`.baaldaignore wasn't applied. ${problem}`, "error");
      return { kind: "kept" };
    }
    if (!features.has(BAALDAIGNORE_FEATURE)) {
      console.warn("[sync-rules] this server can't store .baaldaignore yet; kept the file as it is");
      return { kind: "kept" };
    }
    if (edit.base !== null && edit.base !== res.revision) {
      toast(
        "Someone changed what syncs in this vault meanwhile, so your edit to .baaldaignore was replaced with theirs.",
        "neutral",
      );
      return { kind: "refused" };
    }
    try {
      const put = await api.putSyncRulesFile(orgId, edit.text, res.revision);
      console.info(`[sync-rules] .baaldaignore is now the vault's rules (revision ${put.revision})`);
      toast("Saved .baaldaignore. Everyone in this vault follows it now.", "success");
      return { kind: "saved", text: rulesTextOf(put.rules), revision: put.revision };
    } catch (e) {
      const status = (e as { status?: number } | null)?.status;
      if (status === 403) {
        toast("Only owners and admins can change what syncs, so your edit to .baaldaignore was undone.", "neutral");
        return { kind: "refused" };
      }
      if (status === 409) {
        toast(
          "Someone changed what syncs in this vault meanwhile, so your edit to .baaldaignore was replaced with theirs.",
          "neutral",
        );
        return { kind: "refused" };
      }
      if (status === 400) {
        const body = (e as { body?: { message?: unknown } }).body;
        const why = typeof body?.message === "string" ? ` ${body.message}` : "";
        toast(`.baaldaignore wasn't applied.${why}`, "error");
        return { kind: "kept" };
      }
      console.warn("[sync-rules] could not save .baaldaignore; will try again", e);
      return { kind: "kept" };
    }
  }

  private async writeRulesFile(scope: VaultScope, text: string): Promise<void> {
    try {
      await ipc.writeRulesFile(text, scope.vaultEpoch);
    } catch (e) {
      console.warn("[sync-rules] could not write .baaldaignore", e);
    }
  }

  /**
   * A vault that doesn't sync: its `.baaldaignore` is the whole story. A
   * missing or empty file is written from the rules in force (the defaults
   * when there are none). A stamped vault is left to the sync session, which
   * asks the server first; signed out, its file waits until then.
   */
  applyLocalRulesFile(): Promise<void> {
    const run = this.rulesChain.then(() => this.applyLocalRulesFileNow());
    this.rulesChain = run.catch(() => undefined);
    return run;
  }

  private async applyLocalRulesFileNow(): Promise<void> {
    if (this.enabled) return;
    try {
      const cfg = await ipc.getVaultConfig().catch(() => null);
      if (cfg && /"serverVaultId"\s*:\s*"[^"]+"/.test(cfg)) return;
      const cached = await ipc.getSyncRules();
      let text: string | null;
      try {
        text = await ipc.readRulesFile();
      } catch (e) {
        console.warn("[sync-rules] could not read .baaldaignore", e);
        return;
      }
      if (this.enabled) return;
      if (!isUsableRulesFile(text)) {
        text = cached ? rulesTextOf(cached) : DEFAULT_BAALDAIGNORE;
        await ipc.writeRulesFile(text).catch((e) => console.warn("[sync-rules] could not write .baaldaignore", e));
      }
      const problem = patternsProblem(text);
      if (problem) {
        toast(`.baaldaignore wasn't applied. ${problem}`, "error");
        return;
      }
      const doc = rulesDocFor(text, null, true);
      const now = new SyncRuleSet(doc.patterns, normalizeTypes(doc.types), normalizeFolders(doc.folders));
      if (cached?.version === 2 && now.sameAs(cached) && this.registry.syncRules().sameAs(cached)) return;
      await ipc.setSyncRules(doc);
      if (this.enabled) return;
      this.registry.setSyncRules(now);
      console.info("[sync-rules] applied this local vault's .baaldaignore");
      this.onSyncRulesApplied?.();
    } catch (e) {
      console.warn("[sync-rules] could not apply this vault's .baaldaignore", e);
    }
  }

  /**
   * Apply one rules document, in the only safe order: the registry parks what
   * the new rules hide, THEN Rust starts hiding it, THEN one pull returns what
   * they stopped hiding (`registry.changeRules` serializes this on the pull
   * chain). Nothing here deletes, uploads or downloads by itself.
   */
  private async applySyncRules(
    scope: VaultScope,
    doc: ipc.SyncRulesDoc,
    opts: { pull?: boolean },
  ): Promise<boolean> {
    if (!scope.isCurrent()) return false;
    if (this.registry.syncRules().sameAs(doc)) return false;
    try {
      await this.registry.changeRules(new SyncRuleSet(doc.patterns, normalizeTypes(doc.types), normalizeFolders(doc.folders)), async () => {
        await ipc.setSyncRules(doc, scope.vaultEpoch);
      });
    } catch (e) {
      console.warn("[sync-rules] could not apply the vault's rules", e);
      return false;
    }
    if (!scope.isCurrent()) return true;
    const parked = this.registry.parkedCount();
    console.info(
      `[sync-rules] applied (${parked.notes} notes, ${parked.files} files set aside on this computer)`,
    );
    this.onSyncRulesApplied?.();
    if (opts.pull !== false && this.enabled) {
      this.handleRegistryChanged("rules");
      this.attachments?.scheduleReconcile();
    }
    return true;
  }

  /**
   * Fill a freshly materialized placeholder from THIS DEVICE's local CRDT.
   *
   * The reported case for #93 needs no network at all: the note's text is
   * already in `.context/index.sqlite` (`yjs_updates` / `yjs_snapshot`), because
   * this device is the one that wrote it. `loadYjsState` is the cheap "do we hold
   * this doc" question; when the answer is no — a genuinely fresh device — we
   * leave the 0-byte placeholder and let the existing lazy paths (open, or the
   * vault channel's backfill) hydrate it.
   *
   * `promote` → write → `demote` is the same three-step the content uploader and
   * the cold-apply path already use, so no new way of touching a doc is invented
   * here. The write goes through the bridge rather than `ipc.writeNote` so the
   * echo hash is set: the watcher event for this write is then recognised as our
   * own and no content push is queued for it.
   */
  /**
   * This device's local state vector for `docId`: the bridge that owns it if
   * one is resident (it may hold ops not yet in SQLite), else the persisted
   * CRDT. Null when the device holds no CRDT for the doc. Read-only: never
   * opens a bridge, so it is safe inside the inbound removal loop.
   */
  async localStateVector(docId: string): Promise<Uint8Array | null> {
    const open = bridgeManager.currentBridge();
    if (open && open.docId === docId) return Y.encodeStateVector(open.doc);
    const resident = this.docStore?.peekResident(docId);
    if (resident) return Y.encodeStateVector(resident.doc);
    const scope = this.scope;
    if (!scope || !scope.isCurrent()) return null;
    const state = await ipc.loadYjsState(docId, scope.vaultEpoch);
    const parts = [...(state.snapshot ? [state.snapshot] : []), ...state.updates];
    if (parts.length === 0) return null;
    return Y.encodeStateVectorFromUpdate(parts.length === 1 ? parts[0] : Y.mergeUpdates(parts));
  }

  /**
   * D1 + D6: `docId` was deleted on the server while this device held unseen
   * work. Offer this device's whole CRDT state to the server's soft-deleted copy
   * (the server accepts pushes while the note's trash window is open), so the
   * team's Trash restores the merged text. One item through the batch route —
   * deliberately NOT through the pusher: its bridges egest to the note's path,
   * which would recreate the file the removal is about to take away, and taking
   * the pusher slot would cancel a running content run.
   *
   * Any refusal (404 / 403 / `note_deleted` / an older server) is final: the
   * `.context/trash` copy the registry made first is the guarantee.
   */
  async recoverDeletedDoc(docId: string, _path: string): Promise<void> {
    const scope = this.scope;
    const vaultId = this.registry.vaultId;
    if (!scope || !scope.isCurrent() || !vaultId || this.serverTooOld) return;
    const state = await ipc.loadYjsState(docId, scope.vaultEpoch);
    const parts = [...(state.snapshot ? [state.snapshot] : []), ...state.updates];
    if (parts.length === 0) return;
    const update = parts.length === 1 ? parts[0] : Y.mergeUpdates(parts);
    if (!scope.isCurrent()) return;
    try {
      const [res] = await api.batchPushDocs(vaultId, [{ docId, update: bytesToBase64(update) }]);
      console.info(`[sync] recovery push for deleted ${docId}: ${res?.status ?? "no answer"}${res?.code ? ` (${res.code})` : ""}`);
    } catch (e) {
      console.info(`[sync] recovery push for deleted ${docId} refused — the local trash copy stands`, e);
    }
  }

  /** {@link InboundHost.serverTexts}. */
  async serverTexts(docIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const out = new Map<string, string>();
    const vaultId = this.registry.vaultId;
    const scope = this.scope;
    if (!vaultId || !scope?.isCurrent() || !(await this.serverFeatures()).has(BOOTSTRAP_ONLY)) return out;
    for (let i = 0; i < docIds.length; i += SEED_BATCH_MAX_ITEMS) {
      const ids = docIds.slice(i, i + SEED_BATCH_MAX_ITEMS);
      const session = await api.createBootstrapSession(vaultId, [], ids);
      for (const id of session.emptyDocs ?? []) out.set(id, "");
      let cursor: number | null = 0;
      while (cursor !== null && scope.isCurrent()) {
        const page = await api.fetchBootstrapPage(vaultId, session.sessionId, { cursor });
        for (const d of decodeBootstrapPage(page.bytes)) {
          const doc = new Y.Doc();
          try {
            Y.applyUpdate(doc, d.update);
            out.set(d.docId, doc.getText("content").toString());
          } finally {
            doc.destroy();
          }
        }
        cursor = page.nextCursor;
      }
    }
    return out;
  }

  /** The markdown this device's local CRDT holds for `docId`, or null (read-only). */
  async localText(docId: string): Promise<string | null> {
    const open = bridgeManager.currentBridge();
    if (open && open.docId === docId) return open.serialize();
    const resident = this.docStore?.peekResident(docId);
    if (resident) return resident.serialize();
    const scope = this.scope;
    if (!scope || !scope.isCurrent()) return null;
    const state = await ipc.loadYjsState(docId, scope.vaultEpoch);
    const parts = [...(state.snapshot ? [state.snapshot] : []), ...state.updates];
    if (parts.length === 0) return null;
    const doc = new Y.Doc();
    try {
      for (const u of parts) Y.applyUpdate(doc, u);
      return doc.getText("content").toString();
    } finally {
      doc.destroy();
    }
  }

  async materializeContent(docId: string, path: string): Promise<boolean> {
    const scope = this.scope;
    const store = this.docStore;
    if (!scope || !scope.isCurrent() || !store) return false;
    // This hook is called only after the registry creates a server-only note's
    // empty file. Keep that fact after its one watcher echo is consumed so the
    // later read-only pull can distinguish the placeholder from a user delete.
    this.unhydratedPlaceholders.add(docId);
    this.registry.markUnhydratedPlaceholder?.(docId);
    try {
      const state = await ipc.loadYjsState(docId, scope.vaultEpoch);
      if (!state.snapshot && state.updates.length === 0) return false;
    } catch {
      return false; // no local CRDT (or it can't be read) ⇒ hydrate lazily
    }
    if (!scope.isCurrent()) return false;
    // Whichever bridge already owns this doc does the write — a second bridge on
    // one doc_id is the doubling bug.
    const open = bridgeManager.currentBridge();
    if (open && open.docId === docId) {
      const wrote = await open.writeThrough();
      if (wrote) {
        this.unhydratedPlaceholders.delete(docId);
        this.registry.clearUnhydratedPlaceholder?.(docId);
      }
      return wrote;
    }
    const resident = store.peekResident(docId);
    if (resident) {
      const wrote = await resident.writeThrough();
      if (wrote) {
        this.unhydratedPlaceholders.delete(docId);
        this.registry.clearUnhydratedPlaceholder?.(docId);
      }
      return wrote;
    }
    const bridge = await store.promote(docId, path, {
      seedFromFile: false, // the file is the 0-byte placeholder we just made
      markRecent: false, // a 500-note pull must not evict the real recency list
      pin: true,
    });
    try {
      if (bridge.serialize().length === 0) return false; // nothing to write
      const wrote = await bridge.writeThrough();
      if (wrote) {
        this.unhydratedPlaceholders.delete(docId);
        this.registry.clearUnhydratedPlaceholder?.(docId);
      }
      return wrote;
    } finally {
      await store.demote(docId);
    }
  }

  /** {@link InboundHost.claimsReleased}: one more pass registers those files. */
  claimsReleased(): void {
    if (this.scope?.isCurrent()) this.handleRegistryChanged("claims-released");
  }

  /** {@link InboundHost.foldersRegistered}. */
  foldersRegistered(paths: readonly string[]): void {
    const scope = this.scope;
    if (!scope?.isCurrent() || this.liveSince == null) return;
    const root = scope.vaultPath.replace(/[\\/]+$/, "");
    void (async () => {
      const gone: string[] = [];
      for (const p of paths) {
        let exists = true;
        try {
          exists = await ipc.folderExists(`${root}/${p}`);
        } catch {
          exists = true; // couldn't ask ⇒ never assume a delete
        }
        if (!exists) gone.push(p);
      }
      if (gone.length === 0 || !scope.isCurrent()) return;
      // Marked first: an inbound pass must not re-create it meanwhile.
      this.registry.markOwnDeletes?.(gone);
      // Only the topmost: the drain removes the ones beneath it, deepest first.
      const tops = gone.filter((p) => !gone.some((q) => q !== p && isUnder(p, q)));
      for (const t of tops) this.goneFolders.set(t, Date.now());
      this.armDiskDeleteDrain(scope, DISK_DELETE_GRACE_MS);
    })().catch((e) => console.warn("[sync] checking registered folders failed", e));
  }

  private ownDeletePullTimer: ReturnType<typeof setTimeout> | null = null;
  private ownDeletePullAt = 0;

  /** {@link InboundHost.pullSoon}. */
  pullSoon(): void {
    this.handleRegistryChanged("folder-first");
  }

  /** {@link InboundHost.pullAfter}: one pull once the latest such mark ends. */
  pullAfter(delayMs: number): void {
    const scope = this.scope;
    if (!scope?.isCurrent()) return;
    const at = Date.now() + Math.max(0, delayMs);
    if (this.ownDeletePullTimer && at <= this.ownDeletePullAt) return;
    if (this.ownDeletePullTimer) clearTimeout(this.ownDeletePullTimer);
    this.ownDeletePullAt = at;
    this.ownDeletePullTimer = setTimeout(() => {
      this.ownDeletePullTimer = null;
      if (scope.isCurrent()) this.handleRegistryChanged("own-delete-expired");
    }, at - Date.now());
  }

  /**
   * Told each time a file leaves this disk: a teammate deleted it, access to
   * it ended, or (`gone`) the server no longer lists a file for this account
   * and an access check confirmed it: unshared or deleted, the two look alike.
   */
  private removalListener: ((path: string, reason: RemovalReason) => void) | null = null;
  setRemovalListener(cb: ((path: string, reason: RemovalReason) => void) | null): void {
    this.removalListener = cb;
  }
  private tellRemoved(path: string, reason: RemovalReason): void {
    try {
      this.removalListener?.(path, reason);
    } catch (e) {
      console.warn("[sync] removal listener threw", e);
    }
  }

  noteRemoved(
    docId: string,
    path: string,
    trashedTo: string | null,
    reason: "deleted" | "revoked",
    crdtCleared = false,
  ): void {
    this.tellRemoved(path, reason);
    // Every verdict below described the local incarnation that just left the
    // readable set. Keeping a terminal no-write result across revocation makes
    // the same stable doc_id permanently ineligible for re-evaluation when it
    // later returns as Read-only. Recovery copies remain in `.context/trash`
    // and are surfaced by the vault checks; the sync failure itself is stale.
    this.localChanges.delete(docId);
    this.creatingDocs.delete(docId);
    this.createdDocs.delete(docId);
    this.divergedDocs.delete(docId);
    this.serverEmpty.delete(docId);
    this.serverBehind.delete(docId);
    this.emptyEverywhere.delete(docId);
    this.permanentFailures.delete(docId);
    this.bulkFailures.delete(docId);
    this.invalidatedFailures.add(docId);
    this.unsendableReported.delete(docId);
    this.unhydratedPlaceholders.delete(docId);
    this.registry.clearUnhydratedPlaceholder?.(docId);
    this.progress?.forgetDoc(docId);

    if (reason === "revoked") {
      // #408: the images only this note embedded go next, while the ACL signal
      // that removed it is still fresh. Debounced and coalesced in the mirror.
      this.attachments?.scheduleReconcile();
    }
    // A deletion drops the local CRDT exactly like a revocation (decided
    // 2026-11-19: deleted means deleted). The server purges the note's content
    // at once, so ops kept here could only ever come back as a doubled copy if
    // a checkpoint restore later re-creates the note under the same id.
    {
      // `releaseDoc` only RELEASED this doc, which deliberately keeps its state
      // vector (a rename doesn't change content, so the manifest stays true).
      // A revocation is the other case: the doc is gone for good, and an id left
      // in the manifest is re-sent in every `hello`, so the server names it in
      // every `ready.revoked` — re-stamping the ACL-authority clock on each
      // reconnect and making "the server announced a change in the last minute"
      // permanently true. `drop` takes it out of the manifest for this session…
      this.docStore?.drop(docId);
      // …and this takes the local CRDT rows (the persisted state vector among
      // them) out of `.context/index.sqlite`, so the next launch doesn't
      // re-advertise it either. It is also the right privacy answer: leaving the
      // note's full text in the local CRDT log would keep readable what deleting
      // the `.md` just took away. Fire-and-forget — a failure only means the
      // vault-open GC sweep tidies it instead, and nothing here may block the
      // removal loop.
      const epoch = this.scope?.vaultEpoch ?? undefined;
      if (!crdtCleared) void ipc.clearYjsDoc(docId, epoch).catch(() => {});
      if (this.scope) this.requestCrdtSweep(this.scope, { immediate: true });
    }
    this.onNoteRemoved?.(docId, path, trashedTo, reason);
  }

  /** Called after an inbound rename lands on disk (store re-points the editor). */
  setInboundListeners(listeners: {
    onNotePathChanged?: (docId: string, from: string, to: string) => void;
    onNotePathsChanged?: (moves: ReadonlyArray<{ docId: string; from: string; to: string }>) => void;
    onNoteRemoved?: (
      docId: string,
      path: string,
      trashedTo: string | null,
      reason: "deleted" | "revoked",
    ) => void;
    onAccessGranted?: (info: { count: number; paths: string[] }) => void;
  }): void {
    this.onNotePathChanged = listeners.onNotePathChanged;
    this.onNotePathsChanged = listeners.onNotePathsChanged;
    this.onNoteRemoved = listeners.onNoteRemoved;
    this.onAccessGranted = listeners.onAccessGranted;
  }

  /** Registry host hook: forward a pass's access grants to the UI listener. */
  accessGranted(info: { count: number; paths: string[] }): void {
    this.onAccessGranted?.(info);
  }

  /**
   * Every registry pull goes through here, so the vault channel's parked updates
   * settle wherever a pull completes — a registry frame, the catch-up pull on
   * every (re)connect, a manual retry, a server-file removal. The mark is taken
   * BEFORE the pull starts: only docs parked before then can be judged by it.
   */
  private async pullRegistry(scope: VaultScope): Promise<boolean> {
    this.registryPullsInFlight++;
    try {
      return await this.pullRegistryInner(scope);
    } finally {
      this.registryPullsInFlight = Math.max(0, this.registryPullsInFlight - 1);
      if (this.registryPullsInFlight === 0 && scope.isCurrent()) {
        this.registryPullEndedAt = Date.now();
        if (this.registryPullTrailing) {
          this.registryPullTrailing = false;
          this.armRegistryPull("registry-frame");
        }
      }
    }
  }

  private async pullRegistryInner(scope: VaultScope): Promise<boolean> {
    const store = this.docStore;
    const mark = store?.parkMark() ?? 0;
    let changed: boolean;
    try {
      changed = await this.registry.pull();
    } catch (e) {
      // A failed pull judged nothing: place what already maps, discard nothing.
      if (scope.isCurrent()) {
        this.settleParkedDocs(scope, store, 0);
        this.recordPullFailure(scope, e);
      }
      throw e;
    }
    if (scope.isCurrent()) {
      this.settleParkedDocs(scope, store, mark);
      this.clearPullFailures(scope);
    }
    return changed;
  }

  /**
   * The failing registry pull Health and the pill report, once the streak is
   * {@link PULL_FAILURE_THRESHOLD} long or {@link PULL_FAILURE_PERSIST_MS} old;
   * null otherwise.
   */
  pullFailure(now = Date.now()): { count: number; since: number; reason: string } | null {
    // Offline, reconnecting or refused already says why nothing new arrives;
    // the vault status wins over this issue.
    if (this.vaultStatus !== "synced") return null;
    return this.pullStreakRaised(now) ? this.pullFailures : null;
  }

  private pullStreakRaised(now = Date.now()): boolean {
    const f = this.pullFailures;
    if (!f) return false;
    return f.count >= PULL_FAILURE_THRESHOLD || now - f.since >= PULL_FAILURE_PERSIST_MS;
  }

  private recordPullFailure(scope: VaultScope, e: unknown): void {
    // A pull that failed because we are offline, or because the session or the
    // app version was refused, is not this problem: each has its own state.
    if (this.vaultStatus !== "synced") return;
    const status = (e as { status?: unknown } | null)?.status;
    if (status === 401 || status === 426) return;
    // A listing that hit REGISTRY_LISTING_TIMEOUT_MS aborts with a message
    // ("signal is aborted without reason") that says nothing to a person.
    const reason =
      (e as { name?: unknown } | null)?.name === "AbortError"
        ? "the server took too long to answer"
        : e instanceof Error
          ? e.message
          : String(e);
    const prev = this.pullFailures;
    this.pullFailures = { count: (prev?.count ?? 0) + 1, since: prev?.since ?? Date.now(), reason };
    if (this.pullFailure() != null) this.rejudgeFinishedRun(scope);
  }

  private clearPullFailures(scope: VaultScope): void {
    const was = this.pullStreakRaised();
    this.pullFailures = null;
    // A pass's registry failures describe THAT pass, and a pull that succeeded
    // has just replaced them. A run left on `error` by one (a file kept on disk
    // while access flapped) was re-judged by nothing, since the idle edge never
    // overwrites `error`; so the vault said "not synced" until the next upload.
    // `completeRun` reads every fact again, so a real failure stays `error`.
    if (
      was ||
      (this.progress?.snapshot().phase === "error" && !this.channelStalled && !this.registry.hasFailures())
    ) {
      this.rejudgeFinishedRun(scope);
    }
  }

  /** No run follows a pull's verdict, so re-stamp a finished run's phase here. */
  private rejudgeFinishedRun(scope: VaultScope): void {
    if (this.contentRunInFlight()) return;
    // An unsettled backfill would make `completeRun` start a download phase;
    // that run stamps its own verdict when it ends.
    if (!this.bulkPhase && this.vaultEngine && !this.vaultEngine.backfillSettled()) return;
    const phase = this.progress?.snapshot().phase;
    if (phase === "done" || phase === "error") this.completeRun(scope);
  }

  /**
   * A registry pull has completed: hand the vault channel's parked updates —
   * backfills for docs that arrived before this device could map them, which is
   * the normal order for a note created on the server — to the doc store, which
   * writes the ones the pull placed and discards the rest. Docs the store had to
   * evict from its bounded buffer lost their base; a reconnect re-requests them
   * (its manifest has no entry for them, so the server sends full state). In a
   * live-only session the bulk engine owns downloads and is left to fetch them.
   *
   * `markedOn` is the store the mark was read from: a channel restarted during
   * the pull has its own sequence, so the mark judges nothing there.
   */
  private settleParkedDocs(scope: VaultScope, markedOn: VaultDocStore | null, mark: number): void {
    const store = this.docStore;
    if (!store) return;
    this.writeOutSwapRetired(store);
    void store
      .settleParked(store === markedOn ? mark : 0)
      .then(() => {
        if (!scope.isCurrent() || store !== this.docStore) return;
        const lost = store.takeOverflowed();
        if (lost.length === 0 || this.vaultEngineLiveOnly) return;
        console.info(`[sync] re-requesting ${lost.length} doc(s) whose early backfill overflowed the buffer`);
        this.vaultEngine?.reconnect({ liveOnly: false });
      })
      .catch((e) => console.warn("[sync] applying parked updates failed", e));
  }

  /**
   * Land the vault on a coherent state after a registry pull.
   *
   * A pull re-enters the `registering` phase (it may create rows for a teammate's
   * new folders/notes), so *something* has to re-stamp a terminal phase or the
   * vault sits on "registering 1/1" forever after someone else adds one note.
   *
   * But a pull can also ADOPT notes — a teammate's new note arrives as a mapped
   * row plus an empty placeholder file. Stamping `done` there would claim the
   * vault is fully synced while that note has no content on this device, and the
   * sidebar would (correctly, and contradictorily) badge its row as not synced.
   * So: if anything is still unconfirmed (or the server told us it holds no
   * content for it), run the content pass that confirms it and let THAT run stamp
   * the terminal phase — `startContentRunIfNeeded` decides which, and defers to
   * the vault channel's backfill if one is still arriving.
   */
  private settleAfterPull(scope: VaultScope): void {
    // Checked BEFORE this pass may start a content run: the sweep waits for an
    // idle session, and a run started below re-checks at fire time anyway.
    if (!this.bulkDownloadPending && !this.contentRunInFlight()) this.requestCrdtSweep(scope);
    if (this.bulkDownloadPending && !this.bulkPhase && !this.contentRunInFlight()) {
      this.bulkDownloadPending = false;
      this.vaultEngineLiveOnly = true;
      this.vaultEngine?.reconnect({ liveOnly: true });
      this.bulkRun = this.runBulkEngine(scope).catch((e) => {
        console.warn("[sync] access restore download failed", e);
      });
      return;
    }
    // A live run will reach its own terminal phase and will pick up whatever the
    // pull added, because the queue is rebuilt from `mappedNotes()` minus the
    // pushed set. Restarting it here instead would let a busy team's structural
    // churn abandon the initial backfill over and over.
    if (this.contentRunInFlight()) return;
    this.startContentRunIfNeeded(scope);
  }

  /**
   * Start the content run, or stamp the terminal phase when there is nothing to
   * send. The ONE entry point for starting a run, called from every edge that can
   * change the answer: the download phase settling, a `ready` frame, a registry
   * pull, and the user's manual retry.
   *
   * Two gates, both load-bearing:
   *
   *  - a run already in flight is left alone. Its queue is rebuilt from
   *    `mappedNotes()` minus the pushed set, so it picks up whatever arrived
   *    while it was running; restarting it would let a busy team's structural
   *    churn abandon the initial backfill over and over.
   *  - the vault channel's backfill must have settled. Uploading a doc the
   *    channel is about to hand us is the double delivery this exists to remove,
   *    and the settle edge re-enters here anyway.
   */
  private startContentRunIfNeeded(scope: VaultScope): void {
    if (!this.enabled || !scope.isCurrent()) return;
    if (this.bulkDownloadPending) {
      // Only the pull the pending bootstrap rides. Not `handleRegistryChanged`:
      // this edge fires on every pull, ready and settle, and replaying an access
      // change's side effects each time (refusals forgotten, embeds re-asked)
      // ran them some twenty times a second during a big import.
      if (!this.contentRunInFlight() && !this.bulkPhase) {
        if (!this.registryPullTimer) console.info("[sync] registry pull requested (bootstrap pending)");
        this.armRegistryPull("reauth");
      }
      return;
    }
    if (this.contentRunInFlight()) return;
    // The bulk engine owns the vault's content right now. Its channel is
    // live-only, so `ready` arrives with a settled backfill and this edge fires
    // immediately — starting the per-doc run here would put a second writer on
    // every doc the batch push is about to send. The bulk phase re-enters here
    // itself once it is done, with only what it left behind.
    if (this.bulkPhase) return;
    // This server does not have the bulk engine. Falling back to the per-note
    // path here is exactly the silent degradation the hard cut exists to
    // prevent: it would open a socket per note, take ~22 minutes on a large
    // vault, and report success. The channel still backfills (the vault is
    // never empty); the content run stays stopped and the phase stays `error`.
    if (this.serverTooOld) return;
    // The `ready.empty` list is still being checked against disk. Starting now
    // would queue every named doc — including the empty placeholders the probe
    // is about to settle — so the probe's completion re-enters here instead.
    if (this.emptyProbe) return;
    const engine = this.vaultEngine;
    if (engine && !engine.backfillSettled()) return;
    if (this.contentWorkList().length === 0) {
      // …but bytes may still be moving. A binary wave reports through the same
      // counter (see `handleBinaryDownloads`), and stamping `done` on top of it
      // would badge the vault fully synced while a 50 MB file is mid-flight.
      // The wave's last settle re-enters here.
      if (this.binaryDownloads > 0) return;
      // Nothing to send. Stamp a terminal phase once, and only once: this edge
      // fires again on every drained inbound frame (a teammate typing), and
      // re-stamping `done` there would be a store write per keystroke.
      const phase = this.progress?.snapshot().phase;
      const stalled = this.channelStalled;
      this.channelStalled = false;
      if (phase !== "done" && (phase !== "error" || stalled)) {
        // The per-doc badges too. A run's uploader stamps every confirmed note
        // `synced` before its first socket; with no run there was nobody to do
        // it, so a fully-synced vault sat on "0/N" folder badges until something
        // happened to start one. Same guard as the phase: once per settle.
        this.badgeConfirmedDocs();
        this.completeRun(scope);
      }
      return;
    }
    this.bulkRun = this.runBulkSync(scope).catch((e) => {
      console.warn("[sync] content sync failed", e);
    });
  }

  /** Report every note the server is known to hold as `synced` (one coalesced
   *  patch). The open note is left to its own provider's reporting. */
  private badgeConfirmedDocs(): void {
    const progress = this.progress;
    if (!progress) return;
    const open = this.docStore?.suppressedDoc() ?? null;
    for (const { docId } of this.registry.mappedNotes()) {
      if (
        docId !== open &&
        this.registry.isPushed(docId) &&
        !this.serverEmpty.has(docId) &&
        !this.serverBehind.has(docId)
      ) {
        progress.doc(docId, "synced");
      }
    }
  }

  /**
   * The docs a content run would push: not confirmed by this device, OR named by
   * the server's `ready.empty` (which outranks our checkpoint). The open note is
   * excluded — its editor session owns that doc's provider.
   *
   * Replaces the old `unconfirmedNotes()` count, which asked the narrower
   * (device-local) question and could therefore never see a note the server had
   * lost. A freshly materialized note is an EMPTY `.md` on disk (the registry
   * writes a placeholder and hydrates lazily), so "in this list" is literally
   * "somebody does not have the content" — not a bookkeeping detail.
   */
  /**
   * Every doc id this session still has work in flight for — the sweep's
   * `pinned` set. Most are already in the registry or the local index; the
   * point is the ones that might not be (a note mid-rename, a delete still in
   * its grace window, a held bulk delete awaiting the user). A few extra ids
   * cost nothing; one missing id costs a note's history.
   */
  private crdtSweepPinned(): string[] {
    const pinned = new Set<string>();
    if (this.currentDocId) pinned.add(this.currentDocId);
    const open = this.docStore?.suppressedDoc() ?? null;
    if (open) pinned.add(open);
    for (const id of this.pendingDiskDeletes.keys()) pinned.add(id);
    for (const id of this.deleteDecisionIds) pinned.add(id);
    for (const d of this.deleteDecision ?? []) pinned.add(d.docId);
    for (const id of this.localChanges.keys()) pinned.add(id);
    for (const id of this.divergedDocs) pinned.add(id);
    return [...pinned];
  }

  /**
   * Reclaim leftover CRDT history while the app runs, not only at vault open.
   *
   * The open-time sweep sees only what was orphaned before this session; a
   * delete, a revocation or a duplicate cleanup later in the session used to
   * wait for a manual "Reclaim". This re-runs the SAME sweep — the
   * registry ids ∪ the local index ∪ {@link crdtSweepPinned} allow-list — once
   * the session is idle.
   *
   * Debounced: every request re-arms one timer, a normal request waits
   * {@link CRDT_SWEEP_INTERVAL_MS}, an `immediate` one (a delete drain or a
   * revocation that removed something) fires as soon as the interval since the
   * last sweep allows. Never more than one sweep per interval. Gated at arm
   * time AND at fire time on a live, current session with the root present, no
   * content run in flight and no bulk download pending — a skipped fire is not
   * retried, the next pull re-arms it. Fire-and-forget; `collectCrdtGarbage`
   * never throws and logs what it removed.
   */
  private requestCrdtSweep(scope: VaultScope, opts: { immediate?: boolean } = {}): void {
    const ready = () =>
      this.enabled &&
      scope.isCurrent() &&
      this.scope === scope &&
      this.isLive() &&
      !this.rootMissing &&
      !this.bulkDownloadPending &&
      !this.bulkPhase &&
      !this.contentRunInFlight();
    if (!ready()) return;
    if (this.crdtSweepTimer) clearTimeout(this.crdtSweepTimer);
    const now = Date.now();
    const sinceLast = this.lastCrdtSweepAt ? now - this.lastCrdtSweepAt : Infinity;
    const floor = Math.max(0, CRDT_SWEEP_INTERVAL_MS - sinceLast);
    const delay = opts.immediate ? floor : Math.max(CRDT_SWEEP_INTERVAL_MS, floor);
    this.crdtSweepTimer = setTimeout(() => {
      this.crdtSweepTimer = null;
      if (!ready()) return;
      this.lastCrdtSweepAt = Date.now();
      console.info("[crdt-gc] idle sweep");
      void this.healForks(scope);
      void collectCrdtGarbage(
        { registryDocIds: () => this.registry.crdtKeepIds() },
        {
          epoch: scope.vaultEpoch ?? undefined,
          pinned: this.crdtSweepPinned(),
          onPruned: (live) => {
            if (scope.isCurrent()) this.docStore?.forgetExcept?.(live);
          },
        },
      );
    }, delay);
  }

  /**
   * One note, one id (`forkHeal.ts`): re-key index rows whose id is not the
   * registry's, folding a fork's local history in when it is provably the same
   * note's. Runs beside each CRDT sweep: the sweep keeps every id the index
   * still holds, and the heal clears a fork's log itself once folded. Never
   * throws.
   */
  private async healForks(scope: VaultScope): Promise<void> {
    if (!scope.isCurrent() || !this.syncable()) return;
    const epoch = scope.vaultEpoch ?? undefined;
    const vaultId = this.registry.vaultId;
    try {
      const { folded } = await healForkedIds({
        titles: () => ipc.listNoteTitles(epoch),
        registeredId: (path) => {
          const m = this.registry.getMappingCi(path);
          return m && m.vaultId === vaultId ? m.docId : null;
        },
        isRegistered: (docId) => this.registry.pathForDocId(docId) !== null,
        busy: (docId) =>
          !scope.isCurrent() ||
          bridgeManager.currentBridge()?.docId === docId ||
          this.docStore?.suppressedDoc() === docId ||
          this.docStore?.peekResident(docId) != null,
        load: (docId) => ipc.loadYjsState(docId, epoch),
        acked: (docId) => this.registry.ackedSvOf?.(docId) ?? null,
        append: (docId, update) => ipc.appendYjsUpdate(docId, update, epoch),
        heal: (path, docId) => ipc.healNoteId(path, docId, epoch),
        clear: (docId) => ipc.clearYjsDoc(docId, epoch),
        stateVector: (docId, sv) => this.docStore?.noteLocalState?.(docId, sv),
        log: (line) => console.info(line),
      });
      // History folded in that the server may lack: push it the way a
      // `ready.behind` doc is pushed.
      if (folded.length > 0 && scope.isCurrent()) {
        for (const id of folded) {
          this.serverBehind.add(id);
          this.divergedDocs.add(id);
        }
        this.startContentRunIfNeeded(scope);
      }
    } catch (e) {
      console.warn("[sync] fork heal failed", e);
    }
  }

  /** True while an idle CRDT sweep is armed (tests / teardown assertions). */
  hasPendingCrdtSweep(): boolean {
    return this.crdtSweepTimer != null;
  }

  /**
   * Is a content run — per-doc OR batched — in flight right now?
   *
   * Every caller wants the same thing: "somebody already owns these docs, leave
   * them alone". Before the batch path existed, `uploader.isRunning()` answered
   * it on its own; now a run can be a `DocBatchPusher` instead, and a guard that
   * missed that would let a `ready` frame (or a local-change drain) start a
   * second writer on docs the first run is mid-push on.
   */
  private contentRunInFlight(): boolean {
    return (this.uploader?.isRunning() ?? false) || this.batchPushing;
  }

  /**
   * Is this doc's FILE still waiting to be created by a bootstrap page or the
   * vault channel's backfill (a deferred placeholder, see `deferredArrival.ts`
   * and `registry.deferredPathFor`)?
   *
   * Such a doc is mapped and not yet `pushed`, so every "never pushed" work list
   * used to queue it — and the push then read a file that is not on disk yet
   * (one Rust ERROR per doc, thousands on a shared-vault join). It has no local
   * content to push: the server is about to hand it over. It becomes ordinary
   * work again once the delivery (or the placeholder fallback) clears the
   * pending entry. A file missing for any OTHER reason is not pending, so it
   * keeps today's handling (the disk-delete drain, and a never-pushed doc keeps
   * its only copy).
   */
  private creationPending(docId: string): boolean {
    return !!this.registry.deferredPathFor?.(docId);
  }

  private contentWorkList(): Array<{ docId: string; relPath: string }> {
    const open = this.docStore?.suppressedDoc() ?? null;
    return this.registry
      .mappedNotes()
      .filter(
        (n) =>
          n.docId !== open &&
          !this.creationPending(n.docId) &&
          // Settled as "nothing anywhere", or failed for a reason a retry can't
          // fix — neither is work (see the field comments).
          !this.emptyEverywhere.has(n.docId) &&
          !this.permanentFailures.has(n.docId) &&
          !this.backedOff(n.docId) &&
          (!this.registry.isPushed(n.docId) ||
            this.serverEmpty.has(n.docId) ||
            this.serverBehind.has(n.docId)),
      );
  }

  /**
   * The server just CREATED rows for these docs, so it holds no content for any
   * of them — the same statement `ready.empty` makes, arriving earlier.
   *
   * Registration is the only moment a client learns this about a brand-new note,
   * and it is what makes a LIVE import batch. `ready` is sent on a handshake and
   * nowhere else, so notes registered mid-session have no server statement until
   * the next connect: the batch pusher may not seed them (it seeds only what the
   * SERVER called empty, under `expectEmpty`), so each one falls back to its own
   * socket — which is precisely why dropping 500 files into a running vault was
   * minutes while the identical import after a relaunch was seconds.
   *
   * `status: "created"` is a stronger statement than `ready.empty`, not a weaker
   * one: the row did not exist a moment ago, so nothing can have pushed content
   * into it. An `adopted` row is deliberately NOT included — adoption is
   * by-path, and the incumbent it adopted may hold anything.
   *
   * This is the `InboundHost` hook the registry calls as it registers; a
   * registry that does not call it simply leaves the live import on the per-doc
   * path, which is the behaviour it had before.
   */
  noteServerCreated(docIds: readonly string[]): void {
    if (!this.syncable()) return;
    for (const docId of docIds) {
      // A doc already settled as "nothing anywhere", or one this device has
      // since confirmed, is not work — and must not be re-queued as if it were.
      if (this.emptyEverywhere.has(docId) || this.permanentFailures.has(docId)) continue;
      this.serverEmpty.add(docId);
    }
  }

  // ---- One-step creates (plan "one-step-note-sync", PR3) -------------------
  //
  // The registry registers a new note WITH its Yjs state on a server that
  // advertises `notes-with-state`; these are the `InboundHost` hooks it calls.
  // No per-note socket: `applied`/`covered` settle from the HTTP answer, and a
  // `conflict` or an adopt onto another id goes through `runHttpMerge`.

  /** Doc ids waiting for an HTTP pull-then-merge. */
  private pendingMerge = new Set<string>();
  /** Local ids an adopt onto another id replaced; released before the merge. */
  private pendingLoserRelease = new Set<string>();
  /**
   * Merge ids parked because the open note owns them (the id itself, or the
   * path of an open adopt LOSER). Never dropped: `closeCurrent` and the next
   * `runHttpMerge` put them back in `pendingMerge` once the editor lets go.
   * Scoped, so a vault switch cannot replay them into another vault.
   */
  private deferredMerge = new Map<string, VaultScope>();
  private httpMerging = false;
  /**
   * States sent with a create and not settled yet, by doc id, oldest first (a
   * retry builds another). Kept because a merge that finds the server holding
   * one of them is meeting OUR older text, never a teammate's.
   */
  private sentSeeds = new Map<string, NoteSeedState[]>();
  /** When a doc's create was last sent: its updates wait until it is settled. */
  private seedSentAt = new Map<string, number>();
  /** Docs whose create is on its way with its text (`buildNoteState`). */
  private creatingDocs = new Set<string>();
  /** Docs whose text this session put on the server itself, answered for. */
  private createdDocs = new Set<string>();
  /** `bootstrap` frames still being looked at (`allCreatedHere`). */
  private ownGrantChecks = 0;

  /**
   * Did this session create every one of these docs? Asked of the notes the
   * server names after a batch of ours made them readable: the frame can come
   * before the answer to the create, so those still on their way are waited for.
   */
  private async allCreatedHere(docIds: string[], scope: VaultScope): Promise<boolean> {
    const until = Date.now() + SEED_HOLD_MS;
    const known = (id: string) => this.createdDocs.has(id) || this.creatingDocs.has(id);
    this.ownGrantChecks++;
    try {
      while (docIds.every(known)) {
        if (docIds.every((id) => this.createdDocs.has(id))) return true;
        if (Date.now() >= until || !scope.isCurrent()) return false;
        await sleepMs(100);
      }
      return false;
    } finally {
      this.ownGrantChecks--;
    }
  }

  /** The server has answered for `docId`: let the updates that waited in. */
  private seedSettled(docId: string): void {
    this.sentSeeds.delete(docId);
    if (this.seedSentAt.delete(docId) && this.docStore?.parkedDocs?.().includes(docId)) {
      void this.docStore.settleParked(-1).catch((e) => console.warn("[sync] held updates not applied", e));
    }
  }

  /** The newest state this device sent that `update` contains whole. */
  private ownSeedIn(docId: string, update: Uint8Array): NoteSeedState | null {
    const seeds = this.sentSeeds.get(docId);
    if (!seeds) return null;
    const has = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(update));
    for (let i = seeds.length - 1; i >= 0; i--) {
      const sv = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(seeds[i].state));
      if (sv.size > 0 && [...sv].every(([client, clock]) => (has.get(client) ?? 0) >= clock)) return seeds[i];
    }
    return null;
  }

  /**
   * What this device already knows of the server's copy before a merge:
   * - `in-local-history`: the local CRDT holds all of it;
   * - a state and its text's hash: the file was last agreed at that text (a
   *   create this device sent, or the server's text itself, recorded as the
   *   note's disk base), so what the file holds now is an edit of it;
   * - null: two texts that never met. The server's wins.
   */
  private async knownBefore(
    docId: string,
    update: Uint8Array,
    scope: VaultScope,
  ): Promise<"in-local-history" | { state: Uint8Array; textSha256: string } | null> {
    const server = new Y.Doc();
    const local = new Y.Doc();
    try {
      Y.applyUpdate(server, update);
      const saved = await ipc.loadYjsState(docId, scope.vaultEpoch);
      if (saved.snapshot) Y.applyUpdate(local, saved.snapshot);
      for (const u of saved.updates) Y.applyUpdate(local, u);
      const mine = Y.decodeStateVector(Y.encodeStateVector(local));
      const theirs = [...Y.decodeStateVector(Y.encodeStateVector(server))];
      if (theirs.length > 0 && theirs.every(([client, clock]) => (mine.get(client) ?? 0) >= clock)) {
        return "in-local-history";
      }
      const own = this.ownSeedIn(docId, update);
      if (own) return own;
      const base = await ipc.getDiskBase(docId, scope.vaultEpoch);
      const textSha256 = await sha256Hex(server.getText("content").toString());
      return base && base === textSha256 ? { state: update, textSha256 } : null;
    } catch (e) {
      console.warn(`[sync] could not look up what this computer knew of ${docId}`, e);
      return this.ownSeedIn(docId, update);
    } finally {
      server.destroy();
      local.destroy();
    }
  }

  /** The cached `/health` features (shared with the sidebar poll). */
  serverFeatures(): Promise<ReadonlySet<string>> {
    return cachedServerFeatures(authManager.getServerUrl(), () => api.getHealth());
  }

  /**
   * The state to register with. A doc with local CRDT sends it; an empty one
   * sends a THROWAWAY doc seeded from the file, so the live local doc is
   * seeded only once the server confirms it holds those exact ops
   * (`noteSeeded`). Never the open note: its editor's `DocSync` owns it.
   */
  async buildNoteState(docId: string, relPath: string): Promise<NoteSeedState | null> {
    const scope = this.scope;
    const store = this.docStore;
    if (!scope?.isCurrent() || !store || !this.syncable()) return null;
    if (store.suppressedDoc() === docId || this.permanentFailures.has(docId)) return null;
    const bridge = await store.promote(docId, relPath, {
      seedFromFile: false,
      markRecent: false,
      pin: true,
    });
    try {
      const text = bridge.serialize();
      this.creatingDocs.add(docId);
      if (text.length > 0) {
        return {
          state: Y.encodeStateAsUpdate(bridge.doc),
          textSha256: await sha256Hex(text),
          fresh: false,
        };
      }
      const file = await ipc.readNote(relPath, scope.vaultEpoch);
      const tmp = new Y.Doc();
      try {
        if (file.length > 0) tmp.getText("content").insert(0, file);
        const seed = { state: Y.encodeStateAsUpdate(tmp), textSha256: await sha256Hex(file), fresh: true };
        if (file.length > 0) this.sentSeeds.set(docId, [...(this.sentSeeds.get(docId) ?? []).slice(-2), seed]);
        this.seedSentAt.set(docId, Date.now());
        return seed;
      } finally {
        tmp.destroy();
      }
    } finally {
      await store.demote(docId);
    }
  }

  /**
   * The server holds `seed.state` (`applied`, or `covered` on a retry). Only
   * called after its answer, so a crash mid-request leaves the note unpushed.
   */
  async noteSeeded(docId: string, sv: Uint8Array | null, seed: NoteSeedState): Promise<void> {
    const scope = this.scope;
    const store = this.docStore;
    if (!scope?.isCurrent()) return;
    const openByEditor = !!store && store.suppressedDoc() === docId;
    /** The file still held the seed's exact bytes and the local doc now holds
     *  the seed: record them as this note's disk base (below). */
    let agreedAt: string | null = null;
    /** The file changed meanwhile and that edit is in the local doc, unsent. */
    let editedMeanwhile = false;
    if (seed.fresh && store && !openByEditor) {
      const relPath = this.registry.pathForDocId(docId);
      if (relPath) {
        // The file can change between build and answer: a script or agent
        // that creates a file and fills it a moment later (#406). Its watcher
        // event arrived while the note was still unmapped, so it only asked
        // for a registry pull, and nothing would ever read the new bytes.
        // Settling here would mark the note synced while the server holds the
        // OLD text (often nothing) for every other device. Merge instead.
        const differs = await this.fileDiffersFrom(relPath, seed.textSha256, scope);
        if (!scope.isCurrent()) return;
        if (differs === null && !(await ipc.noteExists(relPath, scope.vaultEpoch).catch(() => true))) {
          // The file was deleted while its create was being answered. The
          // server holds this state; loading it into a bridge here would egest
          // the file straight back and cancel the user's delete. Settle only.
          this.registry.markPushed(docId);
          this.creatingDocs.delete(docId);
          this.createdDocs.add(docId);
          const gone = sv ?? (() => { try { return Y.encodeStateVectorFromUpdate(seed.state); } catch { return null; } })();
          if (gone) this.registry.recordAck?.(docId, gone);
          // Its watcher removal arrived before the note was mapped and was
          // dropped ("the server has no note to delete"), so this is the delete
          // now. Left alone, the next pull wrote the file back for everyone.
          this.queueDiskDelete(scope, relPath);
          return;
        }
        const fileMoved = differs === true;
        const unclaim = attributeRecoveryCopies(relPath, { kind: "conflictKeptServer", docId });
        // The server holds exactly the text we sent, so the file's newer text is
        // an edit of it: taken in here and pushed like any other. An EMPTY one
        // still goes through the merge, which looks at the server first.
        const sentText = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(seed.state)).size > 0;
        let raced = fileMoved && !sentText;
        try {
          const bridge = await store.promote(docId, relPath, {
            seedFromFile: false,
            markRecent: false,
            pin: true,
          });
          try {
            if (raced) {
              // Nothing applied: the merge below starts from the server's
              // state and folds the file's current bytes in on top of it.
            } else if (fileMoved && bridge.serialize().length === 0) {
              bridge.fileCameFrom(seed.state, seed.textSha256);
              bridge.applyRemote(seed.state);
              await mergeFileAfterPull(bridge, { ingestFromFile: true, preIngested: false });
              editedMeanwhile = true;
            } else if (bridge.serialize().length === 0) {
              // The SAME ops the server holds (same client id and clocks): the
              // later merge of the two is a no-op, never a doubled body.
              bridge.applyRemote(seed.state);
            } else {
              raced = true;
            }
          } finally {
            // Awaited retire (flush + persist) BEFORE any clear below.
            await store.demote(docId).catch(() => {});
          }
        } finally {
          unclaim();
        }
        if (!raced && differs === false) agreedAt = relPath;
        if (raced) {
          // Something seeded this doc between build and answer. Its ops are
          // NOT the server's; merging them would double the text. Drop the
          // local CRDT (the file keeps the text) and pull-merge instead. The
          // bridge is already retired, so nothing can re-persist after the clear.
          // Only when we sent text. An empty note's server copy holds nothing a
          // local op could double, and the file's new text may be on its way up
          // already (its own save asked for it): thrown away here, the merge
          // read the file again under a second identity and the text was there
          // twice.
          if (sentText) {
            store.drop(docId);
            await ipc.clearYjsDoc(docId, scope.vaultEpoch);
          }
          if (fileMoved) {
            console.info(`[sync] ${relPath} changed while it was being registered; merging its current text`);
          }
          this.noteNeedsMerge([docId]);
          return;
        }
      }
    }
    this.registry.markPushed(docId);
    this.creatingDocs.delete(docId);
    this.createdDocs.add(docId);
    let ack = sv;
    if (!ack) {
      try {
        ack = Y.encodeStateVectorFromUpdate(seed.state);
      } catch {
        ack = null; // only leaves the inbound gate more conservative
      }
    }
    if (ack) this.registry.recordAck?.(docId, ack);
    if (editedMeanwhile) this.divergedDocs.add(docId);
    else this.divergedDocs.delete(docId);
    this.serverEmpty.delete(docId);
    this.serverBehind.delete(docId);
    this.syncPause.writeAccepted();
    this.progress?.doc(docId, "synced");
    // A seed built from the local CRDT holds those ops, so a file that moved on
    // during the request only needs the ingest + push its lost watcher event
    // would have queued (#406). The open note's editor ingests its own file.
    this.seedSettled(docId);
    if ((!seed.fresh || editedMeanwhile) && !openByEditor) {
      const relPath = this.registry.pathForDocId(docId);
      const differs = relPath ? await this.fileDiffersFrom(relPath, seed.textSha256, scope) : null;
      if (differs === false) agreedAt = relPath;
      // Gone (deleted or renamed) while its create was being answered: its
      // removal was dropped, since nothing was mapped there yet.
      if (
        relPath &&
        differs === null &&
        scope.isCurrent() &&
        !(await ipc.noteExists(relPath, scope.vaultEpoch).catch(() => true))
      ) {
        this.queueDiskDelete(scope, relPath);
      }
      if (relPath && differs === true) {
        if (!scope.isCurrent()) return;
        this.localChanges.set(docId, relPath);
        this.note("info", "push-queued", "Changed while it was being registered. Sending the newer text", {
          docId,
          path: relPath,
        });
        this.armLocalChangeDrain(scope, LOCAL_CHANGE_DEBOUNCE_MS);
      }
    }
    // The disk base: the bytes this device and the CRDT last agreed on. A note
    // created on this disk (an agent's or a script's file) never passed through
    // a bridge read or write, so it had none, and the closed-app pass skips a
    // note with no base: an edit made to it while the app was shut never went
    // up (2026-11-28). The file still hashes to the seed and the doc holds it.
    // A file that moved on is left unrecorded: its own push records it.
    if (agreedAt && scope.isCurrent()) {
      await ipc.setDiskBase(docId, seed.textSha256, scope.vaultEpoch).catch(() => {});
    }
  }

  /** Resolve once no content run or bulk phase holds the pusher, or after `maxMs`. */
  private async waitForContentSlot(scope: VaultScope, maxMs: number): Promise<void> {
    const until = Date.now() + maxMs;
    while (scope.isCurrent() && (this.contentRunInFlight() || this.bulkPhase) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /**
   * Does the file at `relPath` no longer hash to `sha256`? null when it cannot
   * be read (missing, epoch switch): no evidence either way, so callers keep
   * today's behaviour.
   */
  private async fileDiffersFrom(relPath: string, sha256: string, scope: VaultScope): Promise<boolean | null> {
    try {
      const text = await ipc.readNote(relPath, scope.vaultEpoch);
      return (await sha256Hex(text)) !== sha256;
    } catch {
      return null;
    }
  }

  /** Queue docs whose server copy we have not seen for an HTTP merge. */
  noteNeedsMerge(docIds: readonly string[], loserIds: readonly string[] = []): void {
    const scope = this.scope;
    if (!scope?.isCurrent() || !this.syncable()) return;
    // Local ids an adopt replaced (the registry already rebound the index row
    // to the winner): their resident bridge, if any, must not keep writing the
    // same file while the winner's merge does.
    for (const l of loserIds) if (!docIds.includes(l)) this.pendingLoserRelease.add(l);
    for (const d of docIds) {
      this.creatingDocs.delete(d); // the server's text is somebody else's
      if (!this.permanentFailures.has(d)) this.pendingMerge.add(d);
    }
    void this.runHttpMerge(scope).catch((e) => console.warn("[sync] HTTP merge failed", e));
  }

  /** Put parked merges whose note is no longer open back in the queue. */
  private requeueDeferredMerges(): void {
    if (this.deferredMerge.size === 0) return;
    const open = this.docStore?.suppressedDoc() ?? null;
    for (const [id, sc] of this.deferredMerge) {
      if (!sc.isCurrent()) {
        this.deferredMerge.delete(id);
      } else if (id !== open) {
        this.deferredMerge.delete(id);
        if (!this.permanentFailures.has(id)) this.pendingMerge.add(id);
      }
    }
  }

  /** Docs {@link runHttpMerge} is putting together right now. */
  private readonly mergingDocs = new Set<string>();

  private async runHttpMerge(scope: VaultScope): Promise<void> {
    if (this.httpMerging) return;
    this.requeueDeferredMerges();
    this.httpMerging = true;
    try {
      while (this.pendingMerge.size > 0 && scope.isCurrent()) {
        const ids = [...this.pendingMerge].slice(0, SEED_BATCH_MAX_ITEMS);
        for (const id of ids) this.pendingMerge.delete(id);
        // One hand on a note at a time: a sender holding the still-empty note
        // was about to fill it from its file while this let go of it and filled
        // it too, and the text was there twice. The senders skip these.
        for (const id of ids) this.mergingDocs.add(id);
        try {
          const until = Date.now() + MERGE_START_WAIT_MS;
          while (scope.isCurrent() && this.contentRunInFlight() && Date.now() < until) await sleepMs(50);
          await this.httpMergeOnce(scope, ids);
        } finally {
          for (const id of ids) this.mergingDocs.delete(id);
        }
      }
    } finally {
      this.httpMerging = false;
    }
  }

  /**
   * HTTP pull-then-merge for docs the server holds content for that this
   * device has not seen: fetch exactly those docs (`bootstrap` `only`), start
   * each from an EMPTY local doc + the server's state, fold the file in with
   * the uploader's own post-pull routine (`mergeFileAfterPull`), then push the
   * merged state through docs/batch WITHOUT `expectEmpty` (a merge). Local
   * state is never applied blindly onto a doc the server already filled.
   * Fallback, for an old server or a failed pull: the per-doc uploader, which
   * pulls before it seeds.
   */
  private async httpMergeOnce(scope: VaultScope, batch: string[]): Promise<void> {
    const vaultId = this.registry.vaultId;
    const store = this.docStore;
    // An adopt LOSER that is the open note: the editor's bridge and DocSync are
    // bound to that dead id and still write its file. Keep it queued (released
    // when the note closes) and park the winner merge for the SAME path, or two
    // bridges would write one file.
    let openLoserPath: string | null = null;
    if (store && this.pendingLoserRelease.size > 0) {
      const losers = [...this.pendingLoserRelease];
      this.pendingLoserRelease.clear();
      for (const l of losers) {
        if (store.suppressedDoc() === l) {
          this.pendingLoserRelease.add(l);
          openLoserPath = this.currentRelPath;
          console.warn(
            `[sync] open note ${l} was adopted onto another id; its merge waits until it closes`,
          );
          continue;
        }
        await store.release(l).catch(() => {});
        store.drop(l);
      }
    }
    // The editor owns these files: park them BEFORE any path (the HTTP merge
    // or the uploader fallback) can open a second bridge on the same file.
    const ownedByEditor = (docId: string, relPath: string | null): boolean =>
      !!store &&
      (store.suppressedDoc() === docId ||
        (openLoserPath !== null && relPath !== null && samePathKey(relPath, openLoserPath)));
    const ids: string[] = [];
    for (const docId of batch) {
      if (ownedByEditor(docId, this.registry.pathForDocId(docId))) {
        this.deferredMerge.set(docId, scope);
        console.info(`[sync] HTTP merge of ${docId} deferred: the note is open`);
      } else {
        ids.push(docId);
      }
    }
    if (ids.length === 0) return;
    const fallback = (list: readonly string[]) => {
      for (const id of list) {
        this.mergingDocs.delete(id); // the senders' again
        this.serverBehind.add(id);
        this.divergedDocs.add(id);
      }
      this.startContentRunIfNeeded(scope);
    };
    const features = await this.serverFeatures();
    if (!vaultId || !store || !features.has(BOOTSTRAP_ONLY)) return fallback(ids);

    const pulled = new Map<string, Uint8Array>();
    /** Docs the server says it holds no text for. */
    let serverEmpty: ReadonlySet<string> = new Set();
    try {
      const session = await api.createBootstrapSession(vaultId, [], ids);
      serverEmpty = new Set(session.emptyDocs ?? []);
      let cursor: number | null = 0;
      while (cursor !== null && scope.isCurrent()) {
        const page = await api.fetchBootstrapPage(vaultId, session.sessionId, { cursor });
        for (const d of decodeBootstrapPage(page.bytes)) {
          pulled.set(d.docId, d.update.slice()); // pages are subarrays: copy
        }
        cursor = page.nextCursor;
      }
    } catch (e) {
      console.warn("[sync] bootstrap `only` pull failed; per-doc fallback", e);
      return fallback(ids);
    }
    if (!scope.isCurrent()) return;

    const work: DocPushWork[] = [];
    const leftovers: string[] = [];
    for (const docId of ids) {
      const relPath = this.registry.pathForDocId(docId);
      if (!relPath) continue; // unmapped now (deleted / renamed away): nothing to merge into
      if (ownedByEditor(docId, relPath)) {
        // Opened during the pull. Merging under the editor would put a second
        // bridge on the same path; park the id until the note closes.
        this.deferredMerge.set(docId, scope);
        console.info(`[sync] HTTP merge of ${docId} deferred: the note is open`);
        continue;
      }
      // The fresh bridge saves the local text to `.context/trash` exactly when
      // the server's text differs from a non-empty file (`unagreedFile`); that
      // copy is reported as a kept-server conflict, nothing for a clean adopt.
      const unclaim = attributeRecoveryCopies(relPath, { kind: "conflictKeptServer", docId });
      try {
        // Start from nothing: whatever this device built locally is not the
        // server's history, and the file holds the text anyway. `release` is
        // AWAITED: `drop` alone retires the old bridge in the background, and
        // its final persist / disk-base write could land after the clear below,
        // so the fresh bridge would hydrate the local ops next to the server's
        // (the doubling this path exists to prevent).
        await store.release(docId);
        const update = pulled.get(docId);
        const known = update && update.byteLength > 0 ? await this.knownBefore(docId, update, scope) : null;
        // Local history that already holds everything the server has is not a
        // second history: nothing can double, and clearing it would turn an
        // edit made here since into a stranger's text.
        // Nor when the server held nothing: what is here may have gone up since
        // that answer, and re-reading the file as new text then doubled it.
        if (known !== "in-local-history" && !serverEmpty.has(docId)) {
          store.drop(docId); // the cached state vector etc.; the bridge is gone
          await ipc.clearYjsDoc(docId, scope.vaultEpoch);
        }
        const bridge = await store.promote(docId, relPath, {
          seedFromFile: false,
          markRecent: false,
          pin: true,
        });
        try {
          if (update && update.byteLength > 0) {
            if (known && known !== "in-local-history") bridge.fileCameFrom(known.state, known.textSha256);
            bridge.applyRemote(update);
          }
          // An id the server omitted (unreadable now) gets the file as an
          // orphan seed only if it is really empty there — same as the uploader.
          await mergeFileAfterPull(bridge, { ingestFromFile: true, preIngested: false });
          await bridge.flushEgest();
        } finally {
          await store.demote(docId).catch(() => {});
        }
        this.seedSettled(docId);
        work.push({ docId, relPath, serverEmpty: false });
      } catch (e) {
        console.warn(`[sync] HTTP merge of ${docId} failed; per-doc fallback`, e);
        leftovers.push(docId);
      } finally {
        unclaim();
      }
    }
    for (const id of ids) this.mergingDocs.delete(id); // put together: from here it is only sent
    if (leftovers.length > 0) fallback(leftovers);
    if (work.length === 0 || !scope.isCurrent()) return;
    // A run already in flight owns the pusher slot. Its work list was taken
    // when it started and a finished run looks for nothing new, so handing
    // these docs to it left them unsent until the next connect (#406). The
    // merged text is already persisted: wait for the slot, then push here.
    if (this.contentRunInFlight() || this.bulkPhase) {
      await this.waitForContentSlot(scope, MERGE_PUSH_WAIT_MS);
      if (!scope.isCurrent()) return;
      if (this.contentRunInFlight() || this.bulkPhase) {
        return fallback(work.map((w) => w.docId));
      }
    }
    const result = await this.runDocBatchPush(scope, vaultId, store, work);
    if (!result) return fallback(work.map((w) => w.docId));
    const notPushed = [
      ...result.conflicts,
      ...result.oversized.map((w) => w.docId),
      ...result.deferred.map((w) => w.docId),
      ...result.denied,
      // A transient refusal or a missing answer: still unpushed (only
      // `applied`/`skipped` mark a doc pushed), so the per-doc path retries it.
      // Permanent refusals and the shrink brake stay where the run put them.
      ...result.failures
        .filter((f) => !f.permanent && f.kind !== "shrink-held")
        .map((f) => f.docId),
    ];
    if (notPushed.length > 0) fallback(notPushed);
  }

  /**
   * A `ready` frame named the readable docs this device holds ops the server
   * lacks for. Arrives right before the same frame's `empty` list, whose
   * handler starts the run — so by then these are already in the work list.
   * Also recorded as diverged: "file == doc" is not "nothing to send" for them.
   */
  private handleServerBehind(docIds: string[], scope: VaultScope): void {
    if (!scope.isCurrent()) return;
    // Hidden by the vault's sync rules (#401): never pushed from here.
    docIds = docIds.filter((id) => !this.registry.isParked(id));
    if (docIds.length > 0) {
      this.note(
        "info",
        "server-behind",
        `${docIds.length} ${docIds.length === 1 ? "note has" : "notes have"} edits the server never received`,
      );
    }
    this.serverBehind = new Set(docIds);
    for (const docId of docIds) this.divergedDocs.add(docId);
  }

  /**
   * A `ready` frame told us which readable docs the server holds no content for.
   *
   * Every `ready` re-arms the run, which is what makes the uploader's failure
   * streak a PAUSE rather than a verdict: a server that was dead when the run
   * gave up will, when it comes back, send a `hello`→`ready` round that starts a
   * fresh one. Nothing else restarted it before — a five-failure streak stranded
   * every remaining note until sign-out.
   */
  private handleServerEmpty(docIds: string[], truncated: boolean, scope: VaultScope): void {
    if (!scope.isCurrent()) return;
    docIds = docIds.filter((id) => !this.registry.isParked(id));
    this.clearChannelWatchdog(); // `ready` arrived — the channel is alive
    if (docIds.length > 0) {
      this.note(
        "info",
        "server-empty",
        `Server asked for the content of ${docIds.length} ${docIds.length === 1 ? "note" : "notes"}`,
      );
    }
    this.serverEmptyTruncated = truncated;
    // A live run keeps its queue and picks this set up on its next pass; only
    // the set is refreshed here. The refresh itself may need the disk (see
    // `settleServerEmpty`); when it does, the run start waits for it.
    const settled = this.settleServerEmpty(docIds, scope);
    if (settled instanceof Promise) {
      const probe = settled.then(() => {
        if (this.emptyProbe === probe) this.emptyProbe = null;
        if (!scope.isCurrent()) return;
        this.startContentRunIfNeeded(scope);
      });
      this.emptyProbe = probe;
      return;
    }
    this.serverEmpty = settled;
    this.startContentRunIfNeeded(scope);
  }

  /**
   * Turn `ready.empty` into the docs that actually need a push, settling the
   * ones this device has nothing for (see {@link emptyEverywhere}).
   *
   * Synchronous when nothing has to be read — a doc whose path is unknown here
   * stays in the list (the run can't manufacture work for it anyway, but this
   * layer must not decide that), and one already settled is skipped without a
   * read. Otherwise the remaining files are read with bounded concurrency and
   * the result lands in `serverEmpty` when the promise resolves. Every step is
   * scope-guarded: a vault switch mid-probe leaves the new vault's set alone.
   */
  private settleServerEmpty(docIds: string[], scope: VaultScope): Set<string> | Promise<void> {
    const keep = new Set<string>();
    const toProbe: Array<{ docId: string; relPath: string }> = [];
    for (const docId of docIds) {
      if (this.emptyEverywhere.has(docId) || this.permanentFailures.has(docId)) continue;
      if (this.backedOff(docId)) continue;
      const relPath = this.registry.pathForDocId(docId);
      if (!relPath) {
        keep.add(docId);
        continue;
      }
      // A server-only note whose placeholder is deferred until its bootstrap
      // page lands is not on disk yet, and the server holds nothing for it:
      // there is nothing here to push. Probing it only read a missing file
      // (one Rust ERROR line per doc, thousands on a shared-vault join).
      // Neither kept nor settled: the next connect asks again once it exists.
      if (this.registry.deferredPathFor?.(docId)) continue;
      toProbe.push({ docId, relPath });
    }
    if (toProbe.length === 0) return keep;
    const settledNow: string[] = [];
    return runPool(
      toProbe,
      async ({ docId, relPath }) => {
        let empty = false;
        try {
          empty = await this.fileIsEmpty(relPath, scope);
        } catch {
          empty = false; // unreadable ⇒ let the run try (and report) it
        }
        if (!scope.isCurrent()) return;
        // The FILE being empty is only half the question. `materializeContent`
        // fills a server-only placeholder from this device's local CRDT, and
        // when its `writeThrough` fails (disk full, permission, epoch switch)
        // the file stays 0 bytes while the doc still holds the note. Settling on
        // the file alone marked that doc pushed and badged it synced, so it was
        // never queued again and its text lived only in `index.sqlite` —
        // permanent divergence behind a green badge. "Nothing anywhere" has to
        // mean the doc too.
        if (empty && !(await this.docEmptyLocally(docId, scope))) empty = false;
        if (!scope.isCurrent()) return;
        if (!empty) {
          keep.add(docId);
          return;
        }
        // Nothing here, nothing there. Confirmed by definition — there is no
        // content whose arrival on the server could still be pending.
        this.emptyEverywhere.add(docId);
        this.registry.markPushed(docId);
        this.progress?.doc(docId, "synced");
        settledNow.push(docId);
      },
      { concurrency: IPC_CONCURRENCY, shouldStop: () => !scope.isCurrent() },
    ).then(() => {
      if (!scope.isCurrent()) return;
      this.serverEmpty = keep;
      this.progress?.flush();
      this.reportConfirmedEmpty(settledNow, scope);
    });
  }

  /**
   * Tell the server which notes were just settled as empty everywhere (#257),
   * so it can tell a genuinely empty note from an upload that never arrived.
   *
   * Fire-and-forget and purely informational: the server only stamps a marker
   * (`notes.confirmed_empty_at`, and only on notes it holds no content for) and
   * changes no content; nothing on either side reads the marker to clear or
   * skip a note, and `ready.empty` still names these docs. A failure (offline,
   * an older server without the route) costs only the count, and the doc is
   * reported again on a later connect because `ready.empty` names it again.
   * Once per doc per session — `emptyEverywhere` already keeps a settled doc
   * from being probed twice, so this cannot loop.
   */
  private reportConfirmedEmpty(docIds: string[], scope: VaultScope): void {
    const vaultId = this.registry.vaultId;
    if (!vaultId || docIds.length === 0) return;
    void (async () => {
      for (let i = 0; i < docIds.length; i += ACCESS_CHECK_MAX) {
        if (!scope.isCurrent()) return;
        try {
          await api.confirmEmptyNotes(vaultId, docIds.slice(i, i + ACCESS_CHECK_MAX));
        } catch {
          return; // informational: never retried in a loop, never surfaced
        }
      }
    })();
  }

  /**
   * Does this device hold NO text for a doc — resident bridge first, then the
   * local CRDT store?
   *
   * The companion probe to `registry.isNoteEmptyOnDisk`, and deliberately
   * conservative: anything unreadable answers false, which keeps the doc in the
   * push queue (a re-push costs a round trip; a wrong settle costs the text).
   */
  /**
   * Is this note's FILE empty — asking the cheapest question that can answer it?
   *
   * `ready.empty` names every readable doc the server holds no content for, on
   * EVERY connect and up to 2,000 at a time, and reading all of them in full to
   * learn "is it empty" was the single dumbest read in the sync layer: a vault
   * of 300 zero-byte `_Index.md` stubs paid 300 whole-file reads per reconnect.
   *
   * `file_stat` answers it without the bytes for the two cases that matter:
   * size 0 is empty, and anything over {@link EMPTY_PROBE_MAX_BYTES} has content
   * — a file that large cannot be whitespace-only in any real vault, and the
   * verdict it skips ("it only LOOKS non-empty") is the conservative one anyway:
   * it keeps the doc in the push queue, where a re-push costs a round trip while
   * a wrong settle costs the text. Only the small middle band is read, which is
   * where `.trim()` semantics actually have something to decide. A host (or a
   * test harness) without the stat command falls back to the full read.
   */
  private async fileIsEmpty(relPath: string, scope: VaultScope): Promise<boolean> {
    try {
      const stat = await ipc.fileStat(relPath, scope.vaultEpoch);
      if (stat.size === 0) return true;
      if (stat.size > EMPTY_PROBE_MAX_BYTES) return false;
    } catch {
      // No stat (older Rust core, a racing delete, a fake in a test): fall
      // through to the read, which answers the same question the slow way.
      // A file that is simply not there answers "not empty" (the verdict a
      // failed read gave) without the read, which Rust logs as an ERROR.
      try {
        if (!(await ipc.noteExists(relPath, scope.vaultEpoch))) return false;
      } catch {
        /* no answer: the read decides, as before */
      }
    }
    if (!scope.isCurrent()) return false;
    return this.registry.isNoteEmptyOnDisk(relPath);
  }

  private async docEmptyLocally(docId: string, scope: VaultScope): Promise<boolean> {
    const resident = this.docStore?.peekResident(docId);
    if (resident) return resident.serialize().length === 0;
    let state: Awaited<ReturnType<typeof ipc.loadYjsState>>;
    try {
      state = await ipc.loadYjsState(docId, scope.vaultEpoch);
    } catch {
      return false;
    }
    // The cheap answer for a doc this device never opened: no rows at all.
    if (!state.snapshot && state.updates.length === 0) return true;
    const doc = new Y.Doc();
    try {
      if (state.snapshot) Y.applyUpdate(doc, state.snapshot);
      for (const u of state.updates) Y.applyUpdate(doc, u);
      return doc.getText("content").length === 0;
    } catch {
      return false;
    } finally {
      doc.destroy();
    }
  }

  /** Remember the run's permanent failures so later runs neither re-queue nor
   *  forget them (each run builds a fresh uploader with an empty failure list). */
  private recordPermanentFailures(uploader: ContentUploader): void {
    for (const f of uploader.failedDocs()) {
      if (this.invalidatedFailures.has(f.docId)) continue;
      if (f.permanent) this.permanentFailures.set(f.docId, f);
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** May opening a note attach a network provider? True from the local prime
   *  onward — see {@link primed} for why this is narrower than `enabled`. */
  private syncable(): boolean {
    return this.enabled || this.primed;
  }

  /** Public twin of {@link syncable}, for the store's open gate. */
  isSyncable(): boolean {
    return this.syncable();
  }

  /** The vault scope this session is running under (null when disabled). */
  currentScope(): VaultScope | null {
    return this.scope;
  }

  /** True if opening `relPath` will connect a network provider. */
  willSync(relPath: string): boolean {
    return this.syncable() && this.registry.getMapping(relPath) != null;
  }

  /**
   * Enable networked sync for a vault: reconcile the registry so doc_ids are
   * shared across devices, and remember the presence identity. Requires an
   * active organization; a no-op (disabled) otherwise.
   *
   * Everything this starts belongs to ONE {@link VaultScope}. `begin` retires the
   * previous scope first, so any operation still in flight for the vault we're
   * leaving sees `isCurrent() === false` at its next checkpoint and drops. The
   * returned `scope` lets the caller check whether its own post-await state
   * updates are still about the vault it asked for.
   */
  async enable(
    session: SessionInfo,
    vault: VaultTarget,
    hooks?: {
      /**
       * The LOCAL prime landed: this folder's doc-id map is adopted, so a
       * mapped note can now be opened safely. Fires before the reconcile (the
       * networked half) has started, and at most once per call — it is what
       * lets the launch consider the vault usable without waiting minutes.
       */
      onPrimed?: () => void;
    },
  ): Promise<{ ok: boolean; reason?: string; seeded?: boolean; scope?: VaultScope; retryable?: boolean; superseded?: boolean }> {
    // Counted before anything else: a failure reads as replaced only when a
    // NEWER enable began, never when sync was simply turned off meanwhile.
    const attempt = ++this.enableAttempt;
    if (!session.activeOrganizationId) {
      this.disable();
      return { ok: false, reason: "no active organization" };
    }
    // A live session is in hand again (a sign-in, a server switch, a vault
    // switch), so re-arm the 401 guard. It latches shut on a confirmed
    // sign-out — that latch is what stops a torn-down vault's last few mints
    // from re-running the sign-out — and this is the only thing that opens it.
    this.sessionGuard.reset();
    // Retire whatever was running for the previous vault BEFORE any await, so no
    // old-vault work can interleave with this reconcile.
    this.teardown();
    const registry = this.registry;
    const scope = vaultScopes.begin({
      orgId: vault.orgId,
      vaultPath: vault.path,
      vaultEpoch: vault.epoch,
    });
    this.scope = scope;
    this.presence = { id: session.user.id, name: session.user.name || session.user.email };
    // The progress mirror is created BEFORE the reconcile so the `registering`
    // phase is visible from its first item — that phase alone is minutes of work
    // on a large vault, and it used to report nothing at all.
    let cleanupActive = false;
    const progress = new SyncProgressReporter({
      onProgress: (p) => {
        if (!scope.isCurrent() || cleanupActive) return;
        this.logRunPhase(p);
        this.onSyncProgress?.(this.withRefusals(this.withUploadBacklog(p)));
      },
      onDocState: (patch) => { if (scope.isCurrent()) this.onDocState?.(patch); },
    });
    this.progress = progress;
    progress.setCarry(() => this.binaryDownloads);
    // The registry writes into the SHARED reporter, but its COUNTERS are muted
    // while a content run or the download phase owns the pill: a pull that lands
    // mid-run re-stamps `registering` with its own (tiny) total while the
    // uploader keeps ticking `done` against it — which once rendered the header
    // as "Syncing 585/164". Per-doc badge states stay through in all cases:
    // they are keyed by docId, so concurrent writers cannot garble them.
    const cleanup = new SyncProgressReporter({
      onProgress: (p) => {
        if (!scope.isCurrent() || !cleanupActive) return;
        this.logRunPhase(p);
        this.onSyncProgress?.(p);
      },
      onDocState: () => {},
    });
    this.cleanupProgress = cleanup;
    const counterOwned = (): boolean => this.bulkPhase || this.contentRunInFlight() || this.downloadPhase;
    registry.setProgressSink({
      phase: (p, t) => {
        if (p === "removing") {
          cleanupActive = true;
          cleanup.phase(p, t);
          return;
        }
        if (cleanupActive) {
          cleanup.flush();
          cleanupActive = false;
          this.onSyncProgress?.(progress.snapshot());
        }
        if (!counterOwned()) progress.phase(p, t);
      },
      addTotal: (n) => {
        if (cleanupActive) cleanup.addTotal(n);
        else if (!counterOwned()) progress.addTotal(n);
      },
      item: (o) => {
        if (cleanupActive) cleanup.item(o);
        else if (!counterOwned()) progress.item(o);
      },
      doc: (docId, state) => progress.doc(docId, state),
      flush: () => {
        if (cleanupActive) cleanup.flush();
        progress.flush();
      },
    });
    // ---- PHASE A: local only. One config read; no socket, no HTTP. ----
    //
    // From here `willSync()` is true for every note this folder already maps, so
    // a note clicked during the reconcile connects a provider and PULLS before
    // it seeds (spec 03 §5) instead of taking the local-only branch and forking
    // the doc. Best-effort: a folder with no (or a foreign) stamp doesn't prime,
    // and a broken config must not fail the enable.
    // The vault's saved sync rules (#401), read alongside the prime: the prime
    // only adopts the saved map (parked ids included), and Rust already walks
    // with these rules, so the registry needs them before the first PULL, not
    // before this read. Never throws.
    const localRulesLoaded = this.loadLocalSyncRules(scope);
    // Asked now, used below: one after another they were most of the wait when a
    // small vault's sync is turned on.
    const askNow = <T>(ask: () => Promise<T>): Promise<T> => {
      const answer = (async () => ask())();
      answer.catch(() => undefined); // told where it is used
      return answer;
    };
    void askNow(() => this.serverFeatures());
    const rulesAnswer = askNow(() => api.getSyncRules(vault.orgId));
    try {
      if (await registry.primeLocal(vault.orgId)) {
        if (!scope.isCurrent()) return { ok: false, reason: "vault changed", scope };
        this.primed = true;
        registry.askEarly?.();
        // Sidebar badges + `store.docIdByPath`, immediately.
        this.publishRegistryMap();
        hooks?.onPrimed?.();
        // OPEN THE CHANNEL NOW, alongside the reconcile below rather than after
        // it. The collection id is the only thing the socket needs and the prime
        // just read it out of `.context/config.json`, so waiting costs the user
        // the reconcile's whole serial HTTP chain (listVaults, then folders and
        // notes) before the connection even starts — seconds, on every launch and
        // every vault switch.
        //
        // Safe because the two flags that gate anything destructive are still
        // false: `enabled` (which `startContentRunIfNeeded` requires, so nothing
        // uploads) and `pulledOnce` (so `markLive` cannot arm, and the revocation
        // and disk-delete paths stay inert). All the early socket can do is
        // backfill content for docs the prime already mapped — which is exactly
        // the work we want overlapped.
        //
        // NOT for a vault whose key state is unknown or keyed without the key:
        // the server closes that hello with 4409 `key_required`, which used to
        // loop at startup. The reconcile below starts the channel once the gate
        // proceeds. A server known to lack `vault-keys` (or an unkeyed vault, or
        // a held key) opens early exactly as before; see `earlyChannelOpen`.
        this.earlyChannelOpen(scope, registry);
      }
    } catch (e) {
      console.warn("[sync] local prime failed; falling back to reconcile-first", e);
    }
    if (!scope.isCurrent()) return { ok: false, reason: "vault changed", scope };
    // ---- W3 gate: the first pass waits for a KNOWN vault-key state. ----
    // A keyed vault this device cannot read yet, or an unknown answer, pauses
    // here before anything is materialized, registered or removed. The store
    // re-runs `enable` once the key state is known (`onVaultKeyBlockChange`).
    if ((await this.vaultKeyGate(session, vault.orgId)) === "paused") {
      return { ok: false, reason: VAULT_KEY_PAUSE_REASON, scope };
    }
    if (!scope.isCurrent()) return { ok: false, reason: "vault changed", scope };
    // The gate proceeded, so the key state is now KNOWN (no feature, unkeyed, or
    // the verified key held): a primed vault the early check held back opens its
    // channel here, still beside the reconcile. Idempotent if it already opened.
    if (this.primed) this.startVaultEngine(scope);
    // The vault's CURRENT sync rules, before the first pass decides anything:
    // a device that saw them change while closed parks or returns items now,
    // rather than one pass late. No answer keeps the saved ones.
    await localRulesLoaded;
    if (!scope.isCurrent()) return { ok: false, reason: "vault changed", scope };
    await this.refreshSyncRules(scope, vault.orgId, { pull: false, answer: rulesAnswer });
    if (!scope.isCurrent()) return { ok: false, reason: "vault changed", scope };
    // ---- PHASE B: the networked reconcile. Unchanged. ----
    try {
      // The registry reads the vault tree itself (the FULL recursive walk); it
      // deliberately does not take one from here, because the tree this layer
      // has access to is the sidebar's lazy one. See `reconcile`.
      const primedStore = this.docStore;
      const parkMark = primedStore?.parkMark() ?? 0;
      this.enableReconciling = true;
      let collectionIsNew = false;
      let reconciled: { seeded: boolean; paused?: true };
      try {
        reconciled = await registry.reconcile({
          organizationId: session.activeOrganizationId,
          vaultName: vault.name,
          seedIfEmpty: vault.seedIfEmpty,
          // A collection this pass creates goes through the key gate before
          // its first note: a new vault is keyed, then filled.
          afterCollectionCreated: (vaultId) => {
            const gate = this.vaultKeyGateFn;
            return gate ? gate({ userId: session.user.id, vaultId, orgId: vault.orgId }) : Promise.resolve("proceed");
          },
          // A new collection has nothing to download, so its session can start
          // before the first pass, like a known vault's in the prime window:
          // `buildNoteState` needs it, and without it every note registered
          // empty and its text followed over a connection of its own.
          onCollectionReady: () => {
            if (!scope.isCurrent() || this.primed) return;
            this.primed = true;
            collectionIsNew = true;
            hooks?.onPrimed?.();
            this.startVaultEngine(scope);
            this.newCollectionUntil = Date.now() + NEW_COLLECTION_MS;
          },
        });
      } finally {
        if (scope.isCurrent()) this.enableReconciling = false;
      }
      if (reconciled.paused) return { ok: false, reason: VAULT_KEY_PAUSE_REASON, scope };
      const { seeded } = reconciled;
      // The user may have switched vaults during the reconcile. Bringing sync up
      // now would start the engine for the OLD vault id while the NEW vault's
      // folder is open — exactly the state that merged two vaults.
      if (!scope.isCurrent()) return { ok: false, reason: "vault changed", scope };
      this.enabled = true;
      // One flag owns the state from here; `syncable()` stays true throughout
      // the handover, so nothing the user opened in the window loses its sync.
      this.primed = false;
      // The reconcile IS this session's first structure pull: every file the
      // server knows about has been accounted for, so from here a vanished file
      // is news (see `markLive` for the other half of the condition).
      this.pulledOnce = true;
      this.markLive();
      // The primed channel backfilled while the reconcile ran, and a note created
      // on the server since the last launch is unmapped until the reconcile maps
      // it — its backfill was parked. The channel's own `synced` pull was ignored
      // while disabled, so settle here or it waits for the next registry frame.
      this.settleParkedDocs(scope, primedStore, parkMark);
      // Renames, moves and deletes made while the app was closed were not
      // applied by that pass; say so once (#221).
      this.maybeNoticeClosedChanges();
      // The primed channel may name revocations before reconcile completes.
      // Their pull requests are ignored while disabled, and the first pass
      // deliberately lacks removal authority. Retry once that gate opens.
      if (this.revocationAuthority()) this.handleRegistryChanged("acl-revoked");
      // Sweep unreachable CRDT rows HERE and nowhere else: the registry map is
      // complete as of the line above, and the download phase below has not yet
      // begun to create docs. Fire-and-forget — a vault that cannot be tidied
      // must still open. See `crdtGc.ts` for why the allow-list is built from
      // two id spaces.
      this.lastCrdtSweepAt = Date.now();
      void this.healForks(scope);
      void collectCrdtGarbage(
        { registryDocIds: () => registry.crdtKeepIds() },
        {
          epoch: scope.vaultEpoch ?? undefined,
          pinned: this.crdtSweepPinned(),
          // The store hydrated its manifest from these rows before the sweep.
          onPruned: (live) => {
            if (scope.isCurrent()) this.docStore?.forgetExcept?.(live);
          },
        },
      );
      this.setupAttachments(scope);
      // Initial attachment reconcile (fire-and-forget; errors are logged rather
      // than left to surface as an unhandled rejection).
      void this.attachments
        ?.reconcile()
        .catch((e) => console.warn("[attachments] initial reconcile failed", e));
      this.startVaultEngine(scope);
      // DOWNLOAD FIRST, then push what is left. This order is the whole point of
      // the change: the vault channel backfills every readable doc over ONE
      // socket, and a doc it delivers needs no upload at all (see the
      // `onConverged` wiring in `startVaultEngine`). Running the content pass
      // first meant every note was delivered twice — once over the vault channel
      // and once over a dedicated per-note provider at 3.7 notes/second.
      //
      // The content run is now started by whichever of these lands first: the
      // download phase settling (`handleInboundIdle`), or a `ready` frame that
      // names docs the server has no content for (`handleServerEmpty`). Both run
      // in the BACKGROUND — `enable` must return as soon as the vault is usable,
      // or "Turn on sync" would block the UI for the whole backfill.
      this.beginDownloadPhase(scope);
      // …and, on a vault big enough for it, the BULK engine owns that phase:
      // the bootstrap download, then the batched push, then a normal reconnect.
      // Background, like the content run it replaces — `enable` must return as
      // soon as the vault is usable or "Turn on sync" blocks the UI for the
      // whole backfill.
      // Not for a collection this pass made and filled: everything in it came
      // from here, with its text, so there is nothing to download or send.
      await this.docStore?.whenReady?.();
      if (!scope.isCurrent()) return { ok: false, reason: "vault changed", scope };
      const needsBulk = this.bulkNeeded();
      this.bulkSettled = true;
      const allSent = collectionIsNew && registry.mappedNotes().every((n) => registry.isPushed(n.docId));
      if (allSent) {
        this.newCollectionUntil = Date.now() + NEW_COLLECTION_MS;
        void this.materializeDeferred();
      } else if (needsBulk) {
        this.bulkRun = this.runBulkEngine(scope).catch((e) => {
          console.warn("[sync] bulk sync failed", e);
        });
      } else {
        // Unreachable with a deferral in hand (the gate above is a superset of
        // the pull's), but never leave deferred notes without a file.
        void this.materializeDeferred();
      }
      if (!needsBulk && this.vaultEngineLiveOnly) {
        // The channel was put in live-only mode before what this vault still
        // needs was known. Nothing is going to page it down over HTTP, so give the
        // channel its backfill back — otherwise the content would arrive from
        // nowhere at all.
        this.restoreChannelBackfill();
      }
      return { ok: true, seeded, scope };
    } catch (e) {
      // Read before `disable`. A NEWER enable began while this one was still
      // waiting on the server: its late failure says nothing about the session
      // running now, so the store must neither turn sync off for it nor run
      // the enable again (which would tear that session down).
      const superseded = attempt !== this.enableAttempt;
      // Sync was turned off meanwhile (sign-out, a server switch, leaving the
      // vault) and nothing replaced it: this is a plain failure the store
      // records as "off", but nothing of this attempt is left to tear down and
      // it must not come back by itself.
      const current = scope.isCurrent();
      if (current) this.disable();
      // A passing failure ("server busy", a restart, a timeout) is run again by
      // the store; anything else stays off until the user acts (enableRetry.ts).
      return {
        ok: false,
        reason: e instanceof Error ? e.message : String(e),
        scope,
        retryable: current && isTransientEnableFailure(e),
        superseded,
      };
    }
  }

  /** Resolves when the current bulk sync run settles (tests / shutdown). */
  async whenBulkSyncSettled(): Promise<void> {
    // The disk probe behind a `ready` runs before the run it may start.
    while (this.emptyProbe) await this.emptyProbe;
    await (this.bulkRun ?? Promise.resolve());
  }

  /** Settle ordinary content sync before publishing a Home with read-only access. */
  async prepareSharedHome(docId: string, relPath: string, epoch: number): Promise<void> {
    const scope = this.scope;
    if (!this.enabled || !scope?.isCurrent() || scope.vaultEpoch !== epoch) {
      throw new Error("Connect this vault before setting its shared Home.");
    }
    const token = await api.syncToken(docId);
    if (!scope.isCurrent()) throw new Error("The open vault changed.");
    // Existing read-only files already use the server's authoritative content.
    if (token.readOnly || token.permission !== "edit") return;
    if (this.currentDocId === docId && this.current) {
      const current = this.current;
      await current.whenSynced(5000);
      const until = Date.now() + 30_000;
      while (scope.isCurrent() && this.current === current && !this.registry.isPushed(docId) && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!this.registry.isPushed(docId) || !scope.isCurrent() || this.current !== current || !(await current.whenFlushed(30_000))) {
        throw new Error("Wait for this note to finish syncing before setting the vault Home.");
      }
      return;
    }
    // Use the normal single-writer queue, including pull-before-seed and echo
    // guards. Do not open a second provider or change permissions over a push.
    this.registry.unmarkPushed(docId, { keepAck: true });
    this.markDiverged(docId);
    this.emptyEverywhere.delete(docId);
    this.localChanges.set(docId, relPath);
    this.armLocalChangeDrain(scope, 0);
    const until = Date.now() + 30_000;
    while (scope.isCurrent() && Date.now() < until) {
      if (this.registry.isPushed(docId) && !this.localChanges.has(docId) && !this.divergedDocs.has(docId)) return;
      if (this.permanentFailures.has(docId)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("Wait for this note to finish syncing before setting the vault Home.");
  }

  /**
   * Repair a note the server has permanently refused for being over its size cap.
   *
   * Nothing else can unstick such a note. It is rejected before a single update
   * is applied, so it cannot be edited down; and its bulk is edit HISTORY, not
   * text, so compaction cannot shrink it either. The only exit is to discard the
   * history on both sides and start the doc again from the text.
   *
   * DESTRUCTIVE, and deliberately explicit: the note's text survives (the file on
   * disk is the durable source of truth and is what re-seeds the doc), its
   * history does not. Never call this automatically — a doc over the cap with a
   * legitimately large file needs a smaller note, not a silently emptied one.
   *
   * ── Order is the whole correctness argument ─────────────────────────────────
   *   1. SERVER first. While the server still holds the old state, any client —
   *      including this one — can re-upload it.
   *   2. LOCAL second. A surviving local CRDT merges the old state back on the
   *      next connect, which is the fork this is undoing.
   *   3. Re-seed from the file, then re-queue. The bridge rebuilds a fresh doc
   *      with a new clientID and no shared history with the discarded one.
   *
   * Reversing 1 and 2 leaves a window where the local copy is gone but the
   * server's is not, and the next pull restores the megabytes.
   */
  async resetNoteHistory(docId: string): Promise<{ bytesFreed: number }> {
    const scope = this.scope;
    if (!this.enabled || !scope || !scope.isCurrent()) {
      throw new Error("sync is not enabled for this vault");
    }
    const relPath = this.registry.pathForDocId(docId);
    if (!relPath) throw new Error(`no note is mapped to ${docId}`);

    // The file is the truth we re-seed from. An unreadable file is not a reason
    // to reset to empty — bail instead, so a transient read error cannot be the
    // thing that blanks a note.
    const content = await ipc.readNote(relPath, scope.vaultEpoch ?? undefined);
    if (!scope.isCurrent()) throw new Error("vault changed");

    const { bytesBefore, bytesAfter } = await api.resetNoteHistory(docId, content);
    if (!scope.isCurrent()) throw new Error("vault changed");
    await ipc.clearYjsDoc(docId, scope.vaultEpoch ?? undefined);

    // It is no longer permanently failed, and the server no longer has its
    // content — so it must be re-queued rather than left believed-pushed.
    this.permanentFailures.delete(docId);
    this.registry.unmarkPushed(docId);
    this.markDiverged(docId);
    this.note(
      "info",
      "reset-history",
      `Cleared the saved edit history for ${relPath} and re-sent it from the file`,
      { docId, path: relPath },
    );
    console.info(
      `[sync] reset history for ${relPath}: ` +
        `${(bytesBefore / (1024 * 1024)).toFixed(1)} MB → ` +
        `${(bytesAfter / 1024).toFixed(1)} KB`,
    );
    return { bytesFreed: Math.max(0, bytesBefore - bytesAfter) };
  }

  /**
   * Re-queue ONE note's content, from the Health page's per-row Retry.
   *
   * The three pieces of state that would otherwise make the retry a no-op, in
   * the order they'd bite:
   *
   *   1. `permanentFailures` — a doc in here is deliberately skipped by every
   *      later `ready`, so it must be forgotten before anything else runs.
   *      (A doc that is STILL over the cap simply fails again, permanently, and
   *      lands back in the map — which is the honest outcome, not a loop: the
   *      re-fail costs one encode and opens no socket.)
   *   2. `registry.isPushed` — the durable "the server has this note's content"
   *      checkpoint. A believed-pushed doc is not in any work list, so the retry
   *      has to withdraw the claim rather than trust it.
   *   3. `divergedDocs` — forces a real connect (`mustConnect`) instead of the
   *      echo-guarded fast path, because we cannot know whether the local ops
   *      ever reached the server.
   *
   * It then joins the SAME queue an external writer's file change uses
   * (`localChanges` + the debounced drain), which runs the uploader with `force`
   * and `ingestFromFile` — exactly the pass this note needs. Deliberately not a
   * whole `retrySync()`: one row's Retry must not re-pull the registry and
   * re-walk a 5,000-note vault.
   *
   * Scope-guarded like everything else here: a vault switch between the click
   * and the drain drops the work silently rather than pushing into the new vault.
   */
  /** Confirmed on the server with no failure listed: a Retry has nothing to do. */
  failureSettled(docId: string): boolean {
    return this.registry.isPushed(docId) && this.failureGrace.isSettled(docId);
  }

  async retryDoc(docId: string): Promise<void> {
    const scope = this.scope;
    if (!this.enabled || !scope || !scope.isCurrent()) return;
    const relPath = this.registry.pathForDocId(docId);
    if (!relPath) return;
    this.note("info", "retry", "Retrying this note", { docId, path: relPath });
    this.retryBackoff.clear(docId);
    this.accessRetryBackoff.clear(docId);
    this.permanentFailures.delete(docId);
    this.bulkFailures.delete(docId);
    this.invalidatedFailures.add(docId);
    this.registry.unmarkPushed(docId, { keepAck: true });
    this.markDiverged(docId);
    // A `ready.empty` verdict for this doc would otherwise short-circuit the
    // push before it opens a socket; the user just told us to try again.
    this.emptyEverywhere.delete(docId);
    this.localChanges.set(docId, relPath);
    this.armLocalChangeDrain(scope, LOCAL_CHANGE_DEBOUNCE_MS);
  }

  /**
   * User-triggered "sync now": re-pull the registry and re-run the content pass,
   * so notes stranded by a transient failure get another chance without a
   * sign-out/relaunch. Backs the sync pill's retry button.
   *
   * No-op while a run is already in flight — that run will pick everything up.
   */
  async retrySync(): Promise<void> {
    const scope = this.scope;
    if (!this.enabled || !scope || !scope.isCurrent()) return;
    if (this.contentRunInFlight()) return;
    this.note("info", "retry", "Sync now requested");
    this.retryBackoff.clearAll();
    // Permission refusals are terminal only for the access/state observed by
    // that attempt. A manual check safely re-evaluates them: withdraw the local
    // confirmation so the normal pull-first path compares again. Oversized
    // notes remain terminal because another identical encode cannot help them.
    this.releaseAccessRefusals(scope, { rationed: false });
    // Creates refused for access are re-asked too, for the same reason.
    this.registry.retryHeldRefusals();
    // The old uploader's failure list belongs to the run being retried; keeping
    // it would let `completeRun` re-report failures the retry just fixed.
    this.uploader = null;
    // Show life immediately — the pull below can take a moment on a big vault.
    this.progress?.phase("registering", 0);
    this.progress?.flush();
    let changed = false;
    try {
      changed = await this.pullRegistry(scope);
    } catch (e) {
      console.warn("[sync] manual retry pull failed", e);
    }
    if (!scope.isCurrent()) return;
    if (changed) this.onRegistryChanged?.();
    this.settleAfterPull(scope);
  }

  /**
   * Forget the permanent failures an access change can lift — a push refused
   * for access (`no-access`) or for write access (`no-write-access`) — and
   * withdraw the local confirmation so the normal pull-first pass compares
   * again. Oversized and deleted notes stay terminal: no grant changes them.
   *
   * `rationed` (the `reauth` path) spaces each doc's re-check by
   * {@link accessRetryBackoff}: a doc still refused fails again, permanently,
   * with one token mint and no loop, and is next re-asked only once its wait
   * ends. A doc skipped for its wait arms one timer at the earliest end, so a
   * real grant inside the wait is picked up then. "Sync now" is unrationed.
   * Returns how many docs were released.
   */
  private releaseAccessRefusals(scope: VaultScope, opts: { rationed: boolean }): number {
    const now = Date.now();
    let released = 0;
    let earliestWait = Infinity;
    for (const [docId, failure] of [...this.permanentFailures]) {
      if (failure.kind !== "no-write-access" && failure.status !== "no-access") continue;
      if (opts.rationed) {
        if (this.accessRetryBackoff.isWaiting(docId, now)) {
          earliestWait = Math.min(earliestWait, this.accessRetryBackoff.nextAt(docId) ?? now);
          continue;
        }
        this.accessRetryBackoff.record(docId, now);
      } else {
        this.accessRetryBackoff.clear(docId);
      }
      this.permanentFailures.delete(docId);
      this.bulkFailures.delete(docId);
      this.invalidatedFailures.add(docId);
      this.registry.unmarkPushed(docId, { keepAck: true });
      this.markDiverged(docId);
      released++;
    }
    if (opts.rationed && earliestWait !== Infinity && !this.accessRetryTimer) {
      this.accessRetryTimer = setTimeout(() => {
        this.accessRetryTimer = null;
        if (!this.enabled || !scope.isCurrent()) return;
        if (this.releaseAccessRefusals(scope, { rationed: true }) > 0) {
          this.handleRegistryChanged("reauth");
        }
      }, Math.max(0, earliestWait - now));
    }
    return released;
  }

  /**
   * The BULK content engine: download the vault over the bootstrap route, then
   * push what the server is missing in batched requests — the replacement for
   * "one WS frame + three IPC calls per doc down, one token mint + one WebSocket
   * per doc up" (measured at 3.7 notes/second, i.e. ~22 minutes for 5,000 notes
   * before the second thousand had moved).
   *
   * Ordered, and the order is the safety argument:
   *
   *   1. BOOTSTRAP first. A doc the server already has is downloaded, not
   *      uploaded — and a doc whose local file diverges comes back `conflict`,
   *      having written nothing, so step 2 never seeds over it.
   *   2. BATCH PUSH for what the server itself named empty or behind, plus
   *      anything this device has not confirmed.
   *   3. PER-DOC `DocSync` for exactly what cannot be batched: the conflicts and
   *      anything over `BULK_ITEM_MAX_BYTES`. Those need a real pull-then-merge,
   *      which is a socket, which is `ContentUploader`.
   *   4. RECONNECT the channel normally. The manifest now covers everything the
   *      bootstrap wrote, so the backfill this asks for is ~0 frames wide, and
   *      its `ready` restates `empty`/`behind`/`revoked` for the ordinary run.
   *
   * Runs in the BACKGROUND (`enable` returns as soon as the vault is usable) and
   * holds {@link bulkPhase} throughout, which is what keeps the per-doc run from
   * starting underneath it.
   */
  /**
   * Write the placeholders a pull deferred to the bootstrap download. Optional
   * on the registry (test fakes omit it) and never throws: a failure here must
   * not tear down the session or surface as an unhandled rejection.
   */
  private async materializeDeferred(): Promise<boolean> {
    try {
      return (await this.registry.materializePendingFromBootstrap?.()) ?? false;
    } catch (e) {
      console.warn("[sync] materializing deferred placeholders failed", e);
      return false;
    }
  }

  /**
   * Is there enough to move for the bulk engine (paged download, batched push)?
   *
   * What counts is what this device does NOT have yet (no stored state) or has
   * not sent, never the size of the vault. Sized by the vault, every launch of
   * an up-to-date one ran an empty download, connected a second time to end it,
   * and that second connection asked for every listing again.
   */
  private bulkNeeded(): boolean {
    const registry = this.registry;
    const mapped = registry.mappedNotes();
    if (!useBulkPath(mapped.length)) return false;
    if ((registry.pendingFromBootstrapCount?.() ?? 0) > 0) return true;
    if (registry.bootstrapResume?.()) return true;
    const held = new Set(this.docStore?.knownDocs?.() ?? []);
    let owed = 0;
    for (const n of mapped) if (!held.has(n.docId) || !registry.isPushed(n.docId)) owed++;
    return useBulkPath(owed);
  }

  private async runBulkEngine(scope: VaultScope): Promise<void> {
    const registry = this.registry;
    const vaultId = registry.vaultId;
    const store = this.docStore;
    const progress = this.progress;
    if (!vaultId || !store || !progress) {
      // No download will run: write the placeholders a pull deferred to it.
      await this.materializeDeferred();
      return;
    }
    this.bulkPhase = true;
    try {
      const bootstrap = await this.runBootstrapPhase(scope, vaultId, store);
      if (!scope.isCurrent()) return;
      // PR4: the download created every note it delivered WITH content. What a
      // pull deferred and the download did not deliver — chiefly the docs the
      // server holds no state for (`emptyDocs`) — gets its 0-byte placeholder
      // now, in batched create-only IPC, BEFORE `settleServerEmpty` probes the
      // disk for exactly those docs.
      if (await this.materializeDeferred()) this.onRegistryChanged?.();
      if (!scope.isCurrent()) return;
      const conflicts = new Set(bootstrap?.conflicts ?? []);
      // The server's own statement of what it holds nothing for: the bootstrap
      // session's `emptyDocs` plus whatever the channel's `ready.empty` has
      // named by now. Both are the SERVER talking; `registry.isPushed` is only
      // this device's optimisation and joins the work list separately.
      const serverEmpty = new Set([...(bootstrap?.emptyDocs ?? []), ...this.serverEmpty]);
      // Bootstrap can finish before ready.empty's disk probe, or name empty
      // docs beyond that frame's cap. A server-empty note is not upload work
      // when its file AND local CRDT are empty too. Settle both sources before
      // building the batch, just as the ordinary channel path does.
      while (this.emptyProbe) {
        await this.emptyProbe;
        if (!scope.isCurrent()) return;
      }
      await this.settleServerEmpty([...serverEmpty], scope);
      if (!scope.isCurrent()) return;
      const push = await this.runBatchPushPhase(scope, vaultId, store, serverEmpty, conflicts);
      if (!scope.isCurrent()) return;
      for (const docId of push?.conflicts ?? []) conflicts.add(docId);
      const followUp = [
        ...conflicts,
        ...(push?.oversized ?? []).map((o) => o.docId),
        ...(push?.deferred ?? []).map((o) => o.docId),
      ];
      await this.runBulkFollowUp(scope, vaultId, store, followUp);
    } catch (e) {
      if (isServerTooOld(e)) this.reportServerTooOld(scope);
      else console.warn("[sync] bulk content engine failed", e);
    } finally {
      this.bulkPhase = false;
      this.bootstrapRunner = null;
      this.batchPusher = null;
    }
    if (!scope.isCurrent()) return;
    // A failed or cancelled download, or a pull that deferred notes while the
    // phase ran (its session's doc set was already fixed): placeholders now, so
    // no note is left absent until the next pull. Free when nothing is pending.
    if (await this.materializeDeferred()) this.onRegistryChanged?.();
    if (!scope.isCurrent()) return;
    // Durably record everything the phase confirmed BEFORE anything claims the
    // vault is settled: this is the resume point a kill -9 falls back to.
    await registry.flushCheckpoint();
    if (!scope.isCurrent()) return;
    // Back to an ordinary channel (see step 4 above). A no-op when the engine
    // was never put in live-only mode — below the threshold nothing here ran.
    this.restoreChannelBackfill();
    this.startContentRunIfNeeded(scope);
  }

  /** Step 1: page the vault down. `null` when it was cancelled or never ran. */
  private async runBootstrapPhase(
    scope: VaultScope,
    vaultId: string,
    store: VaultDocStore,
  ): Promise<Awaited<ReturnType<BootstrapRunner["run"]>> | null> {
    const registry = this.registry;
    const runner: BootstrapRunner = new BootstrapRunner({
      serverVaultId: vaultId,
      progress: this.progress ?? undefined,
      shouldStop: () => !scope.isCurrent() || this.bootstrapRunner !== runner,
      onFailure: (f) => this.recordBulkFailure(f),
      deps: {
        createSession: (have) => api.createBootstrapSession(vaultId, have),
        fetchPage: (sessionId, cursor) =>
          api.fetchBootstrapPage(vaultId, sessionId, { cursor }),
        // ONE IPC (and one SQLite transaction) per page. Rust decides each doc's
        // fate from the FILE and the local CRDT tables, never from this list.
        // Never a path this OS cannot hold (`windowsPaths.ts`): Win32 would
        // strip it and write the note under a folder the server never had.
        applyBatch: (entries) =>
          applySkippingUnsafe(
            entries,
            (safe) => ipc.applyBootstrapBatch(safe, scope.vaultEpoch),
            registry.unmaterializable,
          ),
        // A doc that already has local CRDT: merge it the normal cold way, which
        // is what makes re-running a page free.
        coldApply: (docId, update) => store.applyUpdate(docId, update),
        haveDocs: async () => {
          // The DURABLE manifest, not an in-memory guess — the same list the
          // channel's `hello` announces. Everything in it is state the server
          // can skip sending.
          await store.whenReady();
          return store.knownDocs();
        },
        markPushed: (docId) => {
          registry.markPushed(docId);
          this.serverEmpty.delete(docId);
          this.serverBehind.delete(docId);
        },
        markAcked: (docId, sv) => {
          registry.recordAck?.(docId, sv);
          store.noteStored?.(docId, sv);
        },
        markMaterialized: (relPath) => registry.markMaterialized(relPath),
        loadResume: () => registry.bootstrapResume(),
        saveResume: (state) => registry.setBootstrapResume(state),
        flushCheckpoint: () => registry.flushCheckpoint(),
      },
    });
    this.bootstrapRunner = runner;
    const result = await runner.run();
    if (!scope.isCurrent() || this.bootstrapRunner !== runner) return null;
    if (result.applied > 0 || result.merged > 0) {
      this.note(
        "info",
        "bootstrap",
        `Downloaded ${result.applied + result.merged} ${
          result.applied + result.merged === 1 ? "note" : "notes"
        } from the server`,
      );
    }
    return result;
  }

  /** Step 2: push, batched. `null` when there was nothing to send. */
  private async runBatchPushPhase(
    scope: VaultScope,
    vaultId: string,
    store: VaultDocStore,
    serverEmpty: Set<string>,
    conflicts: Set<string>,
  ): Promise<Awaited<ReturnType<DocBatchPusher["run"]>> | null> {
    const registry = this.registry;
    const open = store.suppressedDoc();
    const work: DocPushWork[] = registry
      .mappedNotes()
      .filter(
        (n) =>
          n.docId !== open &&
          // Not on disk yet: the bootstrap / backfill is creating it.
          !this.creationPending(n.docId) &&
          // Settled as "nothing anywhere", permanently refused, or already
          // owned by the per-doc follow-up — none of them are work here.
          !this.emptyEverywhere.has(n.docId) &&
          !this.permanentFailures.has(n.docId) &&
          !this.backedOff(n.docId) &&
          !conflicts.has(n.docId) &&
          (serverEmpty.has(n.docId) ||
            this.serverBehind.has(n.docId) ||
            !registry.isPushed(n.docId)),
      )
      .map((n) => ({
        docId: n.docId,
        relPath: n.relPath,
        // The SERVER's word, never a guess: it is what licenses a seed from the
        // file without a pull, and what `expectEmpty` makes the server re-check.
        serverEmpty: serverEmpty.has(n.docId),
      }));
    return this.runDocBatchPush(scope, vaultId, store, work);
  }

  /**
   * ONE batched content push, whoever asked for it.
   *
   * Extracted so the three sites that push content in bulk — `enable`'s bulk
   * engine, the steady-state content run and the local-change drain — cannot
   * drift apart in the things that make a batch push safe: the pusher seeds only
   * what the SERVER called empty (and flags it `expectEmpty`), never touches the
   * open note, releases every bridge it opens, and discards a seed the server
   * refused before anything else can merge it. Everything that differs between
   * the sites lives in the WORK LIST the caller builds, which is the only part
   * worth reading twice.
   *
   * `null` means "this run is void" — the vault changed, or another pusher took
   * the slot — never "nothing happened".
   */
  private async runDocBatchPush(
    scope: VaultScope,
    vaultId: string,
    store: VaultDocStore,
    work: DocPushWork[],
  ): Promise<DocBatchPushResult | null> {
    if (work.length === 0) return null;
    const progress = this.progress;
    progress?.phase("uploading", work.length);
    const pusher: DocBatchPusher = new DocBatchPusher({
      work,
      progress: progress ?? undefined,
      markPushed: (docId) => {
        this.registry.markPushed(docId);
        this.settleDiverged(docId); // a confirmed push carries any merged ops
        this.serverEmpty.delete(docId);
        this.serverBehind.delete(docId);
        // The server took a content write from us: a pause only a batch
        // refusal announced is over.
        this.syncPause.writeAccepted();
      },
      markAcked: (docId, sv) => this.registry.recordAck?.(docId, sv),
      holdsUnsent: (docId, doc) => this.divergedDocs.has(docId) || this.holdsUnsent(docId, doc),
      // Never touch the open note: its editor session owns that doc's provider.
      skip: (docId) => store.suppressedDoc() === docId || this.mergingDocs.has(docId),
      onFailure: (f) => this.recordBulkFailure(f),
      shouldStop: () => !scope.isCurrent() || this.batchPusher !== pusher,
      deps: {
        acquire: (docId, relPath) => {
          this.mergedSinceSend.delete(docId);
          return store.promote(docId, relPath, {
            seedFromFile: false, // the pusher seeds, and only what the server called empty
            markRecent: false, // a 5,000-note run must not evict the real recency list
            pin: true,
          });
        },
        release: (docId) => store.demote(docId),
        push: (items) => api.batchPushDocs(vaultId, items),
        readFile: (relPath) => ipc.readNote(relPath, scope.vaultEpoch),
        // The `conflict` undo: throw away the seed this run just made (and the
        // cached state vector that describes it) so the follow-up's pull lands
        // in an EMPTY doc and nothing can double. See `docBatchPush.ts`.
        discardLocalCrdt: async (docId) => {
          store.drop(docId);
          await ipc.clearYjsDoc(docId, scope.vaultEpoch);
        },
      },
    });
    this.batchPusher = pusher;
    // The in-flight marker every "is a content run happening?" guard reads (see
    // {@link contentRunInFlight}). Without it a `ready` frame landing mid-batch
    // starts a SECOND run over the same docs — two pushers promoting one doc.
    this.batchPushing = true;
    let result: DocBatchPushResult;
    try {
      result = await pusher.run();
    } finally {
      this.batchPushing = false;
    }
    if (!scope.isCurrent() || this.batchPusher !== pusher) return null;
    await this.registry.flushCheckpoint();
    return result;
  }

  /**
   * The docs a batch push could not settle, as notes the per-doc path can take.
   *
   * Three buckets, one destination: a `conflict` (the server was not empty after
   * all), an item over `BULK_ITEM_MAX_BYTES`, and a doc whose local CRDT is
   * empty with no server statement to license a seed. All three need the same
   * thing — connect, PULL FIRST, then seed/merge — which is `ContentUploader`.
   */
  private batchLeftovers(
    result: DocBatchPushResult,
    known: ReadonlyArray<{ docId: string; relPath: string }> = [],
  ): Array<{ docId: string; relPath: string }> {
    const byDocId = new Map(known.map((n) => [n.docId, n.relPath]));
    const out: Array<{ docId: string; relPath: string }> = [];
    const seen = new Set<string>();
    const add = (docId: string, relPath: string | null | undefined): void => {
      if (seen.has(docId)) return;
      const path = relPath ?? this.registry.pathForDocId(docId);
      if (!path) return; // unmapped now — nothing to push it under
      seen.add(docId);
      out.push({ docId, relPath: path });
    };
    for (const docId of result.conflicts) add(docId, byDocId.get(docId));
    for (const item of result.oversized) add(item.docId, item.relPath);
    for (const item of result.deferred) add(item.docId, item.relPath);
    return out;
  }

  /**
   * Step 3: the per-doc `DocSync` path, for the docs that genuinely need one.
   *
   * `force` + `ingestFromFile` + an `include` that matches everything is the
   * real merge: connect, PULL FIRST, find the doc non-empty so
   * `seedFromFileIfEmpty` inserts nothing, then fold the file's bytes back in as
   * a DIFF. That is why a conflict can neither double the text (no second insert
   * history) nor lose it (the file rejoins through the diff).
   */
  private async runBulkFollowUp(
    scope: VaultScope,
    vaultId: string,
    store: VaultDocStore,
    docIds: string[],
  ): Promise<void> {
    const progress = this.progress;
    if (!progress || docIds.length === 0) return;
    const notes = docIds
      .filter((docId) => !this.backedOff(docId) && !this.creationPending(docId))
      .map((docId) => ({ docId, relPath: this.registry.pathForDocId(docId) }))
      .filter((n): n is { docId: string; relPath: string } => n.relPath != null);
    if (notes.length === 0) return;
    const uploader: ContentUploader = new ContentUploader({
      vaultId,
      notes,
      deps: {
        acquire: (docId, relPath) => {
          this.mergedSinceSend.delete(docId);
          return store.promote(docId, relPath, { seedFromFile: false, markRecent: false, pin: true });
        },
        release: (docId) => store.demote(docId),
        connect: ({ docId, vaultId: collectionId, doc }) =>
          new DocSync({
            api,
            doc,
            docId,
            vaultId: collectionId,
            onSessionRejected: () => this.noteSessionRejected(),
          }),
        readFile: (relPath) => ipc.readNote(relPath, scope.vaultEpoch),
        diskBase: (docId) => ipc.getDiskBase(docId, scope.vaultEpoch),
      },
      isPushed: (docId) => this.registry.isPushed(docId),
      // Everything here is work by construction — the batch already decided it
      // cannot settle these — so nothing may be skipped as "already confirmed",
      // and `include` also forces a real connect rather than the ingest
      // fast-path (which would see file == doc and send nothing).
      force: true,
      include: () => true,
      ingestFromFile: true,
      isUnhydratedPlaceholder: (docId, _relPath, fileText) =>
        fileText.length === 0 &&
        (this.unhydratedPlaceholders.has(docId) ||
          this.registry.isUnhydratedPlaceholder?.(docId)),
      markAcked: (docId, sv) => this.registry.recordAck?.(docId, sv),
      markPushed: (docId) => {
        this.registry.markPushed(docId);
        this.unhydratedPlaceholders.delete(docId);
        this.registry.clearUnhydratedPlaceholder?.(docId);
        this.settleDiverged(docId);
        this.serverEmpty.delete(docId);
        this.serverBehind.delete(docId);
      },
      skip: (docId) => store.suppressedDoc() === docId || this.mergingDocs.has(docId),
      progress,
      onFailure: (f) => this.logUploadFailure(f),
      shouldStop: (): boolean => !scope.isCurrent() || this.uploader !== uploader,
      // A missing ack during a shrink-brake hold is the hold, not a failure (#274).
      syncPaused: () => this.syncPause.current() != null,
    });
    this.uploader = uploader;
    await uploader.run();
    if (!scope.isCurrent() || this.uploader !== uploader) return;
    this.recordPermanentFailures(uploader);
    await this.registry.flushCheckpoint();
  }

  /** One note the bulk engine could not get through. */
  private recordBulkFailure(f: UploadFailure): void {
    // Held by the shrink burst brake (#252): say "Sync paused" once rather
    // than letting the note read as a mystery failure.
    if (f.kind === "shrink-held") this.syncPause.batchHeld();
    this.invalidatedFailures.delete(f.docId);
    this.bulkFailures.set(f.docId, f);
    if (f.permanent) this.permanentFailures.set(f.docId, f);
    this.logUploadFailure(f);
  }

  /**
   * The server answered 404 on a bulk route: it predates this engine.
   *
   * Terminal and loud. There is deliberately no silent per-note fallback (design
   * §3.7): the structure reconcile and the vault channel have already run, so
   * the vault is populated and never empty — it is the CONTENT phase that stops,
   * and it says why.
   */
  private reportServerTooOld(scope: VaultScope): void {
    if (!scope.isCurrent() || this.serverTooOld) return;
    this.serverTooOld = true;
    this.note(
      "error",
      "server-too-old",
      "Update your Baalda server. This app needs its bulk sync routes",
    );
    this.progress?.phase("error");
    this.progress?.flush();
  }

  /**
   * Push the CONTENT of every note the server does not already have, then report
   * a terminal phase.
   *
   * This is the half of "turn on sync" that did not exist: reconcile created a
   * `notes` row (and an EMPTY server Y.Doc) per file, and a note's markdown only
   * ever reached the server when a human opened that note. See `contentUpload.ts`
   * for why re-running it cannot duplicate content.
   *
   * It runs AFTER the vault channel's backfill now (`startContentRunIfNeeded`),
   * so its queue is the remainder rather than the whole vault: every doc the
   * channel delivered is already marked pushed, and every doc the server has no
   * content for is named in `serverEmpty` and pushed first.
   */
  private async runBulkSync(scope: VaultScope): Promise<void> {
    const vaultId = this.registry.vaultId;
    const store = this.docStore;
    const progress = this.progress;
    if (!vaultId || !store || !progress) return;

    // ── The batch path, for the same reason `enable` takes it ────────────────
    //
    // This run is what a LIVE import lands in: 500 files dropped into a vault
    // that is already open and already synced register in one batched request
    // each 200 — and then used to send their CONTENT one socket at a time, at
    // 3.7 notes/second, because the threshold was only ever consulted inside
    // `enable`. Quitting and relaunching the app made the identical import take
    // seconds, which is the whole bug in one sentence (#audit §1).
    //
    // Everything that makes the batch safe is unchanged and lives in the work
    // list: a doc is seeded from its file ONLY where the SERVER said it holds
    // nothing (`expectEmpty`, re-checked under the server's per-doc lock), and
    // the three buckets the batch cannot settle — conflict, oversized, and a
    // doc with no local state and no server statement — go to the per-doc
    // pull-then-merge path below, exactly as the bulk engine's follow-up does.
    const batchWork = this.contentWorkList();
    if (!this.serverTooOld && useBulkPath(batchWork.length)) {
      // Everything already confirmed reads as synced straight away, the way the
      // uploader's own first pass does it — the batch pusher only speaks about
      // the docs in its work list.
      this.badgeConfirmedDocs();
      const result = await this.runDocBatchPush(
        scope,
        vaultId,
        store,
        batchWork.map((n) => ({
          docId: n.docId,
          relPath: n.relPath,
          // The SERVER's word, never a guess.
          serverEmpty: this.serverEmpty.has(n.docId),
        })),
      );
      if (result == null || !scope.isCurrent()) return;
      // A 404 on the batch route is a verdict about the SERVER, not about any
      // note: it predates this engine. Terminal and loud, with no silent
      // per-note fallback (design §3.7) — the same answer `runBulkEngine` gives.
      if (isServerTooOld(result.transportError)) {
        this.reportServerTooOld(scope);
        return;
      }
      if (result.cancelled) return;
      const leftovers = this.batchLeftovers(result, batchWork);
      if (leftovers.length > 0) {
        await this.runBulkFollowUp(scope, vaultId, store, leftovers.map((n) => n.docId));
        if (!scope.isCurrent()) return;
      }
      this.completeRun(scope);
      // Same rule as the per-doc run below: ask for the next slice of a
      // truncated `ready.empty` only after a pass that made progress.
      if (this.serverEmptyTruncated && result.pushed > 0) {
        this.serverEmptyTruncated = false;
        this.vaultEngine?.refresh();
      }
      return;
    }

    const uploader: ContentUploader = new ContentUploader({
      vaultId,
      // A doc whose file the bootstrap / backfill has not created yet is not
      // work: its `!pushed` would queue it and the run would read a missing file.
      notes: this.registry.mappedNotes().filter((n) => !this.creationPending(n.docId)),
      deps: {
        // Hold the doc in the hot tier (pinned) for the duration of its push, so
        // there is exactly ONE bridge for it even while the background feed is
        // delivering updates for the same doc.
        acquire: (docId, relPath) => {
          this.mergedSinceSend.delete(docId);
          return store.promote(docId, relPath, {
            seedFromFile: false, // pull-before-seed; the uploader seeds an orphan
            markRecent: false, // a 500-note run must not evict the real recency list
            pin: true,
          });
        },
        release: (docId) => store.demote(docId),
        connect: ({ docId, vaultId: collectionId, doc }) =>
          new DocSync({
            api,
            doc,
            docId,
            vaultId: collectionId,
            // A run connects one provider per note, so a lapsed session refuses
            // a mint for every doc in the vault in seconds. The guard coalesces
            // that burst into ONE session check.
            onSessionRejected: () => this.noteSessionRejected(),
          }),
        readFile: (relPath) => ipc.readNote(relPath, scope.vaultEpoch),
        diskBase: (docId) => ipc.getDiskBase(docId, scope.vaultEpoch),
      },
      isPushed: (docId) => this.registry.isPushed(docId),
      // The server's word beats our checkpoint: a doc it holds no content for is
      // queued even when `pushed` claims it, which is the only way a note
      // stranded by a crashed run (or a restored `.context/`) is ever recovered.
      // …or one it holds an incomplete copy of (`ready.behind`): the missing
      // ops are on this device and nowhere else.
      include: (docId) => this.serverEmpty.has(docId) || this.serverBehind.has(docId),
      // …and it goes FIRST. Those notes have nothing at all on the server, so if
      // the run is cut short they are the work that had to happen.
      priority: (docId) => this.serverEmpty.has(docId),
      markAcked: (docId, sv) => this.registry.recordAck?.(docId, sv),
      markPushed: (docId) => {
        this.registry.markPushed(docId);
        this.unhydratedPlaceholders.delete(docId);
        this.registry.clearUnhydratedPlaceholder?.(docId);
        this.settleDiverged(docId); // a confirmed push carries any merged ops
        this.serverEmpty.delete(docId); // the server has its content now
        this.serverBehind.delete(docId); // …all of it
      },
      // Never touch the open note: its editor session owns a provider for that doc.
      skip: (docId) => store.suppressedDoc() === docId || this.mergingDocs.has(docId),
      isUnhydratedPlaceholder: (docId, _relPath, fileText) =>
        fileText.length === 0 &&
        (this.unhydratedPlaceholders.has(docId) ||
          this.registry.isUnhydratedPlaceholder?.(docId)),
      progress,
      onFailure: (f) => this.logUploadFailure(f),
      shouldStop: (): boolean => !scope.isCurrent() || this.uploader !== uploader,
      // A missing ack during a shrink-brake hold is the hold, not a failure (#274).
      syncPaused: () => this.syncPause.current() != null,
    });
    this.uploader = uploader;

    const result = await uploader.run();
    if (!scope.isCurrent() || this.uploader !== uploader) return;
    this.recordPermanentFailures(uploader);
    // Durably record what we pushed before claiming anything: this is the resume
    // point a kill -9 falls back to.
    await this.registry.flushCheckpoint();
    if (!scope.isCurrent() || this.uploader !== uploader) return;
    if (result.cancelled) return;
    this.completeRun(scope);
    // The server had more empty docs than one `ready` frame names. Ask again —
    // but only after a run that actually SENT something: a server that keeps
    // naming docs we cannot push would otherwise spin the socket in a tight
    // hello/ready loop. Progress, not perfection, is the bar: requiring zero
    // failures let ONE doc that can never be pushed stall paging for the rest of
    // the session, and every refresh still has to push at least one doc, so it
    // cannot spin. A slice with nothing pushable waits for the next connect,
    // whose sample is a different one (`listEmptyDocs`).
    if (this.serverEmptyTruncated && result.pushed > 0) {
      this.serverEmptyTruncated = false;
      this.vaultEngine?.refresh();
    }
  }

  /**
   * Second half of the run: report the vault channel's BACKFILL until it lands,
   * then finish. Driven by the engine's callbacks rather than polling — the queue
   * is serial, so every applied document is a tick.
   *
   * Bounded to the backfill, which is bounded by the server's `ready`. Steady-
   * state traffic is explicitly not this phase's business: the server fans a doc
   * update back to its own author, so counting live frames meant every keystroke
   * in the open note ticked the counter — a five-note vault reporting
   * "Syncing 55/55", climbing, forever.
   */
  private beginDownloadPhase(scope: VaultScope): void {
    const engine = this.vaultEngine;
    const progress = this.progress;
    if (!engine || !progress) return;
    if (!scope.isCurrent()) return;
    const { done, total } = engine.inboundProgress();
    this.lastInboundDone = done;
    this.lastInboundTotal = total;
    this.downloadPhase = true;
    this.armChannelWatchdog(scope);
    // Opens at 0/0 ("Syncing…"), because this now runs the moment the engine is
    // started — before its socket is even open, let alone `hello`ed. There is
    // deliberately no bare `backfillSettled()` short-circuit here: an engine
    // that has not connected yet reports settled (nothing is queued and no window
    // is open), so checking it alone would end the phase before it began.
    progress.phase("downloading", total - done);
    // …but the channel can also be AHEAD of us. In the prime window it starts
    // before the reconcile, and on a small vault its `ready` and the idle edge
    // both land while the reconcile is still running — so the one event that
    // ends this phase (`handleInboundIdle`) fired before the phase existed, the
    // watchdog stands down because the channel is healthy, and the pill said
    // "Syncing" until some teammate's keystroke happened to drain a frame. A
    // synced channel whose backfill is settled has already delivered the edge;
    // take it now. `vaultStatus === "synced"` is what makes the check safe: an
    // unconnected engine never reports synced, only settled.
    if (this.vaultStatus === "synced" && engine.backfillSettled()) {
      this.handleInboundIdle(scope);
    }
  }

  private armChannelWatchdog(scope: VaultScope): void {
    this.clearChannelWatchdog();
    this.channelWatchdog = setTimeout(() => {
      this.channelWatchdog = null;
      if (!scope.isCurrent() || !this.downloadPhase) return;
      if (this.vaultStatus === "synced") return; // `ready` landed; the idle edge owns it
      const progress = this.progress;
      if (!progress) return;
      // Stop claiming progress that isn't happening. `channelStalled` lets the
      // next `ready` re-stamp a terminal phase (completion normally refuses to
      // overwrite `error`, because a real failure must not be papered over).
      this.downloadPhase = false;
      this.channelStalled = true;
      progress.phase("error");
      progress.flush();
    }, CHANNEL_WATCHDOG_MS);
  }

  private clearChannelWatchdog(): void {
    if (this.channelWatchdog) {
      clearTimeout(this.channelWatchdog);
      this.channelWatchdog = null;
    }
  }

  /** One backfilled document applied by the vault channel. */
  private handleInboundProgress(done: number, total: number, scope: VaultScope): void {
    if (!scope.isCurrent()) return;
    if (!this.downloadPhase && !this.bulkPhase && !this.contentRunInFlight()) {
      this.beginDownloadPhase(scope);
    }
    if (!this.downloadPhase) return;
    const progress = this.progress;
    if (!progress) return;
    if (total > this.lastInboundTotal) {
      progress.addTotal(total - this.lastInboundTotal);
      this.lastInboundTotal = total;
    }
    for (let i = this.lastInboundDone; i < done; i++) progress.item("ok");
    this.lastInboundDone = done;
    // Buffer draining is useful work even while the socket is paused. A slow
    // apply must not inherit the original connection's expired watchdog.
    this.armChannelWatchdog(scope);
    // Completion is NOT decided here. This runs inside the engine's drain loop,
    // where `draining` is true and therefore nothing can ever look settled; the
    // engine signals the real edge through `handleInboundIdle`.
  }

  /**
   * The backfill finished and everything it sent has been applied — the edge that
   * ends the download phase and hands over to the content run.
   *
   * Fires again on every later drain (a teammate typing keeps the queue moving),
   * so it must stay cheap when there is nothing to do: `startContentRunIfNeeded`
   * no-ops unless the work list is non-empty and no run is live.
   */
  private handleInboundIdle(scope: VaultScope): void {
    if (!scope.isCurrent()) return;
    this.downloadPhase = false;
    this.startContentRunIfNeeded(scope);
  }

  /**
   * Terminal phase for the run. `done` only when NOTHING failed: a vault with any
   * registry failure, any un-pushed note or a plan limit reports `error`, so the
   * UI can never claim a vault is fully synced while an arbitrary subset is
   * local-only. The counters are left intact (e.g. 480/500, failed 20).
   */
  private completeRun(scope: VaultScope): void {
    if (!scope.isCurrent()) return;
    if (!this.bulkPhase && this.vaultEngine && !this.vaultEngine.backfillSettled()) {
      this.beginDownloadPhase(scope);
      return;
    }
    const progress = this.progress;
    if (!progress) return;
    this.downloadPhase = false;
    this.channelStalled = false;
    this.clearChannelWatchdog();
    const clean =
      // Per-doc, bulk and permanent failures, judged exactly as Activity lists
      // them (see `reportableContentFailures`): a failure a later push
      // confirmed, a superseded attempt or a transient error still retrying
      // does not make the vault unsynced. A bulk refusal or a permanent one
      // (too large) still does.
      this.reportableContentFailures().length === 0 &&
      !this.serverTooOld &&
      this.pullFailure() == null &&
      !this.registry.hasFailures() &&
      this.registry.limitCode() == null;
    progress.phase(clean ? "done" : "error");
    progress.flush();
  }

  /**
   * ONE doc's position in the sync layer, as five facts it already holds.
   *
   * The Health page's "Check a note" box, and the reason it can be honest: every
   * field here is read, never inferred. They disagree with each other on purpose
   * — `pushed` without `queued` is a settled note, `pushed` WITH `diverged` is a
   * note whose local edits may never have left, and `emptyEverywhere` is the one
   * combination where "not pushed" is not a problem at all.
   *
   * Scope-safe: with no live vault every answer is the honest empty one rather
   * than a leftover from the vault we left.
   */
  inspectDoc(docId: string): {
    pushed: boolean;
    queued: boolean;
    diverged: boolean;
    permanentFailure: string | null;
    emptyEverywhere: boolean;
  } {
    const scope = this.scope;
    if (!scope || !scope.isCurrent()) {
      return {
        pushed: false,
        queued: false,
        diverged: false,
        permanentFailure: null,
        emptyEverywhere: false,
      };
    }
    return {
      pushed: this.registry.isPushed(docId),
      queued: this.localChanges.has(docId),
      diverged: this.divergedDocs.has(docId),
      permanentFailure: this.permanentFailures.get(docId)?.reason ?? null,
      emptyEverywhere: this.emptyEverywhere.has(docId),
    };
  }

  /**
   * How many notes this device holds whose content the server has never
   * confirmed (#258): not checkpointed as pushed, or named on `ready.empty`,
   * and not settled as empty everywhere.
   *
   * The checkpoint behind it (`registry.pushed`) is persisted in
   * `config.json`, so this survives a quit or crash mid first-upload — which is
   * what lets the next launch say "Finishing upload" instead of resuming in
   * silence while teammates open empty notes. Purely a READ: the resume itself
   * is the ordinary content run, which pulls the server's state before pushing
   * anything (`decideSeed`), so nothing here can send stale local state over
   * content the server already has.
   */
  notUploadedCount(): number {
    let n = 0;
    for (const docId of this.registry.allDocIds()) {
      if (this.emptyEverywhere.has(docId)) continue;
      if (!this.registry.isPushed(docId) || this.serverEmpty.has(docId)) n++;
    }
    return n;
  }

  /** Stamp {@link SyncProgress.refused} and {@link SyncProgress.pullFailing}
   *  on a failed run's emission. */
  private withRefusals(p: SyncProgress | null): SyncProgress | null {
    if (p?.phase !== "error") return p;
    const refused = this.registry.heldRefusals().length;
    const pullFailing = this.pullFailure() != null;
    if (refused === 0 && !pullFailing) return p;
    return { ...p, ...(refused > 0 ? { refused } : {}), ...(pullFailing ? { pullFailing } : {}) };
  }

  /** Stamp {@link SyncProgress.notUploaded} on a running phase's emission. */
  private withUploadBacklog(p: SyncProgress | null): SyncProgress | null {
    if (!p || !isBulkPhase(p.phase)) return p;
    const notUploaded = this.notUploadedCount();
    return notUploaded > 0 ? { ...p, notUploaded } : p;
  }

  /**
   * The content failures that are still TRUE, as one list: what Activity shows
   * AND what decides whether a run ended clean ({@link completeRun}). Raw
   * `uploader.failedDocs()` / `bulkFailures` also hold failures a later push
   * already confirmed (`failureGrace` settled), attempts superseded by a
   * re-queue (`invalidatedFailures`, `localChanges`) and transient errors still
   * inside their retry grace. Counting those made a run end in `error` (the
   * old "Sync incomplete" pill) while Activity listed nothing and every note
   * was synced.
   */
  private reportableContentFailures(): UploadFailure[] {
    // Permanent failures are remembered across runs (see the field), so they are
    // reported from there; the live uploader's list covers this run's transient
    // ones. A doc in both is listed once.
    const content = [...this.permanentFailures.values()].filter(
      (f) => !this.invalidatedFailures.has(f.docId),
    );
    const seen = new Set(content.map((f) => f.docId));
    // The bulk engine's failures, before the per-doc uploader's: a doc in both
    // is listed once, and the bulk verdict is the more recent one.
    const now = Date.now();
    for (const f of this.bulkFailures.values()) {
      if (this.invalidatedFailures.has(f.docId)) continue;
      if (seen.has(f.docId)) continue;
      // A later push confirmed it, or automatic retries are still running.
      if (!this.failureGrace.visible(f, now)) continue;
      seen.add(f.docId);
      content.push(f);
    }
    for (const f of this.uploader?.failedDocs() ?? []) {
      if (this.invalidatedFailures.has(f.docId)) continue;
      if (seen.has(f.docId)) continue;
      if (!this.failureGrace.visible(f, now)) continue;
      // A doc sitting in the local-change queue is being pushed again right now
      // (an external write, or the Health page's Retry). The failure still in the
      // PREVIOUS run's uploader describes an attempt that has been superseded, so
      // reporting it would leave a row the user just retried looking broken until
      // the next run happened to replace the uploader.
      if (this.localChanges.has(f.docId)) continue;
      content.push(f);
    }
    return content;
  }

  /** Everything the current run could not sync — registry rows and note content. */
  syncFailures(): {
    registry: ReturnType<VaultRegistry["failures"]>;
    // `permanent` controls retry scheduling; `kind` carries the diagnosis. The
    // Health page must not infer "too large" from terminal scheduling metadata.
    content: Array<{
      docId: string;
      relPath: string;
      reason: string;
      permanent?: boolean;
      kind?: UploadFailure["kind"];
    }>;
    limitCode: string | null;
  } {
    const content = this.reportableContentFailures();
    // Bridge writes Rust refused as symbolic links (#216), beside the registry's
    // own materialize refusals — one row per path.
    const registry = [...this.registry.failures()];
    const listed = new Set(registry.map((f) => f.path.toLowerCase()));
    for (const r of linkRefusals()) {
      if (listed.has(r.path.toLowerCase())) continue;
      registry.push({
        kind: "inbound-blocked",
        path: r.path,
        docId: r.docId,
        reason: SYMLINK_REFUSAL_REASON,
        code: "symlink",
      });
    }
    // A live bulk delete waiting for the user (#221): one row per note, so
    // the diagnostics list exactly what the banner's two answers act on.
    for (const d of this.deleteDecision ?? []) {
      if (listed.has(d.relPath.toLowerCase())) continue;
      registry.push({
        kind: "inbound-blocked",
        path: d.relPath,
        docId: d.docId,
        reason: DELETE_DECISION_REASON,
        code: "delete_decision",
      });
    }
    // A registry pull that keeps failing: every new note and folder is stuck
    // behind it, so it is said once, for the whole vault.
    const pull = this.pullFailure();
    if (pull) {
      registry.push({ kind: "pull", path: "", docId: null, reason: pull.reason, code: PULL_FAILED_CODE });
    }
    return {
      registry,
      content,
      limitCode: this.registry.limitCode(),
    };
  }

  /**
   * Sign-out / vault-switch: stop networked sync. MUST run BEFORE the Rust vault
   * slot is swapped (`ipc.openVault*`) — that ordering is what stops a surviving
   * timer from pulling with vault A's server ids against vault B's tree. The
   * scope guard is the second line of defence for call sites that get it wrong.
   */
  disable(): void {
    this.teardown();
    // closeCurrent only emits when a note was open; make sure a note-less
    // disable (e.g. switching to a local vault) still drops to offline.
    this.emitStatus();
  }

  /**
   * Release every resource tied to the current vault. Shared by `disable()` and
   * `enable()` (which re-arms immediately afterwards). Anything vault-scoped
   * added later belongs here — a leak here is a cross-vault write.
   */
  private teardown(): void {
    this.enabled = false;
    this.primed = false;
    this.enableReconciling = false;
    // Link refusals name paths in the vault we are leaving.
    resetLinkRefusals();
    // A pending badge hold belongs to the vault we are leaving; letting it fire
    // would paint that vault's status over the next one's.
    this.clearStatusHold();
    this.emittedStatus = null;
    this.presence = null;
    this.viewing = null;
    this.announcedDocId = null;
    this.warnedUnmapped.clear();
    if (this.presenceRepushTimer) {
      clearTimeout(this.presenceRepushTimer);
      this.presenceRepushTimer = null;
    }
    this.vaultStatus = "idle";
    this.channelDown = false;
    this.deletesAwaitChannel = false;
    this.localChangesAwaitChannel = false;
    this.localChangeAttempts.clear();
    this.onVaultStatus?.("idle");
    // A pause is about our writes in the vault we are leaving.
    this.syncPause.reset();
    // The timeline describes the vault we are leaving; keeping it would explain
    // the next vault's state with the previous one's history. The SyncLog object
    // itself survives, so a subscriber's unsubscribe stays valid (see the field).
    this.log.clear();
    this.loggedPhase = null;
    // Timers first: a timer that fires after we've cleared the state below would
    // still see a live `registry`/`attachments` and act on the wrong vault.
    this.clearPullRetry();
    if (this.registryPullTimer) {
      clearTimeout(this.registryPullTimer);
      this.registryPullTimer = null;
    }
    this.registryPullBurstAt = 0;
    this.registryPullDueAt = 0;
    this.registryPullGapOnly = false;
    this.registryPullsInFlight = 0;
    this.registryPullEndedAt = 0;
    this.releasePullBrake();
    this.registryPullTrailing = false;
    if (this.metaPullTimer) {
      clearTimeout(this.metaPullTimer);
      this.metaPullTimer = null;
    }
    this.lastRegistryPullAt = 0;
    if (this.localChangeTimer) {
      clearTimeout(this.localChangeTimer);
      this.localChangeTimer = null;
    }
    if (this.diskDeleteTimer) {
      clearTimeout(this.diskDeleteTimer);
      this.diskDeleteTimer = null;
    }
    if (this.crdtSweepTimer) {
      clearTimeout(this.crdtSweepTimer);
      this.crdtSweepTimer = null;
    }
    this.lastCrdtSweepAt = 0;
    this.localChanges.clear();
    // A pending disk delete belongs to the vault we are leaving, and its paths
    // would name a DIFFERENT file in the next one. Dropping them is also the
    // conservative direction: the delete simply doesn't propagate, and the next
    // session re-materializes the note with its content.
    this.pendingDiskDeletes.clear();
    this.pendingDeleteByPath.clear();
    this.renameCandidates.clear();
    this.pullAfterDiskDeletes = false;
    this.diskDeleteDrainsInFlight = 0;
    // #221 state belongs to the folder we are leaving. Reopening a vault from
    // its new location is a new open: the root is re-checked, an unanswered
    // bulk delete falls back to the old (restoring) behaviour, and the
    // closed-app notice is evaluated afresh.
    this.goneFolders.clear();
    this.folderCandidates.clear();
    this.removedWhilePairing.clear();
    // Ids of the vault we are leaving (its store retires with it).
    this.swapRetired.clear();
    this.swapHeldLogged.clear();
    for (const t of this.emptyRefills.values()) clearTimeout(t);
    this.emptyRefills.clear();
    this.rootMissing = false;
    // A failing pull describes the vault we are leaving.
    this.pullFailures = null;
    this.deleteDecision = null;
    this.deleteDecisionIds = new Set();
    this.closedChangesChecked = false;
    this.closedChangesNotice = false;
    this.closedEditsScanned = false;
    this.localBatchFailedRounds = 0;
    this.settleLocalDrainWaiters();
    this.emitStructureNotice();
    // The next vault starts un-live: its own reconcile + channel decide.
    this.liveSince = null;
    this.channelSynced = false;
    this.pulledOnce = false;
    // Another vault's permission news says nothing about this one's listings.
    this.aclChangedAt = 0;
    this.serverRevoked.clear();
    this.serverRevokedAt.clear();
    this.divergedDocs.clear();
    this.mergedSinceSend.clear();
    this.sentSeeds.clear();
    this.seedSentAt.clear();
    this.creatingDocs.clear();
    this.createdDocs.clear();
    // Scoped to the vault like everything else here: another vault's empty-doc
    // list would put ITS doc ids at the head of this vault's upload queue.
    this.serverEmpty.clear();
    this.serverEmptyTruncated = false;
    this.serverBehind.clear();
    this.emptyEverywhere.clear();
    this.permanentFailures.clear();
    this.invalidatedFailures.clear();
    this.failureGrace.clear();
    this.retryBackoff.clearAll();
    this.accessRetryBackoff.clearAll();
    if (this.accessRetryTimer) {
      clearTimeout(this.accessRetryTimer);
      this.accessRetryTimer = null;
    }
    this.unhydratedPlaceholders.clear();
    this.emptyProbe = null; // a probe still in flight sees a stale scope and drops
    // The bulk run before the engine it borrows from: `stop()` makes every pool
    // lane drop at its next checkpoint, so nothing is still promoting a bridge
    // when `stopVaultEngine` destroys the store underneath it.
    this.uploader?.stop();
    this.uploader = null;
    // Same reason, one layer up: both bulk engines check `shouldStop` between
    // every page / every doc, so stopping them here means nothing is still
    // holding a bridge when the store is destroyed below.
    this.bootstrapRunner?.stop();
    this.bootstrapRunner = null;
    this.batchPusher?.stop();
    this.batchPusher = null;
    // The run's own `finally` clears this when its pool notices `shouldStop`;
    // clearing it here too means the next vault's guards are never held by the
    // previous vault's in-flight pusher.
    this.batchPushing = false;
    this.bulkPhase = false;
    this.vaultEngineLiveOnly = false;
    this.bulkFailures.clear();
    this.serverTooOld = false;
    this.bulkRun = null;
    this.bulkDownloadPending = false;
    this.newCollectionUntil = 0;
    this.downloadPhase = false;
    this.clearChannelWatchdog();
    this.channelStalled = false;
    this.lastInboundDone = 0;
    this.lastInboundTotal = 0;
    // The binary wave's counters belong to the vault we are leaving; a stopped
    // mirror will never settle what it announced.
    this.binaryDownloads = 0;
    this.binaryDownloadPhase = false;
    this.attachments?.stop();
    this.attachments = null;
    this.stopEmbedArrivals();
    this.binaryDeletes?.stop();
    this.binaryDeletes = null;
    this.clearVaultPresence();
    this.stopVaultEngine();
    this.closeCurrent();
    // Never rebind an object with suspended async work to another vault. A
    // reset alone lets old awaits resume against the next session's live scope.
    if (this.registry.retire) this.registry.retire();
    else this.registry.reset(); // lightweight test doubles
    this.registry = new VaultRegistry(api);
    this.configureRegistry();
    // Nulls the store's `syncProgress`, so a half-finished count from the vault we
    // just left is never on screen.
    this.cleanupProgress?.dispose();
    this.cleanupProgress = null;
    this.progress?.dispose();
    this.progress = null;
    // Retire the scope LAST so anything above that consults `isCurrent()` while
    // tearing down still sees a coherent scope; after this, every captured scope
    // in flight reads as stale.
    this.scope = null;
    vaultScopes.end();
    // The report's readers filter by the current scope; tell them it moved so
    // the vault we left stops showing in the banner and Activity at once.
    reconcileReport.vaultChanged();
    // Now that no scope is current, this publishes an EMPTY path→docId map (and
    // clears the coalescing timer, so nothing from the vault we left arrives
    // 100ms into the next one). The last-edit stamps go the same way.
    this.publishRegistryMap();
    this.publishNoteMeta({});
    this.onColors?.({});
  }

  /** UI subscribes here for the vault-wide background-sync indicator. */
  setVaultStatusListener(cb: ((status: VaultSyncStatus) => void) | undefined): void {
    this.onVaultStatus = cb;
  }

  /**
   * UI subscribes here for the live "who's viewing what" roster that drives the
   * sidebar presence dots. Fires with the full peer list on every change.
   */
  setVaultPresenceListener(cb: ((peers: VaultPeer[]) => void) | undefined): void {
    this.onVaultPresence = cb;
  }

  // ---- push-to-talk voice ------------------------------------------------

  /**
   * UI subscribes here to learn who is currently talking. Fires with the set of
   * speaking user ids on every change, so the sidebar can light them up.
   */
  setVoiceListener(cb: ((speaking: VoiceSpeaker[]) => void) | undefined): void {
    this.onVoiceSpeakers = cb;
  }

  /**
   * Open the mic and stream to the vault until the returned handle is stopped.
   *
   * One transmission per press. The stream id is minted here so every chunk of
   * a single press-and-hold groups on the receiving end, and the format rides
   * the opening chunk only.
   *
   * Works with no channel at all. `this.vaultEngine` is read per chunk rather
   * than captured up front, so a transmission that starts offline still lands
   * the moment the channel comes back mid-press, and one that starts online
   * survives a drop instead of throwing. Chunks with nowhere to go are simply
   * dropped — which is what "ephemeral" already means everywhere else here.
   */
  async startBroadcast(): Promise<{ stop: () => Promise<void> }> {
    const streamId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let lastSeq = -1;

    const capture = await startCapture((audio, seq) => {
      lastSeq = seq;
      this.vaultEngine?.sendVoice(
        { s: streamId, n: seq, ...(seq === 0 ? CAPTURE_FORMAT : {}) },
        audio,
      );
    });

    return {
      stop: async () => {
        await capture.stop();
        // Always send a final marker, even with an empty payload: it's what
        // closes the stream on every listener. Without it a receiver holds the
        // "talking" indicator until its own timeout.
        this.vaultEngine?.sendVoice({ s: streamId, n: lastSeq + 1, f: 1 }, new Uint8Array());
      },
    };
  }

  /** Route one inbound chunk into the player and keep the speaking roster fresh. */
  private handleVoice(frame: VoiceFrame): void {
    const { header, audio } = frame;
    const userId = header.u;
    if (!userId) return;
    this.voiceRoster.learn(userId, header.m, header.c);
    this.voicePlayer.push({
      streamId: header.s,
      userId,
      seq: header.n,
      audio,
      sampleRate: header.sr,
      final: header.f === 1,
    });
  }

  private emitVoiceSpeakers(): void {
    this.onVoiceSpeakers?.(this.voiceRoster.list());
  }

  /**
   * Record which note this client is now viewing (null = none) and broadcast it.
   *
   * Takes the note's PATH, not a doc id: the server id is resolved through the
   * registry on every send, so a mapping that lands later still reaches
   * teammates (see {@link viewing}). `localId` is the local index id — it only
   * has to prove a note is open; it is never announced.
   */
  setViewing(relPath: string | null, localId?: string | null): void {
    this.viewing = relPath ? { path: relPath, localId: localId ?? null } : null;
    this.pushLocalPresence();
  }

  /**
   * Re-broadcast our presence unprompted.
   *
   * The vault channel keeps no shared roster: it is rebuilt only when some
   * connection's first announce triggers a presence-query round. A member
   * joining triggers nothing on the clients already connected, so there was no
   * self-healing path at all — if a newcomer's frames were missed, the gap
   * lasted the whole session. Calling this on member-joined costs one small
   * frame and gives the roster a way to converge.
   */
  announcePresence(): void {
    this.pushLocalPresence();
  }

  /**
   * The server doc_id to announce for the note we have open, resolved NOW.
   *
   * Case-insensitive on purpose: `byPath` is keyed by the server's spelling of
   * a path and the store opens notes by their disk spelling, which on
   * macOS/Windows can differ only in case for one and the same file.
   */
  private resolveViewingDocId(): string | null {
    if (!this.viewing) return null;
    const mapped = this.registry.getMappingCi(this.viewing.path)?.docId;
    const docId = viewingDocId(this.viewing.localId, mapped);
    if (!docId) this.warnUnmapped(this.viewing.path);
    return docId;
  }

  /** What the next presence frame would carry (see {@link pushLocalPresence}). */
  private effectiveViewingDocId(): string | null {
    return this.status === "invisible" ? null : this.resolveViewingDocId();
  }

  /**
   * Say out loud that we are about to announce "nothing" for an open note.
   *
   * Both ends of this used to fail in silence — the sender shrugged because a
   * missing mapping is normal for a local vault, and the server dropped the
   * unreadable id without a word — which is why #125 took a repro to find.
   * Once per path per vault: a registry pull re-resolves thousands of times.
   */
  private warnUnmapped(relPath: string): void {
    if (!this.vaultEngine || this.warnedUnmapped.has(relPath)) return;
    this.warnedUnmapped.add(relPath);
    console.warn(
      `[presence] no server doc_id for "${relPath}" — announcing nothing. ` +
        "Teammates won't see this note on their sidebar until the registry maps it.",
    );
  }

  /** Send our current viewing state over the vault channel. Invisible users
   *  broadcast a null doc so they don't appear on teammates' sidebars. */
  private pushLocalPresence(): void {
    if (!this.vaultEngine || !this.presence) return;
    const docId = this.effectiveViewingDocId();
    this.announcedDocId = docId;
    this.vaultEngine.setPresence({
      docId,
      name: this.presence.name,
      color: colorForUser(this.presence.id),
      ...statusToWire(this.status),
    });
  }

  /** Coalesce a burst of registry map changes into at most one re-resolve. */
  private schedulePresenceRepush(): void {
    if (this.presenceRepushTimer) return;
    this.presenceRepushTimer = setTimeout(() => {
      this.presenceRepushTimer = null;
      this.repushPresenceForMapping();
    }, PRESENCE_REPUSH_MS);
  }

  /**
   * The registry map moved; re-announce only if that changed the id we would
   * send. Silent when nothing is open, when the mapping is still missing, and
   * when the reconcile merely re-affirmed what we already announced — so a pull
   * over thousands of notes costs one lookup, not thousands of frames.
   */
  private repushPresenceForMapping(): void {
    if (!this.viewing || !this.vaultEngine || !this.presence) return;
    if (this.effectiveViewingDocId() === this.announcedDocId) return;
    this.pushLocalPresence();
  }

  /** Fold an incoming teammate presence update into the roster and notify the UI. */
  private handleVaultPresence(peer: VaultPeer): void {
    // Never show ourselves in the sidebar — you know where you are.
    if (this.presence && peer.userId === this.presence.id) return;
    // A frame that changes nothing (a reconnect's re-announce, a presence
    // round, a member joining) used to hand the sidebar a fresh roster, and
    // every row of the tree re-rendered for it.
    const prev = this.vaultPresence.get(peer.userId);
    if (peer.docId === null ? !prev : prev && samePeer(prev, peer)) return;
    if (peer.docId === null) this.vaultPresence.delete(peer.userId);
    else this.vaultPresence.set(peer.userId, peer);
    this.onVaultPresence?.([...this.vaultPresence.values()]);
  }

  /** Drop the whole roster (on disconnect/disable) so no stale dots linger. */
  private clearVaultPresence(): void {
    if (this.vaultPresence.size === 0) return;
    this.vaultPresence.clear();
    this.onVaultPresence?.([]);
  }

  /** Start the always-on background feed for the reconciled vault (spec 05). */
  private startVaultEngine(scope: VaultScope): void {
    const vaultId = this.registry.vaultId;
    if (!vaultId) return;
    // Already live for this collection (the prime window got there first) — leave
    // it alone. See `vaultEngineId`.
    if (this.vaultEngine && this.vaultEngineId === vaultId) return;
    this.stopVaultEngine();
    this.vaultEngineId = vaultId;
    markOnce("channel-start");
    // Client-held vault keys (no-op unless the server has `vault-keys`).
    // Never allowed to break the channel start.
    if (this.presence?.id && scope.orgId) {
      try {
        vaultKeysOpened({ userId: this.presence.id, vaultId, orgId: scope.orgId });
      } catch (e) {
        console.warn("[vault-keys] could not start", e instanceof Error ? e.message : e);
      }
    }
    // Reflect "connecting" the moment we switch into a vault, so the light
    // moves off a stale value before the socket reports back.
    this.vaultStatus = "connecting";
    this.onVaultStatus?.("connecting");
    if (!this.current) this.emitStatus();
    const store = new VaultDocStore({
      // A path this OS cannot hold is no path at all: the cold apply parks the
      // update and drops it after the pull instead of writing a stripped name.
      resolvePath: (docId) => {
        const p = (this.registry.filePathForDocId ?? this.registry.pathForDocId).call(this.registry, docId);
        return p && this.registry.unmaterializable.skip(p) ? null : p;
      },
      holdUpdates: (docId) => {
        if (this.pendingDiskDeletes.has(docId) || this.drainingDocs.has(docId)) return true;
        // A new note whose create is still being answered: this device has no
        // history for it yet, so the server sending our own text back read as a
        // teammate's and replaced an edit made to the file meanwhile.
        if (Date.now() - (this.seedSentAt.get(docId) ?? -Infinity) < SEED_HOLD_MS) return true;
        // A teammate's delete or an access removal is taking it off this disk.
        if (this.registry.isBeingRemoved?.(docId) || this.registry.isBeingMoved?.(docId)) return true;
        // Two folders around it may have traded names: the path the registry
        // still gives holds the OTHER folder's same-named note until the swap
        // check has run (`swapCheckSettled` applies these where it lives then).
        if (this.swapCheckPending()) {
          const sp = this.registry.pathForDocId(docId);
          if (sp && this.swapHolds(sp)) {
            if (!this.swapHeldLogged.has(docId)) {
              this.swapHeldLogged.add(docId);
              console.info(`[sync] ${sp}: a teammate's update waits for the folder swap check`);
            }
            return true;
          }
        }
        // A registered folder around it vanished and the drain has not judged
        // it yet (a folder rename or delete): same hold as a note's own delete.
        if (this.goneFolders.size === 0) return false;
        const p = this.registry.pathForDocId(docId);
        return !!p && [...this.goneFolders.keys()].some((f) => isUnder(p, f));
      },
      fileMissing: async (path) => !(await ipc.noteExists(path, scope.vaultEpoch)),
      // Ops the server just sent are ops it holds: the update's own state
      // vector, never the local doc's (`VaultDocStoreOptions.onServerOps`).
      onServerOps: (docId, sv) => {
        if (scope.isCurrent()) this.registry.recordAck?.(docId, sv);
      },
      // The background feed writes .md files for docs nobody has open. Pin its
      // IO to this vault's epoch so a cold apply that lands after a vault switch
      // is refused by Rust instead of overwriting the new vault's file at the
      // same relative path.
      io: createTauriBridgeIO(scope.vaultEpoch),
      // Durable state-vector manifest in this vault's own `.context/index.sqlite`,
      // epoch-pinned for the same reason. Without it the engine's `hello` was empty
      // on every launch and the server re-sent the full state of every doc, forever.
      manifest: createIpcManifestStore(scope.vaultEpoch),
      // A cold apply merged an external disk edit into the doc: those ops are
      // local-only until pushed, and the local-change drain's own ingest will
      // see file == doc and try to skip — the diverged set is what forces the
      // connect (see `handleLocalFileChanged`).
      onExternalMerge: (docId) => {
        if (!scope.isCurrent()) return;
        this.markDiverged(docId);
        const relPath = this.registry.pathForDocId(docId);
        if (relPath) {
          this.localChanges.set(docId, relPath);
          this.note("info", "push-queued", "Merged an edit made outside Baalda. Sending the result", {
            docId,
            path: relPath,
          });
          this.armLocalChangeDrain(scope, LOCAL_CHANGE_DEBOUNCE_MS);
        }
      },
      // The counterpart: a cold apply landed the server's state and the file had
      // nothing of its own to add, so this doc is on the server BY DEFINITION —
      // record the push. This is what stops the content run from re-sending every
      // note the vault channel just delivered, over a socket apiece.
      //
      // Never for a diverged doc: those hold local-only ops from an out-of-band
      // merge, and marking them pushed would strand exactly the bytes nobody else
      // has. (`divergedDocs` is the only local-only state this layer can see; a
      // doc edited offline in the editor and never flushed is not in it, which is
      // why `pushed` stays an optimisation and `ready.empty` stays the authority.)
      onConverged: (docId) => {
        if (!scope.isCurrent() || this.divergedDocs.has(docId)) return;
        this.registry.markPushed(docId);
        this.serverEmpty.delete(docId);
      },
      // A doc whose placeholder the pull deferred: its first content frame
      // creates the file WITH the text, create-only, through the bootstrap
      // apply. One owed watcher echo (`markMaterialized`), like a placeholder.
      createDeferred: async (docId, path, update) => {
        if (!scope.isCurrent()) return null;
        const sv = await createDeferredWithContent(
          {
            deferredPathFor: (id) => this.registry.deferredPathFor?.(id) ?? null,
            applyBatch: (entries) =>
              applySkippingUnsafe(
                entries,
                (safe) => ipc.applyBootstrapBatch(safe, scope.vaultEpoch),
                this.registry.unmaterializable,
              ),
            markMaterialized: (relPath) => this.registry.markMaterialized(relPath),
            markPushed: (id) => {
              this.registry.markPushed(id);
              this.serverEmpty.delete(id);
            },
          },
          docId,
          path,
          update,
        );
        if (sv && scope.isCurrent()) {
          // Renamed by a teammate while this was being written.
          if (this.registry.pathForDocId(docId) !== path) this.registry.settleArrivalsSoon?.();
          this.onRegistryChanged?.();
        }
        return sv;
      },
    });
    this.docStore = store;
    // The open note closed with its last write refused (on Windows, the file
    // held open elsewhere): the background store writes it once it can.
    bridgeManager.onFileLeftBehind = (left) => {
      if (this.docStore === store && scope.isCurrent()) store.writeRefused(left.docId, left.path);
    };
    // Skip the server's cold backfill when the bulk engine is going to page the
    // same content out over HTTP (with a cursor, and without a WS frame per
    // doc). Decided from the doc count we know at THIS moment: the prime window
    // knows the local map, and a cold join — which does not prime at all — knows
    // the server's full listing by the time this runs. Below the threshold the
    // flag is off and the channel behaves exactly as it always has.
    const liveOnly = useBulkPath(this.registry.allDocIds().length);
    this.vaultEngineLiveOnly = liveOnly;
    this.bulkSettled = false;
    // A note opened during the PRIME window already owns a provider for its doc.
    // `openDoc` suppressed it on the store that existed then — which was null —
    // and a fresh store suppresses nothing, so without this the background feed
    // would cold-apply to that same Y.Doc: two writers on one doc, the one thing
    // this layer is built to avoid.
    if (this.currentDocId) store.setSuppressedDoc(this.currentDocId);
    // Read-only pushes the server dropped: keep the edit, once per doc per minute.
    // …and rebase the doc onto the server once, so the stray ops stop repeating.
    const readOnlyRejections = new ReadOnlyRejections({
      pathOf: (docId) => this.registry.pathForDocId(docId),
      localText: (docId) => this.localText(docId),
      readFile: (path) => ipc.readNote(path, scope.vaultEpoch),
      serverState: (docId) => this.pullServerState(docId, scope),
      replaceLocal: (docId, path, update, text) =>
        this.replaceWithServerState(docId, path, update, text, scope),
      isOpen: (docId) =>
        this.currentDocId === docId || this.docStore?.suppressedDoc() === docId,
    });
    this.readOnlyRejections = readOnlyRejections;
    // A read-only doc's file never enters its CRDT; the doc's text is written
    // back over a differing file, with no copy kept (decided 2026-11-19).
    setReadOnlyCopyKeeper(async (docId, path, text) => {
      if (!scope.isCurrent()) return false;
      if (this.readOnlyCopied.has(docId) || text.trim().length === 0) return true;
      this.readOnlyCopied.add(docId);
      console.info(`[sync] ${path} is read-only for you; the file's differing text is replaced`);
      return true;
    });
    // A note's file left EXACTLY empty while its doc holds text: the bridge
    // refuses to clear the doc, and without this the file stayed empty on this
    // disk for good (an AI or a search read nothing there). Once it has stayed
    // empty for EMPTY_FILE_REFILL_MS, the doc's text is written back.
    setEmptyFileRefiller((docId, path) => {
      if (!scope.isCurrent() || this.emptyRefills.has(docId)) return;
      const timer = setTimeout(() => {
        this.emptyRefills.delete(docId);
        void (async () => {
          if (!scope.isCurrent()) return;
          if (this.registry.getMapping(path)?.docId !== docId) return;
          const text = await ipc.readNote(path, scope.vaultEpoch).catch(() => null);
          if (text !== "" || !scope.isCurrent()) return;
          const wrote = await this.materializeContent(docId, path).catch(() => false);
          if (wrote) console.info(`[sync] ${path} was empty on disk; its text was written back`);
        })();
      }, EMPTY_FILE_REFILL_MS);
      this.emptyRefills.set(docId, timer);
    });
    this.vaultEngine = new VaultSyncEngine({
      api,
      vaultId,
      sink: store,
      onBootstrapRequired: async (docIds) => {
        if (!scope.isCurrent()) return;
        // The server saw the notes this app just added, nobody has edited them
        // since, and all of them were sent from here: nothing to download.
        if (docIds && (await this.allCreatedHere(docIds, scope))) return;
        if (!scope.isCurrent()) return;
        // The server saw many notes become readable at once: the ones this
        // computer has just put into its own new vault. All of them are here.
        if (
          Date.now() < this.newCollectionUntil &&
          this.registry.mappedNotes().every((n) => this.registry.isPushed(n.docId))
        ) {
          return;
        }
        this.bulkDownloadPending = true;
        if (!this.contentRunInFlight() && !this.bulkPhase) this.progress?.phase("downloading", 0);
        this.handleRegistryChanged("reauth");
      },
      onStatus: (s) => {
        // A dropped/reconnecting channel means we no longer have a live roster —
        // clear it so the sidebar doesn't show ghosts (the engine re-announces
        // everyone on the next `synced`).
        if (s !== "synced") this.clearVaultPresence();
        // Nothing more is coming over a dropped channel: deferred small
        // arrivals get their placeholders now.
        if (s !== "synced" && this.vaultStatus === "synced") {
          this.deferredArrivalFlush.flushNow();
          this.channelDown = true;
        }
        // `no-access` is terminal (the channel stops retrying): nothing would
        // ever release a hold, so whatever waited runs now and meets the
        // server's answer like any other delete.
        if (s === "no-access" && this.channelDown) {
          this.channelDown = false;
          if (this.deletesAwaitChannel) {
            this.deletesAwaitChannel = false;
            this.armDiskDeleteDrain(scope, 0);
          }
          this.binaryDeletes?.resume();
          if (this.localChangesAwaitChannel) {
            this.localChangesAwaitChannel = false;
            this.armLocalChangeDrain(scope, 0);
          }
        }
        this.vaultStatus = s;
        this.emitStatus();
        this.onVaultStatus?.(s);
        // Every (re)connect re-pulls the registry. `registry` control frames only
        // reach clients that were CONNECTED when the change happened — anything a
        // teammate created/renamed/deleted while this device was offline (or
        // between reconcile and the socket coming up) was announced to nobody
        // here. Without this, those changes surfaced only on the next sign-in or
        // relaunch. Debounced + idempotent, so the extra pull on a healthy
        // connect costs one listing round trip.
        if (s === "synced") {
          this.channelSynced = true;
          this.markLive();
          if (this.channelDown) {
            this.channelDown = false;
            // Deletes made while offline go first; the pull below waits for them.
            if (this.deletesAwaitChannel) {
              this.deletesAwaitChannel = false;
              this.armDiskDeleteDrain(scope, 0);
            }
            this.binaryDeletes?.resume();
            if (this.localChangesAwaitChannel) {
              this.localChangesAwaitChannel = false;
              this.armLocalChangeDrain(scope, 0);
            }
          }
          this.handleRegistryChanged("channel-synced");
        }
      },
      // The vault token mint was refused with a 401 — the session, not the
      // vault. Reaches the same guard as the per-note mints above; with no note
      // open this channel is the ONLY thing still minting, so without it a
      // signed-out app that is merely sitting on its sidebar never notices.
      onSessionRejected: () => this.noteSessionRejected(),
      // An ACL change in this vault may have flipped the open note's grant
      // (view↔edit, lock/unlock). Re-mint its token so the editor becomes
      // read-only/editable live — no reopen (spec 04 §4).
      onAclChanged: (o) => this.handleServerReauth(scope, o),
      // A teammate changed the folder/note structure — re-pull + refresh tree.
      // A `meta` frame is only "last edited by" stamps (#262) and takes the
      // throttled path; anything structural pulls now, and may have moved the
      // Trash too (every soft delete is a structural change).
      onRegistryChanged: (meta, edits) => {
        if (meta && edits) {
          // The stamps came with the frame: nothing to list.
          if (scope.isCurrent()) this.registry.applyNoteEdits(edits);
          return;
        }
        if (meta) {
          this.handleRegistryMetaChanged();
          return;
        }
        this.handleRegistryChanged("registry-frame");
        // No Activity refetch here: its listings (shrink events, paused sync,
        // invitation dates) do not move with a create, rename, move or delete,
        // and the server sends its own `activity` frame when they do. Before,
        // every structural change cost every member's app three requests, one
        // of them rebuilding the vault's readable set (the Trash it was for is
        // gone).
        // A teammate may be waiting for the vault key. Throttled: every
        // structural change in a busy vault used to cost each app four requests.
        vaultKeysFrameNudge();
        // An open person Access tab re-reads its tree (a teammate's new file
        // or folder, an MCP create).
        markAccessTreeStale();
      },
      // Trash / shrink listings moved (#260): refetch instead of polling.
      onActivityChanged: () => this.notifyActivityChanged(scope),
      // A new teammate joined the vault — refresh roster + celebrate.
      onMemberJoined: (name) => {
        vaultKeysNudge(); // the new member's key request
        this.onMemberJoined?.(name);
      },
      onMemberRemoved: (change) => this.onMemberRemoved?.(change),
      // The vault was renamed or got a new icon (#306).
      onOrgChanged: (change) => this.onOrgChanged?.(change),
      // The vault's appearance defaults changed — same live path as the icon.
      onAppearanceChanged: (change) => this.onAppearanceChanged?.(change),
      // Team skills changed — the skills sync refetches its manifest.
      onSkillsChanged: (orgId) => this.onSkillsChanged?.(orgId),
      // The vault's sync rules changed (#401): refetch and apply them here.
      onSyncRulesChanged: (orgId) => {
        if (scope.isCurrent() && (!scope.orgId || scope.orgId === orgId)) {
          void this.refreshSyncRules(scope, orgId);
        }
      },
      // A teammate's viewing state changed — update the sidebar presence roster.
      onPresence: (peer) => this.handleVaultPresence(peer),
      // A teammate is talking. Play it as it lands; nothing is kept.
      onVoice: (frame) => this.handleVoice(frame),
      // Inbound backfill progress — the `downloading` half of the run's progress.
      onInboundProgress: (done, total) => this.handleInboundProgress(done, total, scope),
      // …and the edge that ends it (and starts the content run).
      onInboundIdle: () => this.handleInboundIdle(scope),
      // Which readable docs the server has NO content for. Arrives on every
      // `ready`, so it also re-arms a run the uploader's failure streak paused.
      onServerEmpty: (docIds, truncated) =>
        this.handleServerEmpty(docIds, truncated, scope),
      // Which readable docs THIS device holds ops the server lacks for. Fired
      // right before `onServerEmpty`, so the run that starts sees them queued.
      onServerBehind: (docIds) => this.handleServerBehind(docIds, scope),
      // Which docs we HOLD that we may no longer read. Server-stated, on every
      // connect — the authority a cold launch after a revocation never had.
      onServerRevoked: (docIds, truncated) =>
        this.handleServerRevoked(docIds, truncated, scope),
      // The live half of the same statement: `refreshAcl` names each lost doc
      // with a `drop` just before the `reauth`, so both paths carry a list.
      onServerDrop: (docId) => this.handleServerDrop(docId, scope),
      // Deleted docs we hold (never revocations, even if `revoked` names them).
      onServerTombstones: (docIds) => this.handleServerTombstones(docIds, scope),
      onServerRejected: (docId) => {
        if (scope.isCurrent()) void readOnlyRejections.handle(docId);
      },
      // A new release exists (#269): run the normal update check soon.
      onVersionAvailable: (version) => hintUpdateAvailable(version),
      // The shrink burst brake paused or resumed OUR writes here (#252).
      onBrake: (state) => {
        if (scope.isCurrent()) this.syncPause.channel(state);
      },
      // The server fully covers these hello vectors: record them as acks.
      onServerCovered: (acks) => {
        if (!scope.isCurrent()) return;
        for (const [docId, b64] of acks) {
          const sv = svFromBase64(b64);
          if (sv) this.registry.recordAck?.(docId, sv);
        }
      },
      liveOnly,
      // Known only once the store has read what this device holds. A vault
      // opened again usually holds all of it: an ordinary channel then, whose
      // one hello brings what changed while the app was away.
      confirmLiveOnly: () => {
        if (this.docStore !== store) return this.vaultEngineLiveOnly;
        const wanted = this.bulkPhase || (!this.bulkSettled && this.bulkNeeded());
        this.vaultEngineLiveOnly = wanted;
        return wanted;
      },
      // The tree binaries this device holds. Not in the manifest — a binary has
      // no CRDT and so no state vector — but announced all the same, because
      // `ready.revoked` can only name what we say we hold, and a `.pdf` set to
      // Private has to leave this disk exactly as a note does.
      fileDocIds: () => this.registry.fileDocIds(),
      heldNoteIds: () => this.registry.allDocIds(),
    });
    this.vaultEngine.start();
    // Seed our own presence into the fresh engine (it flushes on `ready`).
    this.pushLocalPresence();
  }

  /**
   * Give the vault channel its backfill back: one fresh `hello`, without
   * `mode: "live-only"`.
   *
   * Idempotent and silent when the channel was never live-only, which is what
   * lets both callers — the bulk phase finishing, and a reconcile that found a
   * vault below the threshold after the prime window sized it above — just call
   * it. By the time the bulk phase calls it the manifest covers everything the
   * bootstrap wrote, so the backfill it asks for is ≈0 frames wide.
   */
  private restoreChannelBackfill(): void {
    if (!this.vaultEngineLiveOnly) return;
    this.vaultEngineLiveOnly = false;
    this.vaultEngine?.reconnect({ liveOnly: false });
  }

  private stopVaultEngine(): void {
    this.deferredArrivalFlush.cancel();
    if (this.heldReaskTimer) {
      clearTimeout(this.heldReaskTimer);
      this.heldReaskTimer = null;
    }
    // The next vault's first access change asks at once.
    this.heldReaskAt = 0;
    this.vaultEngine?.stop();
    this.vaultEngine = null;
    vaultKeysClosed();
    this.vaultEngineId = null;
    // Cut any audio still playing: it belongs to the vault we're leaving, and
    // hearing a teammate from the previous vault after switching would be a bug
    // with an unpleasant privacy flavour.
    this.voicePlayer.stopAll();
    this.voiceRoster.clear();
    this.emitVoiceSpeakers();
    // Kick the durable manifest write FIRST, while this vault's epoch is still the
    // open one: the store's IPC is epoch-pinned, so a write issued after Rust has
    // swapped vaults is refused (benignly — the manifest just misses its last
    // second of updates and the next connect back-fills a little more).
    const store = this.docStore;
    this.docStore = null;
    void store?.flushStateVectors();
    this.storeClosing = store ? store.destroyAll().catch(() => {}) : Promise.resolve();
  }

  /** The last torn-down doc store's final writes (see {@link whenClosed}). */
  private storeClosing: Promise<void> = Promise.resolve();
  /** Resolves once the last `disable()`'s notes are written and its
   *  manifest saved: a process that is about to end waits for this. */
  whenClosed(): Promise<void> {
    return this.storeClosing;
  }

  /**
   * Handle a watcher event for a BINARY: schedule a debounced two-way reconcile.
   * Binaries never touch the CRDT pipeline.
   *
   * The PATH is what makes a delete possible. A reconcile alone can only ever
   * say "the server has bytes this device doesn't" — which is exactly what a
   * deleted file looks like, and why deleting a synced PDF used to download it
   * back on the next pass. Handing the path to the delete queue
   * (`binaryDeletes.ts`) is what lets the disk be asked instead. Called with no
   * path (a caller that has only "something changed"), the behaviour is exactly
   * what it always was.
   */
  handleAttachmentChanged(relPath?: string): void {
    if (!this.enabled) return;
    // Every kind, not just `removed`: Rust reports a non-note file as `tree`
    // whether it was written or deleted (`watcher.rs plan_batch`), so the queue
    // records the path and asks the DISK when its window closes.
    if (relPath) this.binaryDeletes?.noteChanged(relPath);
    this.attachments?.scheduleReconcile();
  }

  /**
   * The blob mirror is about to pull `count` files down.
   *
   * Bytes are work, and the header counts work: a wave of binaries reports
   * through the SAME {@link SyncProgressReporter} a note backfill does, so
   * "Syncing 1/1" covers a re-granted `.docx` exactly as it covers a note. The
   * alternative — a second counter for files — would mean two things on screen
   * disagreeing about whether the vault is settled.
   *
   * Two cases, one rule: when a note run (or the channel backfill) already owns
   * the phase, the files JOIN its denominator; when nothing else is running,
   * this stamps `downloading` itself and the wave's last settle hands the
   * terminal phase back to {@link startContentRunIfNeeded}.
   */
  private handleBinaryDownloads(count: number, scope: VaultScope): void {
    if (count <= 0 || !scope.isCurrent()) return;
    const progress = this.progress;
    if (!progress) return;
    if (this.downloadPhase || this.contentRunInFlight() || this.binaryDownloadPhase) {
      this.binaryDownloads += count;
      progress.addTotal(count);
    } else {
      this.binaryDownloadPhase = true;
      // Counted before the add: the phase adds the downloads still in flight.
      progress.phase("downloading", count);
      this.binaryDownloads += count;
    }
    progress.flush();
  }

  /** One announced file landed (or failed). See {@link handleBinaryDownloads}. */
  private handleBinaryDownloadSettled(outcome: "ok" | "failed", scope: VaultScope): void {
    if (!scope.isCurrent()) return;
    const progress = this.progress;
    if (!progress) return;
    if (this.binaryDownloads > 0) this.binaryDownloads--;
    progress.item(outcome);
    if (this.binaryDownloads > 0) return;
    progress.flush();
    this.binaryDownloadPhase = false;
    // The wave is over, so re-enter the ONE place that decides a terminal phase.
    // Unconditionally, not just for a phase this wave opened: the note run's own
    // settle edge may have come and gone while these bytes were moving (the gate
    // in `startContentRunIfNeeded` sent it away), and then nobody else is left to
    // stamp `done`. It no-ops while a run is live.
    this.startContentRunIfNeeded(scope);
  }

  /**
   * The index finished extracting text for these tree binaries (`files-indexed`).
   *
   * Public like `handleAttachmentChanged`: it is an external signal for this
   * vault, and the sync layer decides what it is worth. All it does is offer
   * the words to the server for team search — it never moves bytes and never
   * blocks the blob mirror.
   */
  handleFilesIndexed(paths: string[]): void {
    if (!this.enabled || paths.length === 0) return;
    this.attachments?.handleFilesIndexed(paths);
  }

  /** Build the AttachmentSync from the reconciled server vault id + ipc/api.
   *  Bound to `scope`: the captured `vaultId` is only valid while that vault is
   *  open, so both the pass guard and the pinned IPC epoch reference it. */
  private setupAttachments(scope: VaultScope): void {
    const registry = this.registry;
    const vaultId = registry.vaultId;
    if (!vaultId) {
      this.attachments?.stop();
      this.attachments = null;
      this.stopEmbedArrivals();
      this.binaryDeletes?.stop();
      this.binaryDeletes = null;
      return;
    }
    const epoch = scope.vaultEpoch;
    // Built BEFORE the mirror, because the mirror asks it before every download.
    this.binaryDeletes?.stop();
    this.binaryDeletes = new BinaryDeleteQueue({
      // A vanished vault root (#221) stops the binary mirror too: a download
      // would re-create the old folder, a missing file would read as a delete.
      isCurrent: () => scope.isCurrent() && !this.rootMissing,
      // The same liveness the note queue uses: the vault channel is synced and
      // one pull has completed, so a missing file is a decision, not a startup.
      isLive: () => this.isLive(),
      isOffline: () => this.channelDown,
      // `false` only for a definite not-found; every other failure — a vault
      // switch, an IPC hiccup under load — rejects, and the drain reads a
      // rejection as "couldn't ask" rather than "gone". This used to be a
      // `file_stat` whose EVERY error meant "deleted", which propagated deletes
      // for binaries that never left the disk.
      exists: (relPath) => ipc.binaryExists(relPath, epoch),
      noteDeleteVerdict: (relPath) => this.binaryBesideNoteDeletes(relPath),
      listLocal: () => ipc.listBinaries(epoch),
      readSha: (relPath) => ipc.hashLargeFile(relPath, UPLOAD_PART_BYTES, epoch).then((s) => s.sha256),
      // What the vault's sync rules hide is never deleted from here (#401).
      listServer: () => api.listVaultBlobs(vaultId).then((b) => registry.filterBlobListing(b)),
      movedIntoHidden: (relPath, sha) => this.binaryMovedToHidden(scope, relPath, sha),
      fileId: (relPath) => registry.getFileId(relPath),
      isOwnRemoval: (relPath) => registry.isOwnRemoval(relPath),
      isOwnMoveSource: (relPath) => registry.isOwnMoveSource(relPath),
      askedToDelete: (relPath) => registry.askedToDelete(relPath),
      forgetStalePath: (relPath) => registry.forgetStaleFilePath(relPath),
      // The mirror caches ids per path too, and consults that cache BEFORE the
      // registry. Forgetting only the registry's copy left the dead id live for
      // the rest of the session: a file that came back uploaded under a row
      // the server had just deleted, and failed on every pass.
      forgetFileId: (relPath) => {
        registry.forgetFileId(relPath);
        this.attachments?.forgetFile(relPath);
      },
      moveFileId: (from, to) => registry.moveFileId(from, to),
      revertMove: (from, to) => registry.revertRefusedMove(from, to),
      deleteFile: (id) => api.deleteFile(id),
      // Never forced: a 409 means a note still embeds those bytes, and that
      // refusal is the whole reason the flag exists.
      deleteBlob: (id) => api.deleteBlob(id),
      moveFile: async ({ id, relPath }) => {
        // Into a folder made in the same breath: register it first (#410). Not
        // while a vanished folder is still being paired with one that appeared:
        // registering the new name first would split ONE folder move into a new
        // folder plus file moves, and its sharing stays behind (#266). The move
        // is then answered `path_folder_mismatch` and simply tried again.
        if (!this.folderPairingUndecided()) await registry.ensureParentFolders(relPath);
        await api.registerFile({ vaultId, id, path: relPath });
      },
      notify: (text, tone) => toast(text, tone ?? "error"),
      // A pass rebuilds the sidebar's file dots from both listings, so this is
      // also how a removed file's dot goes away.
      onServerChanged: () => {
        this.attachments?.scheduleReconcile();
        this.embedArrivals?.nudge();
      },
      onDrained: () => this.attachments?.deleteWindowClosed(),
      // Reported like a refused note delete: once per file per session.
      onNotCreator: (relPath, fileId) => {
        const key = `not-creator-file:${fileId ?? relPath}`;
        if (this.refusedFileDeleteNoticed.has(key)) return;
        this.refusedFileDeleteNoticed.add(key);
        reconcileReport.record({
          kind: "restoredFromServer",
          docId: fileId ?? undefined,
          path: relPath,
          detail: NOT_CREATOR_DETAIL,
        });
      },
    });
    this.stopEmbedArrivals();
    const embeds = new EmbedArrivalFetcher({
      exists: (relPath) => ipc.binaryExists(relPath, scope.vaultEpoch),
      download: async (relPaths) => {
        const mirror = this.attachments;
        if (!mirror || !scope.isCurrent()) throw new Error("vault changed");
        await mirror.downloadMissing(relPaths);
      },
      isWanted: isAttachmentWanted,
    });
    this.embedArrivals = embeds;
    // An image that could not load asks for its file, whatever the fetcher's
    // own scan decided earlier (scrolled back into view, note reopened).
    this.embedWantOff = onAttachmentWanted((relPath) => void embeds.request([relPath]));
    // A lock view read for another vault says nothing about this one.
    this.readOnlyForText = null;
    this.attachments = new AttachmentSync({
      isRevokedFile: (fileId) => this.authoritativeRevoked()?.has(fileId) ?? false,
      noAccessFileIds: (fileIds) => this.registry.noAccessIds(fileIds),
      isOwnRemoval: (relPath) => this.registry.isOwnRemoval?.(relPath) === true,
      fileDeletedHere: (relPath) => this.tellRemoved(relPath, "deleted"),
      readOnlyPaths: () => {
        const check = this.readOnlyPathCheck;
        if (!check) return Promise.reject(new Error("no lock view"));
        // One lock read per few seconds, not one per text batch: a big download
        // indexes in many batches. An access change is at most this stale, and
        // stale only means one refused (403) send or one skipped one.
        const cached = this.readOnlyForText;
        if (cached && Date.now() - cached.at < READ_ONLY_TEXT_TTL_MS) return cached.check;
        const next = check();
        this.readOnlyForText = { at: Date.now(), check: next };
        next.catch(() => {
          if (this.readOnlyForText?.check === next) this.readOnlyForText = null;
        });
        return next;
      },
      // A vanished vault root (#221) stops the binary mirror too: a download
      // would re-create the old folder, a missing file would read as a delete.
      isCurrent: () => scope.isCurrent() && !this.rootMissing,
      // Lasting upload refusals, remembered per (server, vault) only.
      refusals: scopedRefusalStore(defaultRefusalStore(), `${refusalServerScope()}|${vaultId}`),
      // The WHOLE vault, not just `attachments/`: a `.docx` in `Team/` is a
      // blob like any other since it got its own `files` row (PR3 Stage A).
      // Minus the copies kept here unsynced after a teammate moved them into a
      // folder the sync rules hide (#401): uploading those would undo the move.
      listLocal: () =>
        ipc.listBinaries(epoch).then((l) => l.filter((a) => !registry.isFrozenPath(a.relPath))),
      readLocal: (relPath) => ipc.readBinaryFile(relPath, epoch),
      writeLocal: (relPath, bytes) => ipc.writeBinaryFile(relPath, bytes, epoch),
      // A tree binary materializes through its OWN guard; the `attachments/`
      // one stays exactly as strict as it was for server-supplied paths.
      writeTreeLocal: (relPath, bytes) => ipc.writeTreeBinary(relPath, bytes, epoch),
      // Our own write, so its watcher echo is not an external edit — the same
      // one-echo-per-path claim the registry makes for a materialized note.
      markMaterialized: (relPath) => registry.markMaterialized(relPath),
      // A file inside an open delete window is not a file this device is
      // missing — without this the debounced pass downloads it back before the
      // queue has even decided.
      isDeletePending: (relPath) => this.binaryDeletes?.isPending(relPath) ?? false,
      fileLeftDisk: (relPath) => this.binaryDeletes?.noteChanged(relPath),
      foldersUndecided: () => this.registry.swapCheckOwed?.() === true,
      // A file inside a folder the server refused to create, or inside a kept
      // folder a teammate deleted, waits with the folder like the notes in it:
      // each ask would be `path_folder_mismatch`.
      isFolderKnown: (folder) => registry.isFolderKnown(folder),
      isHeldCreate: (relPath) => registry.isHeldRefusal(relPath) || registry.isInsideDeadFolder(relPath),
      // Minus what the vault's sync rules hide (#401): never downloaded,
      // uploaded or followed from here.
      listServer: () => api.listVaultBlobs(vaultId).then((b) => registry.filterBlobListing(b)),
      // The legacy pair: still the whole flow for a server that predates the
      // intent route, and the fallback the client drops to on its 404.
      uploadServer: (relPath, bytes, mime, docId, baseSha) =>
        api
          .uploadBlob({ vaultId, relPath, bytes, mime, fileName: baseName(relPath), docId, baseSha })
          .then(() => undefined),
      downloadServer: (id) => api.downloadBlob(id),
      // intent → PUT → complete. Bytes go through Rust (epoch-pinned, streamed
      // from/to disk); the webview `fetch` pair behind it is only reached when
      // the invoke bridge says the command isn't there.
      createIntent: (input) =>
        api.createBlobIntent(vaultId, {
          sha256: input.sha256,
          size: input.size,
          mime: input.mime,
          relPath: input.relPath,
          filename: input.filename,
          docId: input.docId,
          baseSha: input.baseSha,
          ...(input.register ? { register: input.register } : {}),
          ...(input.resumable ? { resumable: true, copies: true } : {}),
          ...(input.uploadId ? { uploadId: input.uploadId, blobId: input.blobId } : {}),
        }),
      large: {
        fromBytes: LARGE_FILE_BYTES,
        pieceBytes: DOWNLOAD_PIECE_BYTES,
        keepFreeBytes: KEEP_FREE_BYTES,
        readSums: (relPath, partBytes) => ipc.hashLargeFile(relPath, partBytes, epoch),
        fetchPiece: (input) => ipc.fetchLargePiece({ ...input, serverUrl: api.getBaseUrl() }, epoch),
        finishDownload: (input) => ipc.finishLargeDownload(input, epoch),
        partials: () => ipc.listPartialDownloads(epoch),
        dropPartial: (sha) => ipc.dropPartialDownload(sha, epoch),
        freeSpace: () => ipc.vaultFreeSpace(epoch),
        states: () => ipc.listTransferStates(epoch),
        setState: (key, value) => ipc.setTransferState(key, value, epoch),
        resumable: async () => (await this.serverFeatures()).has(RESUMABLE_FILES),
        maxVideoBytes: async () =>
          (await serverHealth(authManager.getServerUrl(), () => api.getHealth()))?.maxVideoBytes ?? null,
        partLinks: (blobId, uploadId, numbers) => api.resumableBlobParts(vaultId, blobId, uploadId, numbers),
        cancelUpload: (blobId) => api.cancelBlobUpload(vaultId, blobId),
      },
      onBigFiles: (counts) => {
        if (scope.isCurrent()) this.onBigFiles?.(counts);
      },
      // A one-step upload's complete names the `files` row it created.
      completeUpload: (completeUrl, body, small) =>
        api.completeBlob(completeUrl, body, small ? vaultId : null).then((r) => ({ file: r?.file })),
      // Many small files at once where the server takes their steps together.
      transferLanes: async () => {
        const batches = (await this.serverFeatures()).has(BLOB_BATCH);
        api.useBlobBatches(batches);
        return batches ? BATCHED_TRANSFER_LANES : null;
      },
      // One-step file upload (`files-with-bytes`), from the cached `/health`.
      filesWithBytes: async () => (await this.serverFeatures()).has(FILES_WITH_BYTES),
      emptyFiles: async () => (await this.serverFeatures()).has(EMPTY_FILES),
      requestParts: (partsUrl, partNumbers) => api.requestBlobParts(partsUrl, partNumbers),
      putFile: (input) =>
        ipc.uploadAttachment(
          {
            relPath: input.relPath,
            url: input.url,
            method: input.method,
            headers: input.headers,
            range: input.range,
            expectedSha256: input.expectedSha256,
            expectedSize: input.expectedSize,
            serverUrl: api.getBaseUrl(),
          },
          epoch,
        ),
      putBytes: (input) => api.uploadBytesTo(input),
      downloadUrl: (blobId) => api.blobDownloadUrl(blobId, vaultId),
      fetchToFile: (input) => ipc.downloadAttachment({ ...input, serverUrl: api.getBaseUrl() }, epoch),
      // ---- Tree binaries: the `files` row that carries their ACL ----------
      localFileIds: async () =>
        new Map((await ipc.listFileRows()).map((r) => [r.path, r.id])),
      knownFileId: (relPath) => registry.getFileId(relPath),
      forgetStaleFileId: (relPath) => registry.forgetStaleFilePath?.(relPath),
      registerFile: async ({ relPath, id }) => {
        const row = await api.registerFile({ vaultId, id, path: relPath });
        // The server echoes the row's own id — which is ours today, and is what
        // lets a future path-adopting server hand back the identity it already
        // holds without this side having to guess.
        return row.docId ?? row.id ?? null;
      },
      // The batch twin, used only above the bulk threshold (see
      // `AttachmentSync.preregisterFiles`). The server resolves each parent from
      // the path, exactly as `registerFile` relies on it to — `folderPath` is
      // sent so it can, and a mismatch comes back per item rather than as a
      // failed request.
      registerFiles: (inputs) =>
        api.batchCreateFiles(
          vaultId,
          inputs.map((i) => ({
            fileId: i.id,
            relPath: i.relPath,
            folderPath: parentDirOf(i.relPath),
            sha256: i.sha256,
            size: i.size,
            mime: i.mime,
          })),
        ).then((results) =>
          results.map((r) => ({
            relPath: r.relPath,
            // The server echoes the row's own id, like `registerFile` does.
            id: r.fileId,
            status: r.status,
            code: r.code,
            error: r.error,
          })),
        ),
      rememberFileId: (relPath, id, opts) => registry.setFileId(relPath, id, opts),
      // A row is not its bytes. This is the separate, stronger claim that lets a
      // revocation remove the file (`registry.confirmFileBytes`).
      confirmFileBytes: (relPath) => registry.confirmFileBytes(relPath),
      // The three-way's base per `files` id, persisted in `.context/config.json`
      // so a restart still knows a teammate's edit from our own.
      fileBase: (docId) => registry.getFileBase(docId),
      setFileBase: (docId, sha) => registry.setFileBase(docId, sha),
      // The recovery copy a server version replaces a divergent local one after.
      // A teammate deleted the file: a stale local copy goes to the trash
      // instead of being uploaded back (#215).
      listFileTombstones: () => api.listFileTombstones(vaultId),
      removeLocal: (relPath) => ipc.deleteFile(relPath, epoch).then(() => undefined),
      deletedFilesRemoved: () => this.handleRegistryChanged("deleted-files-removed"),
      // #408: `attachments/` drops only now-hidden notes embed leave this disk,
      // under the same live + fresh-ACL-signal authority as a revoked note.
      attachmentBase: (relPath) => registry.getAttachmentBase(relPath),
      setAttachmentBase: (relPath, sha, origin) => registry.setAttachmentBase(relPath, sha, origin),
      forgetAttachmentBase: (relPath) => registry.forgetAttachmentBase(relPath),
      revocationAuthority: () => this.revocationAuthority(),
      suppressDelete: (relPath) => this.suppressBinaryDelete(relPath),
      // Every local note's text, scanned for the file's name (hash-named, so a
      // name match is the embed). Any read failure answers "cannot tell".
      // A note that is itself leaving (named revoked, hidden) never keeps its
      // images, even while its file is still on disk at check time.
      referencedAttachments: async (paths) =>
        findEmbedReferences(
          paths,
          await ipc.listNoteTitles(epoch),
          (path) => ipc.readNote(path, epoch),
          (n) => this.noteIsLeaving(n.id, n.path),
        ),
      // The other half of an adoption: the path the row used to be at stops
      // naming it, so `.context/config.json` never holds two ids for one file.
      forgetFileId: (relPath) => registry.forgetFileId(relPath),
      followFileMove: (from, to) => registry.followFileMove(from, to),
      setAsideFile: (from, to) => registry.setAsideFile(from, to),
      filesAdopted: () => registry.filesAdopted?.() === true,
      markFilesAdopted: () => registry.markFilesAdopted?.(),
      // Only ever used to drop a row THIS device minted for bytes the server
      // already holds under another id (`reconcileDedupedRow`).
      deleteFile: (id) => api.deleteFile(id),
      // A rename the delete queue could not settle (the server was unreachable
      // when its window closed) must not be registered as a new file meanwhile:
      // that is precisely how one file ends up with two `files` rows.
      // A folder moved outside the app is the same hazard for every binary in
      // it (#266): until the drain has paired it as ONE folder move, the files
      // at the new path are not new files, and minting rows for them (or moving
      // them one by one) is what re-created them under new ids.
      isRenamePending: () =>
        (this.binaryDeletes?.hasUnsettled() ?? false) ||
        this.goneFolders.size > 0 ||
        this.pairingFolders,
      // Extracted text: Rust already pulled the words out for local search, so
      // the server gets a copy as ranking fuel rather than re-parsing the file.
      fileText: (relPath) => ipc.getFileText(relPath),
      textsHeld: (blobIds) => api.blobTextsHeld(vaultId, blobIds),
      uploadText: (input) =>
        api.uploadBlobText(vaultId, input.blobId, {
          chars: input.chars,
          content: input.content,
          source: "client",
          docId: input.docId,
          sha256: input.sha256,
        }),
      fetchBytes: (url, headers) => api.downloadBytesFrom(url, headers),
      // Only ever applied to a download URL the SERVER serves; a presigned one
      // is fetched clean (see `sync/attachments.ts`).
      // Plus the vault key: the server's own download route reads a keyed vault
      // only with it (Postgres-stored bytes; a presigned URL gets no headers).
      authHeaders: () => {
        const vk = api.vaultKeyFor(vaultId);
        return { ...api.authHeaders(), ...(vk ? { [VAULT_KEY_HEADER]: vk } : {}) };
      },
      notify: (text, tone) => toast(text, tone ?? "error"),
      // The sidebar's dot on a `.pdf` row. Scope-guarded like every other
      // emission here: a pass that spans a vault switch must not paint the new
      // vault's rows with the old vault's paths.
      onFileStates: (states) => {
        if (scope.isCurrent()) this.onFileState?.(states);
      },
      onEntitlementBlocked: (blocked) => {
        if (scope.isCurrent()) this.onAttachmentEntitlement?.(blocked);
      },
      // …and the counted half of the same fact, on the vault's one progress
      // reporter. Scope-guarded inside the handlers, for the same reason.
      onDownloadsQueued: (count) => this.handleBinaryDownloads(count, scope),
      onDownloadSettled: (outcome) => this.handleBinaryDownloadSettled(outcome, scope),
    });
    // The registry follows teammates' moves; the mirror caches ids by path and
    // must not keep the old name (a file made there later would upload under the
    // moved file's id and pull it back).
    const mirror = this.attachments;
    registry.setFileMovedListener?.((from, to, id) => mirror.noteFileMoved(from, to, id));
  }

  /**
   * Open a doc-session for a freshly-opened bridge. Assumes the caller opened the
   * bridge with `seedFromFile: !willSync(relPath)`.
   */
  /**
   * Settle every OTHER writer for a note before the editor opens its bridge.
   *
   * The editor's bridge used to open while the background store could still
   * hold a resident bridge (or run a cold apply) for the same doc_id, and the
   * feed was suppressed only once `openDoc` ran — two bridges on one doc: two
   * egests on one file, two persist streams, each diffing what the other just
   * wrote (#200). Call it (and await it) BEFORE `bridgeManager.openNote`: the
   * feed stops delivering this doc to the store at once (its provider syncs
   * whatever the server has), and `release` waits out any in-flight cold apply
   * — including a hold left by this note's previous close — and retires a
   * resident bridge after flushing it.
   */
  async prepareOpen(relPath: string): Promise<void> {
    const store = this.docStore;
    const mapping = store && this.syncable() ? this.registry.getMapping(relPath) : null;
    if (!store || !mapping) return;
    store.setSuppressedDoc(mapping.docId);
    try {
      await store.release(mapping.docId);
    } catch (e) {
      console.warn(`[sync] couldn't settle background writers for ${relPath}`, e);
    }
  }

  async openDoc(bridge: NoteBridge, relPath: string): Promise<OpenedDoc> {
    this.closeCurrent();

    const mapping = this.syncable() ? this.registry.getMapping(relPath) : null;
    if (!mapping) {
      // Local-only: the bridge already seeded from disk on open. A bridge that
      // was opened expecting a pull has nothing to wait for.
      if (bridge.awaitingPull) void bridge.reconcileAfterPull();
      this.docStore?.setSuppressedDoc(null);
      const awareness = new Awareness(bridge.doc);
      this.currentLocalAwareness = awareness;
      this.applyPresence(awareness);
      return { awareness, sync: null, readOnly: false, status: "offline" };
    }

    // This doc's own provider will own its content sync + presence, so the
    // background vault feed must skip it (no two writers on one Y.Doc).
    this.docStore?.setSuppressedDoc(mapping.docId);
    // Opening a note is the one way its text can grow WITHOUT the watcher event
    // that would otherwise clear this verdict: an egest from the open note is
    // suppressed in `handleLocalFileChanged` a few lines before the
    // `emptyEverywhere.delete` there. Leaving a stale "empty everywhere" in
    // place would make the next `ready.empty` skip the probe for a doc that is
    // no longer empty — stranding the text until an app restart (create note →
    // settle → go offline → type → close → reconnect). Every new note is now
    // created EMPTY, so this is the common path, not an edge case. The cost is
    // at most one extra `readNote` per opened-and-still-empty note per connect.
    this.emptyEverywhere.delete(mapping.docId);

    const sync = new DocSync({
      api,
      doc: bridge.doc,
      docId: mapping.docId,
      vaultId: mapping.vaultId,
      onStatus: (s) => this.handleDocStatus(s),
      // The open note's refresher re-mints 60s before its JWT expires
      // (`tokenRefresh.ts`), so on a long-lived session this is usually the
      // first mint to meet a session that lapsed while the app stayed open.
      onSessionRejected: () => this.noteSessionRejected(),
      onPending: this.onPending,
      onFlushed: this.onFlushed,
    });
    this.current = sync;
    this.currentDocId = mapping.docId;
    this.currentRelPath = relPath;
    this.watchEmbeds(bridge);
    // Take over the indicator from the vault channel right away with the
    // provider's initial status (it fires again as the socket progresses).
    this.docStatus = sync.status;
    this.emitStatus();
    // Only for a note the server doesn't have yet — see `reportOpenDocState`.
    // Unconditionally stamping "syncing" here was the other half of the flash.
    this.reportOpenDocState(mapping.docId, "syncing");

    // INSTANT OPEN (spec 05 §1): we no longer BLOCK the editor on the initial
    // server sync. Vault-wide background sync has almost always already brought
    // this doc's CRDT current in local SQLite, so the bridge hydrated with real
    // content and the editor renders it immediately. The pull-before-seed rule
    // (spec 03 §5) still holds — we just run it off the critical path: wait for
    // the provider's first sync, THEN seed only a genuine orphan.
    void this.confirmOpenDoc(sync, bridge, mapping.docId, this.scope);

    this.applyPresence(sync.awareness);
    return {
      awareness: sync.awareness,
      sync,
      readOnly: sync.readOnly,
      status: sync.status,
    };
  }

  /**
   * Background half of pull-before-seed for the OPEN note — and the thing that
   * finally marks it confirmed. Never blocks the editor (spec 05 §1).
   *
   * The bulk uploader deliberately skips the open note, because its editor
   * session already owns a provider for that doc and two writers on one Y.Doc is
   * the one thing to avoid. But skipping is all it used to do: nothing ever
   * called `markPushed` for it. So every note you opened became permanently
   * unconfirmed — `unconfirmedNotes()` counted it the moment you closed it, the
   * next registry signal started another bulk run to "fix" it, and its folder
   * dropped from a settled dot back to a percentage. Opening a note made the
   * vault look less synced, indefinitely.
   *
   * This runs the same contract `ContentUploader.pushOne` runs, over the
   * provider this doc already has: pull first, seed only a genuine orphan, wait
   * for the server to ack, and only then record the push.
   */
  private async confirmOpenDoc(
    sync: DocSync,
    bridge: NoteBridge,
    docId: string,
    scope: VaultScope | null,
  ): Promise<void> {
    const current = (): boolean =>
      (!scope || scope.isCurrent()) && this.current === sync && this.syncable();
    // Capture before the pull can egest over disk, but compare only against a
    // confirmed server state. A partial/empty Y.Doc is not evidence of an edit.
    let fileBeforePull: string | undefined;
    try {
      fileBeforePull = await ipc.readNote(bridge.path, scope?.vaultEpoch);
    } catch { /* no readable local content to preserve */ }
    if (!current()) return;
    // Up to 5s of waiting — easily long enough to span a vault switch. Seeding
    // then would read the NEW vault's file at this path into the OLD vault's doc.
    // A terminal refusal (deleted / no access) rejects; it is handled exactly
    // like "no pull landed" below rather than escaping this `void`ed call.
    await sync.whenSynced(5000).catch(() => {});
    if (!current()) return;
    if (!sync.isSynced) {
      // No pull to wait for (offline, server down): the bridge has held its
      // file since open, so merge it now against what this device has. When
      // the provider does sync later, those ops merge like any peer's.
      await bridge.reconcileAfterPull();
      return;
    }
    if (sync.readOnly) {
      const safe = await this.keepUnsendableOpenEdit(bridge, docId, scope, fileBeforePull);
      // A doc this user cannot write never takes the file in (the edit could
      // not be sent); the server's copy is written out instead — unless the
      // file's differing bytes could not be preserved, in which case the file
      // stays the durable copy (the same rule as the uploader's read-only path).
      bridge.abandonPull(safe);
    } else {
      // The pull has landed. NOW fold the file in — three-way, against the doc
      // as it was before the pull (#200). A file that already holds the
      // server's text is left alone instead of being re-inserted under this
      // client's id (the `97` → `12127` growth).
      await bridge.reconcileAfterPull();
    }
    if (!current()) return;
    const decision = decideSeed({
      signedIn: true,
      serverSynced: true, // past whenSynced (real sync or its offline timeout)
      docEmpty: bridge.serialize().length === 0,
      fileHasContent: true, // seedFromFileIfEmpty is a no-op when the file is empty
    });
    if (decision.action === "seed-from-file") {
      await bridge.seedFromFileIfEmpty();
      if (!current()) return;
    }
    // `isSynced` (not "the timeout elapsed") — the same honesty the uploader
    // insists on. An offline open must not be recorded as confirmed.
    if (!sync.isSynced) return;
    // A view-only grant has nothing to push; the server's copy IS the content, so
    // the doc is confirmed without a flush.
    if (!sync.readOnly && !(await sync.whenFlushed(30_000))) return;
    if (!current()) return;
    this.registry.markPushed(docId);
    // Flushed and editable: the server holds every op this doc had. (A view-only
    // doc is confirmed without a flush, so it proves nothing about local ops.)
    if (!sync.readOnly && bridge.doc) this.registry.recordAck?.(docId, Y.encodeStateVector(bridge.doc));
    this.progress?.doc(docId, "synced");
  }

  /**
   * The open note is read-only and its file diverges from the doc: save the
   * file's bytes to `.context/trash/` and report that they could not be sent.
   *
   * Best effort — a failed read or a failed copy must not stop the doc from
   * confirming — but never silent: an edit the app is about to overwrite is the
   * one thing a user must be told about. Once per doc per session, so reopening
   * a note that is still diverged doesn't fill the trash.
   *
   * Resolves true when the file may be replaced by the server's copy: nothing
   * differed, or the differing bytes were saved.
   */
  private async keepUnsendableOpenEdit(
    bridge: NoteBridge,
    docId: string,
    scope: VaultScope | null,
    beforePull?: string,
  ): Promise<boolean> {
    if (this.unsendableReported.has(docId)) return true;
    const relPath = bridge.path;
    let fileText: string;
    try {
      fileText = beforePull ?? await ipc.readNote(relPath, scope?.vaultEpoch);
    } catch {
      return true; // nothing readable to lose
    }
    if (scope && !scope.isCurrent()) return false;
    if (fileText.length === 0) return true; // a download placeholder has no edit to lose
    if (fileText === bridge.serialize()) return true; // converged — nothing to keep
    this.unsendableReported.add(docId);
    // No copy is kept (decided 2026-11-19): the edit is reported, then replaced.
    this.registry.recordFailure({
      kind: "note",
      path: relPath,
      docId,
      reason: "edit could not be sent: no write access",
      code: null,
    });
    return true;
  }

  currentSync(): DocSync | null {
    return this.current;
  }

  /**
   * Feed the open note's text to {@link EmbedArrivalFetcher}: once on open (an
   * embed the vault feed delivered while the note was closed) and on every
   * REMOTE transaction (`tr.local` is false only for applied updates, never for
   * the editor's or the disk bridge's own writes), so a teammate's pasted image
   * is fetched within a second or two instead of on some later mirror pass.
   */
  private stopEmbedArrivals(): void {
    this.embedWantOff?.();
    this.embedWantOff = null;
    this.embedArrivals?.stop();
    this.embedArrivals = null;
  }

  private watchEmbeds(bridge: NoteBridge): void {
    this.embedObserverOff?.();
    const text = bridge.doc.getText("content");
    const read = () => text.toString();
    const onText = (_e: Y.YTextEvent, tr: Y.Transaction) => {
      if (!tr.local) this.embedArrivals?.noteRemoteChange(read);
    };
    text.observe(onText);
    this.embedObserverOff = () => text.unobserve(onText);
    this.embedArrivals?.noteRemoteChange(read);
  }

  /**
   * Tear down the open note's network session.
   *
   * `closing` is the editor bridge's own teardown (`bridgeManager.closeCurrent`
   * — its final egest and persist). While it is in flight the background feed
   * must not open a second bridge on the same doc, so the doc is held in the
   * store until it settles instead of being handed back at once (#200).
   */
  closeCurrent(closing?: Promise<unknown>): void {
    this.embedObserverOff?.();
    this.embedObserverOff = null;
    const closedDoc = this.docStore?.suppressedDoc() ?? null;
    if (closing && closedDoc && this.docStore) this.docStore.holdUntil(closedDoc, closing);
    if (this.current) {
      this.current.destroy();
      this.current = null;
      this.currentDocId = null;
      this.currentRelPath = null;
      // The closed note can't have outstanding local edits anymore — clear any
      // lingering "Saving…" so the next note starts clean.
      this.onPending?.(false);
      // No note owns the indicator now — fall back to the vault channel.
      this.docStatus = null;
      this.emitStatus();
    }
    if (this.currentLocalAwareness) {
      this.currentLocalAwareness.destroy();
      this.currentLocalAwareness = null;
    }
    // The note is no longer open — let the background feed resume syncing it.
    this.docStore?.setSuppressedDoc(null);
    // A one-step merge (or an adopt loser's release) parked behind this note
    // runs now. `httpMergeOnce` awaits `store.release`, which waits out the
    // `holdUntil(closing)` above, so the editor's final egest lands first.
    const scope = this.scope;
    if (scope?.isCurrent() && (this.deferredMerge.size > 0 || this.pendingLoserRelease.size > 0)) {
      this.requeueDeferredMerges();
      void this.runHttpMerge(scope).catch((e) => console.warn("[sync] HTTP merge failed", e));
    }
    // A read-only note whose rejected ops had to wait for its editor: rebase it
    // now (`replaceWithServerState` awaits `store.release`, i.e. the close).
    if (closedDoc && scope?.isCurrent() && this.readOnlyRejections) {
      void this.readOnlyRejections.closed(closedDoc);
    }
  }

  /**
   * The server's full state for one doc, over the bootstrap `only` pull. Null
   * when it cannot say (old server, offline, the doc is not readable).
   */
  private async pullServerState(
    docId: string,
    scope: VaultScope,
  ): Promise<{ update: Uint8Array; text: string } | null> {
    const vaultId = this.registry.vaultId;
    if (!vaultId || !scope.isCurrent()) return null;
    const features = await this.serverFeatures();
    if (!features.has(BOOTSTRAP_ONLY)) return null;
    let update: Uint8Array | null = null;
    const session = await api.createBootstrapSession(vaultId, [], [docId]);
    let cursor: number | null = 0;
    while (cursor !== null && scope.isCurrent()) {
      const page = await api.fetchBootstrapPage(vaultId, session.sessionId, { cursor });
      for (const d of decodeBootstrapPage(page.bytes)) {
        if (d.docId === docId) update = d.update.slice(); // pages are subarrays: copy
      }
      cursor = page.nextCursor;
    }
    if (!update || update.byteLength === 0 || !scope.isCurrent()) return null;
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, update);
      return { update, text: doc.getText("content").toString() };
    } finally {
      doc.destroy();
    }
  }

  /**
   * Rebase a read-only doc onto the server: the same steps as the one-step
   * merge (`httpMergeOnce`) without a file merge. Waits out a content run (its
   * pinned bridge may be this doc), never runs under the editor.
   */
  private async replaceWithServerState(
    docId: string,
    relPath: string,
    update: Uint8Array,
    text: string,
    scope: VaultScope,
  ): Promise<void> {
    const store = this.docStore;
    if (!store || !scope.isCurrent()) throw new Error("vault changed");
    for (let i = 0; i < 120 && (this.contentRunInFlight() || this.bulkPhase); i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (!scope.isCurrent()) throw new Error("vault changed");
    }
    if (store.suppressedDoc() === docId) throw new Error("the note is open");
    // A move, a rename or a removal may have gone by during the wait: another
    // note can live at `relPath` now.
    const stillThere = () => {
      if (
        !scope.isCurrent() ||
        this.registry.pathForDocId(docId) !== relPath ||
        this.registry.isBeingMoved?.(docId) ||
        this.registry.isBeingRemoved?.(docId)
      ) {
        throw new Error("the note moved or went meanwhile");
      }
    };
    stillThere();
    // `release` is AWAITED: a retiring bridge's last persist must not land
    // after the clear, or the fresh bridge would hydrate the stray ops again.
    await store.release(docId);
    stillThere();
    store.drop(docId);
    await ipc.clearYjsDoc(docId, scope.vaultEpoch);
    stillThere();
    // The file first, with the doc id: Rust records it as the disk base, so the
    // fresh bridge sees file == base and the next launch sees no drift.
    await ipc.writeNote(relPath, text, scope.vaultEpoch, docId);
    const bridge = await store.promote(docId, relPath, {
      seedFromFile: false,
      markRecent: false,
      pin: true,
    });
    try {
      bridge.applyRemote(update);
      bridge.abandonPull(true);
      await bridge.flushEgest();
    } finally {
      await store.demote(docId).catch(() => {});
    }
    // The server's copy IS the content: nothing is left to send.
    this.registry.markPushed(docId);
    this.divergedDocs.delete(docId);
    this.serverBehind.delete(docId);
  }

  /**
   * Update the broadcast activity status and re-publish it on any live
   * awareness immediately, so teammates viewing the same note see the change.
   */
  setPresenceStatus(status: ActivityStatus): void {
    this.status = status;
    if (this.current) this.applyPresence(this.current.awareness);
    if (this.currentLocalAwareness) this.applyPresence(this.currentLocalAwareness);
    // Reflect the new availability on the vault-wide sidebar presence too
    // (also hides/shows us when toggling invisible).
    this.pushLocalPresence();
  }

  private applyPresence(awareness: Awareness): void {
    if (!this.presence) return;
    // Invisible: nothing at all goes out for this note, the cursor included
    // (with no local state, every later publish is a no-op).
    if (this.status === "invisible") {
      awareness.setLocalState(null);
      return;
    }
    if (awareness.getLocalState() === null) awareness.setLocalState({});
    awareness.setLocalStateField(
      "user",
      presenceUser(this.presence.id, this.presence.name, this.status),
    );
  }
}

/** Process-wide singleton (parallels `bridgeManager`). */
export const syncManager = new SyncManager();

// ---- dev only: never hot-swap this module in half ---------------------------
//
// `syncManager` is a module singleton, and EVERY listener that connects it to
// the UI (`setStatusListener`, `setSyncProgressListener`, `setDocStateListener`,
// `setFileStateListener`, the registry/presence/ACL ones) is registered exactly
// once per page load, from `store.initAuth` — which App.tsx runs behind a
// `useRef` guard that Fast Refresh preserves.
//
// So a Vite HMR round that re-executes this file (every save while working on
// the sync layer, and every save to a module below it) mints a FRESH manager
// whose listeners are all `undefined`, while nothing re-runs `initAuth` to wire
// them up. The vault still opens, the channel still connects and notes still
// sync — the console says so — but the badge, the progress pill and the sidebar
// dots never move again until the webview is reloaded by hand. That is exactly
// the "not connected until I reload" report; it is a dev artifact, never
// reachable in a packaged build, where a module is evaluated once.
//
// Reload the page on the update instead of running half-wired. `import.meta.hot`
// is undefined in production builds, so this disappears there.
if (import.meta.hot) {
  import.meta.hot.accept(() => {
    window.location.reload();
  });
}

/** The parent folder of a vault-relative path, or null at the root — the
 *  `folderPath` the batch file route resolves each parent from. */
function parentDirOf(relPath: string): string | null {
  const i = relPath.lastIndexOf("/");
  return i === -1 ? null : relPath.slice(0, i);
}
