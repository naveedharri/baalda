// Sidebar sync indicators: fold the vault's per-document sync state — which is
// keyed by `docId` — onto the tree's rows, which are keyed by path.
//
// Pure and dependency-free (like `locks.ts`) so it is unit-tested without React
// or Tauri, and so the whole roll-up is one function the UI calls once per render
// instead of work smeared across every row.
//
// Three properties this exists to guarantee:
//
//  1. HONESTY. The user asked for this so that "synced" can be trusted. So a note
//     with no server mapping counts as NOT synced (because it is), and a folder is
//     only "synced" when every note AND every file under it is — the tree
//     binaries ride the attachment mirror rather than the CRDT, but the question
//     the dot answers ("is my work on the server?") does not care which.
//  2. AN HONEST DENOMINATOR. The percentage is computed against the FULL note set
//     (the local title index ∪ the registry's map), never against the sidebar
//     tree — that tree is lazily loaded, so a folder nobody has expanded holds an
//     empty `children` placeholder and would roll up 0 of 0 notes, i.e. "100%".
//  3. ONE O(N) PASS. Rolling up inside each rendered row is O(subtree) per row —
//     quadratic on a large vault, re-run on every progress emission. Here every
//     note is visited once and credited to each of its ancestor folders, so the
//     cost is linear in the number of path segments in the vault.

import { isSafeAttachmentRelPath, isUnderAttachments } from "./sync/attachments";
import type { SyncStatus } from "./sync/syncManager";
import type { DocSyncState } from "./sync/vaultScope";

/**
 * Should the sidebar draw per-note dots and folder counters at all?
 *
 * Only once the server has answered this session. Before that every note reads
 * "not confirmed" for the same single reason — nothing could be confirmed — so
 * the marks add no information to the corner pill's "Offline" and subtract a
 * lot of calm: an offline launch showed a hollow dot on every note and "0/6"
 * on every folder, which reads as six things wrong when nothing is. (The
 * registry stamps notes `queued` as it tries to register them, and offline
 * that stamp never resolves.) `read-only` counts as reached: the server spoke.
 * The per-doc terminal states (`deleted`, `too-large`) are answers too.
 */
export function sidebarMarksVisible(status: SyncStatus): boolean {
  switch (status) {
    case "offline":
    case "connecting":
    case "error":
    case "no-access":
      return false;
    default:
      return true;
  }
}

/** Rolled-up sync state of everything under one folder. */
export interface FolderSyncSummary {
  /** Notes and files under this folder, at any depth. Never 0 for a summary
   *  that exists. */
  total: number;
  synced: number;
  /** In flight right now (queued or syncing). */
  pending: number;
  failed: number;
  /**
   * Mapped notes for which NO state has been reported yet this session. They
   * read as `unsynced` (honesty: nothing has confirmed them) but they are not
   * "work": the sync run stamps every confirmed note `synced` in one batch once
   * the vault channel is ready, and until that batch lands a fresh launch would
   * otherwise pin every folder's wave at its whole population ("186/187" for
   * one genuinely new note). See {@link FolderWaveTracker}.
   */
  unreported: number;
  /** Rows under it that are not on the server with nothing moving them
   *  (`unsynced` with a verdict): a settled folder shows the hollow ring. */
  unsent?: number;
  /** The folder row's state. See {@link rollupState}. */
  state: DocSyncState;
  /** `synced / total` as a whole percentage, floored (so it reads 99% at 499/500
   *  and only ever reads 100% when everything really is synced). */
  percent: number;
  /** Progress through the CURRENT wave of not-yet-synced notes, stamped by
   *  {@link FolderWaveTracker.apply}. Absent when no tracker ran or the folder
   *  is settled. This is what the row badge renders: "1/2" meaning "1 of the 2
   *  notes that need syncing", never "1113/1114" — the folder's whole
   *  population is the tooltip's job, not the badge's. */
  wave?: { done: number; total: number };
}

export interface TreeSyncIndex {
  /** Note relPath → its state. Absent ⇒ not a synced note (e.g. an image). */
  notes: Map<string, DocSyncState>;
  /**
   * Tree-binary relPath → its state: the `.pdf`s, `.docx`s and `.mp4`s that
   * sync as blobs rather than as CRDT notes.
   *
   * A second map rather than more entries in `notes` because the two are known
   * from different places — a note's state is keyed by docId and arrives from
   * the content run, a file's is keyed by path and arrives from the attachment
   * mirror — and because the tooltips differ. Their folder counts are shared:
   * "is everything under this folder on the server?" is one question.
   */
  files: Map<string, DocSyncState>;
  /** Folder relPath → roll-up over its notes AND files. Folders holding neither
   *  are ABSENT (no indicator rather than a meaningless "0 of 0"), unless the
   *  server holds them (`TreeSyncInput.serverFolders`): then synced, total 0. */
  folders: Map<string, FolderSyncSummary>;
  /** The whole vault's roll-up (the root folder), or null when it holds nothing
   *  that syncs. */
  vault: FolderSyncSummary | null;
  /**
   * Lower-cased paths of new notes and folders the server REFUSED to create for
   * access (`registry.heldRefusals()`): they exist only on this computer.
   * Absent ⇒ none. See {@link rowSyncMark}.
   */
  localOnly?: ReadonlyMap<string, string>;
  /**
   * A sync run is moving right now (the pill's "Syncing N/M" condition). Not
   * derived here — the sidebar stamps it after building, so rows read it off
   * the index they already receive. Absent ⇒ false. See {@link rowSyncMark}.
   */
  runActive?: boolean;
}

export interface TreeSyncInput {
  /** relPath → server docId for every note the registry has mapped
   *  (`store.docIdByPath`). */
  docIdByPath: Record<string, string>;
  /** docId → reported state (`store.docSyncState`). A missing entry means "no
   *  transition reported yet", which is visually identical to `unsynced`. */
  docSyncState: Record<string, DocSyncState>;
  /**
   * Every note path the LOCAL index knows about (`store.titles`). This is what
   * keeps the denominator honest: a note that exists on disk but has no server
   * mapping (registration failed, or hasn't happened yet) is counted, and counted
   * as unsynced, instead of quietly vanishing from its folder's total.
   */
  localNotePaths: Iterable<string>;
  /**
   * relPath → state for every tree binary the attachment mirror has spoken for
   * (`store.fileSyncState`). Absent — or empty, before the mirror's first pass —
   * means the same thing the note map's silence does: nothing to draw yet.
   *
   * No local-file denominator to keep honest here, unlike the notes: the mirror
   * publishes the WHOLE local binary set on every pass, so a file missing from
   * this map is one sync has never seen rather than one it lost.
   */
  fileSyncState?: Record<string, DocSyncState>;
  /**
   * Paths of new notes and folders the server refused to create for access
   * (`registry.heldRefusals()`). Drawn as not on the server whatever else is
   * known about them (#414).
   */
  localOnly?: Iterable<string | readonly [path: string, title: string]>;
  /**
   * The server has answered this session (the vault channel's first `ready`
   * landed — `store.vaultReadySeen`). From then on a mapped note with no
   * reported transition counts as SYNCED: every doc the server named at connect
   * (`ready.empty` / `ready.behind`) or this device has not confirmed is queued
   * into the run and reports its own state, so silence after `ready` means
   * "nothing to do". `unreported` is then always 0. Default false — the
   * pre-`ready` reading, where silence is not yet a verdict.
   */
  serverSettled?: boolean;
  /**
   * Count per-note failures (`error`) as synced, for surfaces that must not show
   * them (the sidebar). The failure itself is untouched — Health reads it from
   * `syncManager.syncFailures()`. Default false, so `failed` keeps counting.
   */
  failuresAsSynced?: boolean;
  /**
   * Folder paths the server holds (`registry.mappedFolderPaths()`). A folder
   * with no notes or files has nothing to count, so before 2026-11-29 it drew no
   * dot at all, even once the server had it. Listed here, an empty one reads
   * synced ("Empty folder, on the server"). A folder only this computer knows
   * still draws nothing.
   */
  serverFolders?: Iterable<string>;
  /** Big files still on their way up (`AttachmentSync.bigFileCounts`). They can
   *  take days beside a settled vault, so they count as not on the server yet. */
  bigUnsent?: ReadonlySet<string>;
}

function parentDir(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

interface Counts {
  total: number;
  synced: number;
  pending: number;
  failed: number;
  unreported: number;
  /** Not on the server and nothing moving it: an `unsynced` row with a verdict. */
  unsent: number;
}

/**
 * A folder's state from its descendants' states. Deliberately pessimistic in
 * that order: an error anywhere is the thing the user must see, and "synced"
 * requires unanimity.
 */
function rollupState(c: Counts): DocSyncState {
  if (c.failed > 0) return "error";
  if (c.synced === c.total) return "synced";
  if (c.pending > 0) return "syncing";
  return "unsynced";
}

function summarize(c: Counts): FolderSyncSummary {
  return {
    ...c,
    state: rollupState(c),
    percent:
      c.total === 0 ? 0 : c.synced === c.total ? 100 : Math.floor((c.synced / c.total) * 100),
  };
}

/** Build the whole tree's sync index in one pass. */
export function buildTreeSyncIndex(input: TreeSyncInput): TreeSyncIndex {
  const { docIdByPath, docSyncState, localNotePaths } = input;
  const settled = input.serverSettled === true;
  const failuresAsSynced = input.failuresAsSynced === true;
  const seen = (state: DocSyncState): DocSyncState =>
    failuresAsSynced && state === "error" ? "synced" : state;
  const notes = new Map<string, DocSyncState>();
  /** Mapped notes with no reported transition (see `FolderSyncSummary.unreported`). */
  const unreported = new Set<string>();

  // Every note the server knows about, at its reported state.
  for (const [relPath, docId] of Object.entries(docIdByPath)) {
    const reported = docSyncState[docId];
    if (reported === undefined) {
      if (settled) {
        notes.set(relPath, "synced");
        continue;
      }
      unreported.add(relPath);
    }
    notes.set(relPath, seen(reported ?? "unsynced"));
  }
  // Every note only this device knows about. It has no docId, so it cannot have a
  // state — and "no server row" is exactly what unsynced means.
  for (const relPath of localNotePaths) {
    // The vault-root `attachments/` store is the ONE place the local title index
    // and the sidebar disagree: Rust indexes markdown inside it but hides the
    // folder from the tree, and the registry never registers it as a note. It has
    // no row to badge, so counting it would only spoil a denominator.
    if (isSafeAttachmentRelPath(relPath)) continue;
    if (!notes.has(relPath)) notes.set(relPath, "unsynced");
  }

  // Every tree binary the attachment mirror has spoken for. It publishes its
  // whole local set each pass and already leaves the hidden root store out; the
  // guards here are for a map that outlived the pass that built it.
  const files = new Map<string, DocSyncState>();
  for (const [relPath, state] of Object.entries(input.fileSyncState ?? {})) {
    if (isUnderAttachments(relPath)) continue;
    // A path cannot be both. If the registry claims it as a note, that claim is
    // the one the sidebar draws — and it must not be counted twice.
    if (notes.has(relPath)) continue;
    files.set(relPath, input.bigUnsent?.has(relPath) && state !== "synced" ? "unsynced" : seen(state));
  }

  const counts = new Map<string, Counts>();
  const credit = (dir: string, state: DocSyncState, isUnreported: boolean): void => {
    let c = counts.get(dir);
    if (!c) {
      c = { total: 0, synced: 0, pending: 0, failed: 0, unreported: 0, unsent: 0 };
      counts.set(dir, c);
    }
    c.total++;
    if (state === "synced") c.synced++;
    else if (state === "error") c.failed++;
    else if (state === "queued" || state === "syncing") c.pending++;
    else if (state === "unsynced" && !isUnreported) c.unsent++;
    if (isUnreported) c.unreported++;
  };
  /** Credit one row to every folder above it, up to and including the root (""). */
  const creditAncestors = (relPath: string, state: DocSyncState, isUnreported: boolean): void => {
    let dir = parentDir(relPath);
    for (;;) {
      credit(dir, state, isUnreported);
      if (dir === "") break;
      dir = parentDir(dir);
    }
  };

  for (const [relPath, state] of notes) {
    creditAncestors(relPath, state, unreported.has(relPath));
  }
  // Files share the folder counts: a folder whose only outstanding thing is an
  // uploading PDF must not read as settled. Never `unreported` — the mirror
  // speaks only about files it has actually placed, so silence is absence, not
  // a pending verdict, and a wave must not be pinned on one.
  for (const [relPath, state] of files) creditAncestors(relPath, state, false);

  const folders = new Map<string, FolderSyncSummary>();
  let vault: FolderSyncSummary | null = null;
  for (const [dir, c] of counts) {
    const summary = summarize(c);
    if (dir === "") vault = summary;
    else folders.set(dir, summary);
  }
  // Empty folders the server holds: nothing to count, and nothing outstanding.
  for (const dir of input.serverFolders ?? []) {
    if (dir === "" || folders.has(dir)) continue;
    folders.set(dir, {
      total: 0, synced: 0, pending: 0, failed: 0, unreported: 0, unsent: 0,
      state: "synced",
      percent: 100,
    });
  }
  // Lower-cased path → the row's tooltip (why it is on this computer only).
  const localOnly = new Map<string, string>();
  for (const p of input.localOnly ?? []) {
    if (typeof p === "string") localOnly.set(p.toLowerCase(), LOCAL_ONLY_TITLE);
    else localOnly.set(p[0].toLowerCase(), p[1]);
  }
  return { notes, files, folders, vault, ...(localOnly.size > 0 ? { localOnly } : {}) };
}

/** Notes and files a run still has to move: neither synced, failed (nothing is
 *  moving those) nor unreported (no verdict yet — see `unreported`). */
function outstanding(s: FolderSyncSummary): number {
  return s.total - s.synced - s.failed - s.unreported;
}

/**
 * Remembers, per folder, how big the CURRENT wave of not-yet-synced notes got,
 * so the badge can show progress through the files that actually need syncing.
 *
 * Stateless roll-ups can't do this: once a note syncs it stops being "remaining",
 * so remaining-only counts run 2 → 1 → dot with no sense of progress, and
 * whole-population counts ("1113/1114") drown one new file in the folder's
 * entire history. The tracker pins the wave's denominator at the largest
 * remaining count seen since the folder was last settled; a folder that settles
 * (everything synced) forgets its wave, so the next external write starts a
 * fresh "0/1" rather than resuming an old count.
 *
 * One instance should live as long as the vault view (the sidebar keeps one in
 * a ref and resets it on vault switch, and whenever no run is active — a wave
 * belongs to one run, and the next run's counts start from zero).
 */
export class FolderWaveTracker {
  /** folder path ("" = vault root) → the wave's pinned denominator. */
  private waves = new Map<string, number>();

  /** Forget everything (vault switch / sync toggled off). */
  reset(): void {
    this.waves.clear();
  }

  /** Stamp `wave` progress onto every unsettled folder of a freshly-built
   *  index, and forget folders that settled or disappeared. Call once per
   *  {@link buildTreeSyncIndex} result, before rendering rows from it. */
  apply(index: TreeSyncIndex): void {
    // Prune first: a settled folder's next wave must start from zero, and a
    // deleted folder must not pin memory forever.
    for (const key of [...this.waves.keys()]) {
      const s = key === "" ? index.vault : index.folders.get(key);
      if (!s || outstanding(s) <= 0) this.waves.delete(key);
    }
    const stamp = (path: string, s: FolderSyncSummary): void => {
      // Only notes that have actually been REPORTED as not synced are work. A
      // mapped note nobody has spoken for yet is not in the wave: before the
      // run's first batch of `synced` stamps lands, every note looks unsynced,
      // and pinning the wave then is exactly the "186/187" badge.
      const remaining = outstanding(s);
      if (remaining <= 0) return;
      const wave = Math.max(this.waves.get(path) ?? 0, remaining);
      this.waves.set(path, wave);
      s.wave = { done: wave - remaining, total: wave };
    };
    for (const [path, s] of index.folders) stamp(path, s);
    if (index.vault) stamp("", index.vault);
  }
}

/** What to draw on one sidebar row. `null` ⇒ draw nothing at all. */
export interface RowSyncMark {
  state: DocSyncState;
  /** Render "done/total" (e.g. "1/2") instead of a dot, for folders that
   *  aren't settled. Counts the current WAVE of notes needing sync (see
   *  {@link FolderWaveTracker}), not the folder's whole population. Real
   *  counts, not a percentage: "0%" on a one-note folder read as gibberish,
   *  where "1/2" answers the actual question. */
  progress: { done: number; total: number } | null;
  /** Tooltip / accessible label. */
  title: string;
}

/** Per-note tooltips. Plain language: this is the "is my work safe?" signal. */
export const DOC_SYNC_TITLES: Record<DocSyncState, string> = {
  unsynced: "Not on the server yet",
  queued: "Waiting to sync",
  syncing: "Syncing…",
  synced: "Synced",
  error: "Couldn't sync. This note is only on this device",
};

/**
 * The same five states in a file's words.
 *
 * A `.pdf` is not "a note", and the error copy is the line the user acts on —
 * so the two tables stay separate rather than one being bent to cover both.
 */
export const FILE_SYNC_TITLES: Record<DocSyncState, string> = {
  unsynced: "Not on the server yet",
  queued: "Waiting to upload",
  syncing: "Uploading…",
  synced: "Synced",
  error: "Couldn't upload. This file is only on this device",
};

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** A wave with nothing in it is not progress — draw the dot instead of "0/0". */
function waveOrNull(
  wave: { done: number; total: number },
): { done: number; total: number } | null {
  return wave.total > 0 ? wave : null;
}

/**
 * Tooltip for a folder row, in the SAME numbers the row shows: the wave while
 * a run is moving it ("Syncing 3 of 14 files"), the whole population once it is
 * settled ("All 25 files synced"). The two used to disagree — "0/14" on the
 * row, "11 of 25 files synced" on hover — because one counted the wave and the
 * other the folder.
 *
 * "files", not "notes": the counts hold the folder's binaries too, and a folder
 * of three PDFs claiming "All 3 notes synced" would be a small lie.
 */
export function folderSyncTitle(
  s: FolderSyncSummary,
  progress: { done: number; total: number } | null = null,
): string {
  if (progress) return `Syncing ${progress.done} of ${plural(progress.total, "file")}`;
  if (s.total === 0) return "Empty folder, on the server";
  return `All ${plural(s.total, "file")} synced`;
}

/** A settled folder holding things that never reached the server. */
export function folderUnsentTitle(s: FolderSyncSummary): string {
  const n = s.unsent ?? 0;
  return `${n} of ${plural(s.total, "file")} not on the server yet`;
}

/** Tooltip on a row the server refused to create (see {@link TreeSyncIndex.localOnly}). */
export const LOCAL_ONLY_TITLE =
  "Local only: not syncing. The server didn't accept it here. Open it to see how to sync it.";

/**
 * One sidebar local-only entry, "path\u0001why", as the tree's selector encodes
 * it, back to [path, tooltip]. `why`: refused (#414), unsynced (never synced),
 * kept (a folder kept after access ended), keptFile (a file kept the same way).
 */
export function localOnlyEntry(entry: string): [string, string] {
  const at = entry.lastIndexOf("\u0001");
  if (at < 0) return [entry, LOCAL_ONLY_TITLE];
  const why = entry.slice(at + 1);
  const title =
    why === "kept"
      ? LOCAL_KEPT_TITLE
      : why === "keptFile"
        ? LOCAL_KEPT_FILE_TITLE
        : why === "unsynced"
          ? LOCAL_FILE_TITLE
          : LOCAL_ONLY_TITLE;
  return [entry.slice(0, at), title];
}

/** Tooltip on a file the server does not hold and nothing will send. */
export const LOCAL_FILE_TITLE = "Local only: this file isn't synced, so only this computer has it.";

/** Tooltip on a file or folder kept here after this person's access ended. */
export const LOCAL_KEPT_TITLE =
  "Local only: you no longer have access to this in the vault, so it doesn't sync. It stays on this computer because it holds files that never synced.";

/** Tooltip on a file kept here after this person's access ended. */
export const LOCAL_KEPT_FILE_TITLE =
  "Local only: you no longer have access to this in the vault, so it doesn't sync. Only this computer has it.";

/** A row's state as the sidebar draws it: live only while a run is moving, and
 *  never `error` (per-note failures are the Health page's job). */
function sidebarState(state: DocSyncState, runActive: boolean): DocSyncState {
  if (state === "error") return "synced";
  // Not on the server, and no run is moving it: the hollow ring, never green.
  // (Only a LIVE in-flight state is folded into green outside a run, which is
  // what keeps a finished run's leftovers from pinning "0/14".)
  if (!runActive) return state === "unsynced" ? "unsynced" : "synced";
  return state;
}

/**
 * Resolve one row to its indicator, or null when it should have none:
 * a file that isn't a synced note (an image, an unmapped page), or a folder that
 * contains no notes at all.
 *
 * Two looks, and the switch is the RUN, not the counts:
 *
 *  - While a sync run is moving (`runActive` — the same condition under which
 *    the corner pill reads "Syncing N/M"), a folder with outstanding work shows
 *    "done/total" of its current wave and a note shows its live state.
 *  - Otherwise every row with an indicator is the green synced dot. A counter
 *    that outlives its run is the stuck amber "0/14" this replaced: the wave
 *    counted leftovers (notes the run failed or never reached) forever.
 *
 * Never an error tone, whatever the index says.
 */
export function rowSyncMark(
  row: { path: string; isDir: boolean },
  index: TreeSyncIndex,
  runActive = index.runActive === true,
  /** A big file's own words (`syncManager.bigFileNote`): how far it is, what it
   *  waits for, or why it stays here. */
  bigNote: string | null = null,
): RowSyncMark | null {
  if (bigNote) {
    return { state: /^(Up|Down)loading/.test(bigNote) ? "syncing" : "unsynced", progress: null, title: bigNote };
  }
  // The server said no to creating it, so it is not "synced and quiet": it is
  // on this computer only. The hollow "not on the server" ring, never an error
  // tone, and it stays after the refusal banner fades (#414).
  const localTitle = index.localOnly?.get(row.path.toLowerCase());
  if (localTitle) {
    return { state: "unsynced", progress: null, title: localTitle };
  }
  if (row.isDir) {
    const summary = row.path === "" ? index.vault : (index.folders.get(row.path) ?? null);
    if (!summary) return null;
    const progress = runActive
      ? // No tracker ran (no `apply` call) ⇒ fall back to the wave a fresh
        // tracker would report: everything REPORTED as outstanding right now,
        // none done. Nothing reported at all ⇒ no counts to show, just the dot.
        waveOrNull(
          summary.wave ?? {
            done: 0,
            total: outstanding(summary),
          },
        )
      : null;
    // The hollow ring only when NOTHING inside reached the server. One unsent
    // file among a thousand synced ones keeps the folder green (its own row
    // carries the ring); the hover still counts what is not on the server.
    const unsent = summary.unsent ?? 0;
    if (!progress && unsent > 0) {
      return {
        state: unsent >= summary.total ? "unsynced" : "synced",
        progress: null,
        title: folderUnsentTitle(summary),
      };
    }
    return {
      state: progress ? "syncing" : "synced",
      progress,
      title: folderSyncTitle(summary, progress),
    };
  }
  const noteState = index.notes.get(row.path);
  if (noteState) {
    const state = sidebarState(noteState, runActive);
    return { state, progress: null, title: DOC_SYNC_TITLES[state] };
  }
  // Not a note — but a `.pdf`/`.docx`/`.mp4` the attachment mirror carries gets
  // the SAME dot, in the same column, in its own words. A file the mirror has
  // never spoken for (sync off, no pass yet) still gets nothing.
  const fileState = index.files.get(row.path);
  if (fileState) {
    const state = sidebarState(fileState, runActive);
    return { state, progress: null, title: FILE_SYNC_TITLES[state] };
  }
  return null;
}
