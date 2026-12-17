// SPDX-License-Identifier: Apache-2.0
//
// Periodic jobs run by their last run, across restarts, and never twice at
// once from two processes.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { claimJobRun, lastJobRun, msUntilDue, releaseJobRun, schedulePeriodicJob } from "../src/jobs/job-runs.js";
import { resetDb } from "./helpers/db.js";

const DAY = 24 * 60 * 60_000;

describe("job runs", () => {
  beforeEach(async () => {
    await resetDb();
    await pool.query("DELETE FROM job_runs");
  });
  afterAll(async () => {
    await pool.end();
  });

  it("a job never run is claimed once; a second claim inside its period is refused", async () => {
    expect(await claimJobRun("j", DAY)).toBeNull();
    expect(await claimJobRun("j", DAY)).toBe(false);
    expect(await lastJobRun("j")).not.toBeNull();
  });

  it("two processes claiming at once: exactly one runs it", async () => {
    const got = await Promise.all(Array.from({ length: 8 }, () => claimJobRun("race", DAY)));
    expect(got.filter((g) => g !== false)).toHaveLength(1);
  });

  it("due again once its period has passed, and the claim names the previous run", async () => {
    await pool.query("INSERT INTO job_runs (name, last_run_at) VALUES ('old', now() - interval '25 hours')");
    const prev = await claimJobRun("old", DAY);
    expect(prev).toBeInstanceOf(Date);
    expect(Date.now() - (prev as Date).getTime()).toBeGreaterThan(DAY);
  });

  it("a failed run is given back and is due again after the retry wait", async () => {
    await claimJobRun("f", DAY);
    await releaseJobRun("f", DAY, 0);
    expect(await claimJobRun("f", DAY)).not.toBe(false);
  });

  it("the wait after a restart counts from the last run, never under the start minimum", () => {
    const now = Date.now();
    expect(msUntilDue(null, DAY, 60_000, now)).toBe(60_000);
    expect(msUntilDue(new Date(now - DAY + 3_600_000), DAY, 60_000, now)).toBe(3_600_000);
    expect(msUntilDue(new Date(now - 2 * DAY), DAY, 60_000, now)).toBe(60_000);
  });

  it("a scheduled job runs when due, and a restart inside its period does not run it again", async () => {
    let runs = 0;
    const stop1 = schedulePeriodicJob({ name: "s", everyMs: DAY, firstMinMs: 10, retryMs: 10, run: async () => void runs++ });
    await new Promise((r) => setTimeout(r, 200));
    stop1();
    expect(runs).toBe(1);
    // "Restart": a new schedule reads the last run and waits a day.
    const stop2 = schedulePeriodicJob({ name: "s", everyMs: DAY, firstMinMs: 10, retryMs: 10, run: async () => void runs++ });
    await new Promise((r) => setTimeout(r, 200));
    stop2();
    expect(runs).toBe(1);
  });

  it("a job that throws is retried after its retry wait", async () => {
    let tries = 0;
    const err = console.error;
    console.error = () => {};
    const stop = schedulePeriodicJob({
      name: "t",
      everyMs: DAY,
      firstMinMs: 10,
      retryMs: 50,
      run: async () => {
        tries++;
        if (tries === 1) throw new Error("db busy");
      },
    });
    await new Promise((r) => setTimeout(r, 400));
    stop();
    console.error = err;
    expect(tries).toBe(2);
  });
});
