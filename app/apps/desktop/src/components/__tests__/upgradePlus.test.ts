// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "..", "UpgradeDialog.tsx"), "utf8");
const plan = readFileSync(join(here, "..", "AccountPlanTab.tsx"), "utf8");
const api = readFileSync(join(here, "..", "..", "lib", "api.ts"), "utf8");

describe("Upgrade window with Plus", () => {
  it("keeps the server's Plus settings when it reads them", () => {
    // The config is copied field by field; leaving Plus out hid the Plus card.
    const probe = api.slice(api.indexOf("async probeBillingConfig()"), api.indexOf("async getOrgBilling("));
    expect(probe).toContain("...(data.plus ? { plus: data.plus } : {})");
  });

  it("shows a Plus card only when the server offers Plus", () => {
    expect(src).toMatch(/const plus = teamMode \? \(billingConfig\?\.plus \?\? null\) : null;/);
    expect(src).toMatch(/\{plus && \(\s*<section className="upgrade-tier" aria-label="Plus plan">/);
    expect(src).toContain('upgrade-tiers${plus ? " has-three" : ""}');
  });

  it("opens on the monthly price, and on yearly only when there is no monthly one", () => {
    expect(src).toContain('useState<"month" | "year">(yearly && !monthly ? "year" : "month")');
  });

  it("marks Team as the most popular plan", () => {
    const team = src.slice(src.indexOf('aria-label="Team plan"'));
    expect(team.slice(0, 600)).toContain('<span className="upgrade-tier-badge">Most popular</span>');
    expect(team.slice(0, 600)).toContain("<TierFaces count={3} plus />");
  });

  it("buys Plus with no seats, and Team with seats", () => {
    expect(src).toContain('product === "plus" ? { plan: "plus", interval } : { seats, interval }');
    expect(src).toContain('onClick={() => void startCheckout("plus")}');
  });

  it("moves a Plus account to Team on its own subscription, after saying what it costs", () => {
    // The Team button on Plus opens the "switch" screen, never a new checkout.
    expect(src).toMatch(/if \(onPlus\) \{\s*setError\(null\);\s*setPhase\("switch"\);\s*\} else void startCheckout\("team"\);/);
    expect(src).toContain("await authManager.api.switchToTeam({ seats: switchSeats })");
    // Side by side: Plus now, Team new, and that only the difference is paid today.
    expect(src).toContain('<span className="upgrade-switch-name">Plus</span>');
    expect(src).toContain('<span className="upgrade-switch-name">Team</span>');
    expect(src).toContain("Today you pay only the difference for the rest of this billing period.");
    expect(src).toContain("You can cancel anytime.");
  });

  it("waits for the payment on a three-step screen naming the plan", () => {
    const pay = src.slice(src.indexOf('{(phase === "waiting" || phase === "timeout") && ('));
    expect(pay.indexOf("Pick a plan")).toBeLessThan(pay.indexOf("Pay in your browser"));
    expect(pay.indexOf("Pay in your browser")).toBeLessThan(pay.indexOf("All set"));
    expect(pay).toContain("checkoutPlanLine(");
    expect(pay).toContain("Open checkout again");
    expect(pay).toContain("Check again");
  });

  it("names the plan bought on the success screen", () => {
    expect(src).toContain('bought === "plus" ? "You\'re on Plus" : "You\'re on Team"');
  });
  it("after paying, closes into Plan & Billing with a welcome and confetti", () => {
    const land = src.slice(src.indexOf("const landedRef = useRef(false);")).slice(0, 700);
    expect(land).toMatch(/if \(phase !== "success" \|\| !teamMode \|\| landedRef\.current\) return;/);
    expect(land).toContain("onClose();");
    expect(land).toContain('useStore.getState().requestAccountSettings("plan");');
    expect(land).toContain('"Welcome to Plus! Your vaults have more room now."');
    expect(land).toContain('"Welcome to Team! Your seats are ready."');
    expect(land).toContain("celebrateOverWindow();");
  });


  it("Plan & Billing offers Switch to Team on Plus, never seats", () => {
    expect(plan).toMatch(/\{isPlus \? \(\s*<button className="primary" onClick=\{\(\) => setUpgrading\(true\)\}>\s*Switch to Team/);
    expect(plan).toContain("planName(account.plan)");
  });

  it("once on Team (only the seats failed, or another computer moved it), the switch screen offers Close, never Switch again", () => {
    expect(src).toMatch(/if \(code === "seats_after_switch_failed" \|\| code === "not_on_plus"\) setSwitchedAlready\(true\);/);
    expect(src).toContain("if (busy || switchedAlready) return;");
    const screen = src.slice(src.indexOf('phase === "switch" && ('));
    expect(screen.slice(0, 6000)).toMatch(/\{switchedAlready \? \(\s*<button className="primary sm" onClick=\{onClose\}>\s*Close/);
  });
});
