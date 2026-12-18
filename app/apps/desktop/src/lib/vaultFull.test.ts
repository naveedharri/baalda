import { describe, expect, it } from "vitest";
import { ALMOST_FULL_LEFT, heldNotesRetryKey, noteLimitChipText, vaultFullCopy, vaultFullView,
  vaultFullSnoozed,
  DEFAULT_REMINDER_HOURS,
} from "./vaultFull";

describe("noteLimitChipText", () => {
  it("says why the team can't see the note, with no count", () => {
    expect(noteLimitChipText(true, null)).toBe("This vault's plan has reached its note limit, so your team can't see this note.");
    expect(noteLimitChipText(false, "Olivia")).toBe(
      "This vault's plan has reached its note limit, so your team can't see this note. Ask Olivia to upgrade.",
    );
    expect(noteLimitChipText(true, null)).not.toMatch(/\d/);
  });
});

describe("vaultFullView", () => {
  it("shows nothing without a limit", () => {
    expect(vaultFullView(500, null)).toBeNull();
    expect(vaultFullView(500, undefined)).toBeNull();
    expect(vaultFullView(null, 240)).toBeNull();
    expect(vaultFullView(5, 0)).toBeNull();
  });
  it("matches its plain definition over many counts and limits", () => {
    for (let limit = 1; limit <= 400; limit += 7) {
      for (let notes = 0; notes <= limit * 1.3; notes++) {
        const v = vaultFullView(notes, limit);
        const shows = limit - notes <= limit * ALMOST_FULL_LEFT;
        expect(v != null).toBe(shows);
        if (v) {
          expect(v.full).toBe(notes >= limit);
          expect(v.percent).toBe(Math.min(100, Math.round((notes / limit) * 100)));
        }
      }
    }
  });
});

describe("vaultFullView for a vault from before the limit", () => {
  it("is quiet the day the limit comes in, however big the vault", () => {
    // Plan limit 1,000; the vault had N notes, so its own limit is N + 1,000.
    for (const had of [0, 50, 999, 1000, 4000, 25000, 250000]) {
      expect(vaultFullView(had, had + 1000, 1000)).toBeNull();
    }
  });
  it("matches its plain definition: notes left against the plan's limit", () => {
    for (const plan of [10, 240, 1000]) {
      for (const extra of [0, 3, 1000]) {
        for (const had of [0, 7, plan, plan * 4]) {
          const limit = Math.max(plan, had + extra);
          for (let notes = had; notes <= limit + 5; notes++) {
            const v = vaultFullView(notes, limit, plan);
            expect(v != null).toBe(limit - notes <= plan * ALMOST_FULL_LEFT);
            if (v) expect(v.full).toBe(notes >= limit);
          }
        }
      }
    }
  });
  it("a new vault's card does not change", () => {
    for (let notes = 0; notes <= 1100; notes++) {
      expect(vaultFullView(notes, 1000, 1000)).toEqual(vaultFullView(notes, 1000));
    }
  });
});

describe("vaultFullCopy", () => {
  it("names no counts once full, however far past the limit", () => {
    for (const notes of [240, 1000, 2500, 100000]) {
      const c = vaultFullCopy(vaultFullView(notes, 240)!, true, null);
      expect(c).toEqual({
        title: "This vault is full",
        subtitle: "Free plan note limit reached",
        body: "New notes stay on this computer until you upgrade.",
        meter: "Limit reached",
      });
      expect(Object.values(c).join(" ")).not.toMatch(/\d/);
    }
  });
  it("counts what is left before the limit", () => {
    expect(vaultFullCopy(vaultFullView(200, 240)!, true, null)).toEqual({
      title: "This vault is almost full",
      subtitle: "Free plan note limit",
      body: "Upgrade for unlimited notes.",
      meter: "40 notes left",
    });
    expect(vaultFullCopy(vaultFullView(239, 240)!, true, null).meter).toBe("1 note left");
  });
  it("tells everyone else whom to ask", () => {
    expect(vaultFullCopy(vaultFullView(300, 240)!, false, "Olivia").body).toBe("New notes stay on this computer. Ask Olivia to upgrade.");
    expect(vaultFullCopy(vaultFullView(200, 240)!, false, null).body).toBe("Ask the vault owner to upgrade for unlimited notes.");
  });
  it("counts over the limit as full", () => {
    expect(vaultFullView(260, 240)).toEqual({ full: true, notes: 260, limit: 240, percent: 100 });
  });
});

describe("vaultFullSnoozed (Not now)", () => {
  const H = 3_600_000;
  it("matches its plain definition over a generated corpus", () => {
    for (const seed of [1, 7, 42, 99, 2026]) {
      let s = seed;
      const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
      for (let i = 0; i < 2000; i++) {
        const hours = rnd() < 0.15 ? (rnd() < 0.5 ? null : -5) : Math.floor(rnd() * 400);
        const at = Math.floor(rnd() * 1e12);
        const now = at + Math.floor(rnd() * 500) * H;
        const heldThen = Math.floor(rnd() * 30);
        const heldNow = heldThen + Math.floor(rnd() * 3) - 1;
        const snooze = rnd() < 0.1 ? null : { at, held: heldThen };
        const h = typeof hours === "number" && hours >= 0 ? hours : DEFAULT_REMINDER_HOURS;
        const expected = snooze !== null && heldNow <= heldThen && now - at < h * H;
        expect(vaultFullSnoozed(snooze, now, heldNow, hours)).toBe(expected);
      }
    }
  });
  it("comes back after the interval, or at once when another note is held back", () => {
    const at = 1_000_000;
    expect(vaultFullSnoozed({ at, held: 2 }, at + 167 * H, 2, 168)).toBe(true);
    expect(vaultFullSnoozed({ at, held: 2 }, at + 168 * H, 2, 168)).toBe(false);
    expect(vaultFullSnoozed({ at, held: 2 }, at + 1000, 3, 168)).toBe(false);
    expect(vaultFullSnoozed({ at, held: 2 }, at + 1000, 1, 168)).toBe(true);
    expect(vaultFullSnoozed({ at, held: 0 }, at + 2 * H, 0, 1)).toBe(false);
    expect(vaultFullSnoozed({ at, held: 0 }, at + 1, 0, 0)).toBe(false);
    expect(vaultFullSnoozed(null, at, 0, 168)).toBe(false);
  });
});

describe("vaultFullCopy on Plus", () => {
  it("names Plus and the account's notes, never the vault", () => {
    const full = vaultFullCopy({ full: true, notes: 100, limit: 100, percent: 100 }, true, null, "Plus");
    expect(full.title).toBe("Your notes are at the limit");
    expect(full.subtitle).toBe("Plus plan note limit reached");
    const almost = vaultFullCopy({ full: false, notes: 90, limit: 100, percent: 90 }, true, null, "Plus");
    expect(almost.title).toBe("Your notes are almost at the limit");
    expect(almost.subtitle).toBe("Plus plan note limit");
  });
});

describe("held-back notes go again when there is room", () => {
  it("asks once per usage answer with room, never while full or with nothing held", () => {
    expect(heldNotesRetryKey("o", 1000, 1000, 500, null)).toBeNull(); // full
    expect(heldNotesRetryKey("o", 990, 1000, 0, null)).toBeNull(); // nothing held
    const k = heldNotesRetryKey("o", 990, 1000, 500, null);
    expect(k).not.toBeNull();
    // The server still refused after that ask: the same answer does not ask again.
    expect(heldNotesRetryKey("o", 990, 1000, 500, k)).toBeNull();
    // Something moved (a note deleted, the limit raised): ask again.
    expect(heldNotesRetryKey("o", 989, 1000, 500, k)).not.toBeNull();
    expect(heldNotesRetryKey("o", 990, null, 500, k)).not.toBeNull();
    // Another vault with the same numbers is its own answer.
    expect(heldNotesRetryKey("p", 990, 1000, 500, k)).not.toBeNull();
  });

  it("a paid upgrade sends them too: the Upgrade window's success and the checkout hand-back", async () => {
    const fs = await import("node:fs");
    const dialog = fs.readFileSync(new URL("../components/UpgradeDialog.tsx", import.meta.url), "utf8");
    expect(dialog).toMatch(/if \(phase === "success"\) syncManager\.retryNoteLimitHolds\(\)/);
    const store = fs.readFileSync(new URL("../store.ts", import.meta.url), "utf8");
    const link = store.indexOf("handleBillingLink: async");
    expect(link).toBeGreaterThan(0);
    expect(store.slice(link, link + 1500)).toContain("syncManager.retryNoteLimitHolds()");
  });

  it("the card asks through that guard, never straight away", async () => {
    const fs = await import("node:fs");
    const src = fs.readFileSync(new URL("../components/VaultFullCard.tsx", import.meta.url), "utf8");
    const at = src.indexOf("syncManager.retryNoteLimitHolds()");
    expect(at).toBeGreaterThan(0);
    expect(src.lastIndexOf("heldNotesRetryKey(", at)).toBeGreaterThan(0);
    expect(src.match(/retryNoteLimitHolds\(\)/g)).toHaveLength(1);
  });
});
