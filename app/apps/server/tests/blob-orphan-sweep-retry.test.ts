// SPDX-License-Identifier: Apache-2.0
//
// The optional orphan sweep is paced by its last run. A run that fails gives
// its turn back, so the next check tries again instead of a whole interval
// later.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { DAY } = vi.hoisted(() => ({ DAY: 24 * 60 * 60_000 }));
vi.mock("../src/blobs/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/blobs/config.js")>()),
  BLOB_GC_ENABLED: true,
  BLOB_GC_INTERVAL_MS: DAY,
}));

import { pool } from "../src/db/pool.js";
import { BLOB_GC_BACKSTOP_MS, ORPHAN_SWEEP_JOB, runBlobGcTick } from "../src/blobs/gc.js";
import { lastJobRun } from "../src/jobs/job-runs.js";
import { resetDb } from "./helpers/db.js";

describe("orphan sweep pacing", () => {
  beforeEach(async () => {
    await resetDb();
    await pool.query("DELETE FROM job_runs");
  });
  afterAll(async () => {
    await pool.end();
  });

  it("a failed sweep is due again at the next check; a good one waits its interval", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runBlobGcTick(pool, async () => {
      throw new Error("boom");
    });
    // The very next check runs it again, not a day later.
    let runs = 0;
    await runBlobGcTick(pool, async () => (runs++, 0));
    expect(runs).toBe(1);
    // A good run waits its interval.
    await runBlobGcTick(pool, async () => (runs++, 0));
    await runBlobGcTick(pool, async () => (runs++, 0));
    expect(runs).toBe(1);
    expect(BLOB_GC_BACKSTOP_MS).toBeLessThan(DAY);
    const okAt = (await lastJobRun(ORPHAN_SWEEP_JOB))!.getTime();
    expect(okAt + (DAY - 60_000) - Date.now()).toBeGreaterThan(DAY - 5 * 60_000);
  });
});
