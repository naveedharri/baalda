// SPDX-License-Identifier: Apache-2.0
// The search ranking rule written out plainly (src/index/search-score.ts says
// the same in code). Tests compare every scoring path against this.
import { tokenize } from "../../src/index/embedder.js";

/** The query's distinct words, as a search reads them. */
export function queryWords(query: string): string[] {
  return Array.from(new Set(tokenize(query.slice(0, 1000)))).slice(0, 64);
}

/** Score one item whose distinct words are `words`. */
export function ruleScore(q: string[], words: Set<string>): number {
  if (q.length === 0) return 0;
  const list = [...words];
  const exact = q.filter((w) => words.has(w)).length;
  const partial = q.filter((w) => list.some((d) => d.includes(w))).length;
  const n = words.size;
  const lengthWeight = 1 / (1 + 1.2 * (1 - 0.75 + 0.75 * (n / 150)));
  return (exact * lengthWeight + 0.1 * partial) / q.length;
}

/** A note's words: its title and text. */
export function noteWords(title: string | null, text: string): Set<string> {
  return new Set(tokenize(`${title ?? ""} ${text}`));
}

/** A note's words from its stored token set ("a b c"). */
export function tokenWords(tokens: string): Set<string> {
  return new Set(tokens === "" ? [] : tokens.split(" "));
}

/** A file's words: its upload path's and its text's. */
export function fileWords(relPath: string, text: Set<string>): Set<string> {
  return new Set([...tokenize(relPath), ...text]);
}
