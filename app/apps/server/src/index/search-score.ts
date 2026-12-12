// SPDX-License-Identifier: Apache-2.0
//
// How a search ranks notes and files (2026-12-09). ONE definition, used by
// every path that scores (the row scan in indexer.ts and the column index in
// search-columns.ts), so they agree to the last bit.
//
// For a query and one note or file:
//   Q        the query's distinct words (`tokenize`, first 64)
//   D        the item's distinct words: a note's title and text; a file's
//            upload path and text (`tokenize` of each)
//   exact    query words that are words of D
//   partial  query words found inside some word of D ("plan" in "planning";
//            every exact word is also partial)
//   score    (exact * lengthWeight(|D|) + 0.1 * partial) / |Q|      (0 if Q is empty)
//
// lengthWeight is BM25's length normalisation for a word that occurs
// (k1 = 1.2, b = 0.75), divided by (k1 + 1) so it is at most 1, against a
// fixed typical length: a long note that has the words still outranks a short
// one that has fewer of them, and a short one wins when both have them all.
//
// Words are matched exactly, never through hashed buckets: before, the score's
// main term was the cosine of 256-bucket hashed word counts, so an unrelated
// word sharing a bucket with the query's ranked a note above the one holding
// the word itself. No term is weighted by how rare it is across the vault:
// that count would include notes the searcher cannot read, and a score that
// moves with them tells whether hidden notes hold a word.

import { tokenize } from "./embedder.js";

export const RANK_K1 = 1.2;
export const RANK_B = 0.75;
/** The typical number of distinct words of a note, BM25's average length. */
export const RANK_TYPICAL_WORDS = 150;
export const PARTIAL_WEIGHT = 0.1;

/** BM25's weight of a word that occurs once, over (k1 + 1), for an item of `n` distinct words. */
export function lengthWeight(n: number): number {
  return 1 / (1 + RANK_K1 * (1 - RANK_B + RANK_B * (n / RANK_TYPICAL_WORDS)));
}

/** The score from the counts (see the top of this file). */
export function rankScore(queryWords: number, itemWords: number, exact: number, partial: number): number {
  if (queryWords === 0) return 0;
  return (exact * lengthWeight(itemWords) + PARTIAL_WEIGHT * partial) / queryWords;
}

/** An item's distinct words, ready to match: " w1 w2 … " and how many. */
export interface WordSet {
  padded: string;
  n: number;
}

/** From distinct words (no spaces in a word). */
export function wordSetOf(words: Iterable<string>): WordSet {
  const list = Array.from(new Set(words));
  return { padded: ` ${list.join(" ")} `, n: list.length };
}

/** From a stored token set ("w1 w2 …", distinct, as `searchTokenSet` writes it). */
export function wordSetOfTokens(tokens: string): WordSet {
  if (tokens === "") return { padded: "  ", n: 0 };
  let n = 1;
  for (let i = 0; i < tokens.length; i++) if (tokens.charCodeAt(i) === 32) n++;
  return { padded: ` ${tokens} `, n };
}

/** The words of some text. */
export function wordSetOfText(text: string): WordSet {
  return wordSetOf(tokenize(text));
}

/** A file's words: its upload path's and its text's. */
export function fileWordSet(relPath: string, text: WordSet): WordSet {
  const extra = tokenize(relPath).filter((w) => !text.padded.includes(` ${w} `));
  if (extra.length === 0) return text;
  const more = Array.from(new Set(extra));
  return { padded: `${text.padded}${more.join(" ")} `, n: text.n + more.length };
}

/** Score one item for one query's distinct words. */
export function scoreWords(qTokens: readonly string[], d: WordSet): number {
  let exact = 0;
  let partial = 0;
  for (const q of qTokens) {
    if (!d.padded.includes(q)) continue;
    partial++;
    if (d.padded.includes(` ${q} `)) exact++;
  }
  return rankScore(qTokens.length, d.n, exact, partial);
}
