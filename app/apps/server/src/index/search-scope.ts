// SPDX-License-Identifier: Apache-2.0
import { pool } from "../db/pool.js";
import { listReadableDocsInVault, readsWholeVault } from "../permissions/vault-docs.js";
import { folderPathOf, itemIdsInFolder } from "../registry/tree-ops.js";

/** Advertised in `GET /health` `features`: search takes `folder`. An older server
 *  ignores the parameter and searches the whole vault, so an app asks first. */
export const SEARCH_FOLDER_FEATURE = "search-folder";

/** What {@link searchNoteIndex} may rank for one person. */
export interface SearchScope {
  readableDocIds: ReadonlySet<string>;
  vaultWideReader: boolean;
  everyLiveDoc: boolean;
}

/**
 * What one person's search may rank, for the HTTP route and the MCP tool alike.
 *
 * Candidates are narrowed BEFORE scoring: a score is computed over content, so
 * scoring what a person can't read would tell them about it, and a folder applied
 * to the top results would lose matches that others outrank.
 *
 * Whole vault: a reader of everything is searched by vault alone, so its id list
 * is never built, and also gets the `attachments/` drops, which have no doc of
 * their own.
 *
 * One folder: what is in it AND what the person may read. Both flags are off, for
 * an owner too: with `everyLiveDoc` the ids are not looked at, and a drop lives in
 * `attachments/`, outside every folder. The readable list is read even when the
 * folder holds nothing, so the time taken doesn't tell a hidden folder from one
 * that isn't there.
 */
export async function searchScope(userId: string, vaultId: string, folder?: string | null): Promise<SearchScope> {
  const path = folderPathOf(folder);
  const whole = await readsWholeVault(pool, userId, vaultId);
  // Shared with other requests: read, never edited.
  const readable = whole ? null : await listReadableDocsInVault(userId, vaultId);
  if (path === null) return { readableDocIds: readable ?? new Set(), vaultWideReader: whole, everyLiveDoc: whole };
  const inside = await itemIdsInFolder(pool, vaultId, path);
  return {
    readableDocIds: new Set(readable ? inside.filter((id) => readable.has(id)) : inside),
    vaultWideReader: false,
    everyLiveDoc: false,
  };
}
