// The sidebar's BASE arrangement — what the tree looks like before the user's
// own drag-and-drop arrangement is layered on top of it.
//
// Two layers, and the order between them is the whole design:
//
//   sortTree()  →  the base order, from a preference (recent / A–Z / Z–A),
//                  optionally overridden per folder (`FolderSorts`)
//   applyOrder() →  the user's manual per-folder arrangement, pinned on top
//
// Because `applyOrder` ranks the items a folder has been arranged with and
// leaves every *unranked* item in the order it received, sorting first means
// changing the sort can never disturb an arrangement someone made by hand: a
// folder they dragged into place keeps its position, while the folders and
// files they never touched — including everything inside that folder — follow
// the sort. That is the property to preserve if this is ever refactored.
//
// Pure and dependency-free (the TreeNode import is type-only) so it tests in a
// plain Node environment.

import type { TreeNode } from "../ipc";
import { ownValue } from "../ownKey";

/** How the sidebar arranges anything the user hasn't arranged themselves. */
export type TreeSort = "recent" | "name" | "name-desc";

export const TREE_SORTS: Array<{ id: TreeSort; label: string; hint: string }> = [
  { id: "recent", label: "Recently modified", hint: "Newest notes first" },
  { id: "name", label: "Name (A–Z)", hint: "Alphabetical" },
  {
    id: "name-desc",
    label: "Name (Z–A)",
    hint: "Reverse alphabetical: dated notes like 2026-09-23 newest first",
  },
];

export function isTreeSort(v: unknown): v is TreeSort {
  return v === "recent" || v === "name" || v === "name-desc";
}

/**
 * Per-folder overrides of the base sort, keyed by folder path. A folder's entry
 * applies to it and everything below it, until a deeper folder sets its own —
 * so "Daily: Name (Z–A)" puts the latest daily note on top while the rest of
 * the vault keeps the vault-wide sort. It REPLACES the base sort for that
 * subtree rather than adding a layer: the hand-made arrangement (`applyOrder`)
 * still sits on top of whatever this picks.
 */
export type FolderSorts = Record<string, TreeSort>;

/** Sidebar rows are titles, so compare them the way a reader would: "note 10"
 *  after "note 9", case- and accent-insensitively. */
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function byName(a: TreeNode, b: TreeNode): number {
  return collator.compare(a.name, b.name);
}

/**
 * Sort a tree level (and, recursively, everything under it).
 *
 * Folders always come first and always sort A–Z, in BOTH modes. A folder's
 * mtime moves whenever anything inside it does, so sorting folders by recency
 * would shuffle the sidebar's skeleton every time a note is saved — the part of
 * the tree a user navigates by muscle memory. Recency is a property of the
 * notes, so that is where the mode applies. (This is also what "default to
 * recent for the files, mostly not the folders" asks for.)
 *
 * Ties and missing mtimes (0/absent) fall back to name order, so the result is
 * total and stable rather than dependent on what `read_dir` happened to yield.
 */
export function sortTree(
  nodes: TreeNode[],
  mode: TreeSort,
  folderSorts: FolderSorts = {},
): TreeNode[] {
  const dirs: TreeNode[] = [];
  const files: TreeNode[] = [];
  for (const n of nodes) (n.isDir ? dirs : files).push(n);

  // Z–A reverses folders too: it is a name order, so it cannot shuffle the
  // skeleton the way recency would, and a `2026/` above `2025/` is the point.
  dirs.sort(mode === "name-desc" ? (a, b) => byName(b, a) : byName);
  files.sort(
    mode === "name"
      ? byName
      : mode === "name-desc"
        ? (a, b) => byName(b, a)
        : (a, b) => (b.modified ?? 0) - (a.modified ?? 0) || byName(a, b),
  );

  return [...dirs, ...files].map((n) =>
    n.children
      ? { ...n, children: sortTree(n.children, ownValue(folderSorts, n.path) ?? mode, folderSorts) }
      : n,
  );
}

/** Re-key folder sorts after a rename or move, carrying the subtree with it. */
export function renameInFolderSorts(
  sorts: FolderSorts,
  oldPath: string,
  newPath: string,
): FolderSorts {
  let changed = false;
  const out: FolderSorts = {};
  for (const [path, sort] of Object.entries(sorts)) {
    const moved =
      path === oldPath
        ? newPath
        : path.startsWith(oldPath + "/")
          ? newPath + path.slice(oldPath.length)
          : path;
    if (moved !== path) changed = true;
    out[moved] = sort;
  }
  return changed ? out : sorts;
}

/**
 * Freeze the recency sort key of every file node we have already placed.
 *
 * `"recent"` sorts files by their `.md` file's mtime, and a sync run rewrites
 * files: a bulk wave in a 1,560-note vault moved 1,372 mtimes inside three
 * minutes (measured 2026-09-04). Every one of those writes re-sorted the folder
 * it was in, and arborist positions rows absolutely — so the row under the
 * pointer became a *different* row several times a second. That is the sidebar
 * "blinking on hover" and the clicks that "land on the wrong thing / feel
 * blocked" while something syncs: the highlight follows the cursor, but the
 * content beneath it keeps being replaced.
 *
 * So while the sidebar is being used (or while a wave is in flight), sort by the
 * mtime each row was FIRST seen with. `pins` is the caller's memory of that,
 * keyed by path: a path already in it keeps its remembered key, a new path
 * records its current one (so a note created mid-wave still appears at the top,
 * where it belongs). Clearing `pins` thaws it, and the next sort is the true one.
 *
 * Folders are untouched — they sort by name in both modes.
 */
export function pinModified(nodes: TreeNode[], pins: Map<string, number>): TreeNode[] {
  let changed = false;
  const out = nodes.map((n) => {
    if (n.isDir) {
      if (!n.children) return n;
      const kids = pinModified(n.children, pins);
      if (kids === n.children) return n;
      changed = true;
      return { ...n, children: kids };
    }
    const live = n.modified ?? 0;
    const pinned = pins.get(n.path);
    if (pinned === undefined) {
      pins.set(n.path, live);
      return n;
    }
    if (pinned === live) return n;
    changed = true;
    return { ...n, modified: pinned };
  });
  // Identity is load-bearing: an unchanged level returns the SAME array, so a
  // refresh that moved nothing cannot invalidate a memo downstream.
  return changed ? out : nodes;
}
