import { describe, expect, it } from "vitest";
import { titleAfterMove } from "../src/registry/tree-ops.js";

describe("a note's title when its file is renamed", () => {
  it.each([
    ["Untitled", "Notes/Untitled.md", "Notes/Plan.md", "Plan"],
    ["Untitled 2", "Untitled 2.md", "v1.2 plan.md", "v1.2 plan"],
    ["Plan", "a/Plan.md", "b/Plan.md", "Plan"],
    ["My heading", "Untitled.md", "Plan.md", "My heading"],
    [null, "Untitled.md", "Plan.md", null],
  ])("%s: %s -> %s", (title, from, to, want) => {
    expect(titleAfterMove({ title, rel_path: from }, to)).toBe(want);
  });
});
