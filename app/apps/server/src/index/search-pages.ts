// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import type { SearchScope } from "./search-scope.js";
import { onlyMatches, searchNoteIndex, type NoteSearchHit } from "./indexer.js";

/**
 * Search results a page at a time (#481).
 *
 * The order of a search is total: score, then notes before files, then the
 * database's id order. An item's score depends on nothing but the query and the
 * item, so the last result of a page is a place in that order and the next page
 * is what follows it. Nothing is kept on the server between pages: each one is
 * ranked, and its access decided, again. Something edited between two pages may
 * therefore move across the place and be missed or shown twice.
 */

/** Advertised in `GET /health` `features`: search answers `nextCursor` and takes
 *  `cursor`. An older server ignores it and gives the first page again. */
export const SEARCH_PAGES_FEATURE = "search-pages";

/** The last result a caller has seen. */
export interface SearchPlace {
  score: number;
  kind: "note" | "file";
  id: string;
}

export class InvalidSearchCursor extends Error {
  constructor() {
    super("Invalid cursor: pass the nextCursor of the previous page, with the same query, folder and file option");
  }
}

/** What the cursor belongs to: another search's place means nothing here. */
function searchMark(s: { vaultId: string; query: string; folder?: string | null; includeFiles?: boolean }): string {
  return createHash("sha256")
    .update(JSON.stringify([s.vaultId, s.query, s.folder ?? "", s.includeFiles !== false]))
    .digest("base64url")
    .slice(0, 10);
}

function encode(mark: string, h: NoteSearchHit): string {
  const id = h.kind === "note" ? h.docId : h.blobId;
  return Buffer.from(JSON.stringify([mark, h.score, h.kind, id])).toString("base64url");
}

function decode(mark: string, cursor: string): SearchPlace {
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidSearchCursor();
  }
  if (!Array.isArray(v) || v.length !== 4) throw new InvalidSearchCursor();
  const [m, score, kind, id] = v as unknown[];
  if (m !== mark || typeof score !== "number" || !(score > 0) || !Number.isFinite(score)) throw new InvalidSearchCursor();
  if ((kind !== "note" && kind !== "file") || typeof id !== "string" || !id || id.length > 200 || id.includes("\0")) {
    throw new InvalidSearchCursor();
  }
  return { score, kind, id };
}

/**
 * One page of matches. `nextCursor` is null exactly when nothing follows.
 * `cursor` null or absent = the first page.
 */
export async function searchPage(
  opts: Omit<Parameters<typeof searchNoteIndex>[0], "after" | keyof SearchScope> & {
    scope: SearchScope;
    folder?: string | null;
    cursor?: string | null;
  },
): Promise<{ results: NoteSearchHit[]; nextCursor: string | null }> {
  const { scope, folder, cursor, ...search } = opts;
  const mark = searchMark({ ...search, folder });
  const after = cursor === undefined || cursor === null ? undefined : decode(mark, cursor);
  const hits = onlyMatches(await searchNoteIndex({ ...search, ...scope, k: search.k + 1, after }));
  const results = hits.slice(0, search.k);
  return { results, nextCursor: hits.length > search.k ? encode(mark, results[results.length - 1]) : null };
}
