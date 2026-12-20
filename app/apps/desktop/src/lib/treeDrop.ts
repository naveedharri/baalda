// SPDX-License-Identifier: Apache-2.0
/**
 * Where files dropped from outside the app land in the sidebar. Only a folder
 * row takes them; a note row (even one inside a folder) or empty space means
 * the vault root. Before, a note row stood for its parent folder, so a drop
 * that merely passed over a note inside a folder went into that folder.
 *
 * Each row carries `data-tree-dir` (a folder: itself; a note: its parent) and
 * `data-tree-path` (itself), so a row is a folder exactly when they match.
 */
export function dropFolderOfRow(treeDir: string | undefined, treePath: string | undefined): string {
  if (treeDir === undefined || treePath === undefined || treePath === "") return "";
  return treeDir === treePath ? treePath : "";
}
