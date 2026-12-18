import { describe, expect, it } from "vitest";
import { effectiveStorageLimit } from "../src/billing/entitlements.js";

/** The plain rule: no limit stays none; a vault with no recorded usage meets
 *  the plan's limit; one with recorded usage meets the larger of the plan's
 *  limit and its usage then plus the extra (a negative extra counts as 0). */
function plain(plan: number | null, baseline: number | null, extra: number): number | null {
  if (plan === null) return null;
  if (baseline === null) return plan;
  const own = baseline + (extra > 0 ? extra : 0);
  return own > plan ? own : plan;
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

describe("effectiveStorageLimit", () => {
  for (const seed of [1, 7, 42, 2026, 99991]) {
    it(`matches the plain rule (seed ${seed})`, () => {
      const r = rng(seed);
      const pick = (max: number) => Math.floor(r() * max);
      for (let i = 0; i < 2000; i++) {
        const plan = r() < 0.1 ? null : pick(2 ** 32);
        const baseline = r() < 0.2 ? null : pick(2 ** 33);
        const extra = r() < 0.1 ? -pick(1000) : pick(2 ** 30);
        expect(effectiveStorageLimit(plan, baseline, extra)).toBe(plain(plan, baseline, extra));
      }
    });
  }
  it("edges", () => {
    expect(effectiveStorageLimit(null, 5, 5)).toBeNull();
    expect(effectiveStorageLimit(100, null, 50)).toBe(100);
    expect(effectiveStorageLimit(100, 0, 50)).toBe(100);
    expect(effectiveStorageLimit(100, 80, 50)).toBe(130);
    expect(effectiveStorageLimit(100, 80, -50)).toBe(100);
  });
});
