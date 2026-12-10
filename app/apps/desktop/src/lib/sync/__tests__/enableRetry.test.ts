import { describe, expect, it } from "vitest";
import { ApiError } from "../../api";
import { ENABLE_RETRY_MAX_MS, enableRetryDelayMs, isTransientEnableFailure } from "../enableRetry";

describe("isTransientEnableFailure", () => {
  it("retries what says 'not now'", () => {
    for (const s of [408, 425, 429, 500, 502, 503, 504]) expect(isTransientEnableFailure(new ApiError(s, "x")), String(s)).toBe(true);
    expect(isTransientEnableFailure(new TypeError("Load failed"))).toBe(true);
    expect(isTransientEnableFailure(new TypeError("Failed to fetch"))).toBe(true);
    expect(isTransientEnableFailure(new TypeError("fetch failed"))).toBe(true);
    expect(isTransientEnableFailure(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }))).toBe(true);
    expect(isTransientEnableFailure(Object.assign(new Error("listing failed"), { cause: new ApiError(503, "busy") }))).toBe(true);
  });
  it("never retries a real refusal or a bug", () => {
    for (const s of [400, 401, 402, 403, 404, 409, 410, 413, 426]) expect(isTransientEnableFailure(new ApiError(s, "x")), String(s)).toBe(false);
    expect(isTransientEnableFailure(new TypeError("undefined is not an object"))).toBe(false);
    expect(isTransientEnableFailure(new Error("vault changed"))).toBe(false);
    expect(isTransientEnableFailure("busy")).toBe(false);
    expect(isTransientEnableFailure(null)).toBe(false);
  });
});

describe("enableRetryDelayMs", () => {
  it("at most 5, 10, 20, 40 s, then a minute, then every 5 min after ten tries", () => {
    expect([0, 1, 2, 3, 4, 9, 10, 50].map((a) => enableRetryDelayMs(a, () => 1))).toEqual([
      5000, 10000, 20000, 40000, 60000, 60000, 300000, 300000,
    ]);
  });
  it("spreads a crowd over the second half of each wait", () => {
    expect(enableRetryDelayMs(0, () => 0)).toBe(2500);
    expect(enableRetryDelayMs(0, () => 0.5)).toBe(3750);
    expect(enableRetryDelayMs(9, () => 0)).toBe(ENABLE_RETRY_MAX_MS / 2);
    // A thousand apps that failed in the same second: the first wave is at
    // least 2 s wide and no 250 ms slice holds more than a fifth of them.
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const waits = Array.from({ length: 1000 }, () => enableRetryDelayMs(0, random));
    expect(Math.max(...waits) - Math.min(...waits)).toBeGreaterThan(2000);
    const slices = new Map<number, number>();
    for (const w of waits) slices.set(Math.floor(w / 250), (slices.get(Math.floor(w / 250)) ?? 0) + 1);
    expect(Math.max(...slices.values())).toBeLessThan(200);
  });
});
