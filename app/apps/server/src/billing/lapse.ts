// SPDX-License-Identifier: Apache-2.0
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { lapseEnforced, resolveAccountPlan } from "./plan.js";
import { accountIdForOrg, orgIdsForAccount } from "./accounts.js";
import type { ResolverCache } from "../permissions/resolver.js";

/**
 * Account-wide read-only on billing lapse (pricing rev §3.4).
 *
 * The verdict itself is `resolveAccountPlan(...).lapsed`; this module only
 * (1) answers it for the permission layer and (2) tells every attached vault
 * when it flips, so open sockets reconnect read-only (or regain edit). Reads
 * are never touched, so a lapse causes no `ready.revoked` storm.
 */

type Queryable = Pick<pg.Pool, "query">;

/** Wired from `index.ts`: per collection (`vaults.id`), the same fan-out
 *  `PUT team-access` uses, plus closing that collection's live sockets so
 *  `onAuthenticate` re-admits them with the new `readOnly`. */
export type LapseNotifier = (vaultId: string) => void;
let notifier: LapseNotifier | null = null;
export function setLapseNotifier(fn: LapseNotifier | null): void {
  notifier = fn;
}

/**
 * Last verdict acted on per account: `billing_accounts.lapsed_verdict`, so a
 * restart does not take every recently lapsed account for a new lapse and
 * close its vaults' connections again. This map stands in only for an
 * account with no row (unknown ⇒ fire).
 */
const lastVerdict = new Map<string, boolean>();

/** Record `now` as `accountId`'s verdict; resolves the previous one (undefined = never judged) and whether it changed. */
async function rememberVerdict(
  db: Queryable,
  accountId: string,
  now: boolean,
): Promise<{ before: boolean | undefined; changed: boolean }> {
  const { rows } = await db.query<{ found: boolean; before: boolean | null; changed: boolean }>(
    `WITH prev AS (SELECT lapsed_verdict FROM billing_accounts WHERE id = $1),
          upd AS (UPDATE billing_accounts SET lapsed_verdict = $2
                   WHERE id = $1 AND lapsed_verdict IS DISTINCT FROM $2 RETURNING 1)
     SELECT EXISTS (SELECT 1 FROM prev) AS found,
            (SELECT lapsed_verdict FROM prev) AS before,
            EXISTS (SELECT 1 FROM upd) AS changed`,
    [accountId, now],
  );
  const r = rows[0];
  if (!r?.found) {
    const before = lastVerdict.get(accountId);
    lastVerdict.set(accountId, now);
    return { before, changed: before !== now };
  }
  return { before: r.before ?? undefined, changed: r.changed };
}

export async function isAccountReadOnly(
  db: Queryable,
  orgId: string,
  cache?: ResolverCache,
): Promise<boolean> {
  if (!lapseEnforced()) return false;
  if (cache) return cache.billingReadOnly(db, orgId);
  return (await resolveAccountPlan(db, { orgId })).lapsed;
}

async function fanOut(db: Queryable, accountId: string): Promise<void> {
  if (!notifier) return;
  const orgIds = await orgIdsForAccount(db, accountId);
  if (orgIds.length === 0) return;
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM vaults WHERE organization_id = ANY($1::text[])`,
    [orgIds],
  );
  for (const r of rows) notifier(r.id);
}

/**
 * Re-judge one account and fan out when its lapsed verdict changed (or was
 * never seen by this process — a spurious `onAclChanged` only re-evaluates).
 * Returns the current verdict.
 */
export async function recheckAccount(
  accountId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const now = (await resolveAccountPlan(db, { accountId })).lapsed;
  const { before, changed } = await rememberVerdict(db, accountId, now);
  if (changed && (before !== undefined || now)) await fanOut(db, accountId);
  return now;
}

/** Test seam: forget remembered verdicts. */
export function resetLapseMemory(): void {
  lastVerdict.clear();
}

/**
 * Called by `store.applySubscriptionState` right after the row is written.
 * The writer may still be inside a transaction, so the re-judge runs on the
 * pool shortly after (by then the row is committed). Never throws.
 */
export function onSubscriptionStateChanged(
  _db: Queryable,
  target: { accountId?: string | null; orgId?: string | null },
  opts: { delayMs?: number; db?: Queryable } = {},
): Promise<void> {
  const db = opts.db ?? defaultPool;
  return new Promise((resolve) => {
    const run = async () => {
      try {
        const accountId =
          target.accountId ?? (target.orgId ? await accountIdForOrg(db, target.orgId) : null);
        if (accountId) await recheckAccount(accountId, db);
      } catch (err) {
        console.error("[billing] lapse recheck failed:", err);
      }
      // The written row may be the next to run out (or no longer is).
      if (started) await rearmLapseTimer();
      resolve();
    };
    const t = setTimeout(() => void run(), opts.delayMs ?? 250);
    if (typeof t.unref === "function") t.unref();
  });
}

/**
 * For callers that REMOVE a member, cancel an invitation or DETACH a vault
 * from an account: trimming below the Free limits lifts a lapse. Call after
 * the change commits; never throws.
 */
export async function onMembershipTrimmed(
  db: Queryable,
  orgId: string,
  accountId?: string | null,
): Promise<void> {
  try {
    const id = accountId ?? (await accountIdForOrg(db, orgId));
    if (id) await recheckAccount(id, db);
  } catch (err) {
    console.error("[billing] lapse recheck failed:", err);
  }
}

/**
 * Time-based expiry has no webhook: a canceled sub lapses when its paid
 * period ends. Re-judge every account whose subscription period ended since
 * `since` (default: the last 2 hours), and every account already known lapsed.
 */
export async function lapseTick(db: Queryable = defaultPool, since?: Date): Promise<number> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT DISTINCT billing_account_id AS id FROM subscriptions
      WHERE billing_account_id IS NOT NULL
        AND status NOT IN ('active', 'past_due')
        AND current_period_end <= now()
        AND current_period_end > coalesce($1::timestamptz, now() - interval '2 hours')`,
    [since ? since.toISOString() : null],
  );
  const ids = new Set(rows.map((r) => r.id));
  const { rows: known } = await db.query<{ id: string; lapsed: boolean }>(
    "SELECT id, lapsed_verdict AS lapsed FROM billing_accounts WHERE lapsed_verdict",
  );
  const before = new Map<string, boolean | undefined>();
  for (const r of known) {
    ids.add(r.id);
    before.set(r.id, true);
  }
  for (const [id, lapsed] of lastVerdict) if (lapsed) ids.add(id);
  let flipped = 0;
  for (const id of ids) {
    const was = before.has(id) ? before.get(id) : lastVerdict.get(id);
    const now = await recheckAccount(id, db);
    if (was !== now) flipped++;
  }
  return flipped;
}

/**
 * When the next canceled subscription's paid period ends, or null. Only those
 * can lapse with no webhook; everything else arrives as one.
 */
export async function nextPeriodEnd(db: Queryable = defaultPool): Promise<Date | null> {
  const { rows } = await db.query<{ at: Date | null }>(
    `SELECT min(current_period_end) AS at FROM subscriptions
      WHERE billing_account_id IS NOT NULL
        AND status NOT IN ('active', 'past_due')
        AND current_period_end > now()`,
  );
  return rows[0]?.at ? new Date(rows[0].at) : null;
}

// ── when lapses are judged ──────────────────────────────────────────────────
//
// Webhooks re-judge their own account at once (`onSubscriptionStateChanged`).
// What has no webhook is a paid period running out: the scheduler waits for
// exactly the next one to end (re-asked after every subscription write), and
// looks once a day anyway, for accounts known lapsed whose state changed with
// no event (an override set by hand).

/** The longest wait, and the daily look. */
export const LAPSE_TICK_MS = 24 * 60 * 60 * 1000;
/** Past a period's end before it is judged, so the row's clock and ours agree. */
const LAPSE_GRACE_MS = 5_000;
/** At start, periods that ended this far back are judged once (downtime). */
const LAPSE_BOOT_LOOKBACK_MS = 26 * 60 * 60 * 1000;

let timer: ReturnType<typeof setTimeout> | null = null;
let timerAt = 0;
let started = false;
let lastJudged = 0;

function arm(ms: number): void {
  if (!started) return;
  const wait = Math.max(LAPSE_GRACE_MS, Math.min(ms, LAPSE_TICK_MS));
  const at = Date.now() + wait;
  if (timer && timerAt <= at) return;
  if (timer) clearTimeout(timer);
  timerAt = at;
  timer = setTimeout(() => {
    timer = null;
    void judgeAndRearm();
  }, wait);
  if (typeof timer.unref === "function") timer.unref();
}

async function judgeAndRearm(): Promise<void> {
  // From the last look (a little before, for clock skew), so nothing that
  // ended in between is skipped however long the wait was.
  const since = new Date(lastJudged - 60_000);
  lastJudged = Date.now();
  try {
    await lapseTick(defaultPool, since);
  } catch (err) {
    console.error("[billing] lapse tick failed:", err);
  }
  await rearmLapseTimer();
}

/** Book the next judgement for when the next paid period ends (capped at a day). */
export async function rearmLapseTimer(): Promise<void> {
  if (!started) return;
  try {
    const next = await nextPeriodEnd();
    arm(next ? next.getTime() - Date.now() + LAPSE_GRACE_MS : LAPSE_TICK_MS);
  } catch (err) {
    console.error("[billing] lapse schedule failed:", err);
    arm(60 * 60 * 1000);
  }
}

/** Milliseconds until the next judgement, or null (tests). */
export function lapseDueIn(): number | null {
  return timer ? timerAt - Date.now() : null;
}

/** Started only from `index.ts` (never imported by tests' app factory). */
export function startLapseScheduler(): void {
  if (started) return;
  started = true;
  lastJudged = Date.now() - LAPSE_BOOT_LOOKBACK_MS;
  arm(60_000);
}

export function stopLapseScheduler(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  started = false;
}
