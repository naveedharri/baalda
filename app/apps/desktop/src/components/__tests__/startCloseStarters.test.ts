// SPDX-License-Identifier: Apache-2.0
// Closing the "How do you want to start?" pop-up of a just-created vault gives
// it the starter notes, so nobody lands in an empty vault with nothing to show.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const src = readFileSync(join(__dirname, "..", "onboarding", "StartScreen.tsx"), "utf8");

describe("closing the start pop-up", () => {
  it("the X and Escape both go through dismiss", () => {
    expect(src).toMatch(/onClose=\{\(\) => void dismiss\(\)\}/);
    expect(src).toMatch(/onEscape=\{\(\) => void dismiss\(\)\}/);
  });
  it("dismiss adds the starter notes, except from the empty vault's cards or once an AI has started writing", () => {
    // Copying the prompt alone doesn't count: it may never be pasted.
    expect(src).toMatch(/const startersOnClose = !fromEmpty && !build\.reached;/);
    expect(src).toMatch(/if \(startersOnClose[\s\S]*?\) \{[\s\S]*?await applyStart\(writeStarterNotes\)/);
  });
  it("the account is marked when the pop-up is gone through, not when it shows (Back gives it another go)", () => {
    expect(src).toMatch(/onDone=\{\(\) => \{[\s\S]*?rememberOnboardingSeen\(\);[\s\S]*?setStartChoice\(false\)/);
    const leave = src.slice(src.indexOf("async function leave"), src.indexOf("const goTo"));
    expect(leave).not.toMatch(/rememberOnboardingSeen/);
  });
});
