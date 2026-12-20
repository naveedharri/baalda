// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { ApiError, type BillingConfig } from "./api";
import {
  billingErrorText,
  freeControlsLine,
  freePlanIncludes,
  FREE_PLAN_INCLUDES,
  invitePrewarning,
  membersSeatLine,
  planName,
  planPriceLine,
  plusPerMonth,
  plusPlanIncludes,
  checkoutPlanLine,
  planPriceText,
  teamCheckoutPaid,
  vaultPlanLine,
  yearlySavingsLabel,
} from "./billing";
import { vaultPagePlanLine } from "./accountVaultPage";

const PLUS: NonNullable<BillingConfig["plus"]> = {
  currency: "usd",
  prices: [
    { interval: "month", amount: 800 },
    { interval: "year", amount: 7200 },
  ],
  people: 2,
  syncedVaults: null,
  storageMb: 10240,
  notes: 100000,
  agents: 10,
};
const TEAM: NonNullable<BillingConfig["team"]> = {
  minSeats: 3,
  currency: "usd",
  prices: [
    { interval: "month", perSeat: 1000 },
    { interval: "year", perSeat: 9600 },
  ],
};

/** A small seeded generator, so a failure names its seed. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("Plus card list", () => {
  it("lists the server's own Plus limits, account-wide", () => {
    expect(plusPlanIncludes({ plus: PLUS })).toEqual([
      "2 people",
      "10 agent accounts",
      "Unlimited synced vaults",
      "Up to 100,000 notes",
      "10 GB of attachments",
      "Standalone file sync",
    ]);
  });

  it("is empty when the server offers no Plus", () => {
    expect(plusPlanIncludes({})).toEqual([]);
    expect(plusPlanIncludes(null)).toEqual([]);
  });

  it("follows any limits the server sets (generated)", () => {
    for (const seed of [1, 7, 42, 99, 2026]) {
      const r = rng(seed);
      for (let i = 0; i < 300; i++) {
        const people = 1 + Math.floor(r() * 9);
        const agents = Math.floor(r() * 6);
        const vaults = r() < 0.4 ? null : 1 + Math.floor(r() * 9);
        const notes = r() < 0.3 ? null : 1 + Math.floor(r() * 500000);
        const storageMb = 1 + Math.floor(r() * 50000);
        const list = plusPlanIncludes({ plus: { ...PLUS, people, agents, syncedVaults: vaults, notes, storageMb } });
        const plain = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
        expect(list[0], `seed ${seed}`).toBe(plain(people, "person", "people"));
        expect(list[1]).toBe(plain(agents, "agent account", "agent accounts"));
        expect(list[2]).toBe(vaults == null ? "Unlimited synced vaults" : plain(vaults, "synced vault", "synced vaults"));
        expect(list[3]).toBe(notes == null ? "Unlimited notes" : `Up to ${notes.toLocaleString("en-US")} notes`);
        expect(list[4]).toMatch(/ of attachments$/);
      }
    }
  });
});

describe("Free card from the server's settings", () => {
  it("uses the server's people, agents and vaults when sent", () => {
    const list = freePlanIncludes({ free: { people: 3, syncedVaults: 2, agents: 2 } });
    expect(list.slice(0, 3)).toEqual(["3 people", "2 agent accounts", "2 synced vaults"]);
    expect(freeControlsLine({ free: { people: 3, syncedVaults: 2 } })).toBe("Up to 3 people · 2 synced vaults");
  });

  it("keeps today's words when an older server sends nothing", () => {
    expect(freePlanIncludes(null).slice(0, 3)).toEqual([...FREE_PLAN_INCLUDES.slice(0, 3)]);
    expect(freeControlsLine(null)).toBe("Up to 2 people · 1 synced vault");
  });
});

describe("Plus prices", () => {
  it("shows a yearly price spread over 12 months", () => {
    expect(plusPerMonth(PLUS, "month")).toBe(800);
    expect(plusPerMonth(PLUS, "year")).toBe(600);
    expect(plusPerMonth({ prices: [] }, "year")).toBeNull();
  });

  it("names the bigger yearly saving when Plus and Team differ", () => {
    // Team saves 20 % a year, Plus 25 %.
    expect(yearlySavingsLabel({ team: TEAM, plus: PLUS })).toBe("Save up to 25%");
    expect(yearlySavingsLabel({ team: TEAM })).toBe("Save 20%");
    expect(yearlySavingsLabel({ plus: PLUS })).toBe("Save 25%");
  });

  it("prices the Plus plan line", () => {
    expect(planPriceLine("plus", "month", TEAM, PLUS)).toBe("$8 / month");
    expect(planPriceLine("plus", "year", TEAM, PLUS)).toBe("$72 / year");
    expect(planPriceLine("plus", "year", TEAM, null)).toBe("Plus");
  });
});

describe("Plus names", () => {
  it("reads Plus everywhere the plan is named", () => {
    expect(planName("plus")).toBe("Plus");
    expect(planName("team")).toBe("Team");
    expect(planName("free")).toBe("Free");
    const fmtDate = (s: string) => s;
    const account = {
      id: "a",
      plan: "plus" as const,
      status: "active" as const,
      cancelAtPeriodEnd: false,
      currentPeriodEnd: null,
      lapsed: false,
    };
    expect(vaultPlanLine({ account, vaultAccountId: "a", fallbackPlan: "plus", isOwner: true, fmtDate }).plan).toBe("Plus");
    expect(vaultPlanLine({ account: null, vaultAccountId: "b", fallbackPlan: "plus", isOwner: false, fmtDate }).plan).toBe("Plus");
    expect(vaultPagePlanLine({ onMyAccount: true, accountPlan: "plus", ownerName: null })).toBe("On your Plus account");
  });

  it("counts a paid Plus checkout as paid", () => {
    expect(teamCheckoutPaid({ plan: "plus", status: "active" })).toBe(true);
    expect(teamCheckoutPaid({ plan: "free", status: "none" })).toBe(false);
  });

  it("says Plus's own people limit, and points a full Plus at Team", () => {
    const acct = { plan: "plus" as const, seats: { purchased: null, used: 2, reserved: 0 }, limits: { people: 2 } };
    expect(membersSeatLine(acct, null, true)).toBe("Plus includes 2 people on this account (2 of 2 used)");
    expect(invitePrewarning(acct, null, true)?.action).toBe("upgrade");
    expect(invitePrewarning({ ...acct, seats: { ...acct.seats, used: 1 } }, null, true)).toBeNull();
  });
});

describe("moving from Plus to Team", () => {
  it("names each plan's price the way the tiles and the waiting screen show it", () => {
    expect(planPriceText({ plan: "plus", cents: 7200, currency: "usd", interval: "year" })).toBe("$72 a year");
    expect(planPriceText({ plan: "team", cents: 1000, currency: "usd", interval: "month" })).toBe("$10 per seat a month");
    expect(planPriceText({ plan: "team", cents: null, currency: "usd", interval: "year" })).toBe("");
    expect(checkoutPlanLine({ plan: "plus", cents: 800, currency: "usd", interval: "month" })).toBe("Plus · $8 a month");
    expect(checkoutPlanLine({ plan: "team", cents: 9600, currency: "usd", interval: "year" })).toBe("Team · $96 per seat a year");
    expect(checkoutPlanLine({ plan: "pro", cents: undefined, currency: "usd", interval: "year" })).toBe("Pro");
  });

  it("passes on the server's own sentence for Plus refusals", () => {
    const err = (status: number, body: unknown) => new ApiError(status, "x", body);
    expect(
      billingErrorText(err(409, { code: "plus_too_small", message: "Plus is for up to 2 people, and you have 3, counting invitations. Choose Team instead." })),
    ).toMatch(/Choose Team instead/);
    expect(billingErrorText(err(400, { code: "plus_unavailable" }))).toMatch(/Plus isn't available/);
    expect(billingErrorText(err(409, { code: "subscription_canceling" }), "switch")).toMatch(/Resume it first/);
    // After a switch whose seats failed, a second click must not say "Nothing was charged".
    expect(billingErrorText(err(409, { code: "not_on_plus" }), "switch")).toBe("You're already on Team. Close this window to see your plan.");
    expect(billingErrorText(err(409, { code: "switch_in_progress" }), "switch")).toMatch(/already under way/);
    expect(invitePrewarning({ plan: "plus", seats: { purchased: null, used: 2, reserved: 0 }, limits: { people: 2 } } as never, null, true)?.title).toBe("Plus includes 2 people");
    expect(billingErrorText(err(502, { code: "switch_failed", message: "raw provider text" }), "switch")).toMatch(
      /couldn't move you to Team.*Nothing was charged/,
    );
  });
});
