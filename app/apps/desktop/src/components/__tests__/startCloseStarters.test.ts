// SPDX-License-Identifier: Apache-2.0
// A new vault's "How do you want to start?" pop-up can't be closed: a way has
// to be picked (decided 2026-12-19). Opened from an empty vault's own cards it
// still closes, since those cards stay there to pick from.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const src = readFileSync(join(__dirname, "..", "onboarding", "StartScreen.tsx"), "utf8");

describe("closing the start pop-up", () => {
  it("only the pop-up opened from the empty vault's cards has the X and Escape", () => {
    expect(src).toMatch(/onClose=\{fromEmpty \? dismiss : undefined\}/);
    expect(src).toMatch(/onEscape=\{fromEmpty \? dismiss : undefined\}/);
  });
  it("closing never writes starter notes any more (nothing closes a new vault's pop-up)", () => {
    const dismiss = src.slice(src.indexOf("function dismiss"), src.indexOf("// Opened from an empty vault, its first screen"));
    expect(dismiss).not.toMatch(/writeStarterNotes/);
  });
  it("the account is marked when the pop-up is gone through, not when it shows (Back gives it another go)", () => {
    expect(src).toMatch(/onDone=\{\(\) => \{[\s\S]*?rememberOnboardingSeen\(\);[\s\S]*?setStartChoice\(false\)/);
    const leave = src.slice(src.indexOf("async function leave"), src.indexOf("const goTo"));
    expect(leave).not.toMatch(/rememberOnboardingSeen/);
  });
});
