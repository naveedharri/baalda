// SPDX-License-Identifier: Apache-2.0
//
// Search returns only what shares a word with the query: the ranking fills k
// places from every readable note, and those that matched nothing used to come
// back too, at score 0.
import { describe, expect, it } from "vitest";
import { onlyMatches } from "../src/index/indexer.js";

describe("search results", () => {
  it("keeps matches in their order and drops score-0 padding", () => {
    const hits = [
      { docId: "a", score: 0.9 },
      { docId: "b", score: 0.1 },
      { docId: "c", score: 0 },
      { docId: "d", score: 0 },
    ];
    expect(onlyMatches(hits).map((h) => h.docId)).toEqual(["a", "b"]);
    expect(onlyMatches([{ docId: "x", score: 0 }])).toEqual([]);
  });
});
