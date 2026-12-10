import { describe, expect, it } from "vitest";
import { LOCAL_BATCH_RETRY_FIRST_MS, LOCAL_BATCH_RETRY_MAX_MS, localBatchRetryDelayMs } from "../localChangeRetry";

describe("localBatchRetryDelayMs", () => {
  it("starts at 15 s, doubles, and settles at 5 min", () => {
    expect([0, 1, 2, 3, 4, 5, 50].map(localBatchRetryDelayMs)).toEqual([15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
    expect(localBatchRetryDelayMs(-3)).toBe(LOCAL_BATCH_RETRY_FIRST_MS);
    expect(localBatchRetryDelayMs(Number.MAX_SAFE_INTEGER)).toBe(LOCAL_BATCH_RETRY_MAX_MS);
  });

  it("an hour of failures costs at most 16 rounds (was about 1,200)", () => {
    let t = 0;
    let rounds = 0;
    while (t < 3_600_000) t += localBatchRetryDelayMs(rounds++);
    expect(rounds).toBeLessThanOrEqual(16);
  });
});
