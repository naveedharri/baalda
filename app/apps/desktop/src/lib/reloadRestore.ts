// SPDX-License-Identifier: Apache-2.0
/**
 * What a reload of the window keeps: the open vault's tabs, which of them was
 * showing, and the folders open in the sidebar. A reload (the shortcut, the
 * update wall's escape hatch, a webview that had to start again) used to close
 * every note and fold every folder.
 *
 * Kept in sessionStorage, so it lives only as long as the window: it is read
 * back after a reload, never at the next launch. Only for the vault it was
 * written in, only when recent, and each part is used once.
 */

export const RELOAD_RESTORE_KEY = "baalda.reloadRestore";
/** Older than this, the window did not just reload: ignore it. */
export const RELOAD_RESTORE_MAX_AGE_MS = 2 * 60_000;
/** A sane bound on what one snapshot carries. */
const MAX_ITEMS = 200;

export interface ReloadSnapshot {
  v: 1;
  vault: string;
  tabs: string[];
  active: string | null;
  folders: string[];
  at: number;
}

const strings = (x: unknown): string[] =>
  Array.isArray(x) ? [...new Set(x.filter((s): s is string => typeof s === "string" && s.length > 0))].slice(0, MAX_ITEMS) : [];

/** Parse a stored snapshot; null when it is missing, malformed, stale or for another vault. */
export function parseSnapshot(raw: string | null, vault: string, now: number): ReloadSnapshot | null {
  if (!raw) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.v !== 1 || d.vault !== vault || typeof d.at !== "number") return null;
  if (now - d.at > RELOAD_RESTORE_MAX_AGE_MS || d.at - now > 5_000) return null;
  const tabs = strings(d.tabs);
  const active = typeof d.active === "string" && d.active ? d.active : null;
  return { v: 1, vault, tabs, active, folders: strings(d.folders), at: d.at };
}

/** Folders to open, parents before children, so each listing has its parent in place. */
export function foldersInOpenOrder(folders: readonly string[]): string[] {
  const depth = (p: string) => p.split("/").length;
  return [...new Set(folders)].sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** The tabs to bring back, in their order, and the one to show. */
export function tabsToRestore(
  snap: Pick<ReloadSnapshot, "tabs" | "active">,
  exists: (path: string) => boolean,
): { tabs: string[]; active: string | null } {
  const tabs = snap.tabs.filter(exists);
  const active = snap.active && tabs.includes(snap.active) ? snap.active : (tabs[tabs.length - 1] ?? null);
  return { tabs, active };
}

// ---- the window's copy ------------------------------------------------------

let folderSource: (() => string[]) | null = null;
/** The sidebar names its open folders through this (it owns the tree). */
export function setOpenFoldersSource(fn: () => string[]): () => void {
  folderSource = fn;
  return () => {
    if (folderSource === fn) folderSource = null;
  };
}

function storage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** Written as the page goes away. */
export function saveForReload(state: { vault: string | null; tabs: readonly string[]; active: string | null }): void {
  const s = storage();
  if (!s) return;
  try {
    if (!state.vault) {
      s.removeItem(RELOAD_RESTORE_KEY);
      return;
    }
    let folders: string[] = [];
    try {
      folders = folderSource?.() ?? [];
    } catch {
      folders = [];
    }
    const snap: ReloadSnapshot = {
      v: 1,
      vault: state.vault,
      tabs: [...state.tabs].slice(0, MAX_ITEMS),
      active: state.active,
      folders: folders.slice(0, MAX_ITEMS),
      at: Date.now(),
    };
    s.setItem(RELOAD_RESTORE_KEY, JSON.stringify(snap));
  } catch {
    /* storage full or blocked: a reload just starts empty, as before */
  }
}

// Read once per page load, then removed, so a later vault switch or a second
// reload never brings back something older.
let loaded: string | null | undefined;
function raw(): string | null {
  if (loaded === undefined) {
    const s = storage();
    try {
      loaded = s?.getItem(RELOAD_RESTORE_KEY) ?? null;
      s?.removeItem(RELOAD_RESTORE_KEY);
    } catch {
      loaded = null;
    }
  }
  return loaded;
}
const used = { tabs: false, folders: false };

/** The tabs saved for this vault before the reload, once. */
export function takeTabs(vault: string): Pick<ReloadSnapshot, "tabs" | "active"> | null {
  if (used.tabs) return null;
  const snap = parseSnapshot(raw(), vault, Date.now());
  used.tabs = true;
  return snap && (snap.tabs.length > 0 || snap.active) ? { tabs: snap.tabs, active: snap.active } : null;
}

/** The open folders saved for this vault before the reload, once. */
export function takeFolders(vault: string): string[] {
  if (used.folders) return [];
  const snap = parseSnapshot(raw(), vault, Date.now());
  used.folders = true;
  return snap ? foldersInOpenOrder(snap.folders) : [];
}
