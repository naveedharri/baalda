import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { StatusMoment } from "./StatusMoment";
import { NOT_CREATOR_MESSAGE, canDeleteItem } from "../lib/sync/deletePolicy";
import { dropFolderOfRow } from "../lib/treeDrop";
import { announceImport, resumeImports, runImport } from "../lib/importRun";
import {
  Tree,
  type NodeApi,
  type NodeRendererProps,
  type TreeApi,
} from "react-arborist";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import type { TreeNode } from "../lib/ipc";
import * as ipc from "../lib/ipc";
import { measurePhysicalPerCss, physicalToCss } from "../lib/appZoom";
import {
  automaticTreeColors,
  ITEM_COLORS,
  itemColorFill,
  itemColorValue,
} from "../lib/appearance";
import {
  applyOrder,
  childrenAt,
  clearOrderAt,
  computeReorder,
  moveSubtreeOrder,
  narrowPins,
  removeFromOrder,
  renameInOrder,
} from "../lib/ordering";
import { ownValue } from "../lib/ownKey";
import { pinModified, sortTree, TREE_SORTS } from "../lib/tree/sort";
import { isHomeNavigation, pinKey } from "../lib/pins";
import { requestNewDashboard } from "../lib/homeEvents";
import { isBlankTreeTarget } from "../lib/tree/blankTarget";
import { hasBillingLapsedLock, LOCK_TITLES, effectiveLockForPath, isRemovableLock, lockBlocksCaller, lockScopesByPath, type LockScope } from "../lib/locks";
import { ROOT_FROZEN_MESSAGE, canChangeOwnAccess, createBlockReason } from "../lib/createGate";
import { renameBlockReason, renameRefusedMessage } from "../lib/renameGate";
import { ancestorPaths } from "../lib/accessTree";
import { nodeAt } from "../lib/tree/lazyTree";
import { displayName } from "../lib/notePath";
import {
  buildTreeSyncIndex,
  FolderWaveTracker,
  LOCAL_ONLY_TITLE,
  localOnlyEntry,
  rowSyncMark,
  sidebarMarksVisible,
  type TreeSyncIndex,
} from "../lib/syncRollup";
import { embedDroppedFile } from "../lib/attachments";
import { isNoteExt, isOpenable } from "../lib/formats";
import { iconKeyForPath, type TreeIconKey } from "../lib/treeIcons";
import { toast } from "../lib/toast";
import { deletePaths } from "../lib/vault/mutatePaths";
import { AsyncButton } from "./AsyncButton";
import { ConfirmDialog } from "./ConfirmDialog";
import { setOpenFoldersSource, takeFolders } from "../lib/reloadRestore";
import { OpeningGlyph } from "./OpeningGlyph";
import {
  activeNoteEditable,
  insertIntoActiveNote,
} from "../lib/editor/activeView";
import { createBlockReasonFor, useStore } from "../store";
import { shareResourceId } from "../lib/api";
import { syncManager } from "../lib/sync/docSession";
import { isBulkPhase } from "../lib/sync/vaultScope";
import type { VaultPeer } from "../lib/sync/vaultSyncEngine";
import {
  PRESENCE_OFFLINE,
  ringShowsColor,
  statusTone,
} from "../lib/presence/color";
import { Face } from "./Face";
import { NothingShared } from "./EditorPlaceholders";
import { useEmptyVaultView } from "./useEmptyVaultView";
import type { ShareTarget } from "./ShareDialog";
import { CheckIcon } from "./CheckIcon";

/* Lazy: the sharing sheet is a context-menu action, and keeping it out of the
   eager graph is also what lets it static-import the avatar chunk. */
/** The row menu's Share… is hidden until per-item sharing is reworked;
 *  People and access is where access is managed meanwhile. */
const SHOW_SHARE_ITEM = false;

/**
 * Redesign: give a just-opened folder's child rows `.rd-row-new` (a short fade,
 * redesign.css) as they mount. Watches for ~400ms so lazily loaded children
 * fade too; each row fades once. Scrolling and other rows are untouched.
 */
function fadeInChildren(folder: string): void {
  const prefix = `${folder}/`;
  const seen = new Set<string>();
  const until = performance.now() + 400;
  const tick = () => {
    for (const row of document.querySelectorAll<HTMLElement>(".filetree-scroll [data-tree-path]")) {
      const path = row.dataset.treePath ?? "";
      if (!path.startsWith(prefix) || seen.has(path)) continue;
      seen.add(path);
      row.classList.add("rd-row-new");
      window.setTimeout(() => row.classList.remove("rd-row-new"), 260);
    }
    if (performance.now() < until) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

const ShareDialog = lazy(() =>
  import("./ShareDialog").then((m) => ({ default: m.ShareDialog })),
);
import { placeMenu, type Placement } from "../lib/menuPlacement";
import { fileDropsClaimed } from "../lib/dropClaim";
import { useVaultKeyBlocked } from "./useVaultKeyBlocked";

/** A refusal reason carrying the creator-rule sentence (`registry.deletePath`). */
const isNotCreatorReason = (reason: unknown) =>
  typeof reason === "string" && reason.includes(NOT_CREATOR_MESSAGE);

/** Tooltip on every root-create affordance while the vault's root is frozen. */
const ROOT_FROZEN_HINT =
  "This vault's root is frozen. New notes and folders go inside a folder.";

interface Dimensions {
  width: number;
  height: number;
}

function useDimensions(): [React.RefObject<HTMLDivElement | null>, Dimensions] {
  const ref = useRef<HTMLDivElement>(null);
  const [dim, setDim] = useState<Dimensions>({ width: 240, height: 400 });
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0].contentRect;
      setDim({ width: r.width, height: r.height });
    });
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, dim];
}

function parentDir(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? "" : path.slice(0, idx);
}

function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

/** The folder an outside drop at this client (CSS px) point goes into: the
 *  folder row under it, else the vault root ("") — see `lib/treeDrop.ts`. */
function folderAtClientPoint(x: number, y: number): string {
  const el = document.elementFromPoint(x, y);
  const row = el?.closest("[data-tree-dir]") as HTMLElement | null;
  return dropFolderOfRow(row?.dataset.treeDir, row?.dataset.treePath);
}

/**
 * Where a hand-drag would land if it were released right now: an insertion line
 * between two rows (`top`/`indent` place it), or inside a folder. `null` means
 * the pointer is over somewhere nothing may be dropped.
 */
type DropAt =
  | {
      kind: "line";
      destDir: string;
      index: number;
      top: number;
      indent: number;
    }
  | { kind: "into"; destDir: string }
  | null;

/** Do two drop targets mean the same thing? Guards a re-render per pointer move. */
function sameDrop(a: DropAt, b: DropAt): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === "into" || b.kind === "into") return a.destDir === b.destDir;
  return a.destDir === b.destDir && a.index === b.index && a.top === b.top;
}

interface MenuState {
  x: number;
  y: number;
  /** Bottom edge to use if the menu has to open upward — see `placeMenu`. */
  flipY?: number;
  node: NodeApi<TreeNode> | null;
}

/** How long a revealed row wears `.revealed`: the `tree-reveal` animation in
 *  App.css (900ms) plus a margin, so the class never drops mid-pulse. */
const REVEAL_PULSE_MS = 1000;

/* Toolbar glyphs — file+ / folder+ mirror the tree's own icons so the "create"
   actions read as "a new one of these"; the chevron pairs fold in / fan out. */
const ICON_NEW_NOTE = (
  <TreeSvg>
    <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
    <path d="M15 2v5h5" />
    <path d="M12 11v6M9 14h6" />
  </TreeSvg>
);
const ICON_NEW_FOLDER = (
  <TreeSvg>
    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    <path d="M12 11v6M9 14h6" />
  </TreeSvg>
);
const ICON_COLLAPSE_ALL = (
  <TreeSvg>
    <path d="m7 4 5 5 5-5" />
    <path d="m7 20 5-5 5 5" />
  </TreeSvg>
);
const ICON_EXPAND_ALL = (
  <TreeSvg>
    <path d="m7 9 5-5 5 5" />
    <path d="m7 15 5 5 5-5" />
  </TreeSvg>
);
/* Sort menu — descending bars, the conventional "sort" mark. */
const ICON_SORT = (
  <TreeSvg>
    <path d="M4 6h13M4 12h9M4 18h5" />
  </TreeSvg>
);
/* Select-mode toggle — a ticked checkbox reads as "pick items". */
const ICON_SELECT = (
  <TreeSvg>
    <rect x="3" y="3" width="18" height="18" rx="2.5" />
    <path d="m8 12 3 3 5-6" />
  </TreeSvg>
);
const ICON_CHECK = (
  <TreeSvg>
    <path d="m5 12 5 5 9-11" />
  </TreeSvg>
);
/* Bulk-action glyphs: open padlock / trash can (closed padlock is ICON_LOCK). */
const ICON_UNLOCK = (
  <TreeSvg>
    <rect x="4" y="11" width="16" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 7.5-1.9" />
  </TreeSvg>
);
const ICON_TRASH = (
  <TreeSvg>
    <path d="M4 7h16" />
    <path d="M10 11v6M14 11v6" />
    <path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13" />
    <path d="M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3" />
  </TreeSvg>
);


// The tree's two registry-derived selectors run on EVERY store write (sync
// progress alone is ~20 a second during a run). Built fresh each time, the
// server-folder one copied, sorted and joined every folder path, which is slow
// on very large vaults. Rebuilt now only when the
// registry's lists moved (`VersionedMap`); the strings are the same.
let foldersKeyCache: { v: number; key: string } = { v: -1, key: "" };
function serverFoldersKeyOf(): string {
  const v = syncManager.registry.mappedFoldersVersion();
  if (foldersKeyCache.v !== v) foldersKeyCache = { v, key: syncManager.registry.mappedFolderPaths().sort().join("\u0000") };
  return foldersKeyCache.key;
}
let localOnlyKeyCache: { v: string; key: string } = { v: "", key: "" };
/** New notes and folders the server refused (#414), files kept unsynced, kept folders and files: one string. */
function localOnlyKeyOf(): string {
  const v = `${syncManager.registry.localOnlyVersion()}|${syncManager.localOnlyFilesVersion()}`;
  if (localOnlyKeyCache.v === v) return localOnlyKeyCache.key;
  const key = [
    // Each entry is "path\u0001why", so the row can say WHY it is local.
    ...syncManager.registry.heldRefusals().map((f) => `${f.path}\u0001refused`),
    // Kept here unsynced: a teammate moved it into a folder this vault's
    // sync rules hide (#401).
    ...syncManager.registry.frozenFilePaths().map((p) => `${p}\u0001unsynced`),
    // Folders kept after access ended: they still hold unsynced files.
    ...syncManager.registry.keptFolderPaths().map((p) => `${p}\u0001kept`),
    // Files the server does not hold: never synced, or kept after access
    // ended. They used to read "synced" and turn their folders green.
    ...syncManager.localOnlyFilePaths().map(([p, why]) => `${p}\u0001${why === "kept" ? "keptFile" : "unsynced"}`),
  ].join("\u0000");
  localOnlyKeyCache = { v, key };
  return key;
}

export function FileTree() {
  const tree = useStore((s) => s.tree);
  const emptyView = useEmptyVaultView();
  const openNote = useStore((s) => s.openNote);
  const homeHighlighted = useStore((s) => !s.homeSectionHidden && isHomeNavigation(s));
  const syncEnabled = useStore((s) => s.syncEnabled);
  const syncStatus = useStore((s) => s.syncStatus);
  const locks = useStore((s) => s.locks);
  const denies = useStore((s) => s.denies);
  const lifts = useStore((s) => s.lifts);
  const vaultPresence = useStore((s) => s.vaultPresence);
  const session = useStore((s) => s.session);
  const members = useStore((s) => s.members);
  const itemColors = useStore((s) => s.itemColors);
  const automaticItemColors = useStore((s) => s.automaticItemColors);
  const vault = useStore((s) => s.vault);
  const rootFrozen = useStore((s) => s.rootFrozen);
  const canCreateRoot = useStore((s) => s.vaultVisibility?.canCreateRoot ?? null);
  const itemOrder = useStore((s) => s.itemOrder);
  const treeSort = useStore((s) => s.treeSort);
  const folderSorts = useStore((s) => s.folderSorts);
  const docSyncState = useStore((s) => s.docSyncState);
  // The same fact for files that sync as blobs (`.pdf`, `.docx`, `.mp4`): the
  // attachment mirror's own map, keyed by path rather than docId.
  const fileSyncState = useStore((s) => s.fileSyncState);
  const bigUnsent = useStore((s) => s.bigFiles?.unsent);
  const docIdByPath = useStore((s) => s.docIdByPath);
  const titles = useStore((s) => s.titles);
  const [containerRef, dim] = useDimensions();
  // `automaticItemColors` is the EFFECTIVE value (personal ?? vault ?? default,
  // store.applyAppearance). This used to re-read the legacy per-account key on
  // mount, which overwrote the effective value and ignored vault defaults.
  const treeRef = useRef<TreeApi<TreeNode> | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  // Grouped context-menu rows are one line each; their options
  // open in a fly-out to the right. The fly-out is its OWN fixed layer (the
  // menu scrolls, so anything positioned inside it would be clipped), opened on
  // hover or click and kept open while the pointer crosses the gap into it.
  type SubmenuKind = "sort" | "color" | "dashboard" | "pin" | "home";
  const [sub, setSub] = useState<{ kind: SubmenuKind; rect: DOMRect } | null>(null);
  const [subPos, setSubPos] = useState<{ left: number; top: number } | null>(null);
  const subRef = useRef<HTMLUListElement | null>(null);
  const subTimer = useRef<number | undefined>(undefined);
  const subTrigger = useRef<HTMLElement | null>(null);
  const focusSub = useRef(false);
  useEffect(() => setSub(null), [menu]);
  const openSub = (kind: SubmenuKind, row: HTMLElement) => {
    window.clearTimeout(subTimer.current);
    subTrigger.current = row;
    setSub({ kind, rect: row.getBoundingClientRect() });
  };
  const keepSub = () => window.clearTimeout(subTimer.current);
  const closeSubSoon = () => {
    window.clearTimeout(subTimer.current);
    subTimer.current = window.setTimeout(() => setSub(null), 180);
  };
  useEffect(() => () => window.clearTimeout(subTimer.current), []);
  // Right of its row; flips left when the window edge is in the way, and is
  // kept inside the window vertically. Layout effect: placed before paint.
  useLayoutEffect(() => {
    if (!sub) {
      setSubPos(null);
      return;
    }
    const el = subRef.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    const gap = 6;
    let left = sub.rect.right + gap;
    if (left + box.width > window.innerWidth - 8) left = Math.max(8, sub.rect.left - box.width - gap);
    const top = Math.max(8, Math.min(sub.rect.top - 4, window.innerHeight - 8 - box.height));
    setSubPos({ left, top });
  }, [sub]);
  useLayoutEffect(() => {
    if (subPos && focusSub.current && subRef.current) {
      const first = subRef.current.querySelector<HTMLElement>("li:not(.disabled):not(.menu-heading)");
      if (first) { first.tabIndex = -1; first.focus(); }
      focusSub.current = false;
    }
  }, [subPos]);
  // Resolved once the menu has been measured; null means "not placed yet", which
  // is also what keeps it invisible for that one frame.
  const menuRef = useRef<HTMLUListElement | null>(null);
  const menuKeys = (event: ReactKeyboardEvent<HTMLUListElement>, child = false) => {
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(":scope > li:not(.disabled):not(.menu-heading)"));
    const current = (event.target as HTMLElement).closest("li") as HTMLElement | null;
    const index = current ? items.indexOf(current) : -1;
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault(); event.stopPropagation();
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : event.key === "ArrowDown" ? (index + 1) % items.length : (index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length);
      if (items[next]) { items[next].tabIndex = -1; items[next].focus(); }
    } else if (event.key === "Tab") {
      setMenu(null);
    } else if (event.key === "Escape" || (child && event.key === "ArrowLeft")) {
      event.preventDefault(); event.stopPropagation();
      if (child) { setSub(null); subTrigger.current?.focus(); } else setMenu(null);
    } else if (current && ["Enter", " ", "ArrowRight"].includes(event.key)) {
      if (event.key === "ArrowRight" && current.getAttribute("aria-haspopup") !== "menu") return;
      event.preventDefault(); event.stopPropagation();
      focusSub.current = current.getAttribute("aria-haspopup") === "menu";
      current.click();
    }
  };
  const [menuPos, setMenuPos] = useState<Placement | null>(null);
  useLayoutEffect(() => {
    if (menuPos) menuRef.current?.focus({ preventScroll: true });
  }, [menuPos]);
  const [shareTarget, setShareTarget] = useState<ShareTarget | null>(null);
  // Which way the fold toggle points: false → "collapse all", true → "expand all".
  // Folders start closed (`openByDefault={false}` on the Tree), so the toggle
  // starts out offering "expand". Kept in step with the real tree on every
  // click and fold, so it never takes a dead click to get in sync.
  const [treeCollapsed, setTreeCollapsed] = useState(true);
  const anyFolderOpen = () =>
    treeRef.current?.visibleNodes.some((n) => n.isInternal && n.isOpen) ?? false;
  // The sort popover under the toolbar's sort button.
  const [sortOpen, setSortOpen] = useState(false);
  // True while an OS drag hovers the tree, for the drop-target highlight.
  const [dropActive, setDropActive] = useState(false);
  // True while the user is dragging a ROW of this tree (react-arborist's own
  // HTML5 drag), which is a different thing entirely from an OS file drag —
  // see the listener below for why the two have to be told apart. Deliberately
  // a ref and a CSS class rather than React state: see `dragstart` below.
  const rowDrag = useRef(false);
  // Multi-select: a mode toggle + the set of picked paths. Kept local to the
  // tree (react-arborist's own selection is left alone) so the bulk-action bar
  // only exists while selecting and doesn't crowd the normal browsing UI.
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmDelete, setConfirmDelete] = useState(false);
  // A folder goes with everything in it and can't be brought back, so the
  // menu's Delete asks first (a single note still goes at once).
  const [folderToDelete, setFolderToDelete] = useState<NodeApi<TreeNode> | null>(null);
  // While a bulk delete runs: {done,total} drives a progress bar in the
  // selectbar so a large delete reads as "working", not "frozen".
  const [bulkProgress, setBulkProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  // onActivate is captured by arborist; read the live mode through a ref.
  const selectModeRef = useRef(false);
  selectModeRef.current = selectMode;

  // Group live presence by the note (docId) each teammate is viewing, so a row
  // can look up "who's here" in O(1). Rebuilt only when the roster changes.
  const presenceByDoc = useMemo(() => {
    const map = new Map<string, VaultPeer[]>();
    for (const peer of vaultPresence) {
      if (!peer.docId) continue;
      const arr = map.get(peer.docId);
      if (arr) arr.push(peer);
      else map.set(peer.docId, [peer]);
    }
    return map;
  }, [vaultPresence]);

  // Per-row sync indicators, rolled up for the WHOLE vault in one O(N) pass —
  // never per rendered row, which would be O(subtree) each and quadratic on a
  // large vault, re-run on every progress emission.
  //
  // `null` when sync is off, and that is deliberate: a local-only vault gets no
  // indicators at all. Badging every row "not synced" in a vault the user never
  // asked to sync is an alarm about nothing.
  //
  // Note the denominator comes from `titles` + `docIdByPath`, NOT from `tree`:
  // the tree is lazily loaded, so a folder nobody expanded would roll up nothing
  // and read as fully synced.
  // Wave memory for the folder badges: "1/2" counts progress through the notes
  // that actually need syncing, which takes remembering how big the wave was
  // across renders. Reset whenever the vault (or sync itself) changes — a wave
  // from another vault's folders says nothing about this one's.
  const wavesRef = useRef(new FolderWaveTracker());
  const vaultPath = useStore((s) => s.vault?.path ?? null);
  const lastWaveKeyRef = useRef<string | null>(null);
  // Split out so a progress emission doesn't rebuild it: `docSyncState` changes
  // ~10×/second for the length of a bulk run, while `titles` changes only when
  // the vault does. Re-deriving one string per note (10k+ on a big vault) at
  // that rate was pure allocation churn on the main thread — the same thread
  // the sidebar's clicks are queued on.
  const localNotePaths = useMemo(() => titles.map((t) => t.path), [titles]);
  const removingAccess = useStore((s) => s.syncProgress?.phase === "removing");
  // The ONE switch between the two sidebar looks (see `rowSyncMark`): wave
  // counters while a run is moving — the same condition under which the corner
  // pill reads "Syncing N/M" — and a column of green dots otherwise.
  const runActive = useStore((s) => isBulkPhase(s.syncProgress?.phase));
  // New notes and folders the server refused to create for access: on this
  // computer only (#414). Read in the selector, as one string, so any store
  // change that follows a registry pass (every refusal is recorded by one)
  // picks a new list up without re-rendering the tree when nothing moved.
  const localOnlyKey = useStore((s) => (s.syncEnabled ? localOnlyKeyOf() : ""));
  // Folders the server holds, so an empty one still gets its green dot. One
  // string, read like `localOnlyKey`: a new list only when a pass changed it.
  const serverFoldersKey = useStore((s) => (s.syncEnabled ? serverFoldersKeyOf() : ""));
  // Waiting for the vault's key: nothing can be confirmed, so no marks (the
  // same reading as offline; the banner says why).
  const keyLocked = useVaultKeyBlocked();
  const syncIndex = useMemo<TreeSyncIndex | null>(() => {
    const waveKey = syncEnabled ? vaultPath : null;
    if (lastWaveKeyRef.current !== waveKey) {
      wavesRef.current.reset();
      lastWaveKeyRef.current = waveKey;
    }
    if (!syncEnabled) return null;
    // Removing a revoked copy is not an upload completing. The header owns
    // cleanup progress; discard the old wave so removal cannot advance it.
    if (removingAccess) {
      wavesRef.current.reset();
      return null;
    }
    // No server contact yet this session ⇒ no marks (see `sidebarMarksVisible`).
    // The wave tracker is left alone so the counters resume where they were
    // once the channel comes back, rather than restarting at "0/N".
    if (!sidebarMarksVisible(syncStatus) || keyLocked) return null;
    const index = buildTreeSyncIndex({
      docIdByPath,
      docSyncState,
      localNotePaths,
      fileSyncState,
      bigUnsent,
      // Unreported mapped notes read as synced even before `ready`: the
      // least noisy of the two honest pre-`ready` looks, and the post-`ready`
      // rule anyway (see `TreeSyncInput.serverSettled`).
      serverSettled: true,
      // Failures are the Health page's; the sidebar never shows an error.
      failuresAsSynced: true,
      // …but a note the server refused to create is not synced, and must not
      // wear the green dot (#414).
      localOnly: localOnlyKey ? localOnlyKey.split("\u0000").map(localOnlyEntry) : [],
      serverFolders: serverFoldersKey ? serverFoldersKey.split("\u0000") : [],
    });
    // A wave belongs to one run. With none moving there is no counter to draw,
    // and forgetting it here is what stops a finished run's leftovers from
    // pinning "0/14" on a folder until the next one.
    if (runActive) wavesRef.current.apply(index);
    else wavesRef.current.reset();
    index.runActive = runActive;
    return index;
  }, [
    syncEnabled,
    runActive,
    removingAccess,
    syncStatus,
    docIdByPath,
    docSyncState,
    fileSyncState,
    bigUnsent,
    localNotePaths,
    vaultPath,
    localOnlyKey,
    serverFoldersKey,
    keyLocked,
  ]);

  // ---- Row-order stability while something is syncing ------------------
  //
  // The default sort is "Recently modified", whose key is the `.md` file's
  // mtime — and a sync run REWRITES files (a bulk wave moved 1,372 of this
  // vault's 1,560 mtimes inside three minutes). Each write re-sorted its folder
  // and arborist positions rows absolutely, so the row under the pointer was
  // swapped for a different one several times a second: the hover highlight
  // flickers, and a click lands on whatever slid into place. Hence the pin —
  // rows keep the mtime they were first seen with while either
  //   • the pointer is inside the sidebar (someone is aiming at a row), or
  //   • a bulk run is in flight (nothing is stable enough to be worth showing),
  // and the true order is restored the moment both clear. Only "recent" needs
  // it; "name" has no live sort key.
  const [pointerInTree, setPointerInTree] = useState(false);
  const syncBusy = runActive;
  const anyRecent = treeSort === "recent" || Object.values(folderSorts).includes("recent");
  const orderPinned = anyRecent && (pointerInTree || syncBusy);
  const pinnedMtimes = useRef(new Map<string, number>());
  // Safety net for a pin that never got its `pointerleave` — the window losing
  // focus with the cursor still over the tree (cmd-tab, a dialog stealing it).
  // Without this the order could stay frozen with nobody looking at it.
  useEffect(() => {
    const thaw = () => setPointerInTree(false);
    window.addEventListener("blur", thaw);
    return () => window.removeEventListener("blur", thaw);
  }, []);

  // Resolve lock rows (server resource ids) to tree paths for the badges.
  const lockByPath = useMemo(
    () =>
      syncEnabled
        ? lockScopesByPath(tree, locks, session?.user.id, lifts)
        : new Map<string, LockScope>(),
    [tree, locks, lifts, syncEnabled, session?.user.id],
  );

  /**
   * True when a path's padlock comes ONLY from the whole-vault Read-only
   * posture — there is no lock row on the item to unlock.
   *
   * Unlock speaks to an item's own row, so on these rows it has nothing to act
   * on. The vault posture is changed in People and access, not here.
   */
  const vaultLockedOnly = (path: string) => lockByPath.get(path) === "vault";

  // Owners/admins can remove a legacy item lock straight from the row menu.
  // Creating one is retired from the UI: per-item team locks conflict with the
  // per-person access model, so only Unlock remains for vaults that have them.
  const myRole = members.find((m) => m.userId === session?.user.id)?.role;
  const canManage = myRole === "owner" || myRole === "admin";
  // Creator-only delete: a plain member may delete only what they created
  // (`lib/sync/deletePolicy.ts`). Read straight from the registry's authorship
  // ids at render time, so no request; the server stays the authority.
  const canDeletePath = (path: string, isDir: boolean) =>
    !syncEnabled ||
    canDeleteItem(myRole, () => syncManager.registry.isAuthoredByMe(path, isDir));


  /** Resolve a path (+ kind) to a server share resource, if the vault is synced. */
  function shareTargetForPath(
    path: string,
    isDir: boolean,
    name: string,
  ): ShareTarget | null {
    if (!syncEnabled) return null;
    if (isDir) {
      const id = syncManager.registry.getFolderId(path);
      return id
        ? { resourceType: "folder", resourceId: id, title: name }
        : null;
    }
    const mapping = syncManager.registry.getMapping(path);
    return mapping
      ? { resourceType: "file", resourceId: mapping.docId, title: name }
      : null;
  }

  /** Resolve a tree node to a server share resource, if the vault is synced. */
  function shareTargetFor(node: NodeApi<TreeNode>): ShareTarget | null {
    return shareTargetForPath(node.data.path, node.data.isDir, node.data.name);
  }

  // Two layers, in this order and only this order: sort what nobody arranged,
  // then pin what somebody did. `applyOrder` leaves unranked items in the order
  // it received them, so a folder dragged into place keeps its spot while
  // everything untouched — including that folder's own contents — follows the
  // sort. Flipping these two would make every sort change wipe the arrangement.
  const data = useMemo<TreeNode[]>(() => {
    const level = tree?.children ?? [];
    if (!orderPinned) {
      pinnedMtimes.current.clear();
      return applyOrder(sortTree(level, treeSort, folderSorts), "", itemOrder);
    }
    return applyOrder(
      sortTree(pinModified(level, pinnedMtimes.current), treeSort, folderSorts),
      "",
      itemOrder,
    );
  }, [tree, itemOrder, treeSort, folderSorts, orderPinned]);

  // Assign each sibling group as a unit. Identity hashing keeps colours stable,
  // while the group pass prevents adjacent rows from landing on the same small
  // patch of colour. Nested folders restart the adjacency window because their
  // children are a separate visual list. FOLDERS ONLY: files stay neutral
  // unless someone gives one a colour by hand, so the colour marks the
  // structure instead of turning every row into confetti.
  const automaticColors = useMemo(() => {
    if (!automaticItemColors) return {};
    const owner = session?.user.id ?? "local";
    const vaultIdentity = session?.activeOrganizationId ?? vault?.path ?? "vault";
    return automaticTreeColors(owner, vaultIdentity, data, docIdByPath, itemColors);
  }, [
    automaticItemColors,
    data,
    docIdByPath,
    itemColors,
    session?.activeOrganizationId,
    session?.user.id,
    vault?.path,
  ]);

  // Flatten the (arranged) tree so bulk actions can resolve any path — even a
  // collapsed one — to its node, and so "Select all" knows every path.
  const nodeByPath = useMemo(() => {
    const m = new Map<string, TreeNode>();
    const walk = (ns: TreeNode[]) => {
      for (const n of ns) {
        m.set(n.path, n);
        if (n.children) walk(n.children);
      }
    };
    walk(data);
    return m;
  }, [data]);

  const allSelected = nodeByPath.size > 0 && selected.size === nodeByPath.size;

  // Lazy loading: a folder arrives with an empty `children` placeholder; the
  // first time it's expanded, fetch its real children on demand. Keyed off
  // `childrenLoaded` rather than an empty array, so a folder we've listed and
  // found genuinely empty isn't re-fetched on every expand.
  const onToggle = (id: string) => {
    const node = nodeByPath.get(id);
    if (node?.isDir && node.childrenLoaded !== true) {
      void useStore.getState().loadChildren(id);
    }
    // Arborist applies the fold after this callback; read it next frame.
    requestAnimationFrame(() => setTreeCollapsed(!anyFolderOpen()));
    // Redesign: the folder's children fade in as they appear (redesign.css).
    fadeInChildren(id);
  };

  // A reload of the window keeps the open folders (lib/reloadRestore.ts): the
  // tree names them as the page goes, and opens them again once this vault's
  // tree is back, parents first so every listing has its folder in place.
  useEffect(
    () =>
      setOpenFoldersSource(() =>
        (treeRef.current?.visibleNodes ?? []).filter((n) => n.isInternal && n.isOpen).map((n) => n.id),
      ),
    [],
  );
  const foldersRestoredFor = useRef<string | null>(null);
  useEffect(() => {
    if (!vaultPath || data.length === 0 || foldersRestoredFor.current === vaultPath) return;
    foldersRestoredFor.current = vaultPath;
    const folders = takeFolders(vaultPath);
    if (folders.length === 0) return;
    // No cleanup cancel: each listing changes `data` and re-runs this effect,
    // which must not stop the walk. Leaving the vault is what stops it.
    void (async () => {
      const opened: string[] = [];
      for (const dir of folders) {
        if (useStore.getState().vault?.path !== vaultPath) return;
        const node = useStore.getState().tree ? nodeAt(useStore.getState().tree!, dir) : null;
        if (!node?.isDir) continue;
        if (node.childrenLoaded !== true) {
          try {
            await useStore.getState().loadChildren(dir);
          } catch {
            continue;
          }
        }
        opened.push(dir);
      }
      if (useStore.getState().vault?.path !== vaultPath) return;
      for (const dir of opened) treeRef.current?.open(dir);
      requestAnimationFrame(() => setTreeCollapsed(!anyFolderOpen()));
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vaultPath, data]);

  // Stable: it goes into the row context (`rowShared`), whose identity must
  // only change when a row-visible value does.
  const toggleSelect = useCallback((path: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  function toggleSelectAll() {
    setSelected(allSelected ? new Set() : new Set(nodeByPath.keys()));
  }

  function exitSelect() {
    setSelectMode(false);
    setSelected(new Set());
    setConfirmDelete(false);
  }

  // A destructive delete arms a one-tap confirm; any change to the picks (or
  // leaving the count) disarms it so a stale "Delete N?" can't fire.
  useEffect(() => {
    setConfirmDelete(false);
  }, [selected]);

  // Every pick must be deletable by this user: a mixed selection would leave
  // some items behind with a refusal, so the whole button is disabled instead.
  const bulkDeleteAllowed = [...selected].every((p) =>
    canDeletePath(p, !!nodeByPath.get(p)?.isDir),
  );

  async function bulkDelete() {
    const paths = [...selected];
    const store = useStore.getState();
    setBulkProgress({ done: 0, total: paths.length });
    // Shared with the single-item delete below. It used to be a hand-copied loop
    // that removed the files but never told the server, so every deleted note
    // came back as an empty file on the next registry pull.
    const { registry } = syncManager;
    registry.noteAskedDeletes(paths);
    const { deleted, failed } = await deletePaths(paths, {
      // Pinned to the vault this bulk delete was asked for: every lap after the
      // first runs past an await, and a delete that landed in the vault the user
      // switched to would destroy a same-named file they never selected.
      epoch: store.vault?.epoch,
      deleteDisk: (p, epoch, many) => ipc.deletePath(p, epoch, { deferLinks: many }),
      afterDisk: (epoch) => ipc.flushDeferredLinks(epoch ?? undefined),
      unregister: (p) => syncManager.registry.deletePath(p),
      // Taken for more than one path (see `mutatePaths`): 30 selected
      // notes become ONE request instead of 30, each of which used to re-resolve
      // the permission algebra and broadcast a `registry-changed` that every
      // teammate's app re-pulled the whole vault on. Folders stay on their own
      // single cascading delete, inside `registry.deletePaths`.
      unregisterMany: async (ps) =>
        (await syncManager.registry.deletePaths(ps)).map((o) => ({
          path: o.path,
          ok: o.status === "deleted",
          reason: o.reason,
        })),
      onProgress: (done, total) => setBulkProgress({ done, total }),
    });
    registry.forgetAskedDeletes(failed.map((f) => f.path));
    // A refused delete (offline, or no permission on the server) leaves the item
    // in place everywhere — silence here is what used to read as "it came back".
    if (failed.length > 0 && failed.every((f) => isNotCreatorReason(f.reason))) {
      toast(NOT_CREATOR_MESSAGE, "error");
    } else if (failed.length > 0) {
      toast(
        failed.length === 1
          ? `Couldn't delete "${failed[0].path}": ${failed[0].reason}`
          : `Couldn't delete ${failed.length} items: ${failed[0].reason}`,
        "error",
      );
    }
    let order = store.itemOrder;
    for (const p of deleted) {
      order = removeFromOrder(order, p);
      if (
        openNote &&
        (openNote.path === p || openNote.path.startsWith(p + "/"))
      ) {
        store.closeNote();
      }
    }
    store.pruneTabs(deleted);
    store.setItemOrder(order);
    await refreshAll();
    setBulkProgress(null);
    exitSelect();
  }

  /**
   * Whether the selection bar's Unlock has anything to do: at least one
   * selected row carries a legacy lock row of its own. Locks can no longer be
   * created from the UI, so the button only exists to clear old ones.
   */
  const bulkUnlockUseful = [...selected].some((p) => {
    const n = nodeByPath.get(p);
    const target = n ? shareTargetForPath(p, n.isDir, n.name) : null;
    return !!target && locks.some((l) => isRemovableLock(l) && shareResourceId(l) === target.resourceId);
  });

  async function bulkUnlock() {
    const store = useStore.getState();
    for (const p of selected) {
      const n = nodeByPath.get(p);
      if (!n) continue;
      const target = shareTargetForPath(p, n.isDir, n.name);
      if (!target) continue;
      const lock = locks.find((l) => isRemovableLock(l) && shareResourceId(l) === target.resourceId);
      if (!lock) continue;
      try {
        await store.removeLock(lock.id);
      } catch (e) {
        console.error("bulk unlock failed", p, e);
      }
    }
    exitSelect();
  }

  useEffect(() => {
    const close = () => {
      setMenu(null);
      setSortOpen(false);
    };
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, []);

  /**
   * Open the context menu scoped to the vault ROOT, from a right-click on the
   * tree's blank space.
   *
   * A null node is the whole of what makes it a root menu: every node-specific
   * item is already gated on `menu.node`, and `menuDir` already falls back to
   * `""` (the vault root) without one — which also means the frozen-root
   * refusal (`menuCreateBlocked`) applies here for free.
   *
   * The sort popover closes first for the same reason its own opener closes
   * this menu: the two are separate floating layers and only one should be up.
   * Re-opening while a menu is already showing is just another `setMenu`, so
   * the placement effect re-measures at the new cursor.
   */
  function openRootMenu(x: number, y: number) {
    setSortOpen(false);
    setMenu({ x, y, node: null });
  }

  // Measure the menu, then decide where it actually goes. This has to be a
  // LAYOUT effect: it runs (and the re-render it schedules runs) before the
  // browser paints, so the menu is never visibly drawn at the unplaced position.
  // The `rise-in` animation only translates, so the measured box is the real one.
  useLayoutEffect(() => {
    if (!menu) {
      setMenuPos(null);
      return;
    }
    const el = menuRef.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    setMenuPos(
      placeMenu(
        { x: menu.x, y: menu.y, flipY: menu.flipY },
        { width: box.width, height: box.height },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    );
  }, [menu]);

  async function refreshAll() {
    await useStore.getState().refreshTree();
    await useStore.getState().refreshTitles();
  }

  /**
   * Send what an import brought in: ask for a sync pass now. The pass makes the
   * new folders first and sends the notes together, under their local ids.
   * Registered here one by one, notes reached the server before their folder
   * and were refused. No-op when sync is off.
   */
  function sendImported() {
    if (useStore.getState().syncEnabled) syncManager.handleRegistryChanged("import");
  }

  /**
   * Announce an outcome. Was a pill local to this component; now the shared
   * toast, so an import result and (say) an export failure speak the same
   * language and stack in the same corner instead of the sidebar owning a
   * private notification surface nothing else could reach.
   */
  const flashStatus = toast;

  // Import OS files/folders dropped onto the sidebar. Tauri intercepts the OS
  // drag-drop (the webview never sees an HTML5 drop) and hands us absolute
  // paths + a physical cursor position; we scope it to the tree and route the
  // drop into the folder under the pointer (or the vault root).
  // An HTML5 drag started anywhere in the app (selecting text in the editor and
  // dragging it, say) is, at the OS level, a drag session over this same window
  // — so Tauri reports it as `enter`/`over` exactly like a file from Finder, and
  // the sidebar would throw up its "drop files here" frame for it. Only a drag
  // from OUTSIDE should light that, so in-app drags are flagged here and the
  // listener below skips them. A ref, because that listener is registered once
  // and closes over its scope. (The tree's own reordering no longer uses HTML5
  // drag at all — see the pointer-drag block further down.)
  useEffect(() => {
    const start = () => {
      rowDrag.current = true;
    };
    const end = () => {
      rowDrag.current = false;
    };
    window.addEventListener("dragstart", start, true);
    // `dragend` ends a drag that started; the rest are belt-and-braces for one
    // that never did. A stuck flag would swallow real file drops, so
    // over-clearing is strictly the safer error — every clear is idempotent.
    for (const ev of ["dragend", "drop", "mouseup", "pointerup", "blur"]) {
      window.addEventListener(ev, end, true);
    }
    return () => {
      window.removeEventListener("dragstart", start, true);
      for (const ev of ["dragend", "drop", "mouseup", "pointerup", "blur"]) {
        window.removeEventListener(ev, end, true);
      }
    };
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    const insideTree = (
      px: number,
      py: number,
    ): { x: number; y: number } | null => {
      // Physical px to page px, the app zoom included (lib/appZoom.ts).
      const x = physicalToCss(px);
      const y = physicalToCss(py);
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return null;
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom)
        return null;
      return { x, y };
    };
    void (async () => {
      const un = await getCurrentWebview().onDragDropEvent(async (event) => {
        // Our own row drag, reported to us as if it came from the OS. Ignore it
        // outright — including the `drop`, whose `paths` are empty anyway, so
        // reacting could only ever mean flashing the frame or a stray import.
        if (rowDrag.current) return;
        // A page on top takes this drop itself (Skills: a .zip or .skill).
        if (fileDropsClaimed()) {
          setDropActive(false);
          return;
        }
        const p = event.payload;
        // Measured once per drag: the window may have moved to another screen
        // or been zoomed since the last one.
        if (p.type === "enter") await measurePhysicalPerCss();
        if (p.type === "enter" || p.type === "over") {
          const at = insideTree(p.position.x, p.position.y);
          setDropActive(at !== null);
          // Light the folder it would land in, as a drag inside the tree does.
          setDropInto(at ? folderAtClientPoint(at.x, at.y) || null : null);
        } else if (p.type === "leave") {
          setDropActive(false);
          setDropInto(null);
        } else if (p.type === "drop") {
          setDropActive(false);
          setDropInto(null);
          if (!p.paths?.length) return;
          const pt = insideTree(p.position.x, p.position.y);
          // Dropped onto the open note (outside the tree, an editable editor is
          // live) → attach the files INTO that note's content rather than
          // importing them as sidebar entries.
          if (!pt && activeNoteEditable()) {
            // Per file, not per drop: one refusal (an oversize video — see
            // `attachments.ts saveAttachment`, which raises its own toast) must
            // not throw away the four files dropped alongside it.
            const embeds: string[] = [];
            let failed = 0;
            for (const path of p.paths) {
              try {
                embeds.push(await embedDroppedFile(path));
              } catch (e) {
                failed++;
                console.error("attach (drop) failed", path, e);
              }
            }
            if (embeds.length > 0) {
              insertIntoActiveNote(embeds.join("\n"));
              await refreshAll();
            }
            // The size gate speaks for itself; only say something when the
            // failure had no voice of its own.
            if (failed > 0 && embeds.length === 0) {
              flashStatus("Couldn't attach file", "error");
            }
            return;
          }
          // Otherwise it's an import: into the folder row under the pointer,
          // else the vault root (over a note, empty space, or the main area
          // with no note open). Same import the menu uses — files or whole folders.
          const dest = pt ? folderAtClientPoint(pt.x, pt.y) : "";
          // Read fresh: this listener is registered once, so the render's own
          // view of locks and the root latch would be the first frame's.
          const refused = createBlockReasonFor(useStore.getState(), dest);
          if (refused) {
            toast(refused, "error");
            return;
          }
          try {
            const summary = await runImport(
              dest,
              p.paths,
              useStore.getState().vault?.epoch,
            );
            await refreshAll();
            sendImported();
            announceImport(summary);
            // A single openable file dropped on the empty main area → open it.
            if (
              !pt &&
              summary.imported.length === 1 &&
              isOpenable(summary.imported[0])
            ) {
              await useStore.getState().openNoteByPath(summary.imported[0]);
            }
          } catch (e) {
            console.error("import (drop) failed", e);
            flashStatus("Import failed", "error");
          }
        }
      });
      if (cancelled) un();
      else unlisten = un;
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // An import a quit interrupted goes on when its vault is open again.
  const importEpoch = vault?.epoch;
  useEffect(() => {
    if (importEpoch === undefined) return;
    void resumeImports(importEpoch).then(
      async (copied) => {
        if (!copied) return;
        await refreshAll();
        sendImported();
      },
      (e) => console.warn("could not go on with an import", e),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [importEpoch]);

  /** Pick files and import them into `dir` (vault-relative; "" = root). */
  async function importFilesInto(dir: string) {
    setMenu(null);
    if (rootBlocked(dir)) return;
    try {
      // Captured BEFORE the native picker — the longest await in the app, and
      // `dir` came from the tree that was on screen when it opened.
      const epoch = useStore.getState().vault?.epoch;
      const sources = await ipc.pickFiles();
      if (!sources || sources.length === 0) return;
      const summary = await runImport(dir, sources, epoch);
      await refreshAll();
      sendImported();
      announceImport(summary);
    } catch (e) {
      console.error("import files failed", e);
      flashStatus("Import failed", "error");
    }
  }

  /** Pick a folder and import it into `dir`. */
  async function importFolderInto(dir: string) {
    setMenu(null);
    if (rootBlocked(dir)) return;
    try {
      const epoch = useStore.getState().vault?.epoch; // before the dialog
      const src = await ipc.pickFolder();
      if (!src) return;
      const summary = await runImport(dir, [src], epoch);
      await refreshAll();
      sendImported();
      announceImport(summary);
    } catch (e) {
      console.error("import folder failed", e);
      flashStatus("Import failed", "error");
    }
  }

  /**
   * Show one note/folder in the OS file manager.
   *
   * Notes really are files on disk — that's the product — so being able to get
   * to one from the sidebar is the shortest bridge between the app and the rest
   * of the machine. The absolute path is the vault root joined with the
   * vault-relative path the tree already knows.
   */
  async function revealNode(node: NodeApi<TreeNode>) {
    setMenu(null);
    const root = useStore.getState().vault?.path;
    if (!root) return;
    try {
      await ipc.revealInFileManager(`${root}/${node.data.path}`);
    } catch (e) {
      console.error("reveal failed", e);
      toast("Couldn't open that in the file manager", "error");
    }
  }

  /**
   * Open the vault's own folder — the root menu's counterpart to `revealNode`,
   * and the same thing the sidebar header's button does.
   *
   * `openInFileManager`, deliberately not `revealInFileManager`: opening the
   * vault means stepping INSIDE the folder to see the notes, where revealing
   * would select it in its parent. The two helpers have mirrored fallback
   * orders for that reason (see `lib/ipc.ts`), and this one's fallback is what
   * covers a vault living on an external volume.
   */
  async function openVaultRoot() {
    setMenu(null);
    const root = useStore.getState().vault?.path;
    if (!root) return;
    try {
      await ipc.openInFileManager(root);
    } catch (e) {
      console.error("open vault failed", e);
      toast("Couldn't open that in the file manager", "error");
    }
  }

  /** Export a node: a folder → chosen destination dir; a note → Save dialog. */
  async function exportNode(node: NodeApi<TreeNode>) {
    setMenu(null);
    try {
      const epoch = useStore.getState().vault?.epoch; // before the dialog
      const dest = node.data.isDir
        ? await ipc.pickFolder()
        : await ipc.saveFile(basename(node.data.path));
      if (!dest) return;
      // Pinned so a switch during the dialog can't export the OTHER vault's notes
      // to the destination the user chose for this one.
      await ipc.exportPath(node.data.path, dest, epoch);
      // Export writes outside the vault, so nothing in the app changes to show it
      // worked. Silence here read as "the menu item is broken"; a whole folder
      // export can also take a while, and this is the only sign it finished.
      flashStatus(`Exported ${basename(node.data.path)}`);
    } catch (e) {
      console.error("export failed", e);
      flashStatus("Export failed", "error");
    }
  }

  const onActivate = (node: NodeApi<TreeNode>) => {
    // In select mode a file click picks it (folders expand via the row / pick
    // via their checkbox) instead of opening the note.
    if (selectModeRef.current) {
      if (!node.data.isDir) toggleSelect(node.data.path);
      return;
    }
    if (!node.data.isDir) {
      // One gate, the registry's: notes/pages render in the editor, everything
      // else opens the viewer its format names — at worst the file card. A type
      // the sidebar surfaces but nothing opened used to be a DEAD CLICK, which
      // is exactly how `.txt`, `.markdown`, `.mdx` and `.canvas` behaved.
      if (isOpenable(node.data.path)) {
        void useStore.getState().openNoteByPath(node.data.path);
      }
    }
  };

  const onRename = async ({
    id,
    name,
    node,
  }: {
    id: string;
    name: string;
    node: NodeApi<TreeNode>;
  }) => {
    const oldPath = node.data.path;
    const dir = parentDir(oldPath);
    let newName = name.trim();
    if (!newName || newName === basename(oldPath)) return;
    // Re-attach the file's real extension. Notes/pages hide it in the rename
    // input; other file types show it, so only append when it's missing.
    if (!node.data.isDir) {
      const ext = basename(oldPath).match(/\.[^./\\]+$/)?.[0] ?? "";
      if (ext && !newName.toLowerCase().endsWith(ext.toLowerCase())) {
        newName = `${newName}${ext}`;
      }
    }
    const newPath = dir ? `${dir}/${newName}` : newName;
    if (newPath === oldPath) return;
    const blocked = renameBlockedReason(oldPath, node.data.isDir);
    if (blocked) {
      toast(blocked, "error");
      return;
    }
    try {
      // Epoch-pinned like the bulk move below: this runs across awaits, so a vault
      // switch mid-rename must be refused by Rust rather than applied over there.
      await ipc.renamePath(oldPath, newPath, useStore.getState().vault?.epoch);
      // Propagate the rename/move to the server (folder subtree or single note;
      // doc_ids are preserved) so teammates see it live.
      try {
        const res = syncEnabled
          ? await syncManager.registry.moveOnServer(oldPath, newPath)
          : { ok: true as const };
        if (!res.ok && res.refused) {
          // The server said no (access changed since the padlocks were read):
          // put the old name back, never leave a copy it doesn't know about.
          if (await syncManager.registry.revertRefusedMove(oldPath, newPath)) {
            toast(renameRefusedMessage(oldPath, node.data.isDir, res.code, res.status), "error");
            await refreshAll();
            return;
          }
        }
      } catch (e) {
        console.warn("[sync] renamePath failed", oldPath, e);
      }
      // Keep the item's rank (and its subtree's arrangement) across the rename.
      const store = useStore.getState();
      store.setItemOrder(renameInOrder(store.itemOrder, oldPath, newPath));
      store.remapTabs(oldPath, newPath);
      if (
        openNote &&
        (openNote.path === oldPath || openNote.path.startsWith(oldPath + "/"))
      ) {
        const updated = openNote.path.replace(oldPath, newPath);
        await useStore.getState().openNoteByPath(updated);
      }
      await refreshAll();
    } catch (e) {
      console.error("rename failed", e);
    }
    void id;
  };

  const applyMove = async (
    dragIds: string[],
    destDir: string,
    index: number,
  ) => {
    // dragIds are node ids === current paths. Their paths after the drop only
    // change when the parent folder changes (a reorder keeps the same path).
    const from = dragIds;
    // Dragging something OUT to a frozen root is a root create by another name.
    // Reordering things already at the root is fine — the shape doesn't change.
    if (destDir === "" && rootFrozen && dragIds.some((p) => p.includes("/"))) {
      toast(
        "This vault's root is frozen. Drop this inside a folder.",
        "error",
      );
      return;
    }
    const to = from.map((p) => {
      const dest = destDir ? `${destDir}/${basename(p)}` : basename(p);
      return dest;
    });
    // A move the server would refuse (an item this person can only view or
    // didn't create, or a folder they can't add to) is stopped with the reason
    // before anything changes, the arrangement included.
    for (let i = 0; i < from.length; i++) {
      if (from[i] === to[i]) continue;
      const blocked = renameBlockedReason(from[i], !!nodeByPath.get(from[i])?.isDir, destDir);
      if (blocked) {
        toast(blocked, "error");
        return;
      }
    }

    // 1) Persist the arrangement first so a same-folder reorder feels instant
    //    (no disk change, no round-trip). Cross-folder drops snap into place
    //    after the tree refresh below re-materializes the moved paths.
    const store = useStore.getState();
    const destChildren = childrenAt(data, destDir);
    const siblings = destChildren.map((n) => n.path);
    // Folder-ness of every path the new order can mention: the destination's own
    // children, plus the dragged items under their POST-drop paths (on a
    // cross-folder drop they aren't among the destination's children yet).
    const dirPaths = new Set<string>([
      ...destChildren.filter((n) => n.isDir).map((n) => n.path),
      ...from.flatMap((p, i) => (nodeByPath.get(p)?.isDir ? [to[i]] : [])),
    ]);
    const isDir = (p: string) => dirPaths.has(p);
    let order = store.itemOrder;
    for (let i = 0; i < from.length; i++) {
      if (from[i] !== to[i]) order = moveSubtreeOrder(order, from[i], to[i]);
    }
    order = {
      ...order,
      [destDir]: narrowPins(
        computeReorder(siblings, from, to, index),
        isDir,
        to,
        ownValue(store.itemOrder, destDir),
      ),
    };
    store.setItemOrder(order);

    // 2) Apply cross-folder moves on disk (a pure reorder has from === to).
    // Epoch-pinned for the same reason as `bulkDelete` — this is a loop of writes
    // across awaits, so it must stay bound to the vault the drop happened in.
    const moveEpoch = store.vault?.epoch;
    let movedOnDisk = false;
    for (let i = 0; i < from.length; i++) {
      if (from[i] === to[i]) continue;
      try {
        await ipc.renamePath(from[i], to[i], moveEpoch);
        try {
          const res = syncEnabled
            ? await syncManager.registry.moveOnServer(from[i], to[i])
            : { ok: true as const };
          if (!res.ok && res.refused && (await syncManager.registry.revertRefusedMove(from[i], to[i]))) {
            toast(
              renameRefusedMessage(from[i], !!nodeByPath.get(from[i])?.isDir, res.code, res.status),
              "error",
            );
            movedOnDisk = true;
            continue;
          }
        } catch (e) {
          console.warn("[sync] move propagate failed", from[i], e);
        }
        movedOnDisk = true;
        useStore.getState().remapTabs(from[i], to[i]);
        if (
          openNote &&
          (openNote.path === from[i] || openNote.path.startsWith(from[i] + "/"))
        ) {
          await useStore
            .getState()
            .openNoteByPath(openNote.path.replace(from[i], to[i]));
        }
      } catch (e) {
        console.error("move failed", e);
      }
    }
    if (movedOnDisk) await refreshAll();
  };

  // ---- Reordering by hand (a pointer drag, deliberately not HTML5 DnD) ------
  //
  // react-arborist reorders via react-dnd's HTML5 backend, and inside a Tauri
  // webview that can never complete: wry's `performDragOperation` returns YES
  // and skips `super` whenever its drag-drop handler claims the event, and
  // tauri-runtime-wry's handler claims EVERY event unconditionally. So WKWebView
  // never dispatches `drop` to the page, `onMove` never fires, and a dragged row
  // just springs back. Turning the window's `dragDropEnabled` off would fix that
  // and break the thing it exists for — dropping files in from Finder, which
  // needs real filesystem paths the DataTransfer API will not give us.
  //
  // So the tree's own drag is done with pointer events, which nothing intercepts.
  // The drop still lands in `applyMove`, so the ordering rules (and their tests)
  // are shared with every other path.

  /** How far the pointer must travel before a press becomes a drag, in px. */
  const DRAG_THRESHOLD = 4;

  // The armed press: a row is under the finger but hasn't moved far enough yet.
  const probe = useRef<{ path: string; x: number; y: number } | null>(null);
  const [drag, setDrag] = useState<{ path: string } | null>(null);
  // The folder a drop would land INSIDE, when the pointer is over one. This is
  // the only per-move value that goes through React, and it changes about once
  // per folder rather than once per pixel.
  const [dropInto, setDropInto] = useState<string | null>(null);
  // The insertion line is moved by writing its transform directly. Routing it
  // through state instead would re-render every row in the tree on every
  // pointermove — which is what made the drag feel shaky rather than tracked.
  const lineRef = useRef<HTMLDivElement | null>(null);
  // These refs are the AUTHORITY during a drag; the state above is only its
  // render. Pointer events arrive faster than React re-renders, so a ref
  // assigned at render time would still read `null` on the move right after
  // the one that started the drag. Written by hand, beside each setState.
  const dropAtRef = useRef<DropAt>(null);
  const dragRef = useRef<string | null>(null);

  /** A path may not be dropped into itself or anywhere under itself. */
  const wouldSwallowItself = (moving: string, destDir: string) =>
    destDir === moving || destDir.startsWith(moving + "/");

  /**
   * Resolve a pointer position to a drop. Rows are hit-tested through the DOM
   * rather than by arithmetic on `rowHeight`, because the list is virtualized
   * and scrolled — the DOM already knows exactly which row is where.
   *
   * A row's top and bottom quarters mean "put it between these two"; a folder's
   * middle half means "put it inside". Files have no inside, so their middle
   * band reads as "after this file" — the whole row stays a usable target.
   *
   * The folder band is HYSTERETIC: easy to leave (0.28–0.72 to enter) but held
   * until 0.18–0.82 once you're in it. Without that, a hand resting on the
   * boundary flickers between "inside this folder" and "above it" several times
   * a second, which is the single thing that makes a drag feel unreliable.
   */
  function planDrop(moving: string, clientX: number, clientY: number): DropAt {
    const container = containerRef.current;
    if (!container) return null;
    const box = container.getBoundingClientRect();
    if (clientX < box.left || clientX > box.right) return null;
    if (clientY < box.top) return null;

    // Rows are measured, not hit-tested. `elementFromPoint` looked obvious and
    // was the bug: a `.tree-row` is only as tall as its content, while the slot
    // arborist positions it in is `rowHeight` tall, so there is a dead band
    // between every pair of rows. Sweeping the pointer up the list crossed one
    // of those on the way to each new row, the hit test came back empty, and
    // the "nothing under the pointer" branch threw the line to the bottom of
    // the tree — the line appearing to leap to the end at random.
    //
    // Measuring instead means every pixel of the list belongs to exactly one
    // row, so the target changes once per row and never blinks elsewhere.
    const rows = Array.from(
      container.querySelectorAll<HTMLElement>(".tree-row"),
    );
    const rects = rows.map((el) => el.getBoundingClientRect());
    if (!rows.length) {
      return { kind: "line", destDir: "", index: 0, top: 0, indent: 0 };
    }

    let hit = -1;
    for (let i = 0; i < rects.length; i++) {
      if (clientY >= rects[i].top && clientY < rects[i].bottom) {
        hit = i;
        break;
      }
    }
    if (hit < 0) {
      // Genuinely past the last row: append to the vault root. That is the only
      // drop with no row of its own, and it still has to work.
      const last = rects[rects.length - 1];
      if (clientY >= last.bottom) {
        const roots = childrenAt(data, "");
        return {
          kind: "line",
          destDir: "",
          index: roots.length,
          top: last.bottom - box.top,
          indent: 0,
        };
      }
      // Otherwise the pointer is above the first row or in a dead band between
      // two: hand it to the nearest row by centre, so the gap belongs to the
      // row it looks like it belongs to.
      let best = 0;
      let bestDist = Infinity;
      for (let i = 0; i < rects.length; i++) {
        const d = Math.abs(clientY - (rects[i].top + rects[i].height / 2));
        if (d < bestDist) {
          bestDist = d;
          best = i;
        }
      }
      hit = best;
    }

    const row = rows[hit];
    const r = rects[hit];
    const path = row.dataset.treePath ?? "";
    const isDir = row.dataset.treeIsdir === "1";
    // Clamped: a pointer in a dead band sits slightly outside the row it was
    // assigned to, and an unclamped fraction there reads as a wild -0.3 / 1.4.
    const frac = Math.min(1, Math.max(0, (clientY - r.top) / r.height));
    const parent = parentDir(path);
    const siblings = childrenAt(data, parent).map((n) => n.path);
    const at = siblings.indexOf(path);
    const lineIndent = r.left - box.left + 16;

    const held = dropAtRef.current;
    const holding = held?.kind === "into" && held.destDir === path;
    const lo = holding ? 0.18 : 0.28;
    if (isDir && frac > lo && frac < 1 - lo) {
      return wouldSwallowItself(moving, path)
        ? null
        : { kind: "into", destDir: path };
    }
    const after = frac >= 0.5;
    if (wouldSwallowItself(moving, parent)) return null;
    return {
      kind: "line",
      destDir: parent,
      index: at < 0 ? siblings.length : at + (after ? 1 : 0),
      top: (after ? r.bottom : r.top) - box.top,
      indent: lineIndent,
    };
  }

  /** Arm a press. It only becomes a drag once the pointer actually travels.
   *  Stable (ref write only) so the row context it rides in stays put. */
  const beginProbe = useCallback((path: string, x: number, y: number) => {
    probe.current = { path, x, y };
  }, []);

  // One window-level listener pair for the whole tree, live only while a press
  // is armed or a drag is running. Window scope because the pointer routinely
  // leaves the row — and often the sidebar — mid-drag.
  useEffect(() => {
    const move = (e: PointerEvent) => {
      const p = probe.current;
      if (!p) return;
      if (!dragRef.current) {
        if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < DRAG_THRESHOLD)
          return;
        if (!nodeByPath.has(p.path)) return;
        dragRef.current = p.path;
        setDrag({ path: p.path });
        containerRef.current?.classList.add("row-dragging");
      }
      const next = planDrop(p.path, e.clientX, e.clientY);
      if (sameDrop(next, dropAtRef.current)) return;
      const wasInto =
        dropAtRef.current?.kind === "into" ? dropAtRef.current.destDir : null;
      dropAtRef.current = next;
      // The line: moved by hand, so it glides between slots (CSS transitions the
      // transform) without React touching a single row.
      const line = lineRef.current;
      if (line) {
        if (next?.kind === "line") {
          line.style.transform = `translateY(${next.top - 1}px)`;
          line.style.left = `${next.indent}px`;
          line.style.opacity = "1";
        } else {
          line.style.opacity = "0";
        }
      }
      // The folder highlight is the one thing React still owns — it changes per
      // folder, not per pixel.
      const nowInto = next?.kind === "into" ? next.destDir : null;
      if (nowInto !== wasInto) setDropInto(nowInto);
    };
    /** Tear the drag down without committing it. */
    const clear = () => {
      probe.current = null;
      dragRef.current = null;
      dropAtRef.current = null;
      containerRef.current?.classList.remove("row-dragging");
      if (lineRef.current) lineRef.current.style.opacity = "0";
      setDrag(null);
      setDropInto(null);
    };
    const up = () => {
      const p = probe.current;
      const plan = dropAtRef.current;
      const dragging = dragRef.current;
      clear();
      // A press that never travelled is a click; the row's own onClick has it.
      if (!dragging) return;
      // A press that DID travel is not. If it happens to end over the row it
      // started on, the browser still fires a click there — which would toggle
      // the folder you just finished moving. Swallow exactly that one.
      const swallow = (ev: MouseEvent) => {
        ev.stopPropagation();
        ev.preventDefault();
      };
      window.addEventListener("click", swallow, true);
      setTimeout(() => window.removeEventListener("click", swallow, true), 0);
      if (!p || !plan) return;
      const index =
        plan.kind === "into"
          ? childrenAt(data, plan.destDir).length
          : plan.index;
      void applyMove([p.path], plan.destDir, index);
    };
    const cancel = (e: KeyboardEvent) => {
      if (e.key === "Escape" && dragRef.current) clear();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    window.addEventListener("keydown", cancel);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      window.removeEventListener("keydown", cancel);
    };
    // `data`/`nodeByPath` are read through the closure and change as the tree
    // does; re-binding on each is cheaper than the staleness bugs otherwise.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, nodeByPath]);

  /**
   * "Show me this path" — the one reveal mechanism (store `requestReveal`).
   * Expand every folder above it, scroll it into view, optionally open its
   * inline rename box, and pulse the row once. Lives here because the arborist
   * handle does, and lazily-listed children must be loaded in ancestor order
   * before arborist has the row at all.
   *
   * Never `tree.select(path)`: arborist selection is unused (the `<Tree>` takes
   * no `selection` prop) and the row highlight comes from
   * `RowShared.selectedPath`.
   */
  const revealRequest = useStore((s) => s.revealRequest);
  useEffect(() => {
    if (!revealRequest) return;
    const { path, edit } = revealRequest;
    let cancelled = false;
    void (async () => {
      // Ancestor order, because `setChildrenAt` can only place a listing under
      // a folder node that already exists. Folders already listed are skipped —
      // the same `childrenLoaded` guard `onToggle` uses. Without it every open
      // re-listed every ancestor and committed a fresh `tree` per level, and
      // each of those re-sorted and re-rendered the whole sidebar mid-click.
      for (const dir of ancestorPaths(path)) {
        if (cancelled) return;
        const root = useStore.getState().tree;
        if (root && nodeAt(root, dir)?.childrenLoaded === true) continue;
        try {
          await useStore.getState().loadChildren(dir);
        } catch {
          // An unreadable folder just leaves the reveal short.
        }
      }
      if (cancelled) return;
      // rAF retry: a refresh only SCHEDULES the re-render, so the row may not be
      // in arborist's data yet. 30 frames (~500ms) is the budget the old
      // `beginRename` used; the folder listings are already awaited above, so it
      // only has to cover React's render.
      //
      // The gate is the STORE tree, not `tree.get(path)`: arborist's `get` only
      // knows VISIBLE rows, so a note inside a collapsed folder is "missing" until
      // that folder opens — gating on it meant a reveal into a closed folder gave
      // up every time. `openParents`/`scrollTo` search the whole tree, and
      // `scrollTo` waits for the row to become visible before scrolling to it.
      const land = (tries = 0) => {
        if (cancelled) return;
        const tree = treeRef.current;
        const known = treeHasPath(useStore.getState().tree, path);
        if (tree && known) {
          const t = tree; // narrowed copy for the closure below
          // Was the row already on screen before we touched anything? Then the
          // user is looking at it (they probably clicked it), the selection
          // highlight is the whole signal, and a pulse would only make the row
          // it was just clicked on blink. `idToIndex` covers rows whose parents
          // are open; the start/stop indices are react-window's viewport.
          const idx = t.idToIndex[path];
          const wasOnScreen =
            idx != null && idx >= t.visibleStartIndex && idx <= t.visibleStopIndex;
          t.openParents(path);
          // Let the expansion commit and its rows start their `top` glide before
          // the list scrolls, so the camera and the layout move on one clock
          // rather than the scroll jumping into a half-settled list. "smart"
          // leaves an already-visible row alone and otherwise scrolls the least
          // distance that brings it into view.
          requestAnimationFrame(() => {
            if (cancelled) return;
            void t.scrollTo(path, "smart")?.then(() => {
              if (cancelled) return;
              // Only a visible row can be edited, so this waits for the scroll.
              if (edit) void t.edit(path);
              if (wasOnScreen) return;
              useStore.getState().setRevealedPath(path);
              window.setTimeout(() => {
                if (useStore.getState().revealedPath === path) {
                  useStore.getState().setRevealedPath(null);
                }
              }, REVEAL_PULSE_MS);
            });
          });
          return;
        }
        if (tries < 30) requestAnimationFrame(() => land(tries + 1));
      };
      land();
    })();
    return () => {
      cancelled = true;
    };
  }, [revealRequest]);

  /**
   * Why a create/import into `dir` would be refused, or null: the root freeze
   * latch, or a folder this person can only view (the same padlock the row
   * shows; `lib/createGate.ts`). Unknown access allows.
   */
  /** Why renaming/moving `path` (into `destDir`) would be refused, or null. */
  function renameBlockedReason(path: string, isDir: boolean, destDir?: string): string | null {
    return renameBlockReason({
      path,
      isDir,
      destDir,
      syncEnabled,
      rootFrozen,
      canCreateRoot,
      canChangeOwnAccess: canChangeOwnAccess(myRole, hasBillingLapsedLock(locks)),
      lockedForCaller: (p) => lockBlocksCaller(lockByPath, p),
      role: myRole,
      authoredByMe: () => syncManager.registry.isAuthoredByMe(path, isDir),
    });
  }

  // Stable for the rows' shared context (a new identity per render would
  // re-render every row); always calls the latest closure.
  const renameBlockedRef = useRef(renameBlockedReason);
  renameBlockedRef.current = renameBlockedReason;
  const renameBlocked = useCallback(
    (path: string, isDir: boolean) => renameBlockedRef.current(path, isDir),
    [],
  );

  function createBlockedReason(dir: string): string | null {
    return createBlockReason({
      dir,
      rootFrozen,
      syncEnabled,
      canCreateRoot,
      canChangeOwnAccess: canChangeOwnAccess(myRole, hasBillingLapsedLock(locks)),
      lockedForCaller: (path) => lockBlocksCaller(lockByPath, path),
    });
  }

  /**
   * Refuse a create/import the server would refuse, with the reason in a toast.
   *
   * Client-side first, purely so the user gets a sentence instead of a file
   * that never syncs. The server enforces the same rules and is the authority.
   */
  function rootBlocked(dir: string): boolean {
    const reason = createBlockedReason(dir);
    if (!reason) return false;
    toast(reason, "error");
    return true;
  }

  async function createUniqueFolder(dir: string) {
    if (rootBlocked(dir)) return;
    let name = "New Folder";
    for (let i = 0; i < 50; i++) {
      const candidate = i === 0 ? name : `${name} ${i}`;
      try {
        const path = await ipc.createFolder(dir, candidate);
        // Push the folder to the server immediately so teammates see it live and
        // it can be shared. A subsequent rename propagates via onRename.
        try {
          await syncManager.registry.registerFolder(path, candidate);
        } catch (e) {
          console.warn("[sync] registerFolder failed", path, e);
        }
        await refreshAll();
        // Straight into rename mode, through the same reveal path a new note
        // takes (the effect above waits out both the folder listings and
        // arborist's render).
        useStore.getState().requestReveal(path, { edit: true });
        return;
      } catch {
        // taken → next
      }
    }
  }

  async function handleDelete(node: NodeApi<TreeNode>) {
    const store = useStore.getState();
    // Same helper as `bulkDelete`, including the epoch pin this call was missing:
    // an unpinned delete that lands after a vault switch destroys a same-named
    // file in a vault the user wasn't even looking at.
    const { registry } = syncManager;
    registry.noteAskedDeletes([node.data.path]);
    const { deleted, failed } = await deletePaths([node.data.path], {
      epoch: store.vault?.epoch,
      deleteDisk: (p, epoch) => ipc.deletePath(p, epoch),
      unregister: (p) => syncManager.registry.deletePath(p),
    });
    registry.forgetAskedDeletes(failed.map((f) => f.path));
    if (failed.length > 0 && isNotCreatorReason(failed[0].reason)) {
      toast(NOT_CREATOR_MESSAGE, "error");
    } else if (failed.length > 0) {
      toast(
        `Couldn't delete "${failed[0].path}": ${failed[0].reason}`,
        "error",
      );
    }
    if (deleted.length === 0) return;
    store.setItemOrder(removeFromOrder(store.itemOrder, node.data.path));
    store.pruneTabs([node.data.path]);
    if (
      openNote &&
      (openNote.path === node.data.path ||
        openNote.path.startsWith(node.data.path + "/"))
    ) {
      store.closeNote();
    }
    await refreshAll();
  }

  const menuDir = menu?.node
    ? menu.node.data.isDir
      ? menu.node.data.path
      : parentDir(menu.node.data.path)
    : "";
  // Create/import from this menu would be refused: a frozen root, or a folder
  // this person can only view.
  const menuBlockReason = menu ? createBlockedReason(menuDir) : null;
  const menuCreateBlocked = menuBlockReason != null;
  const menuCreateHint =
    menuBlockReason === ROOT_FROZEN_MESSAGE ? ROOT_FROZEN_HINT : (menuBlockReason ?? undefined);
  // The header's New note / New folder create at the top level.
  const rootBlockReason = createBlockedReason("");
  const rootCreateHint = rootBlockReason === ROOT_FROZEN_MESSAGE ? ROOT_FROZEN_HINT : rootBlockReason;
  const navigationGroups: ("dashboard" | "pin" | "home")[] = ["dashboard"];
  if (menu?.node && (menu.node.data.isDir || isNoteExt(menu.node.data.path))) {
    navigationGroups.push("pin");
    if (!menu.node.data.isDir) navigationGroups.push("home");
  }
  const navigationActions = (kind: "dashboard" | "pin" | "home"): { label: string; run: () => void; checked?: boolean }[] => {
    if (kind === "dashboard") return [
      { label: "New dashboard…", run: () => requestNewDashboard() },
      { label: "Add dashboard link…", run: () => requestNewDashboard("link") },
    ];
    if (!menu?.node) return [];
    const { path, isDir } = menu.node.data;
    const state = useStore.getState();
    const docId = state.titles.find((note) => note.path === path)?.id;
    const orgId = syncEnabled ? session?.activeOrganizationId : null;
    const appearance = orgId ? state.vaultAppearance[orgId] : undefined;
    const fail = (error: unknown) => toast(error instanceof Error ? error.message : String(error), "error");
    if (kind === "pin") {
      const key = isDir ? pinKey({ kind: "folder", path }) : docId ? pinKey({ kind: "note", docId }) : null;
      const personal = key && state.personalPins.some((pin) => pinKey(pin) === key);
      const shared = key && appearance?.pinnedItems?.some((pin) => pinKey(pin) === key);
      return [
        { label: "For me", checked: !!personal, run: () => void state.togglePin(path, isDir).catch(fail) },
        ...(canManage && orgId ? [{ label: "For everyone", checked: !!shared, run: () => void state.togglePin(path, isDir, "vault").catch(fail) }] : []),
      ];
    }
    const personalHome = !!docId && state.personalHomeDocId === docId;
    const sharedHome = !!docId && appearance?.homeDocId === docId;
    return [
      { label: personalHome ? appearance?.homeDocId ? "Use vault Home instead" : "Unset my Home" : "Set as my home", run: () => void state.setHome(personalHome ? null : path, "personal").catch(fail) },
      ...(canManage && orgId ? [{ label: sharedHome ? "Unset vault Home for everyone" : "Set as vault home", run: () => void state.setHome(sharedHome ? null : path, "vault").catch(fail) }] : []),
    ];
  };

  // The legacy lock applied DIRECTLY to the menu's node (not inherited), so the
  // menu can offer Unlock with the right share id. There is no Lock entry: new
  // per-item team locks are retired from the UI.
  const menuTarget = menu?.node ? shareTargetFor(menu.node) : null;
  const menuLock = menuTarget
    ? (locks.find((l) => isRemovableLock(l) && shareResourceId(l) === menuTarget.resourceId) ?? null)
    : null;
  // "No access" set for everyone on this very row, which nothing else shows.
  const menuDeny = menuTarget
    ? (denies.find((d) => (d.principalType ?? d.principal_type) === "org" && shareResourceId(d) === menuTarget.resourceId) ?? null)
    : null;
  // The padlock on this row comes from the vault posture and nothing else.
  const menuVaultLockedOnly = !!menu?.node && vaultLockedOnly(menu.node.data.path);

  async function followVaultAgain(shareId: string) {
    try {
      await useStore.getState().removeLock(shareId);
      toast("Done. This now has the same access as the rest of the vault.", "success");
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    }
  }

  async function unlockFromMenu(shareId: string) {
    try {
      await useStore.getState().removeLock(shareId);
    } catch (e) {
      console.error("unlock failed", e);
    }
  }

  const onRowMenu = useCallback(
    (x: number, y: number, node: NodeApi<TreeNode>, flipY?: number) =>
      setMenu({ x, y, flipY, node }),
    [],
  );
  // Context is the ONLY channel to the rows (arborist memoizes its row
  // container), so a fresh object literal here re-rendered all 6,000 of them on
  // every FileTree render — and FileTree renders on every note open, because it
  // subscribes to `openNote`. Memoized on the row-visible values only.
  // The visible Home shortcut owns the active highlight for its page.
  const selectedPath = homeHighlighted ? null : openNote?.path ?? null;
  const dragPath = drag?.path ?? null;
  const rowShared = useMemo<RowShared>(
    () => ({
      selectedPath,
      lockByPath,
      syncIndex,
      presenceByDoc,
      itemColors,
      automaticColors,
      onMenu: onRowMenu,
      selectMode,
      selected,
      onToggleCheck: toggleSelect,
      onDragProbe: beginProbe,
      dragPath,
      dropInto,
      renameBlocked,
    }),
    [
      selectedPath,
      lockByPath,
      syncIndex,
      presenceByDoc,
      itemColors,
      automaticColors,
      onRowMenu,
      selectMode,
      selected,
      toggleSelect,
      beginProbe,
      dragPath,
      dropInto,
      renameBlocked,
    ],
  );

  return (
    // `row-dragging` is added/removed imperatively by the drag listener above,
    // never through React — see the comment there.
    <div
      className={`filetree${dropActive ? " drop-active" : ""}`}
      ref={containerRef}
      // Pointer in/out drives the row-order pin (see `orderPinned`). On the
      // whole panel, not the rows: moving between two rows, or up to the
      // toolbar, must not thaw the order and re-sort mid-aim.
      onPointerEnter={() => setPointerInTree(true)}
      onPointerLeave={() => setPointerInTree(false)}
      // Right-click on blank space gets the vault-root menu. On the CONTAINER,
      // not the scroll area: with an empty vault there is no `<Tree>` at all,
      // only `.filetree-empty`, and that is exactly the case where "New note"
      // needs to be reachable.
      //
      // Rows also `stopPropagation` in their own `onContextMenu`, so this can
      // never double-fire for one — but that coupling is implicit, so
      // `isBlankTreeTarget` re-states the rule in a form that survives the
      // stopPropagation call being removed. `contextmenu` is not `click`, so
      // the window-level dismiss above does not fire alongside it.
      onContextMenu={(e) => {
        if (!isBlankTreeTarget(e.target as Element | null)) return;
        e.preventDefault();
        openRootMenu(e.clientX, e.clientY);
      }}
    >
      <div className="filetree-head">
        <span className="section-label">Notes</span>
        <div className="filetree-actions">
          {/* Dimmed but NOT `disabled` while the root is frozen: a disabled
              button swallows the click, so the only explanation was a tooltip
              that needs a patient hover. The click routes through
              `rootBlocked("")`, which toasts the reason immediately. */}
          <button
            className={`tree-tool${rootBlockReason ? " blocked" : ""}`}
            title={rootCreateHint ?? "New note"}
            aria-label="New note"
            aria-disabled={rootBlockReason != null}
            onClick={() => void useStore.getState().createNoteIn("")}
          >
            {ICON_NEW_NOTE}
          </button>
          <button
            className={`tree-tool${rootBlockReason ? " blocked" : ""}`}
            title={rootCreateHint ?? "New folder"}
            aria-label="New folder"
            aria-disabled={rootBlockReason != null}
            onClick={() => createUniqueFolder("")}
          >
            {ICON_NEW_FOLDER}
          </button>
          <span className="tool-divider" aria-hidden="true" />
          {/* One fold toggle instead of a collapse/expand pair: each click runs
              the shown action and cross-fades to its opposite. */}
          <button
            className={`tree-tool tree-fold-toggle${treeCollapsed ? " collapsed" : ""}`}
            title={
              treeCollapsed ? "Expand all folders" : "Collapse all folders"
            }
            aria-label={
              treeCollapsed ? "Expand all folders" : "Collapse all folders"
            }
            onClick={() => {
              // Decide from the tree, not from our flag: if anything is open,
              // collapse; otherwise expand. A flag that drifted from the tree
              // is what made the first click do nothing.
              const open = anyFolderOpen();
              if (open) treeRef.current?.closeAll();
              else treeRef.current?.openAll();
              setTreeCollapsed(open);
            }}
          >
            <span className="fold-icon fold-collapse" aria-hidden="true">
              {ICON_COLLAPSE_ALL}
            </span>
            <span className="fold-icon fold-expand" aria-hidden="true">
              {ICON_EXPAND_ALL}
            </span>
          </button>
          {/* Sort lives beside the fold toggle: both answer "how is this list
              laid out", neither creates anything. The popover is anchored to
              this button rather than reusing the row context menu, because the
              choice is vault-wide and belongs to the header, not to a row. */}
          <div className="tree-sort-wrap" onClick={(e) => e.stopPropagation()}>
            <button
              className={`tree-tool${sortOpen ? " on" : ""}`}
              title={`Sort: ${TREE_SORTS.find((s) => s.id === treeSort)?.label}`}
              aria-label="Sort notes"
              aria-haspopup="menu"
              aria-expanded={sortOpen}
              // The wrapper swallows this click so the window-level dismiss
              // can't close the popover we're opening — which also means a row
              // menu left open would survive it, so close that here.
              onClick={() => {
                setMenu(null);
                setSortOpen((v) => !v);
              }}
            >
              {ICON_SORT}
            </button>
            {sortOpen && (
              <ul className="context-menu tree-sort-menu" role="menu">
                <li className="menu-heading">Sort notes by</li>
                {TREE_SORTS.map((s) => (
                  <li
                    key={s.id}
                    role="menuitemradio"
                    aria-checked={treeSort === s.id}
                    className={treeSort === s.id ? "is-on" : undefined}
                    title={s.hint}
                    onClick={() => {
                      useStore.getState().setTreeSort(s.id);
                      setSortOpen(false);
                    }}
                  >
                    <span className="menu-tick" aria-hidden="true">
                      {treeSort === s.id ? <CheckIcon /> : null}
                    </span>
                    {s.label}
                  </li>
                ))}
                {/* Says out loud what the two layers do, because the rule is
                    invisible otherwise: someone who has dragged rows around
                    needs to know this button won't undo that. */}
                <li className="menu-note">
                  Folders and notes you've dragged into place keep their
                  position.
                </li>
              </ul>
            )}
          </div>
          <span className="tool-divider" aria-hidden="true" />
          <button
            className={`tree-tool${selectMode ? " on" : ""}`}
            title={selectMode ? "Exit selection" : "Select items"}
            aria-label={selectMode ? "Exit selection" : "Select items"}
            aria-pressed={selectMode}
            onClick={() => (selectMode ? exitSelect() : setSelectMode(true))}
          >
            {ICON_SELECT}
          </button>
        </div>
      </div>
      {selectMode && bulkProgress ? (
        <div className="filetree-selectbar deleting">
          <span className="selbar-count">
            Deleting {bulkProgress.done} of {bulkProgress.total}…
          </span>
          <div
            className="selbar-progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={bulkProgress.total}
            aria-valuenow={bulkProgress.done}
          >
            <span
              className="selbar-progress-fill"
              style={{
                width: `${bulkProgress.total ? (bulkProgress.done / bulkProgress.total) * 100 : 0}%`,
              }}
            />
          </div>
        </div>
      ) : selectMode ? (
        <div className="filetree-selectbar">
          <button
            className={`selbar-check${allSelected ? " on" : ""}`}
            title={allSelected ? "Clear selection" : "Select all"}
            aria-label={allSelected ? "Clear selection" : "Select all"}
            aria-checked={allSelected}
            role="checkbox"
            onClick={toggleSelectAll}
          >
            {allSelected && ICON_CHECK}
          </button>
          <span className="selbar-count">{selected.size} selected</span>
          {selected.size > 0 && (
            <div className="selbar-actions">
              {canManage && syncEnabled && bulkUnlockUseful && (
                // One server round trip per selected item, so an unlock over a
                // large selection is a real wait. `replaceLabel` swaps the
                // padlock for the spinner — an icon button has no room for
                // both, and a 28px control that grows would push its
                // neighbours under the cursor mid-click.
                <AsyncButton
                  className="selbar-icon"
                  onClick={bulkUnlock}
                  replaceLabel
                  title="Unlock selected"
                  aria-label="Unlock selected"
                >
                  {ICON_UNLOCK}
                </AsyncButton>
              )}
              <button
                className={`selbar-icon danger${confirmDelete ? " armed" : ""}`}
                disabled={!bulkDeleteAllowed}
                onClick={() =>
                  confirmDelete ? void bulkDelete() : setConfirmDelete(true)
                }
                title={
                  !bulkDeleteAllowed
                    ? NOT_CREATOR_MESSAGE
                    : confirmDelete
                      ? `Delete ${selected.size}? Click to confirm`
                      : "Delete selected"
                }
                aria-label={
                  confirmDelete ? "Confirm delete" : "Delete selected"
                }
              >
                {ICON_TRASH}
              </button>
            </div>
          )}
        </div>
      ) : null}
      {data.length === 0 ? (
        <div className="filetree-empty">
          {emptyView.state === "nothing-shared" ? (
            <NothingShared ownerName={emptyView.ownerName} vaultName={emptyView.vaultName} />
          ) : (
            "No notes yet"
          )}
        </div>
      ) : (
        <RowSharedContext.Provider value={rowShared}>
          <Tree<TreeNode>
            ref={treeRef}
            className="filetree-scroll"
            data={data}
            idAccessor="id"
            openByDefault={false}
            width="100%"
            height={dim.height - 34 - (selectMode ? 36 : 0)}
            indent={14}
            rowHeight={36}
            onToggle={onToggle}
            onActivate={onActivate}
            onRename={onRename}
            // Arborist's own drag is HTML5-based and cannot complete inside this
            // webview (see the pointer-drag block above), so it is switched off
            // entirely rather than left to start drags that die silently — which
            // is also what stopped a refused drag smearing a text selection
            // across the rows, and what stopped Tauri mistaking a row drag for a
            // file drop and throwing up the "drop files here" frame.
            disableDrag
            disableDrop
            rowClassName="tree-rowwrap"
          >
            {/* A module-scope component, NEVER an inline arrow: arborist uses this
              as the row's element TYPE, so a new identity per render remounts
              every row. What rows need travels by context — see `RowShared`. */}
            {TreeRow}
          </Tree>
        </RowSharedContext.Provider>
      )}

      {/* The insertion line. Mounted for the whole drag and moved by transform
          (see the pointermove handler) so it glides between slots instead of
          being torn down and rebuilt at each one. Positioned against
          `.filetree`, which is the frame of reference `planDrop` measures in. */}
      {drag && <div className="drop-cursor" ref={lineRef} aria-hidden="true" />}

      {menu && (
        <ul
          className="context-menu tree-context-menu"
          ref={menuRef}
          role="menu" tabIndex={-1}
          onKeyDown={(event) => menuKeys(event)}
          style={
            menuPos
              ? {
                  left: menuPos.left,
                  top: menuPos.top,
                  maxHeight: menuPos.maxHeight,
                }
              : // Rendered off the anchor for the measuring pass only, and hidden
                // so that pass can't flash on screen at the wrong place.
                { left: menu.x, top: menu.y, visibility: "hidden" }
          }
        >
          {/* Creating at a frozen root is refused; the items stay clickable so
              the refusal toast can say why, but they read as unavailable. */}
          <li
            className={menuCreateBlocked ? "disabled" : undefined}
            title={menuCreateHint}
            onClick={() => void useStore.getState().createNoteIn(menuDir)}
          >
            New note
          </li>
          <li
            className={menuCreateBlocked ? "disabled" : undefined}
            title={menuCreateHint}
            onClick={() => createUniqueFolder(menuDir)}
          >
            New folder
          </li>
          {navigationGroups.map((kind) => (
            <li key={kind} role="menuitem" tabIndex={0}
              className={`menu-sub-row${sub?.kind === kind ? " open" : ""}`}
              aria-haspopup="menu" aria-expanded={sub?.kind === kind}
              onMouseEnter={(event) => openSub(kind, event.currentTarget)}
              onMouseLeave={closeSubSoon}
              onClick={(event) => { event.stopPropagation(); openSub(kind, event.currentTarget); }}>
              <span className="menu-sub-label">{kind === "dashboard" ? "Dashboard" : kind === "pin" ? "Pin" : "Home"}</span>
              <span className="menu-sub-chevron" aria-hidden="true">›</span>
            </li>
          ))}
          <li
            className={
              menuCreateBlocked ? "menu-sep-item disabled" : "menu-sep-item"
            }
            title={menuCreateHint}
            onClick={() => void importFilesInto(menuDir)}
          >
            Import files…
          </li>
          <li
            className={menuCreateBlocked ? "disabled" : undefined}
            title={menuCreateHint}
            onClick={() => void importFolderInto(menuDir)}
          >
            Import folder…
          </li>
          {/* Root menu only, and it sits where a row's reveal item sits, so the
              "get me to this on disk" action is always in the same place. */}
          {!menu.node && (
            <li className="menu-sep-item" onClick={() => void openVaultRoot()}>
              {ipc.openVaultLabel()}
            </li>
          )}
          {menu.node && (
            <li onClick={() => void exportNode(menu.node!)}>Export…</li>
          )}
          {menu.node && (
            <li onClick={() => void revealNode(menu.node!)}>
              {ipc.revealLabel()}
            </li>
          )}
          {menu.node && (() => {
            const why = renameBlockedReason(menu.node!.data.path, menu.node!.data.isDir);
            return (
              <li
                className={why ? "disabled" : undefined}
                title={why ?? undefined}
                onClick={() => (why ? toast(why, "error") : menu.node!.edit())}
              >
                Rename
              </li>
            );
          })()}
          {/* At the vault root this is the vault-wide sort (the same setting
              as the header button). Inside a folder it is THAT folder's sort:
              it replaces the vault-wide one for the folder and everything under
              it (until a deeper folder sets its own) — the same base layer,
              scoped, never a third one: a hand-made arrangement still sits on
              top of it. "Vault default" drops the override. */}
          <li
            className={`menu-sub-row menu-sep-item${sub?.kind === "sort" ? " open" : ""}`}
            aria-haspopup="menu"
            aria-expanded={sub?.kind === "sort"}
            title={menuDir === "" ? "How the whole vault is sorted" : "How this folder is sorted"}
            onMouseEnter={(e) => openSub("sort", e.currentTarget)}
            onMouseLeave={closeSubSoon}
            onClick={(e) => {
              e.stopPropagation();
              openSub("sort", e.currentTarget);
            }}
          >
            <span className="menu-sub-label">Sort by</span>
            <span className="menu-sub-value">
              {menuDir === ""
                ? TREE_SORTS.find((t) => t.id === treeSort)?.label
                : folderSorts[menuDir]
                  ? TREE_SORTS.find((t) => t.id === folderSorts[menuDir])?.label
                  : "Vault default"}
            </span>
            <span className="menu-sub-chevron" aria-hidden="true">
              ›
            </span>
          </li>
          {/* Only offered where there IS an arrangement to drop — this clears
              the hand-made order for one folder so its contents fall back to
              the sort above, and leaves every other folder's alone. */}
          {(ownValue(itemOrder, menuDir)?.length ?? 0) > 0 && (
            <li
              className="menu-sep-item"
              title={
                menu.node?.data.isDir
                  ? "Forget the drag-and-drop arrangement inside this folder"
                  : "Forget the drag-and-drop arrangement in this folder"
              }
              onClick={() =>
                useStore
                  .getState()
                  .setItemOrder(clearOrderAt(itemOrder, menuDir))
              }
            >
              Reset manual order
            </li>
          )}
          {SHOW_SHARE_ITEM && menu.node && menuTarget && (
            <li onClick={() => setShareTarget(menuTarget)}>Share…</li>
          )}
          {menu.node &&
            menuTarget &&
            canManage &&
            (menuLock ? (
              <li onClick={() => void unlockFromMenu(menuLock.id)}>Unlock</li>
            ) : menuVaultLockedOnly ? (
              // The row shows a padlock but has no row of its own to unlock,
              // and locking it would change nothing. Shown disabled rather than
              // hidden, because the padlock is right there and an entry that
              // simply vanished would read as a bug — this says who decides.
              <li
                className="disabled"
                aria-disabled="true"
                title="Everyone can only view this vault. Change it in People and access"
                onClick={(e) => e.stopPropagation()}
              >
                Locked by the vault
              </li>
            ) : null)}
          {menuDeny && canManage && (
            <li
              title="This is set to No access for everyone. Take that away, so it follows the rest of the vault again"
              onClick={() => void followVaultAgain(menuDeny.id)}
            >
              Remove “No access” for everyone
            </li>
          )}
          {menu.node && (() => {
            // What the row actually shows: a hand-picked colour, else the
            // automatic one — so the menu and the sidebar never disagree.
            const path = menu.node!.data.path;
            const auto = !itemColors[path] && !!automaticColors[path];
            const currentColor = ITEM_COLORS.find((c) => c.id === (itemColors[path] ?? automaticColors[path]));
            return (
              <li
                className={`menu-sub-row menu-sep-item${sub?.kind === "color" ? " open" : ""}`}
                aria-haspopup="menu"
                aria-expanded={sub?.kind === "color"}
                onMouseEnter={(e) => openSub("color", e.currentTarget)}
                onMouseLeave={closeSubSoon}
                onClick={(e) => {
                  e.stopPropagation();
                  openSub("color", e.currentTarget);
                }}
              >
                <span className="menu-sub-label">Color</span>
                <span className="menu-sub-value">
                  {currentColor ? (
                    <>
                      {auto && <span className="menu-sub-auto">Auto</span>}
                      <span
                        className="swatch"
                        style={{ backgroundColor: currentColor.fill, boxShadow: `inset 0 0 0 1.5px ${currentColor.value}` }}
                      />
                    </>
                  ) : (
                    "None"
                  )}
                </span>
                <span className="menu-sub-chevron" aria-hidden="true">
                  ›
                </span>
              </li>
            );
          })()}
          {menu.node &&
            (canDeletePath(menu.node.data.path, menu.node.data.isDir) ? (
              <li
                className="danger"
                onClick={() => (menu.node!.data.isDir ? setFolderToDelete(menu.node!) : void handleDelete(menu.node!))}
              >
                Delete
              </li>
            ) : (
              <li
                className="disabled"
                aria-disabled="true"
                title={NOT_CREATOR_MESSAGE}
              >
                Delete
              </li>
            ))}
        </ul>
      )}

      {folderToDelete && (
        <ConfirmDialog
          title={`Delete “${folderToDelete.data.name}”?`}
          confirmLabel="Delete folder"
          onCancel={() => setFolderToDelete(null)}
          onConfirm={async () => {
            await handleDelete(folderToDelete);
            setFolderToDelete(null);
          }}
        >
          <p>
            {syncEnabled
              ? "The folder and everything in it will be deleted for everyone in this vault. This can't be undone."
              : "The folder and everything in it will be deleted from this computer. This can't be undone."}
          </p>
        </ConfirmDialog>
      )}

      {menu && sub && (
        <ul
          className="context-menu context-submenu tree-context-menu"
          ref={subRef}
          role="menu"
          onKeyDown={(event) => menuKeys(event, true)}
          style={subPos ? { left: subPos.left, top: subPos.top } : { visibility: "hidden", left: 0, top: 0 }}
          onMouseEnter={keepSub}
          onMouseLeave={closeSubSoon}
          onClick={(e) => e.stopPropagation()}
        >
          {sub.kind === "dashboard" || sub.kind === "pin" || sub.kind === "home" ? (
            navigationActions(sub.kind).map((action) => <li key={action.label}
              role={action.checked === undefined ? "menuitem" : "menuitemcheckbox"}
              aria-checked={action.checked}
              className={`menu-navigation-option${action.checked ? " is-on" : ""}`}
              tabIndex={0}
              onClick={() => { action.run(); setMenu(null); }}>
              <span>{action.label}</span>
              {action.checked && <span className="menu-tick" aria-hidden="true"><CheckIcon /></span>}
            </li>)
          ) : sub.kind === "sort" ? (
            <>
              {menuDir !== "" && (
                <li
                  role="menuitemradio"
                  aria-checked={!folderSorts[menuDir]}
                  className={!folderSorts[menuDir] ? "is-on" : undefined}
                  title="Follow the vault-wide sort (header button)"
                  onClick={() => {
                    useStore.getState().setFolderSort(menuDir, null);
                    setMenu(null);
                  }}
                >
                  <span className="menu-tick" aria-hidden="true">
                    {!folderSorts[menuDir] ? <CheckIcon /> : null}
                  </span>
                  Vault default
                </li>
              )}
              {TREE_SORTS.map((t) => {
                const on = menuDir === "" ? treeSort === t.id : folderSorts[menuDir] === t.id;
                return (
                  <li
                    key={t.id}
                    role="menuitemradio"
                    aria-checked={on}
                    className={on ? "is-on" : undefined}
                    title={t.hint}
                    onClick={() => {
                      if (menuDir === "") useStore.getState().setTreeSort(t.id);
                      else useStore.getState().setFolderSort(menuDir, t.id);
                      setMenu(null);
                    }}
                  >
                    <span className="menu-tick" aria-hidden="true">
                      {on ? <CheckIcon /> : null}
                    </span>
                    {t.label}
                  </li>
                );
              })}
            </>
          ) : (
            menu.node &&
            (() => {
              const path = menu.node!.data.path;
              const hasAuto = !!automaticColors[path];
              const effective = itemColors[path] ?? automaticColors[path];
              return (
              <li className="menu-swatches">
                <span
                  className={`swatch clear${effective == null ? " on" : ""}`}
                  title={hasAuto ? "Reset to automatic" : "No colour"}
                  onClick={() => {
                    useStore.getState().setItemColor(path, null);
                    setMenu(null);
                  }}
                />
                {ITEM_COLORS.map((c) => (
                  <span
                    key={c.id}
                    className={`swatch${effective === c.id ? " on" : ""}`}
                    style={{ backgroundColor: c.fill, boxShadow: `inset 0 0 0 1.5px ${c.value}` }}
                    title={c.label}
                    onClick={() => {
                      useStore.getState().setItemColor(path, c.id);
                      setMenu(null);
                    }}
                  />
                ))}
              </li>
              );
            })()
          )}
        </ul>
      )}

      {shareTarget && (
        <Suspense fallback={null}>
          <ShareDialog
            target={shareTarget}
            onClose={() => setShareTarget(null)}
          />
        </Suspense>
      )}
    </div>
  );
}

/**
 * Everything a row needs that does not come from arborist, passed by context.
 *
 * ## Why this is not just closed over by the render prop
 *
 * `<Tree>{...}</Tree>` hands arborist a *component type*: it reads
 * `renderNode = this.props.children` and renders `<Node …/>` with it. React
 * treats a new function identity as a new element type, so an inline
 * `{(props) => <Node …/>}` — a fresh closure on every parent render — made
 * React UNMOUNT and REMOUNT every visible row each time the sidebar rendered.
 *
 * Measured with the log probe while a vault synced: `render=16 rowRender=84
 * rowUnmount=84 rowMount=84` for six visible rows — every row destroyed and
 * rebuilt sixteen times a second. A remounted element has no `:hover` until the
 * pointer moves again, which is the row "blinking" under the cursor, and a
 * click on an element being torn down mid-gesture goes nowhere. That is the
 * bug; the sort churn and the index lock were only making it more frequent.
 *
 * So {@link TreeRow} is defined ONCE, at module scope, and the values it needs
 * arrive through this context instead. Context updates propagate through
 * `React.memo` (arborist memoizes `RowContainer`), so rows still re-render when
 * a badge or a lock changes — they just never remount.
 */
interface RowShared {
  selectedPath: string | null;
  lockByPath: Map<string, LockScope>;
  /** Whole-vault sync roll-up; null when sync is off (no indicators at all). */
  syncIndex: TreeSyncIndex | null;
  /** docId -> teammates currently viewing that note (drives presence dots). */
  presenceByDoc: Map<string, VaultPeer[]>;
  /** Item color ids (vault-local preference) — tint the type glyph. */
  itemColors: Record<string, string | undefined>;
  /** Personal automatic fallbacks, already assigned in sibling order. */
  automaticColors: Record<string, string | undefined>;
  onMenu: (
    x: number,
    y: number,
    node: NodeApi<TreeNode>,
    flipY?: number,
  ) => void;
  /** Multi-select: when on, rows show a checkbox and hide per-row actions. */
  selectMode: boolean;
  selected: Set<string>;
  onToggleCheck: (path: string) => void;
  /** Arms a hand-drag on a row; it only starts once the pointer travels. */
  onDragProbe: (path: string, x: number, y: number) => void;
  /** The row being dragged, if any (it lifts and dims). */
  dragPath: string | null;
  /** The folder a drop would land inside, if the pointer is over one. */
  dropInto: string | null;
  /** Why this row can't be renamed (view-only, not the creator), or null. */
  renameBlocked: (path: string, isDir: boolean) => string | null;
}

const RowSharedContext = createContext<RowShared | null>(null);

/** The stable row renderer. Its identity must never change — see {@link RowShared}. */
function TreeRow(props: NodeRendererProps<TreeNode>) {
  const shared = useContext(RowSharedContext);
  if (!shared) return null;
  const path = props.node.data.path;
  return (
    <Node
      {...props}
      selectedPath={shared.selectedPath}
      lock={effectiveLockForPath(shared.lockByPath, path)}
      syncIndex={shared.syncIndex}
      presenceByDoc={shared.presenceByDoc}
      color={
        shared.itemColors[path] ?? shared.automaticColors[path]
      }
      onMenu={shared.onMenu}
      selectMode={shared.selectMode}
      checked={shared.selected.has(path)}
      onToggleCheck={shared.onToggleCheck}
      onDragProbe={shared.onDragProbe}
      dragging={shared.dragPath === path}
      dropInto={shared.dropInto}
      renameBlocked={shared.renameBlocked}
    />
  );
}

interface NodeExtra {
  renameBlocked: (path: string, isDir: boolean) => string | null;
  selectedPath: string | null;
  lock: LockScope | null;
  /** Whole-vault sync roll-up; null when sync is off (no indicators at all). */
  syncIndex: TreeSyncIndex | null;
  /** docId -> teammates currently viewing that note (drives presence dots). */
  presenceByDoc: Map<string, VaultPeer[]>;
  /** Item color id (vault-local preference) — tints the type glyph. */
  color: string | undefined;
  onMenu: (
    x: number,
    y: number,
    node: NodeApi<TreeNode>,
    flipY?: number,
  ) => void;
  /** Multi-select: when on, rows show a checkbox and hide per-row actions. */
  selectMode: boolean;
  checked: boolean;
  onToggleCheck: (path: string) => void;
  /** Arms a hand-drag on this row; it only starts once the pointer travels. */
  onDragProbe: (path: string, x: number, y: number) => void;
  /** This row is the one being dragged (it lifts and dims). */
  dragging: boolean;
  /** The folder a drop would land inside, if the pointer is over one. */
  dropInto: string | null;
}

function TreeSvg({ children }: { children: React.ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const ICON_FOLDER = (
  <TreeSvg>
    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
  </TreeSvg>
);
const ICON_FOLDER_OPEN = (
  <TreeSvg>
    <path d="m6 14 1.45-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.93a2 2 0 0 1 1.66.9l.82 1.2a2 2 0 0 0 1.66.9H18a2 2 0 0 1 2 2v2" />
  </TreeSvg>
);
const ICON_FILE = (
  <TreeSvg>
    <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
    <path d="M15 2v5h5" />
    <path d="M9 13h6M9 17h4" />
  </TreeSvg>
);
/* HTML pages render in-app; the code glyph tells them apart from notes. */
const ICON_HTML = (
  <TreeSvg>
    <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
    <path d="M15 2v5h5" />
    <path d="m10 12-2 2.5 2 2.5M14 12l2 2.5-2 2.5" />
  </TreeSvg>
);
/* One glyph per format family (see `lib/treeIcons.ts` for the mapping). A
   vault that holds videos, spreadsheets and archives alongside notes is
   unreadable when every row is the same page icon — the glyph is how you find
   the PDF in a folder of thirty files without reading thirty names. */
const ICON_IMAGE = (
  <TreeSvg>
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <circle cx="9" cy="9" r="1.6" />
    <path d="m21 15-4.5-4.5L7 20" />
  </TreeSvg>
);
const ICON_PDF = (
  <TreeSvg>
    <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
    <path d="M15 2v5h5" />
    <path d="M8.5 17v-4h1.3a1.3 1.3 0 0 1 0 2.6H8.5M13.5 17v-4h1.2a1.4 1.4 0 0 1 1.4 1.4v1.2a1.4 1.4 0 0 1-1.4 1.4Z" />
  </TreeSvg>
);
const ICON_SHEET = (
  <TreeSvg>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M3 9h18M3 14.5h18M9 4v16M15 4v16" />
  </TreeSvg>
);
const ICON_DOC = (
  <TreeSvg>
    <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
    <path d="M15 2v5h5" />
    <path d="M8 12h8M8 15.5h8M8 19h5" />
  </TreeSvg>
);
const ICON_SLIDES = (
  <TreeSvg>
    <rect x="3" y="4" width="18" height="12" rx="2" />
    <path d="M12 16v4M8.5 20h7" />
  </TreeSvg>
);
const ICON_MEDIA = (
  <TreeSvg>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="m10.5 9 4.5 3-4.5 3Z" />
  </TreeSvg>
);
const ICON_ARCHIVE = (
  <TreeSvg>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M3 9h18" />
    <path d="M11 4v5M13 9v3M11 12v2.5h2V12" />
  </TreeSvg>
);
const ICON_CODE = (
  <TreeSvg>
    <path d="m8 7-5 5 5 5M16 7l5 5-5 5M14 4l-4 16" />
  </TreeSvg>
);

/** `TreeIconKey` → the glyph. The mapping FROM a path lives in `treeIcons.ts`. */
const TREE_ICONS: Record<TreeIconKey, React.ReactNode> = {
  file: ICON_FILE,
  html: ICON_HTML,
  image: ICON_IMAGE,
  pdf: ICON_PDF,
  sheet: ICON_SHEET,
  doc: ICON_DOC,
  slides: ICON_SLIDES,
  media: ICON_MEDIA,
  archive: ICON_ARCHIVE,
  code: ICON_CODE,
};

/** The glyph for a file row. Exported for the Access panel's file rows, so the
 *  two lists cannot draw the same `.pdf` differently. */
export function iconForPath(path: string): React.ReactNode {
  return TREE_ICONS[iconKeyForPath(path)];
}

/** Is `path` (file or folder) in the store's tree yet? `nodeAt` only walks
 *  folders, so look the parent up and then check its listing for the entry. */
function treeHasPath(root: TreeNode | null, path: string): boolean {
  if (!root) return false;
  const slash = path.lastIndexOf("/");
  const dir = slash === -1 ? root : nodeAt(root, path.slice(0, slash));
  return dir?.children?.some((c) => c.path === path) ?? false;
}

const ICON_LOCK = (
  <TreeSvg>
    <rect x="4" y="11" width="16" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
  </TreeSvg>
);

/** Max faces in a sidebar row's presence cluster before the rest roll into +N. */
const MAX_ROW_AVATARS = 3;

/** Collect the docIds of every note under a folder (recursively), so a collapsed
 *  folder can roll up the presence of the notes hidden inside it. */
function descendantDocIds(node: TreeNode, out: string[]): void {
  for (const child of node.children ?? []) {
    if (child.isDir) {
      descendantDocIds(child, out);
    } else {
      // Case-insensitive: the registry keys a note by the SERVER's spelling of
      // its path, which on macOS/Windows can differ from the disk spelling this
      // tree carries (#125). Exact hits still cost one Map.get.
      const mapping = syncManager.registry.getMappingCi(child.path);
      if (mapping) out.push(mapping.docId);
    }
  }
}

/** Resolve the teammates to show on a row: the note's own viewers, or — for a
 *  collapsed folder — the union of everyone viewing a note inside it (deduped by
 *  user). An expanded folder shows nothing; its avatars live on the child rows. */
function peersForNode(
  node: NodeApi<TreeNode>,
  presenceByDoc: Map<string, VaultPeer[]>,
): VaultPeer[] {
  if (presenceByDoc.size === 0) return [];
  if (node.data.isDir) {
    if (node.isOpen) return [];
    const ids: string[] = [];
    descendantDocIds(node.data, ids);
    const seen = new Set<string>();
    const rolled: VaultPeer[] = [];
    for (const id of ids) {
      for (const peer of presenceByDoc.get(id) ?? []) {
        if (seen.has(peer.userId)) continue;
        seen.add(peer.userId);
        rolled.push(peer);
      }
    }
    return rolled;
  }
  // Same case-insensitive reason as `descendantDocIds`: an exact-only lookup
  // left a teammate's dot homeless whenever the two spellings disagreed.
  const mapping = syncManager.registry.getMappingCi(node.data.path);
  return mapping ? (presenceByDoc.get(mapping.docId) ?? []) : [];
}

/**
 * The row's sync tell: one quiet dot, or — for a folder that hasn't settled — the
 * count of notes inside it still waiting to reach the server.
 *
 * Sized and positioned like `.tree-lock` (its neighbour) and built from the same
 * `.sync-dot` element and semantic tone tokens the vault-level `.sync-badge`
 * uses, so "synced" looks the same everywhere in the app. One span, no layout
 * shift while settled. Notes and files (which sync as blobs, not as CRDTs) both
 * get one; a row with nothing to say — sync off, or a file the mirror has never
 * seen — still gets the empty slot, so every label ends at the same edge and its
 * overflow fade lands before the dot column, not on top of it.
 */
function TreeSyncMark({
  node,
  index,
}: {
  node: NodeApi<TreeNode>;
  index: TreeSyncIndex;
}) {
  // Changes with every percent, so only this row draws again.
  const bigNote = useStore((s) => (s.bigFiles && !node.data.isDir ? syncManager.bigFileNote(node.data.path) : null));
  const mark = rowSyncMark(node.data, index, index.runActive === true, bigNote);
  if (!mark) return <span className="tree-sync" aria-hidden="true" />;
  return (
    <span
      className={`tree-sync ${mark.state}`}
      title={mark.title}
      aria-label={mark.title}
    >
      {mark.progress != null ? (
        <span className="tree-sync-pct">
          {mark.progress.done}/{mark.progress.total}
        </span>
      ) : (
        <span className="sync-dot" aria-hidden="true" />
      )}
    </span>
  );
}

/** One presence face: the teammate's illustrated character ringed in their
 *  colour — the same treatment as the editor's PresenceAvatar, sized for a row. */
function SidebarAvatar({ peer }: { peer: VaultPeer }) {
  const tone = statusTone(peer.status);
  const live = ringShowsColor(tone);
  return (
    <span className="sm-host">
    <Face
      userId={peer.userId}
      name={peer.name}
      className={`tree-presence-avatar tone-${tone}${live ? "" : " offline"}`}
      style={
        {
          "--user-color": live ? peer.color : PRESENCE_OFFLINE,
        } as CSSProperties
      }
      title={peer.name}
    />
    <StatusMoment status={peer.status} size={20} />
    </span>
  );
}

/** The overlapping avatar cluster shown after a row's label, before its badges. */
export function SidebarPresence({ peers }: { peers: VaultPeer[] }) {
  if (peers.length === 0) return null;
  const shown =
    peers.length > MAX_ROW_AVATARS
      ? peers.slice(0, MAX_ROW_AVATARS - 1)
      : peers;
  const overflow = peers.length - shown.length;
  const names = peers.map((p) => p.name).join(", ");
  return (
    <span
      className="tree-presence"
      title={names}
      aria-label={`Viewing: ${names}`}
    >
      {shown.map((p) => (
        <SidebarAvatar key={p.userId} peer={p} />
      ))}
      {overflow > 0 && (
        <span className="tree-presence-avatar tree-presence-overflow">
          +{overflow}
        </span>
      )}
    </span>
  );
}

/** Second click on the same row within this window = rename. Fixed rather than
 *  the OS double-click interval; see the row's onClick. Very tight on purpose:
 *  only a snappy, deliberate double-click gets in, while opening a folder and
 *  closing it again "fast" is a pair of separate clicks that must NOT rename. */
const RENAME_DOUBLE_CLICK_MS = 180;
let lastRowClick: { path: string; at: number } | null = null;

function Node({
  node,
  style,
  selectedPath,
  lock,
  syncIndex,
  presenceByDoc,
  color,
  onMenu,
  selectMode,
  checked,
  onToggleCheck,
  onDragProbe,
  dragging,
  dropInto,
  renameBlocked,
}: NodeRendererProps<TreeNode> & NodeExtra) {
  const isDir = node.data.isDir;
  // Only a folder we have actually listed can be called empty. An unexpanded one
  // also carries `children: []`, and claiming "empty" for it is a flat lie about
  // a folder that may hold hundreds of notes.
  const isEmpty =
    isDir &&
    node.data.childrenLoaded === true &&
    (node.data.children?.length ?? 0) === 0;
  const localOnly = syncIndex?.localOnly?.has(node.data.path.toLowerCase()) === true;
  const isSelected = !isDir && node.data.path === selectedPath;
  // Subscribed as a boolean rather than by pulling the path and comparing, so a
  // note opening elsewhere in the tree doesn't re-render every other row — this
  // component is instantiated once per visible row.
  const isOpening = useStore((s) => s.openingNotePath === node.data.path);
  // Same boolean-subscription reason: a one-shot pulse on the row the app just
  // revealed must not re-render the other 6,000.
  const isRevealed = useStore((s) => s.revealedPath === node.data.path);
  const colorValue = itemColorValue(color);
  const peers = peersForNode(node, presenceByDoc);
  // Compose arborist's per-level indent with the row's base inset so every
  // glyph on a level shares one left edge (no chevron column to misalign).
  // 20 = 12 base + 8 compensating the tree's full-bleed negative margin, the
  // same inset as the Notes label (`.filetree-head`); minus 3 because the 15px
  // icon sits centred in its 18px box with its own blank margin inside, so the
  // DRAWN glyph — not its box — starts under the label's first letter.
  const indent = typeof style.paddingLeft === "number" ? style.paddingLeft : 0;
  return (
    <div
      style={{ ...style, paddingLeft: indent + 17 }}
      data-tree-dir={isDir ? node.data.path : parentDir(node.data.path)}
      // Read back by `planDrop`, which hit-tests rows through the DOM: the
      // list is virtualized and scrolled, so the DOM is the only thing that
      // knows where a row actually is.
      data-tree-path={node.data.path}
      data-tree-isdir={isDir ? "1" : "0"}
      className={`tree-row${isSelected ? " selected" : ""}${isDir ? " is-dir" : ""}${
        dropInto === node.data.path ? " drop-target" : ""
      }${dragging ? " dragging" : ""}${checked ? " checked" : ""}${
        // Pre-selects the row the instant it's clicked, so the selection doesn't
        // wait on `getNoteMeta` + `registerNote` to come back from the server.
        isOpening ? " opening" : ""
      }${isRevealed ? " revealed" : ""}`}
      aria-busy={isOpening || undefined}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onMenu(e.clientX, e.clientY, node);
      }}
      onMouseDown={(e) => {
        // The second press of a double-click otherwise makes WebKit start a
        // word/range selection (the stray blue bands between rows). Suppress it
        // only for the multi-click; the first press still drives click + drag.
        if (e.detail > 1) e.preventDefault();
      }}
      onPointerDown={(e) => {
        // Left button only, and never from the row's own controls (⋯, the
        // select checkbox) — those are buttons, not handles. Selection mode
        // is for picking rows, not moving them.
        if (e.button !== 0 || selectMode) return;
        if ((e.target as HTMLElement).closest("button, input, .tree-check"))
          return;
        onDragProbe(node.data.path, e.clientX, e.clientY);
      }}
      onClick={() => {
        if (isDir) node.toggle();
        // Double-click a row to rename it in place (Finder-style) — but timed
        // by us, not by the browser's `dblclick`. That event honours the OS
        // "double-click speed" setting, which on a slow setting pairs two
        // clicks more than a second apart, so re-clicking a note you already
        // had open kept dropping people into rename. Two clicks on the SAME
        // row inside a fixed short window, nothing else. Disabled while
        // selecting — a double-click there is just two picks.
        const now = performance.now();
        const prev = lastRowClick;
        lastRowClick = { path: node.data.path, at: now };
        if (
          !selectMode &&
          prev &&
          prev.path === node.data.path &&
          now - prev.at < RENAME_DOUBLE_CLICK_MS
        ) {
          lastRowClick = null;
          // A row this person can only view is not renamable: say so instead
          // of opening a box whose result the server would refuse.
          const why = renameBlocked(node.data.path, node.data.isDir);
          if (why) toast(why, "error");
          else node.edit();
        }
      }}
    >
      {selectMode && (
        <span
          className={`tree-check${checked ? " on" : ""}`}
          role="checkbox"
          aria-checked={checked}
          aria-label={checked ? "Deselect" : "Select"}
          onClick={(e) => {
            e.stopPropagation();
            onToggleCheck(node.data.path);
          }}
        >
          {checked && ICON_CHECK}
        </span>
      )}
      <span
        className={`tree-glyph${isEmpty ? " is-empty" : ""}${colorValue ? " colored" : ""}`}
        style={
          colorValue
            ? ({ color: colorValue, "--glyph-fill": itemColorFill(color) } as CSSProperties)
            : undefined
        }
        aria-hidden="true"
      >
        {/* Opening must not replace this glyph: the unmount/remount was visible
            as a blink, especially now that every glyph may carry a colour. Slow
            opens hide the (still mounted) icon and centre a spinner in its box. */}
        <OpeningGlyph opening={isOpening}>
          {isDir
            ? node.isOpen && !isEmpty
              ? ICON_FOLDER_OPEN
              : ICON_FOLDER
            : iconForPath(node.data.path)}
        </OpeningGlyph>
      </span>
      {node.isEditing ? (
        <input
          className="tree-rename-input"
          autoFocus
          defaultValue={displayName(node.data.name, isDir)}
          onFocus={(e) => e.currentTarget.select()}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          // Clicking away commits the rename (Finder-style) rather than
          // discarding it. Guard on isEditing so the blur that fires when
          // Enter/Escape unmounts the input doesn't submit a second time
          // (or override an Escape-cancel).
          onBlur={(e) => {
            if (node.isEditing) node.submit(e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") node.reset();
            if (e.key === "Enter") node.submit(e.currentTarget.value);
          }}
        />
      ) : (
        <>
          <span className="tree-label">
            {displayName(node.data.name, isDir)}
          </span>
          {/* Left of the badges, so faces take room from the label and the
              lock/sync columns stay put on every row. */}
          <SidebarPresence peers={peers} />
          {/* The `lock` guard keeps two badges off one row — but a read-only
              vault padlocks EVERY row, and suppressing the hint everywhere
              would cost the whole vault a signal to spare a collision that is
              no longer rare. An item's own lock still wins the space. */}
          {isEmpty && (!lock || lock === "vault") && !localOnly && (
            <span className="tree-hint">empty</span>
          )}
          {/* On this computer only: the server refused to add it (#414). A
              word, not just the hollow ring, so it reads at a glance. */}
          {localOnly && (
            <span className="tree-local" title={syncIndex?.localOnly?.get(node.data.path.toLowerCase()) ?? LOCAL_ONLY_TITLE}>
              Local
            </span>
          )}
          {lock && (
            <span
              className={`tree-lock ${lock}`}
              title={LOCK_TITLES[lock]}
              aria-label={LOCK_TITLES[lock]}
            >
              {ICON_LOCK}
            </span>
          )}
          {syncIndex && <TreeSyncMark node={node} index={syncIndex} />}
          {!selectMode && (
            <button
              className="tree-more"
              title="More actions"
              aria-label={`Actions for ${displayName(node.data.name, isDir)}`}
              onClick={(e) => {
                e.stopPropagation();
                const r = e.currentTarget.getBoundingClientRect();
                // Below the ⋯ button normally; above it when there's no room, so a
                // flipped menu never lands on top of the button that opened it.
                onMenu(r.left, r.bottom + 4, node, r.top - 4);
              }}
            >
              {/* Three small solid dots drawn 1:1 (a scaled sub-pixel ring stroke
                  rendered jagged), the middle one on the button's centre, which
                  sits on the sync dot's. */}
              <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <circle cx="3" cy="8" r="1.25" />
                <circle cx="8" cy="8" r="1.25" />
                <circle cx="13" cy="8" r="1.25" />
              </svg>
            </button>
          )}
        </>
      )}
    </div>
  );
}
