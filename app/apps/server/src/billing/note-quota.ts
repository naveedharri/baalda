// SPDX-License-Identifier: Apache-2.0
import type pg from "pg";
import { pool } from "../db/pool.js";
import { withRegisterTurn } from "../registry/register-turns.js";
import { requiresCloudPlan } from "../deployment-policy.js";
import { orgHasActiveSubscription } from "./entitlements.js";
import { resolveAccountPlan, teamModel } from "./plan.js";
import { billingModel, freeNotesExistingExtra } from "../config.js";
export const FREE_NOTE_LIMIT = 20_000;
/** Neutral, plan-aware refusal text; the code stays `note_limit_reached`. */
export function noteLimitMessage(limit: number = FREE_NOTE_LIMIT): string {
  const base = `This vault has reached its sync limit of ${limit.toLocaleString("en-US")} notes.`;
  // Team model: Free counts notes per vault, Plus across the account, so the
  // words fit both and name no count (a vault may already hold far more).
  return billingModel() === "team"
    ? "Your plan's note limit has been reached. Upgrade to add more notes."
    : base;
}
/**
 * The note limit one vault meets. `baseline` is the live note count stored
 * for vaults that existed when the Free limit arrived (migration 126): they
 * keep those notes plus `extra` more, never less than the plan's limit. A
 * vault with no baseline (made later) gets the plan's limit. No plan limit
 * (Team, self-hosted, billing off) stays no limit.
 */
export function effectiveNoteLimit(
  planLimit: number | null,
  baseline: number | null | undefined,
  extra: number = freeNotesExistingExtra(),
): number | null {
  if (planLimit === null) return null;
  if (baseline == null) return planLimit;
  return Math.max(planLimit, baseline + Math.max(0, extra));
}
/** @deprecated use `noteLimitMessage(limit)`; kept for older imports. */
export const NOTE_LIMIT_MESSAGE = `This vault has reached its sync limit of 20,000 notes.`;
export class NoteQuotaError extends Error {
  readonly status = 402;
  readonly code = "note_limit_reached";
  constructor(readonly limit: number = FREE_NOTE_LIMIT, message: string = noteLimitMessage(limit)) { super(message); }
}
type DB = Pick<pg.Pool, "query">;
/** A dedicated session lock spans separate statements, so count reads after a
 * waiting lock see committed inserts. No transaction: batch conflict recovery
 * deliberately catches unique violations without aborting later statements. */
export async function withNoteQuota<T>(vaultId: string, fallback: DB, work: (db: DB, remaining: number | null, cap: number) => Promise<T>): Promise<T> {
  if (!requiresCloudPlan()) return work(fallback, null, FREE_NOTE_LIMIT);
  // Bulk registration already owns a client: borrowing another slot can deadlock
  // when simultaneous batches fill the pool. Reuse that same session.
  if (!("release" in fallback)) {
    return withRegisterTurn(vaultId, async () => underQuota(await pool.connect(), true, vaultId, work));
  }
  return underQuota(fallback as pg.PoolClient, false, vaultId, work);
}

async function underQuota<T>(db: pg.PoolClient, owned: boolean, vaultId: string, work: (db: DB, remaining: number | null, cap: number) => Promise<T>): Promise<T> {
  let locked = false;
  let accountLock: string | null = null;
  try {
    await db.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`note-quota:${vaultId}`]); locked = true;
    const { rows } = await db.query<{ organization_id: string; free_note_baseline: number | null }>(
      "SELECT organization_id, free_note_baseline FROM vaults WHERE id = $1",
      [vaultId],
    );
    let cap = FREE_NOTE_LIMIT;
    if (teamModel()) {
      // Team model: `limits.notesPerVault` (Free = the hidden ABUSE_MAX_NOTES
      // ceiling, Team/self-host = none). Same lock, same error code.
      const plan = rows[0] ? await resolveAccountPlan(db, { orgId: rows[0].organization_id }) : null;
      const accountCap = plan?.limits.accountNotes ?? null;
      if (rows[0] && accountCap !== null) {
        // Plus: one count across every vault of the account, under an account
        // lock (always taken after the vault's, so two vaults never deadlock).
        accountLock = `note-quota-account:${plan!.accountId ?? rows[0].organization_id}`;
        await db.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [accountLock]);
        const total = await db.query<{ count: number }>(
          `WITH orgs AS (
             SELECT organization_id FROM billing_account_orgs
              WHERE billing_account_id = (SELECT billing_account_id FROM billing_account_orgs WHERE organization_id = $1)
             UNION SELECT $1::text)
           SELECT count(*)::int AS count FROM notes n JOIN vaults v ON v.id = n.vault_id
            WHERE v.organization_id IN (SELECT organization_id FROM orgs) AND n.deleted_at IS NULL`,
          [rows[0].organization_id],
        );
        return await work(db, Math.max(0, accountCap - Number(total.rows[0]?.count ?? 0)), accountCap);
      }
      const planLimit = plan ? plan.limits.notesPerVault : null;
      const limit = effectiveNoteLimit(planLimit, rows[0]?.free_note_baseline);
      if (limit === null) return await work(db, null, FREE_NOTE_LIMIT);
      cap = limit;
    } else if (rows[0] && await orgHasActiveSubscription(rows[0].organization_id, db)) return await work(db, null, cap);
    const count = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM notes WHERE vault_id = $1 AND deleted_at IS NULL", [vaultId]);
    return await work(db, Math.max(0, cap - Number(count.rows[0]?.count ?? 0)), cap);
  } finally {
    try {
      if (accountLock) await db.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [accountLock]);
      if (locked) await db.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`note-quota:${vaultId}`]);
    }
    catch (e) { if (owned) db.release(true); throw e; }
    if (owned) db.release();
  }
}
