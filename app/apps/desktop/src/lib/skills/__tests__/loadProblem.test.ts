import { describe, expect, it } from "vitest";
import { loadProblemText } from "../loadProblem";
import type { SkillLoadProblem } from "../types";

describe("loadProblemText", () => {
  it("says nothing without a problem, on an older server, or for a reason it doesn't know", () => {
    for (const p of [null, undefined, "new_reason", "constructor"]) expect(loadProblemText(p as SkillLoadProblem)).toBeNull();
  });
  it("names the reason", () => {
    expect(loadProblemText("too_many_files")).toMatch(/too many files/);
    expect(loadProblemText("file_names")).toMatch(/may not load/);
  });
});
