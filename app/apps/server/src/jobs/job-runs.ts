// SPDX-License-Identifier: Apache-2.0
//
// Periodic background jobs, remembered in `job_runs`: a job runs when it is
// due by its LAST RUN, not by when this process started. Before, a restart
// either ran every daily job again (all at once, while every app reconnects)
// or started its wait from zero, and with deploys more often than the period
// some jobs never ran at all. Claiming a run is one atomic statement, so two
// processes (a deploy's old and new one) never run the same job together.
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";

type Queryable = Pick<pg.Pool, "query">;

/** When `name` last ran, or null. */
export async function lastJobRun(name: string, db: Queryable = defaultPool): Promise<Date | null> {
  const { rows } = await db.query<{ at: Date }>("SELECT last_run_at AS at FROM job_runs WHERE name = $1", [name]);
  return rows[0]?.at ?? null;
}

/**
 * Claim a run of `name` when its last one is at least `everyMs` old (or it
 * never ran). Resolves the previous run time (null = never) when claimed, or
 * `false` when the job is not due (another process just ran it).
 */
export async function claimJobRun(name: string, everyMs: number, db: Queryable = defaultPool): Promise<Date | null | false> {
  const { rows } = await db.query<{ prev: Date | null }>(
    `WITH prev AS (SELECT last_run_at FROM job_runs WHERE name = $1)
     INSERT INTO job_runs (name, last_run_at) VALUES ($1, now())
     ON CONFLICT (name) DO UPDATE SET last_run_at = now()
       WHERE job_runs.last_run_at <= now() - make_interval(secs => $2::float8 / 1000)
     RETURNING (SELECT last_run_at FROM prev) AS prev`,
    [name, everyMs],
  );
  return rows.length === 0 ? false : (rows[0].prev ?? null);
}

/** Give a failed run back: the job is due again `retryMs` from now. */
export async function releaseJobRun(name: string, everyMs: number, retryMs: number, db: Queryable = defaultPool): Promise<void> {
  await db.query(
    "UPDATE job_runs SET last_run_at = now() - make_interval(secs => ($2::float8 - $3::float8) / 1000) WHERE name = $1",
    [name, everyMs, Math.min(retryMs, everyMs)],
  );
}

/** Milliseconds until a job last run at `last` is due, never under `minMs`. */
export function msUntilDue(last: Date | null, everyMs: number, minMs: number, now = Date.now()): number {
  if (!last) return minMs;
  return Math.max(minMs, last.getTime() + everyMs - now);
}

export interface PeriodicJob {
  name: string;
  everyMs: number;
  /** Never sooner than this after start (spreads start-up work). */
  firstMinMs: number;
  /** After a failed run. */
  retryMs: number;
  run: () => Promise<void>;
}

/**
 * Run `job` whenever it is due by its last run, here or in another process.
 * Returns a stop function. Never throws; a failed run is logged and retried.
 */
export function schedulePeriodicJob(job: PeriodicJob, db: Queryable = defaultPool): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const book = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(() => void fire(), ms);
    if (typeof timer.unref === "function") timer.unref();
  };
  const fire = async () => {
    timer = null;
    if (stopped) return;
    let claimed: Date | null | false;
    try {
      claimed = await claimJobRun(job.name, job.everyMs, db);
    } catch (err) {
      console.error(`[jobs] ${job.name}: could not read its schedule:`, (err as Error).message);
      book(job.retryMs);
      return;
    }
    if (claimed === false) {
      // Another process ran it: wait for its next turn.
      const last = await lastJobRun(job.name, db).catch(() => null);
      book(msUntilDue(last, job.everyMs, 60_000));
      return;
    }
    try {
      await job.run();
      book(job.everyMs);
    } catch (err) {
      console.error(`[jobs] ${job.name} failed:`, err);
      await releaseJobRun(job.name, job.everyMs, job.retryMs, db).catch(() => {});
      book(job.retryMs);
    }
  };
  void lastJobRun(job.name, db)
    .then((last) => book(msUntilDue(last, job.everyMs, job.firstMinMs)))
    .catch(() => book(job.firstMinMs));
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
}
