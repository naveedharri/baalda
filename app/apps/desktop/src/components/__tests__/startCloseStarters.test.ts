// SPDX-License-Identifier: Apache-2.0
// A new vault's "How do you want to start?" pop-up can't be closed: a way has
// to be picked (decided 2026-12-19). Opened from an empty vault's own cards it
// still closes, since those cards stay there to pick from.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const src = readFileSync(join(__dirname, "..", "onboarding", "StartScreen.tsx"), "utf8");

describe("closing the start pop-up", () => {
  it("the X and Escape show only from the empty vault's cards, or once something is in the vault", () => {
    expect(src).toMatch(/const closable = fromEmpty \|\| filled;/);
    expect(src).toMatch(/onClose=\{closable \? dismiss : undefined\}/);
    expect(src).toMatch(/onEscape=\{closable \? dismiss : undefined\}/);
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
  it("the first screen links to the switch that turns the pop-up off, closing the pop-up first", () => {
    expect(src).toContain('aside={screen === "choose" ? { label: "Turn this off?"');
    const fn = src.slice(src.indexOf("function openGuidesSetting"), src.indexOf("// Opened from an empty vault, its first screen"));
    expect(fn.indexOf("onDone();")).toBeGreaterThan(-1);
    expect(fn.indexOf("onDone();")).toBeLessThan(fn.indexOf('requestAccountSettings("appearance")'));
  });
  it("signed out, the link opens sign-in and then the switch", () => {
    const fn = src.slice(src.indexOf("function openGuidesSetting"), src.indexOf("// Opened from an empty vault, its first screen"));
    expect(fn).toContain('if (st.session) return st.requestAccountSettings("appearance");');
    expect(fn).toContain("requestGuidesSettingAfterAuth(true);");
    expect(fn).toContain('st.setAuthPrompt("sign-in");');
    const app = readFileSync(join(__dirname, "..", "..", "App.tsx"), "utf8");
    expect(app).toContain('if (takeGuidesSettingAfterAuth()) useStore.getState().requestAccountSettings("appearance");');
    expect(app).toContain("requestGuidesSettingAfterAuth(false);");
  });
});
