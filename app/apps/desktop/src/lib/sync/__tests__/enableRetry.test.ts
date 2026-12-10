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
  it("5, 10, 20, 40 s, then a minute, then every 5 min after ten tries, ±20%", () => {
    expect([0, 1, 2, 3, 4, 9, 10, 50].map((a) => enableRetryDelayMs(a, () => 0.5))).toEqual([
      5000, 10000, 20000, 40000, 60000, 60000, 300000, 300000,
    ]);
    expect(enableRetryDelayMs(0, () => 0)).toBe(4000);
    expect(enableRetryDelayMs(0, () => 1)).toBe(6000);
    expect(enableRetryDelayMs(9, () => 1)).toBe(ENABLE_RETRY_MAX_MS * 1.2);
  });
});
