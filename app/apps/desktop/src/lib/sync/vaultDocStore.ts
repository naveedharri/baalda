// VaultDocStore (spec 05 §3.4) — the bridge-tiering DocUpdateSink the Vault Sync
// Engine writes into. It keeps disk current for every synced doc without holding
// a Y.Doc for all of them:
//
//   • Hot tier  — recently opened/edited docs (LRU, cap HOT_DOC_CAP) hold a
//     resident NoteBridge. A remote update is `applyRemote`d, which egests to the
//     .md and persists via the bridge's own machinery (origin 'remote', not
//     'disk', so it isn't dropped as an echo). `promote`/`demote` are the tier
//     controls: the bulk content upload holds each doc it pushes hot for exactly
//     the duration of that push, which is what guarantees ONE bridge per doc even
//     while the background feed is delivering updates for it.
//   • Cold tier — everything else is NOT resident. A remote update opens a
//     transient headless bridge, applies + flushes to disk + persists, then
//     evicts. Cost is paid only when a cold doc actually changes.
//
// Background egest can't echo-loop: the ingest sides that CAN see a background
// write (the open note's bridge via BridgeManager.handleFileChanged, a resident
// bridge via the session's local-change routing, and this store's own cold
// applies) all run behind the bridge's echo-hash guard, which drops the exact
// bytes egest just wrote. Genuine external writes — an AI editing the vault
// folder directly — take the same ingest paths and DO merge (see
// `SyncManager.handleLocalFileChanged` and `onExternalMerge`).
//
// The manifest is DURABLE (see `ManifestStore`). It used to be in-memory only, so
// the engine's `hello` was empty on every launch and the server re-sent the full
// state of every readable doc — forever, every relaunch.

import * as Y from "yjs";
import { NoteBridge } from "../bridge/noteBridge";
import { createTauriBridgeIO } from "../bridge/adapter";
import type { BridgeIO } from "../bridge/types";
import * as ipc from "../ipc";
import type { DocUpdateSink } from "./vaultSyncEngine";
import { ackSvFromServerUpdate } from "./ackedSv";

/** Default resident-doc cap (spec 05 §10; override via opts). */
export const HOT_DOC_CAP = 100;
/**
 * A doc whose next server update arrives this soon after its last cold apply
 * is being typed in by a teammate: its cold bridge is kept resident instead of
 * being torn down. Every cold apply opens a bridge (reads the CRDT store and the
 * file), writes, persists and destroys it, and a teammate typing in a note this
 * device has closed sent one such cycle per frame, about three a second, on
 * every other member's computer.
 */
export const STREAM_WINDOW_MS = 2_000;
/** A doc kept resident that way is let go this long after its last update. */
export const STREAM_IDLE_MS = 5_000;
/**
 * While the updates keep coming, its file is written at least this often: a
 * resident's write waits for a pause (the egest debounce restarts on every
 * update), and the cold path it replaces wrote every update at once.
 */
export const STREAM_MAX_LAG_MS = 1_000;
/**
 * A teammate's change this computer could not write into the note's file (on
 * Windows, another program holding the file open): written again after these
 * waits, doubling up to the max, at most `LAG_RETRY_TRIES` times. The next
 * change to the note, or opening it, writes it too.
 */
export const LAG_RETRY_BASE_MS = 2_000;
export const LAG_RETRY_MAX_MS = 5 * 60_000;
export const LAG_RETRY_TRIES = 12;
const RECENT_CAP = 64;
/** How long state-vector writes are coalesced before hitting SQLite. */
const SV_FLUSH_MS = 1_000;
/**
 * Bounds on updates parked for a doc the registry cannot place yet (see
 * {@link VaultDocStore.settleParked}). A note created on the server reaches us
 * as a full backfill within milliseconds of its `registry` frame, while the
 * registry pull that maps its doc_id is a debounced HTTP round trip — so the
 * backfill routinely lands first. The caps keep a hostile or runaway stream of
 * unknown ids from growing without limit; an evicted doc is re-requested.
 */
export const PARKED_DOC_CAP = 256;
export const PARKED_BYTES_CAP = 16 * 1024 * 1024;
/** A parked doc no pull has placed by now is not coming: discard it. */
export const PARKED_TTL_MS = 5 * 60_000;

/**
 * Durable home for the per-doc state-vector manifest.
 *
 * Production is the vault's own `.context/index.sqlite` (the `yjs_snapshot`
 * row's `state_vector` column), reached through epoch-pinned IPC — see
 * {@link createIpcManifestStore}. Injected rather than defaulted so the unit
 * tests (and any non-Tauri consumer) get a pure store.
 */
export interface ManifestStore {
  load(): Promise<Array<{ docId: string; stateVector: Uint8Array }>>;
  save(entries: Array<[docId: string, stateVector: Uint8Array]>): Promise<void>;
}

/** A manifest store that forgets everything (the default; tests). */
export const nullManifestStore: ManifestStore = {
  load: async () => [],
  save: async () => {},
};

/** The production manifest store: SQLite via Rust, pinned to one vault epoch so
 *  a write that lands after a vault switch is refused rather than misfiled. */
export function createIpcManifestStore(epoch?: ipc.VaultEpoch): ManifestStore {
  return {
    load: () => ipc.listYjsStateVectors(epoch),
    save: (entries) => ipc.saveYjsStateVectors(entries, epoch),
  };
}

export interface VaultDocStoreOptions {
  /** Resolve a docId to its vault-relative path (from the registry). */
  resolvePath: (docId: string) => string | null;
  /**
   * The doc's file just left its path on disk and the session has not yet
   * decided whether that was a rename or a delete (the disk-delete grace
   * window and the drain after it). Writing a teammate's update now would
   * recreate the old path: the drain then finds the file "back", pairs
   * nothing, and the renamed copy is left unsynced beside a resurrected
   * original. Such updates are parked and applied by {@link settleParked}
   * once the hold ends, at whatever path the registry then gives.
   */
  holdUpdates?: (docId: string) => boolean;
  /**
   * Is the doc's file missing on disk? A background apply for a registered
   * note whose file is gone must not recreate it: the person just renamed or
   * deleted it (a note, or the folder around it), and the disk-delete drain
   * judges which. Writing the old path first is what made the drain find it
   * "back", pair nothing and fork the note. Parked instead, and applied by
   * {@link settleParked} once a pull has placed the doc again.
   */
  fileMissing?: (path: string) => Promise<boolean>;
  io?: BridgeIO;
  hotCap?: number;
  /** A cold apply found (and merged) an EXTERNAL edit on disk — bytes the doc
   *  had never seen, written by something outside the app while no bridge was
   *  alive. The merged ops are local-only until a provider connects, so the
   *  session must schedule a content push for this doc (its own local-change
   *  drain would otherwise see file == doc and skip the network). */
  onExternalMerge?: (docId: string) => void;
  /**
   * A cold apply landed the server's state for this doc and found NOTHING local
   * to merge into it — the file on disk now equals the doc, and the doc equals
   * what the server sent.
   *
   * This is the signal that removes the double-delivery: the session marks such
   * a doc as pushed, so the content run's queue shrinks to exactly "the docs the
   * server did not deliver" instead of re-pushing every note the vault channel
   * had already handed us over one socket apiece.
   */
  onConverged?: (docId: string) => void;
  /**
   * The server just sent these ops for `docId` (every update this store
   * applies came from the server: channel frames, bootstrap merges, parked
   * re-applies). `sv` is the UPDATE's own state vector, never the local doc's,
   * so it covers only ops the server holds and can never vouch for unsent local
   * work. Recording it as an acknowledgement (`registry.recordAck`) keeps a
   * teammate's later edit from reading as this device's own unsent work when
   * access goes.
   */
  onServerOps?: (docId: string, sv: Uint8Array) => void;
  /**
   * A cold apply for a doc whose placeholder the registry DEFERRED: create the
   * file with this content in one create-only write and return the new state
   * vector, or null to take the ordinary cold-apply path (`deferredArrival.ts`).
   */
  createDeferred?: (docId: string, path: string, update: Uint8Array) => Promise<Uint8Array | null>;
  /** Durable manifest. Defaults to {@link nullManifestStore}. */
  manifest?: ManifestStore;
  /** Injected in tests. */
  now?: () => number;
  setTimeoutImpl?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutImpl?: (h: ReturnType<typeof setTimeout>) => void;
}

interface ParkedEntry {
  updates: Uint8Array[];
  bytes: number;
  /** `parkSeq` when the doc was FIRST parked — compared against a pull's mark. */
  seq: number;
  at: number;
}

interface HotEntry {
  path: string;
  bridge: NoteBridge;
  touch: number;
  /** Pinned by `promote({ pin: true })` — never LRU-evicted while pinned. */
  pinned: boolean;
}

export class VaultDocStore implements DocUpdateSink {
  private readonly io: BridgeIO;
  private readonly resolvePath: (docId: string) => string | null;
  private readonly holdUpdates?: (docId: string) => boolean;
  private readonly fileMissing?: (path: string) => Promise<boolean>;
  /**
   * Docs {@link drop}ped (access lost, deleted by a teammate). `drop` forgets
   * the cached state vector, which is what told `coldApply` this device held
   * the doc's file; without this, an update the server sent before the change
   * and applied after the file was removed wrote the note back, unmapped and
   * unreadable to its holder, once the pass ended.
   */
  private readonly dropped = new Set<string>();
  private readonly onExternalMerge?: (docId: string) => void;
  private readonly onConverged?: (docId: string) => void;
  private readonly onServerOps?: (docId: string, sv: Uint8Array) => void;
  private readonly createDeferred?: VaultDocStoreOptions["createDeferred"];
  private readonly hotCap: number;
  private readonly manifest: ManifestStore;
  private readonly setT: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearT: (h: ReturnType<typeof setTimeout>) => void;

  private readonly hot = new Map<string, HotEntry>();
  /** Last-known state vector per doc we've synced — powers a cheap manifest so
   *  reconnects only pull deltas. Kept even after a hot doc is evicted, and
   *  persisted (coalesced) so a RELAUNCH is incremental too. */
  private readonly svCache = new Map<string, Uint8Array>();
  /** State vectors changed since the last durable write. */
  private readonly dirtySv = new Set<string>();
  private svTimer: ReturnType<typeof setTimeout> | null = null;
  /** Most-recently-touched docIds (tail = newest) for backfill prioritisation. */
  private readonly recent: string[] = [];
  /** Per-doc promise chain so concurrent cold applies for one doc serialise.
   *  Self-clearing: a chain removes its own entry when it settles, so this map
   *  only ever holds *in-flight* work (see `enqueueCold`). That's why `drop()`
   *  leaves it alone — deleting a live entry would let the next update for that
   *  doc run in parallel with the one still writing. */
  private readonly coldChains = new Map<string, Promise<void>>();
  /** In-flight {@link promote} calls, keyed by doc_id — one writer per doc.
   *  Self-clearing like `coldChains`, and read only by `promote` itself. */
  private readonly promoting = new Map<string, Promise<NoteBridge>>();
  /** When each doc's last cold apply ended (only recent ones are kept). */
  private readonly lastColdAt = new Map<string, number>();
  /** Docs kept resident because updates kept coming: their idle timers. */
  private readonly streamIdle = new Map<string, ReturnType<typeof setTimeout>>();
  /** When each kept doc's file was last written on purpose (see STREAM_MAX_LAG_MS). */
  private readonly streamFlushedAt = new Map<string, number>();
  /**
   * Docs whose last background write the OS refused: the paths a save warning
   * was shown for, tries so far and the next try (see `LAG_RETRY_BASE_MS`).
   */
  private readonly lagging = new Map<
    string,
    { paths: Set<string>; tries: number; timer: ReturnType<typeof setTimeout> | null }
  >();

  /** Updates for docs the registry could not resolve yet, oldest first. Never
   *  written anywhere until the doc_id maps to a path — see `settleParked`. */
  private readonly parked = new Map<string, ParkedEntry>();
  private parkedBytes = 0;
  private parkSeq = 0;
  /** Docs whose parked base was evicted by the caps: only a fresh backfill
   *  (a reconnect, whose manifest omits them) can bring it back. */
  private readonly overflowed = new Set<string>();
  private readonly now: () => number;

  private touchSeq = 0;
  /** The currently-open note, if any: its own Hocuspocus provider syncs it, so
   *  the background feed skips it to avoid two writers on one doc (spec 05 §3.4). */
  private suppressed: string | null = null;
  /** Resolves once the durable manifest has been folded into `svCache`. */
  private readonly hydration: Promise<void>;
  private destroyed = false;

  constructor(opts: VaultDocStoreOptions) {
    this.io = opts.io ?? createTauriBridgeIO();
    this.resolvePath = opts.resolvePath;
    this.holdUpdates = opts.holdUpdates;
    this.fileMissing = opts.fileMissing;
    this.onExternalMerge = opts.onExternalMerge;
    this.onConverged = opts.onConverged;
    this.onServerOps = opts.onServerOps;
    this.createDeferred = opts.createDeferred;
    this.hotCap = opts.hotCap ?? HOT_DOC_CAP;
    this.manifest = opts.manifest ?? nullManifestStore;
    this.now = opts.now ?? (() => Date.now());
    this.setT = opts.setTimeoutImpl ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearT = opts.clearTimeoutImpl ?? ((h) => clearTimeout(h));
    this.hydration = this.hydrateManifest();
  }

  /** Fold the persisted manifest into the cache. Never rejects: a missing or
   *  unreadable manifest just means the first connection is a full backfill. */
  private async hydrateManifest(): Promise<void> {
    try {
      const rows = await this.manifest.load();
      for (const r of rows) {
        // A live entry always wins: it was computed from a doc we hold open.
        if (!this.svCache.has(r.docId)) this.svCache.set(r.docId, r.stateVector);
      }
    } catch (e) {
      console.warn("[vaultDocStore] manifest load failed", e);
    }
  }

  // ---- DocUpdateSink ----------------------------------------------------

  /** The engine awaits this before building `hello`, so a relaunch's manifest is
   *  the persisted one rather than an empty object. */
  whenReady(): Promise<void> {
    return this.hydration;
  }

  knownDocs(): string[] {
    return [...this.svCache.keys()];
  }

  /**
   * The CRDT sweep just removed every local doc outside `live` from SQLite.
   * Forget their cached state vectors too: left here, every `hello` for the
   * rest of the session claimed those dead docs, the server named them as
   * tombstones on each reconnect, and each answer cost a registry pull. An open
   * (hot) doc is never forgotten. Returns how many entries went.
   */
  forgetExcept(live: ReadonlySet<string>): number {
    let gone = 0;
    for (const docId of [...this.svCache.keys()]) {
      if (live.has(docId) || this.hot.has(docId)) continue;
      this.svCache.delete(docId);
      this.dirtySv.delete(docId);
      gone++;
    }
    return gone;
  }

  async stateVector(docId: string): Promise<Uint8Array | null> {
    const entry = this.hot.get(docId);
    if (entry) return Y.encodeStateVector(entry.bridge.doc);
    return this.svCache.get(docId) ?? null;
  }

  recentDocs(): string[] {
    return [...this.recent].reverse(); // newest first
  }

  /** Mark the open note (or null). Updates for it are handled by its editor's
   *  Hocuspocus provider, so the background feed ignores them. */
  setSuppressedDoc(docId: string | null): void {
    this.suppressed = docId;
  }

  /**
   * Hold every background writer for `docId` until `done` settles.
   *
   * The editor's bridge for a note outlives its provider by one flush: closing
   * a note tears the provider down synchronously, but the bridge's final egest
   * and persist (`bridgeManager.closeCurrent`) are still in flight. Lifting the
   * open-note suppression at that moment let the background feed open a SECOND
   * bridge on the same doc_id — two egests on one file, and a cold apply
   * reading a local CRDT store the closing bridge had not finished writing
   * (#200). The hold rides the per-doc cold chain, so a feed update, a
   * `promote` and a `release` for this doc all wait behind it — delayed, never
   * dropped.
   */
  holdUntil(docId: string, done: Promise<unknown>): void {
    const prev = this.coldChains.get(docId) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(() => done)
      .then(
        () => {},
        () => {},
      );
    const chain: Promise<void> = run.finally(() => {
      if (this.coldChains.get(docId) === chain) this.coldChains.delete(docId);
    });
    this.coldChains.set(docId, chain);
  }

  /** The doc whose provider is owned elsewhere (the open note), or null. The bulk
   *  upload consults this so it never becomes a second writer on that doc. */
  suppressedDoc(): string | null {
    return this.suppressed;
  }

  async applyUpdate(docId: string, update: Uint8Array): Promise<void> {
    if (this.onServerOps) {
      try {
        this.onServerOps(docId, ackSvFromServerUpdate(update));
      } catch {
        // Unreadable update: no acknowledgement, which only keeps the gate strict.
      }
    }
    if (docId === this.suppressed) return; // open note: its own provider owns it
    if (this.holdUpdates?.(docId)) {
      this.park(docId, update);
      return;
    }
    let entry = this.hot.get(docId);
    if (!entry) {
      // A resident bridge is being opened for this doc (a local change being
      // pushed): wait for it. A cold apply started now opened a SECOND bridge
      // on the same file, whose write the resident one never saw; that one's
      // next read of an outside edit then had no base but the live doc, and
      // diffed this update's text out as deletions for everyone.
      const opening = this.promoting.get(docId);
      if (opening) {
        await opening.catch(() => {});
        if (docId === this.suppressed) return;
        if (this.holdUpdates?.(docId)) {
          this.park(docId, update);
          return;
        }
        entry = this.hot.get(docId);
      }
    }
    if (entry) {
      entry.bridge.applyRemote(update);
      entry.touch = ++this.touchSeq;
      this.rememberSv(docId, Y.encodeStateVector(entry.bridge.doc));
      if (this.streamIdle.has(docId)) {
        this.armStreamIdle(docId, entry.bridge);
        const now = this.now();
        if (now - (this.streamFlushedAt.get(docId) ?? 0) >= STREAM_MAX_LAG_MS) {
          this.streamFlushedAt.set(docId, now);
          void entry.bridge.flushEgest().catch(() => {});
        }
      }
      return;
    }
    await this.enqueueCold(docId, update);
  }

  /** (Re)start the idle timer of a doc kept resident for a stream of updates. */
  private armStreamIdle(docId: string, bridge: NoteBridge): void {
    const prev = this.streamIdle.get(docId);
    if (prev !== undefined) this.clearT(prev);
    const timer = this.setT(() => {
      if (this.streamIdle.get(docId) !== timer) return;
      this.streamIdle.delete(docId);
      const entry = this.hot.get(docId);
      // Gone already (released, dropped, evicted, swapped), or taken over by a
      // promote that pinned it: nothing to let go here.
      if (!entry || entry.bridge !== bridge || entry.pinned || this.destroyed) return;
      void this.demote(docId);
    }, STREAM_IDLE_MS);
    this.streamIdle.set(docId, timer);
  }

  /**
   * The doc is no longer (or not only) a kept stream: something took it over
   * (a promote: an upload, a local change) or it left the hot tier. Its idle
   * timer must never let go of a bridge someone else now holds.
   */
  private forgetStream(docId: string): void {
    const t = this.streamIdle.get(docId);
    if (t !== undefined) this.clearT(t);
    this.streamIdle.delete(docId);
    this.streamFlushedAt.delete(docId);
  }

  /** True while a cold apply for this doc ended within {@link STREAM_WINDOW_MS}. */
  private streaming(docId: string): boolean {
    const at = this.lastColdAt.get(docId);
    const now = this.now();
    if (this.lastColdAt.size > 256) {
      for (const [id, t] of this.lastColdAt) if (now - t > STREAM_WINDOW_MS) this.lastColdAt.delete(id);
    }
    return at !== undefined && now - at <= STREAM_WINDOW_MS;
  }

  /**
   * Awaited teardown of every writer this store has for one doc: settle any
   * in-flight cold apply, then flush and retire the hot bridge.
   *
   * `drop` below is the fire-and-forget version, which is fine for an ACL change
   * (nothing is about to move the file) and NOT fine before an inbound rename or
   * trash. Two writers would otherwise race the move: `drop` never awaits
   * `retire`, and a cold apply resolved its target path when it STARTED, so it can
   * be mid-`flushEgest` to the old path. Either one lands after the move and
   * recreates the file we just took away — and the watcher then indexes that file
   * under a fresh doc_id, forking the note.
   *
   * The persisted state vector is deliberately left alone: a rename doesn't change
   * content, so the manifest entry stays truthful.
   */
  async release(docId: string): Promise<void> {
    await this.coldChains.get(docId)?.catch(() => {});
    const entry = this.hot.get(docId);
    if (entry) {
      this.forgetStream(docId);
      this.hot.delete(docId);
      const i = this.recent.indexOf(docId);
      if (i !== -1) this.recent.splice(i, 1);
      await this.retireHeld(docId, entry.bridge);
    }
  }

  /** Docs with a resident bridge (the hot tier). */
  residentIds(): string[] {
    return [...this.hot.keys()];
  }

  /**
   * Retire a resident bridge WITHOUT writing its file. For a doc whose file a
   * folder swap just moved away from under it: the path it holds now names the
   * OTHER folder's same-named note, and a write there (or the merge its
   * compare-and-swap falls back to) put one note's text into the other. Its ops
   * are persisted first; {@link writeOut} puts the text where the doc lives now.
   * True when one was resident.
   */
  async releaseWithoutWrite(docId: string): Promise<boolean> {
    const entry = this.hot.get(docId);
    // A pinned bridge carries an upload's provider: never pulled from under it.
    if (!entry || entry.pinned) return false;
    this.forgetStream(docId);
    this.hot.delete(docId);
    const i = this.recent.indexOf(docId);
    if (i !== -1) this.recent.splice(i, 1);
    entry.bridge.cancelEgest();
    const seen = entry.bridge.diskSeenHash;
    if (seen) this.retiredSeen.set(docId, seen);
    const done = (async () => {
      try {
        await entry.bridge.whenPersisted();
      } finally {
        entry.bridge.destroy();
      }
    })();
    this.holdUntil(docId, done);
    await done.catch(() => {});
    return true;
  }

  /** docId → the file hash its retired bridge last saw (see {@link releaseWithoutWrite}). */
  private readonly retiredSeen = new Map<string, string>();

  /**
   * After {@link releaseWithoutWrite}: on the doc's cold chain, write its text
   * at the path the registry gives NOW, but only into a file that still holds
   * exactly the bytes the retired bridge last saw (it moved with its folder and
   * nobody touched it: merely behind). Anything else is left for the watcher.
   * Queue it BEFORE that doc's parked updates: their cold apply then finds a
   * file that is up to date instead of one behind the doc.
   */
  writeOut(docId: string): Promise<void> {
    const prev = this.coldChains.get(docId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => this.coldWriteOut(docId));
    const chain: Promise<void> = run.finally(() => {
      if (this.coldChains.get(docId) === chain) this.coldChains.delete(docId);
    });
    this.coldChains.set(docId, chain);
    return chain;
  }

  private async coldWriteOut(docId: string): Promise<void> {
    const seen = this.retiredSeen.get(docId);
    this.retiredSeen.delete(docId);
    // Resident again (opened meanwhile): that bridge owns the file now.
    if (!seen || this.destroyed || docId === this.suppressed || this.hot.has(docId)) return;
    const path = this.resolvePath(docId);
    if (!path) return;
    const bridge = await NoteBridge.open(this.io, { docId, path, seedFromFile: false });
    try {
      await bridge.writeIfFileIs(seen);
    } finally {
      await bridge.whenPersisted();
      bridge.destroy();
    }
  }

  /**
   * A doc whose file was held up (a teammate's move this computer could not
   * carry out at once, the file being held open elsewhere): updates that came
   * meanwhile may have failed to reach the file. On the doc's cold chain, write
   * its text at the path the registry gives now, but only into a file that still
   * holds exactly what this computer last wrote there (its disk base: merely
   * behind, nobody edited it). Anything else is left for the watcher.
   */
  catchUp(docId: string): Promise<void> {
    const prev = this.coldChains.get(docId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => this.coldCatchUp(docId));
    const chain: Promise<void> = run.finally(() => {
      if (this.coldChains.get(docId) === chain) this.coldChains.delete(docId);
    });
    this.coldChains.set(docId, chain);
    return chain;
  }

  private async coldCatchUp(docId: string): Promise<void> {
    // A resident being opened for it owns the file once it lands.
    const opening = this.promoting.get(docId);
    if (opening) await opening.catch(() => {});
    // Resident: that bridge owns the file and retries its own failed writes.
    if (this.destroyed || docId === this.suppressed || this.hot.has(docId) || this.dropped.has(docId)) {
      this.forgetLag(docId);
      return;
    }
    const path = this.resolvePath(docId);
    if (!path) {
      this.forgetLag(docId);
      return;
    }
    // Its updates are held (a folder swap being checked, its removal, its
    // delete being judged): the path may stop being this note's. Nothing is
    // written now; asked again later, like a refused write.
    if (this.holdUpdates?.(docId)) {
      this.afterColdWrite(docId, path, true);
      return;
    }
    const bridge = await NoteBridge.open(this.io, { docId, path, seedFromFile: false });
    let failed = false;
    try {
      const seen = bridge.diskSeenHash;
      if (!seen) {
        this.forgetLag(docId);
        return;
      }
      // The same checks again after the open's wait: a hold or a move that
      // came meanwhile means later; a resident that appeared owns the file.
      if (this.hot.has(docId) || docId === this.suppressed || this.dropped.has(docId)) {
        this.forgetLag(docId);
        return;
      }
      if (this.holdUpdates?.(docId) || this.resolvePath(docId) !== path) failed = true;
      // Unreadable is still held (another program has it open): asked again.
      else if ((await this.io.readFile(path).then(() => true, () => false)) === false) failed = true;
      else {
        await bridge.writeIfFileIs(seen);
        failed = bridge.pendingWriteFailures > 0;
      }
    } finally {
      await bridge.whenPersisted();
      bridge.destroy();
    }
    this.afterColdWrite(docId, path, failed);
  }

  /**
   * After a background write of `docId` at `path`: one the OS refused is
   * tried again later (`catchUp`, bounded); one that landed, or that is no
   * longer needed, clears the save warning it raised.
   */
  private afterColdWrite(docId: string, path: string, failed: boolean): void {
    const lag = this.lagging.get(docId);
    if (lag?.timer) this.clearT(lag.timer);
    if (!failed) {
      if (!lag) return;
      this.lagging.delete(docId);
      for (const p of lag.paths) {
        try {
          this.io.onWriteRecovered?.(p);
        } catch (e) {
          console.warn("[vaultDocStore] onWriteRecovered failed", e);
        }
      }
      return;
    }
    const tries = (lag?.tries ?? 0) + 1;
    if (this.destroyed || tries > LAG_RETRY_TRIES) {
      this.lagging.delete(docId);
      return;
    }
    const paths = lag?.paths ?? new Set<string>();
    paths.add(path);
    const entry = { paths, tries, timer: null as ReturnType<typeof setTimeout> | null };
    entry.timer = this.setT(
      () => {
        entry.timer = null;
        void this.catchUp(docId).catch((e) => console.warn("[vaultDocStore] write retry failed", e));
      },
      Math.min(LAG_RETRY_MAX_MS, LAG_RETRY_BASE_MS * 2 ** (tries - 1)),
    );
    this.lagging.set(docId, entry);
  }

  /**
   * A bridge outside this store (the editor's, on close) let go of `docId` with
   * its last write at `path` refused: ask again from here.
   */
  /** Notes whose file write was refused and is being asked again. */
  laggingCount(): number {
    return this.lagging.size;
  }

  writeRefused(docId: string, path: string): void {
    this.afterColdWrite(docId, path, true);
  }

  /** Stop retrying a refused background write: something else owns the file now. */
  private forgetLag(docId: string): void {
    const lag = this.lagging.get(docId);
    if (!lag) return;
    if (lag.timer) this.clearT(lag.timer);
    this.lagging.delete(docId);
  }

  drop(docId: string): void {
    const entry = this.hot.get(docId);
    if (entry) {
      this.forgetStream(docId);
      this.hot.delete(docId);
      // Flush any pending write, then tear down — access is gone, so stop syncing.
      void this.retireHeld(docId, entry.bridge);
    }
    this.svCache.delete(docId);
    this.dropped.add(docId);
    this.forgetLag(docId);
    this.dirtySv.delete(docId);
    this.unpark(docId);
    this.overflowed.delete(docId);
    const i = this.recent.indexOf(docId);
    if (i !== -1) this.recent.splice(i, 1);
    // coldChains is deliberately untouched: it only holds in-flight work, which
    // must be allowed to finish (and clears itself). A later update for a dropped
    // doc is parked by `coldApply` once the registry stops resolving its path, and
    // the next settled pull discards it.
    //
    // The PERSISTED state vector is also left alone on purpose: the local CRDT log
    // for this doc is still on disk, so the manifest entry remains truthful. If
    // access is later re-granted, the server sends a full backfill for a newly
    // readable doc anyway (`refreshAcl`), which is idempotent regardless.
  }

  // ---- Public tier controls ---------------------------------------------

  /**
   * Promote a doc to the hot tier (resident bridge), returning it. Idempotent.
   *
   * `pin` keeps it resident regardless of the LRU cap — used by the bulk content
   * upload, which must not have the bridge it is pushing evicted (and destroyed)
   * from under its provider by a concurrent promote.
   */
  async promote(
    docId: string,
    path: string,
    opts: { seedFromFile?: boolean; markRecent?: boolean; pin?: boolean } = {},
  ): Promise<NoteBridge> {
    const markRecent = opts.markRecent ?? true;
    const existing = this.hot.get(docId);
    if (existing) {
      this.forgetStream(docId);
      existing.touch = ++this.touchSeq;
      if (opts.pin) existing.pinned = true;
      if (markRecent) this.markRecent(docId);
      return existing.bridge;
    }
    // ONE writer per doc_id. Two promotes racing each other would each open a
    // bridge and the second would overwrite the first in `hot`, leaking a live
    // bridge nobody ever retires — two egests racing one file, two persist
    // streams, and an `ingestNow` on one re-inserting what the other just
    // wrote. Second caller in waits for the first and then takes the
    // `existing` branch above (so its `pin`/`markRecent` still apply).
    const inflight = this.promoting.get(docId);
    if (inflight) {
      await inflight.catch(() => {});
      return this.promote(docId, path, opts);
    }
    const run = this.openHot(docId, path, opts);
    this.promoting.set(docId, run);
    try {
      return await run;
    } finally {
      if (this.promoting.get(docId) === run) this.promoting.delete(docId);
    }
  }

  /** The bridge-opening half of {@link promote}, serialized by `promoting`. */
  private async openHot(
    docId: string,
    path: string,
    opts: { seedFromFile?: boolean; markRecent?: boolean; pin?: boolean },
  ): Promise<NoteBridge> {
    // Settle any in-flight cold apply FIRST, exactly as `release` does. A cold
    // apply opens its own transient bridge on this doc_id and holds it across
    // several awaits (loadYjsState, readFile, the egest write, whenPersisted);
    // promoting inside that window is the second writer the whole tier exists
    // to prevent — and on a `force`/`ingestFromFile` run the hot bridge would
    // then ingest the file the cold one had just written from a remote update,
    // re-inserting that text under a fresh clientID (the doubling loop that
    // `isExternalEdit` closed on the cold side).
    await this.coldChains.get(docId)?.catch(() => {});
    // The cold chain may have been what created it (it does not promote today,
    // but the await above is a real window and this is cheap).
    const already = this.hot.get(docId);
    if (already) {
      this.forgetStream(docId);
      already.touch = ++this.touchSeq;
      if (opts.pin) already.pinned = true;
      if (opts.markRecent ?? true) this.markRecent(docId);
      return already.bridge;
    }
    const bridge = await NoteBridge.open(this.io, {
      docId,
      path,
      seedFromFile: opts.seedFromFile ?? false,
    });
    this.hot.set(docId, {
      path,
      bridge,
      touch: ++this.touchSeq,
      pinned: opts.pin ?? false,
    });
    this.rememberSv(docId, Y.encodeStateVector(bridge.doc));
    if (opts.markRecent ?? true) this.markRecent(docId);
    this.evictIfNeeded();
    return bridge;
  }

  /**
   * Counterpart to {@link promote}: flush the doc's pending write, tear its
   * bridge down and leave the hot tier — keeping the manifest entry, which is now
   * up to date.
   *
   * The bulk upload calls this for every doc it finishes, so residency stays at
   * the pool width (4 docs) rather than creeping to `hotCap` over a 500-note run.
   */
  async demote(docId: string): Promise<void> {
    const entry = this.hot.get(docId);
    if (!entry) return;
    this.forgetStream(docId);
    this.hot.delete(docId);
    this.rememberSv(docId, Y.encodeStateVector(entry.bridge.doc));
    await this.retireHeld(docId, entry.bridge);
  }

  hotBridge(docId: string): NoteBridge | null {
    return this.hot.get(docId)?.bridge ?? null;
  }

  /** Resident doc count (tests / bounded-residency assertions). */
  hotSize(): number {
    return this.hot.size;
  }

  markRecent(docId: string): void {
    const i = this.recent.indexOf(docId);
    if (i !== -1) this.recent.splice(i, 1);
    this.recent.push(docId);
    if (this.recent.length > RECENT_CAP) this.recent.shift();
  }

  /**
   * Tear everything down (app shutdown / sign-out / vault switch). Drops ALL
   * state the store holds — hot bridges, the manifest cache, the recency list and
   * the suppressed doc — waits for any in-flight cold apply so no transient bridge
   * is left mid-write, and flushes the durable manifest LAST so the next launch
   * starts from the state we actually reached.
   */
  async destroyAll(): Promise<void> {
    this.destroyed = true;
    const entries = [...this.hot.values()];
    const cold = [...this.coldChains.values()];
    this.hot.clear();
    this.coldChains.clear();
    this.recent.length = 0;
    this.suppressed = null;
    this.parked.clear();
    this.parkedBytes = 0;
    this.overflowed.clear();
    for (const t of this.streamIdle.values()) this.clearT(t);
    this.streamIdle.clear();
    for (const l of this.lagging.values()) if (l.timer) this.clearT(l.timer);
    this.lagging.clear();
    this.streamFlushedAt.clear();
    this.lastColdAt.clear();
    await Promise.all([
      ...entries.map((e) => this.retire(e.bridge)),
      ...cold.map((c) => c.catch(() => {})),
    ]);
    // Persist before clearing the cache — this is the write that makes a relaunch
    // incremental instead of a full re-download of every doc.
    await this.flushStateVectors();
    this.svCache.clear();
    this.dropped.clear();
  }

  // ---- durable manifest --------------------------------------------------

  /** A doc's local log grew outside a bridge (the fork heal folded history in):
   *  the manifest the next `hello` sends must say so, or the server never
   *  learns this device holds ops it lacks. An open doc's bridge is the truth. */
  noteLocalState(docId: string, sv: Uint8Array): void {
    if (this.hot.has(docId)) return;
    this.rememberSv(docId, sv);
  }

  /**
   * The bulk download just stored the server's copy of this doc straight in
   * SQLite, its state vector included (`apply_bootstrap_batch`). Without this the
   * connection that follows the download claimed to hold none of it, and the
   * server sent every note a second time. Only fills a gap: an entry already
   * here is newer (a live update merged on top), and a doc whose access just
   * went must not be claimed again.
   */
  noteStored(docId: string, sv: Uint8Array): void {
    if (this.destroyed || this.hot.has(docId) || this.dropped.has(docId)) return;
    if (!this.svCache.has(docId)) this.svCache.set(docId, sv);
  }

  private rememberSv(docId: string, sv: Uint8Array): void {
    this.svCache.set(docId, sv);
    if (this.destroyed) return;
    this.dirtySv.add(docId);
    if (this.svTimer == null) {
      this.svTimer = this.setT(() => {
        this.svTimer = null;
        void this.flushStateVectors();
      }, SV_FLUSH_MS);
    }
  }

  /** Write every dirty state vector in one batch. Never throws. */
  async flushStateVectors(): Promise<void> {
    if (this.svTimer != null) {
      this.clearT(this.svTimer);
      this.svTimer = null;
    }
    if (this.dirtySv.size === 0) return;
    const entries: Array<[string, Uint8Array]> = [];
    for (const docId of this.dirtySv) {
      const sv = this.svCache.get(docId);
      if (sv) entries.push([docId, sv]);
    }
    this.dirtySv.clear();
    try {
      await this.manifest.save(entries);
    } catch (e) {
      console.warn("[vaultDocStore] manifest save failed", e);
    }
  }

  // ---- parked updates for unmapped docs ---------------------------------

  /** Take BEFORE a registry pull starts and hand to {@link settleParked} once it
   *  completes: only docs parked before the pull began can be judged by it. */
  parkMark(): number {
    return this.parkSeq;
  }

  /** Docs with parked updates (tests/observability). */
  parkedDocs(): string[] {
    return [...this.parked.keys()];
  }

  /**
   * After a registry pull: apply every parked doc the registry now places, through
   * the same `applyUpdate` → cold-apply path a known doc's update takes (so the
   * file write, echo hash, local CRDT persistence and `onConverged` all behave
   * identically), and discard the ones it still cannot place.
   *
   * A doc parked before `mark` (taken when the pull started) that the completed
   * pull did not map is not readable, not registered or deleted — it is dropped,
   * never written at any path. One parked AFTER the mark may simply be newer than
   * the listing the pull fetched, so it waits for the next pull (or the TTL).
   */
  async settleParked(mark: number = Infinity): Promise<void> {
    const now = this.now();
    const ready: Array<[string, Uint8Array]> = [];
    for (const [docId, entry] of [...this.parked]) {
      // Still being judged as a rename or a delete: neither applied nor dropped.
      if (this.holdUpdates?.(docId)) continue;
      if (this.resolvePath(docId)) {
        this.unpark(docId);
        ready.push([
          docId,
          entry.updates.length === 1 ? entry.updates[0] : Y.mergeUpdates(entry.updates),
        ]);
      } else if (entry.seq <= mark || now - entry.at > PARKED_TTL_MS) {
        this.unpark(docId);
      }
    }
    await Promise.all(ready.map(([docId, update]) => this.applyUpdate(docId, update)));
  }

  /** Docs whose parked updates the caps evicted and that the registry now
   *  places, cleared on read. The session reconnects the channel for these: the
   *  manifest has no entry for them, so the server re-sends their full state.
   *  One that still does not map is not re-requested — a reconnect would only
   *  park (and overflow) the same backfill again, on every pull — and the next
   *  ordinary reconnect brings it once it maps. */
  takeOverflowed(): string[] {
    // A doc that reached the manifest some other way already has its base.
    const ids = [...this.overflowed].filter((id) => !this.svCache.has(id) && this.resolvePath(id));
    this.overflowed.clear();
    return ids;
  }

  private park(docId: string, update: Uint8Array): void {
    if (this.destroyed) return;
    const now = this.now();
    for (const [id, e] of [...this.parked]) {
      if (now - e.at > PARKED_TTL_MS) this.unpark(id);
    }
    if (update.byteLength > PARKED_BYTES_CAP) {
      // Cannot hold it at all — and the deltas after it depend on it.
      this.unpark(docId);
      this.overflowed.add(docId);
      return;
    }
    let entry = this.parked.get(docId);
    if (!entry) {
      entry = { updates: [], bytes: 0, seq: ++this.parkSeq, at: now };
      this.parked.set(docId, entry);
    }
    entry.updates.push(update);
    entry.bytes += update.byteLength;
    this.parkedBytes += update.byteLength;
    // Evict the OLDEST parked doc (Map insertion order) until both caps hold.
    while (this.parked.size > PARKED_DOC_CAP || this.parkedBytes > PARKED_BYTES_CAP) {
      const oldest = this.parked.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.unpark(oldest);
      this.overflowed.add(oldest);
    }
  }

  private unpark(docId: string): void {
    const entry = this.parked.get(docId);
    if (!entry) return;
    this.parked.delete(docId);
    this.parkedBytes -= entry.bytes;
  }

  // ---- internals --------------------------------------------------------

  private enqueueCold(docId: string, update: Uint8Array): Promise<void> {
    const prev = this.coldChains.get(docId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => this.coldApply(docId, update));
    // The map must hold the SAME promise the guard compares against, otherwise
    // the self-delete never fires and the entry is never reclaimed. The identity
    // check is what keeps an older chain from deleting a newer one enqueued for
    // the same doc while it was still running.
    const chain: Promise<void> = run.finally(() => {
      if (this.coldChains.get(docId) === chain) this.coldChains.delete(docId);
    });
    this.coldChains.set(docId, chain);
    return chain;
  }

  /** In-flight cold applies, for tests/observability. */
  pendingColdDocs(): string[] {
    return [...this.coldChains.keys()];
  }

  /** The live resident bridge for a doc, or null. A PEEK — no open, no LRU
   *  touch, no pin. For routing watcher events into already-hot docs: a
   *  resident bridge's next egest would overwrite an un-ingested external edit,
   *  so the session merges the file in the moment the watcher reports it. */
  peekResident(docId: string): NoteBridge | null {
    return this.hot.get(docId)?.bridge ?? null;
  }

  private async coldApply(docId: string, update: Uint8Array): Promise<void> {
    // The doc may have gone HOT since this update was queued (a promote that
    // ran while an earlier apply in this chain was in flight). Route it to the
    // resident bridge instead of opening a second writer for the same doc_id —
    // the same branch `applyUpdate` takes, re-asserted here because the queue
    // decided "cold" at enqueue time.
    const hot = this.hot.get(docId);
    if (hot) {
      hot.bridge.applyRemote(update);
      hot.touch = ++this.touchSeq;
      this.rememberSv(docId, Y.encodeStateVector(hot.bridge.doc));
      return;
    }
    const path = this.resolvePath(docId);
    if (!path) {
      // Unknown doc: the backfill for a note created on the server usually beats
      // the registry pull that maps it. Dropping it here left the placeholder the
      // pull then materialized at 0 bytes forever, with every later delta pending
      // on the lost base. Park it until the pull settles — see `settleParked`.
      this.park(docId, update);
      return;
    }
    // A deferred small arrival: its first content creates the file WITH the
    // text, so no 0-byte placeholder ever shows. Anything the helper declines
    // (an increment, a file that appeared meanwhile, local CRDT) merges below.
    if (this.createDeferred) {
      const sv = await this.createDeferred(docId, path, update);
      if (sv) {
        this.rememberSv(docId, sv);
        return;
      }
    }
    // A registered note whose file left the disk (renamed, moved with its
    // folder, deleted): never bring the old path back from here.
    // Only for a doc this device already held (it had a file here): a new
    // arrival or a pending bootstrap note has no file yet by design.
    // A dropped doc counts as held too: its file was taken away on purpose.
    const held = this.svCache.has(docId) || this.dropped.has(docId);
    if (this.fileMissing && held && (await this.fileMissing(path).catch(() => false))) {
      this.park(docId, update);
      return;
    }
    // Its file is back (access given back, a placeholder written): ordinary again.
    this.dropped.delete(docId);
    // Transient bridge: hydrate from local CRDT, apply the delta, write, persist,
    // evict. seedFromFile:false — the server feed is the source for background docs.
    // A doc whose updates keep coming keeps it resident instead (`STREAM_WINDOW_MS`).
    const keepResident = this.streaming(docId);
    const bridge = await NoteBridge.open(this.io, { docId, path, seedFromFile: false });
    let kept = false;
    let writeFailed = false;
    try {
      // Whether this doc held ANY local CRDT ops before the remote state landed.
      // Only a doc that had none — the empty placeholder a fresh join
      // materializes — can be declared converged below: a doc with prior local
      // ops may hold edits the server has never seen (typed offline, app closed
      // before the flush; NOT in `divergedDocs`, which only tracks out-of-band
      // file merges), and marking it pushed would strand exactly those bytes.
      const hadLocalState = bridge.doc.store.clients.size > 0;
      // Apply the server's delta FIRST, then fold in any external edit sitting
      // on disk — three-way, against the doc as it was BEFORE the delta. A
      // signed-in bridge opens waiting for exactly this (`awaitingPull`): it
      // neither ingests nor writes the file until `reconcileAfterPull`, which
      //  - finds file == doc+delta ⇒ the file is the echo of an apply that
      //    already happened (this doc's local CRDT is behind its own file), and
      //    ingesting it would re-insert the delta's text under this bridge's
      //    fresh clientID — the doubling loop that turned a 686-byte
      //    `Map of Content.md` into 16 MB on 2026-09-04;
      //  - finds file == doc (or == its disk base) ⇒ the file is merely behind:
      //    the flush below writes the delta out;
      //  - otherwise diffs doc → file on a branch of the pre-delta doc and
      //    merges it, so an AI's edit made while no bridge was alive and the
      //    server's both survive. That merge is local-only until a provider
      //    pushes it, hence `onExternalMerge`.
      // Before #200 the bridge also armed a DEBOUNCED ingest at open, which a
      // slow hydrate (a load-time compaction) let fire before this ran — the
      // same double insert through a timer. An empty doc (an unhydrated
      // placeholder) does not wait: it stays on the pull-before-seed path.
      bridge.applyRemote(update);
      let merged = false;
      if (await bridge.reconcileAfterPull()) {
        merged = true;
        this.onExternalMerge?.(docId);
      }
      // `settle`, not `flushEgest`: a write refused because someone wrote the
      // file meanwhile is merged and written before this bridge goes away.
      if (await bridge.settle()) {
        if (!merged) this.onExternalMerge?.(docId);
        merged = true;
      }
      this.rememberSv(docId, Y.encodeStateVector(bridge.doc));
      // Converged: the server's state is on disk and the file had nothing of its
      // own to contribute. A merge is the opposite case — those ops are
      // local-only until a provider pushes them, which is `onExternalMerge`'s
      // job — so the two are mutually exclusive by construction. And only for a
      // doc that started empty (see `hadLocalState`): that is the join case the
      // signal exists for, and the only one where "the server's state is all
      // there is" holds by construction.
      if (!merged && !hadLocalState) this.onConverged?.(docId);
      await bridge.whenPersisted();
      // Kept only as an ordinary resident would be: settled and persisted, and
      // only while nothing else owns the doc (the open note, a resident or a
      // promote that appeared meanwhile, a swap hold, teardown). From here the
      // hot branch of `applyUpdate` takes its updates, `release`/`drop`/
      // `releaseWithoutWrite` and the LRU cap treat it like any resident, and
      // `armStreamIdle` lets it go once the updates stop.
      if (
        keepResident &&
        !this.destroyed &&
        docId !== this.suppressed &&
        !this.hot.has(docId) &&
        !this.promoting.has(docId) &&
        !this.holdUpdates?.(docId) &&
        this.resolvePath(docId) === path
      ) {
        this.hot.set(docId, { path, bridge, touch: ++this.touchSeq, pinned: false });
        kept = true;
        this.streamFlushedAt.set(docId, this.now());
        this.armStreamIdle(docId, bridge);
        this.evictIfNeeded();
      }
    } finally {
      this.lastColdAt.set(docId, this.now());
      if (!kept) {
        // The ops this bridge just applied must reach the local CRDT store before
        // it goes away: the file already holds their text (`flushEgest` above), so
        // dropping them here would leave the store behind its own file — the exact
        // gap the next cold apply re-inserts from, and doubles.
        await bridge.whenPersisted();
        writeFailed = bridge.pendingWriteFailures > 0;
        bridge.destroy();
      }
    }
    // A write the OS refused (on Windows, the file held open elsewhere) went
    // with this bridge's own retry: asked again from here. A resident retries
    // its own. A doc still behind from an earlier refusal is checked once more.
    if (kept) this.forgetLag(docId);
    else if (writeFailed) this.afterColdWrite(docId, path, true);
    else if (this.lagging.has(docId)) void this.catchUp(docId).catch(() => {});
  }

  private evictIfNeeded(): void {
    while (this.hot.size > this.hotCap) {
      let lruId: string | null = null;
      let lruTouch = Infinity;
      for (const [id, e] of this.hot) {
        if (e.pinned) continue; // in-flight upload — evicting it would kill its provider's doc
        if (e.touch < lruTouch) {
          lruTouch = e.touch;
          lruId = id;
        }
      }
      if (lruId == null) break;
      const e = this.hot.get(lruId)!;
      this.forgetStream(lruId);
      this.hot.delete(lruId);
      // Keep the svCache entry so the manifest stays cheap after eviction.
      void this.retireHeld(lruId, e.bridge);
    }
  }

  /** Flush a bridge's pending write, then tear it down. Never throws, and always
   *  destroys — a failed flush must not leak the bridge's observers. */
  /**
   * Retire a bridge that just left the hot tier, holding the doc's cold chain
   * until it is done. Between leaving `hot` and `whenPersisted` the bridge's
   * last ops are in the file but not yet in the local CRDT store; a feed update
   * (or a promote) for the doc in that window would open a second bridge from
   * the store that lacks them, then either merge the file's copy of that text
   * in again (a doubled edit) or egest over it (a lost one). Seen live
   * 2026-11-22: an offline edit arrived twice when the reconnect's push
   * demoted the note just as the backfill delivered a teammate's edit to it.
   */
  private retireHeld(docId: string, bridge: NoteBridge): Promise<void> {
    const done = this.retire(bridge);
    this.holdUntil(docId, done);
    return done;
  }

  private async retire(bridge: NoteBridge): Promise<void> {
    try {
      // A merge the final write set off is local-only until pushed.
      if (await bridge.settle()) this.onExternalMerge?.(bridge.docId);
    } catch (e) {
      console.error("[vaultDocStore] flush on retire failed", e);
    }
    await bridge.whenPersisted();
    // Its own retry goes with it: a refused final write is asked again from here.
    const failed = bridge.pendingWriteFailures > 0;
    bridge.destroy();
    if (failed) this.afterColdWrite(bridge.docId, bridge.path, true);
  }
}
