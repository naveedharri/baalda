import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { orgRole } from "../permissions/lookup.js";
import { ensureAccountForOrg, ensureAccountForUser } from "./accounts.js";
import { onSubscriptionStateChanged } from "./lapse.js";

/**
 * The ONE write path for the `subscriptions` table.
 *
 * Five callers change a subscription row — the Polar webhook, vault deletion,
 * the cancel endpoint, transfer, and the reconcile pass in
 * `GET /api/billing/mine` — and before this file existed only the webhook could
 * write, so the other four had to improvise. `applySubscriptionState` gives
 * them all the same upsert, the same `event_ts` ordering guard and the same
 * tombstone bookkeeping, which is the only way "Polar and our DB always agree"
 * can hold: a provider snapshot and a webhook describing the same change can
 * arrive in either order and still converge on whichever the provider stamped
 * later.
 *
 * Two column groups, written by two statements on purpose:
 *
 *  1. **Provider state** (status, period end, cancel flag, price) is subject to
 *     the ordering guard — a stale redelivery must never overwrite newer state.
 *  2. **Our bookkeeping** (`org_name`, `owner_user_id`, `deleted_at`) is not.
 *     None of it comes from the provider, so provider event time says nothing
 *     about it, and a stale event that is otherwise a no-op should still be
 *     allowed to fill in an owner we were missing. That statement also bumps
 *     `updated_at`, which is what marks a row as freshly checked for the
 *     reconcile pass — otherwise a row whose guard suppressed the write would
 *     be re-reconciled on every single request.
 */

type Queryable = Pick<pg.Pool, "query">;

/** Statuses that mean "this vault is paid" (past_due is the grace period). */
export const ACTIVE_SUBSCRIPTION_STATUSES = ["active", "past_due"] as const;

/** Is this row one we should still be treating as a live subscription? */
export function isActiveStatus(status: string): boolean {
  return (ACTIVE_SUBSCRIPTION_STATUSES as readonly string[]).includes(status);
}

/** A `subscriptions` row exactly as stored. */
export interface SubscriptionRow {
  /** Surrogate key (migration 052): the provider subscription id, or `legacy:<org>`. */
  id: string;
  /** Null only for an account-level row that names no vault. */
  organization_id: string | null;
  billing_account_id: string | null;
  seats: number | null;
  list_amount: number | null;
  discount_id: string | null;
  discount_name: string | null;
  /** A percentage discount's size (10000 = 100% off); null for fixed or none (m054). */
  discount_basis_points: number | null;
  /** How long the discount lasts: once | repeating | forever; null = unknown or none (m055). */
  discount_duration: string | null;
  discount_duration_months: number | null;
  provider: string;
  provider_customer_id: string | null;
  provider_subscription_id: string | null;
  plan: string;
  status: string;
  current_period_end: Date | null;
  cancel_at_period_end: boolean;
  event_ts: Date | null;
  /** Non-null ⇒ the vault (org) has been deleted; this row is a tombstone. */
  deleted_at: Date | null;
  org_name: string | null;
  owner_user_id: string | null;
  interval: string | null;
  amount: number | null;
  currency: string | null;
  created_at: Date;
  updated_at: Date;
}

/** Every column of `subscriptions`, for SELECTs that hand back a whole row. */
export const SUBSCRIPTION_COLUMNS = `id, organization_id, billing_account_id,
       seats, list_amount, discount_id, discount_name, discount_basis_points,
       discount_duration, discount_duration_months,
       provider, provider_customer_id,
       provider_subscription_id, plan, status, current_period_end,
       cancel_at_period_end, event_ts, deleted_at, org_name, owner_user_id,
       interval, amount, currency, created_at, updated_at`;

/** What a caller knows about a subscription and wants persisted. */
export interface SubscriptionState {
  organizationId: string | null;
  providerCustomerId: string | null;
  providerSubscriptionId: string | null;
  /** Our internal plan id (currently always "pro"). */
  plan: string;
  /** "active" | "past_due" | "canceled". */
  status: string;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  /** Provider event/modification time — the ordering guard compares on this. */
  eventTs: Date | null;
  interval: string | null;
  amount: number | null;
  currency: string | null;
  /**
   * Tombstone marker. A `Date` sets it, `null` clears it (transfer onto a live
   * vault), and leaving it `undefined` keeps whatever the row already had — a
   * webhook for a live vault must not silently un-delete a tombstone, and one
   * for a deleted vault must not have its marker cleared by the next event.
   */
  deletedAt?: Date | null;
  /**
   * Fallback owner, used only when the org has no `owner` member to derive one
   * from — i.e. when the org row is already gone. `metadata.user_id` off the
   * webhook, or the caller's own id for a delete/transfer.
   */
  ownerUserId?: string | null;
  /** Purchased seats on the Team subscription (from the provider snapshot). */
  seats?: number | null;
  /** Seats × unit price before any discount, minor units. */
  listAmount?: number | null;
  /**
   * The provider discount on the subscription (legacy price lives here).
   * `undefined` keeps what is stored; `null` clears it (discount removed).
   */
  discountId?: string | null;
  discountName?: string | null;
  /**
   * A percentage discount's basis points. Written with `discountId`; a null
   * for the SAME discount id keeps the stored value (a payload that omitted it).
   */
  discountBasisPoints?: number | null;
  /** The discount's duration and months, kept like `discountBasisPoints`. */
  discountDuration?: string | null;
  discountDurationMonths?: number | null;
  /** Billing account, when the caller already knows it; else resolved from the org. */
  accountId?: string | null;
}

/**
 * Which stored row a write lands on: the row holding this provider
 * subscription, else the vault's row, else a new id. Resolving first keeps a
 * snapshot and a webhook converging on ONE row whatever its `id` says.
 */
async function resolveRowId(
  client: Queryable,
  state: SubscriptionState,
  accountId: string | null,
): Promise<{ id: string; own: boolean }> {
  if (state.providerSubscriptionId) {
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM subscriptions WHERE provider_subscription_id = $1
        ORDER BY updated_at DESC LIMIT 1`,
      [state.providerSubscriptionId],
    );
    if (rows[0]) return { id: rows[0].id, own: false };
  }
  const { rows } = await client.query<{
    id: string;
    provider_subscription_id: string | null;
    status: string;
    billing_account_id: string | null;
  }>(
    `SELECT id, provider_subscription_id, status, billing_account_id FROM subscriptions WHERE organization_id = $1`,
    [state.organizationId],
  );
  const row = rows[0];
  if (row) {
    const another = !!state.providerSubscriptionId && !!row.provider_subscription_id;
    const othersAccount = !!row.billing_account_id && !!accountId && row.billing_account_id !== accountId;
    // The vault's row holds a different subscription that still runs, or
    // somebody else's: that one stays, and this one gets a row of its own.
    if (another && (isActiveStatus(row.status) || othersAccount)) return { id: state.providerSubscriptionId!, own: true };
    return { id: row.id, own: false };
  }
  return { id: state.providerSubscriptionId || `legacy:${state.organizationId}`, own: false };
}

/** The account a subscription belongs to: given, else the vault's, else the owner's. */
async function resolveAccountId(
  client: Queryable,
  state: SubscriptionState,
): Promise<string | null> {
  if (state.accountId) return state.accountId;
  const viaOrg = state.organizationId
    ? await ensureAccountForOrg(client, state.organizationId)
    : null;
  if (viaOrg) return viaOrg;
  return state.ownerUserId ? ensureAccountForUser(client, state.ownerUserId) : null;
}

/**
 * Upsert one subscription row and return it as stored.
 *
 * Pass the `client` that owns the surrounding transaction when there is one:
 * the webhook's idempotency claim and this write MUST commit together, and
 * vault deletion's tombstone must land with the `DELETE FROM organization`.
 */
export async function applySubscriptionState(
  client: Queryable,
  state: SubscriptionState,
): Promise<SubscriptionRow | null> {
  // An account-level checkout from an account with NO attached vault names no
  // org: the row belongs to the account alone (organization_id NULL), never a
  // tombstone of a vault that never existed.
  const accountId = await resolveAccountId(client, state);
  const { id, own } = await resolveRowId(client, state, accountId);
  const accountOnly =
    own ||
    (!state.organizationId &&
      !!state.accountId &&
      (
        await client.query("SELECT 1 FROM billing_accounts WHERE id = $1", [state.accountId])
      ).rows.length > 0);
  const orgId: string | null = accountOnly ? null : state.organizationId;

  await client.query(
    `INSERT INTO subscriptions (
       id, organization_id, provider, provider_customer_id, provider_subscription_id,
       plan, status, current_period_end, cancel_at_period_end, event_ts,
       interval, amount, currency, seats, list_amount, discount_id, discount_name,
       discount_basis_points, discount_duration, discount_duration_months, updated_at
     ) VALUES ($1, $2, 'polar', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
               $13, $14, $15, $16, $18, $19, $20, now())
     ON CONFLICT (id) DO UPDATE SET
       -- COALESCE, not a bare overwrite: a snapshot that didn't carry the
       -- customer id must not erase the one the portal needs to open.
       provider_customer_id     = COALESCE(EXCLUDED.provider_customer_id, subscriptions.provider_customer_id),
       provider_subscription_id = COALESCE(EXCLUDED.provider_subscription_id, subscriptions.provider_subscription_id),
       plan                     = EXCLUDED.plan,
       status                   = EXCLUDED.status,
       current_period_end       = EXCLUDED.current_period_end,
       cancel_at_period_end     = EXCLUDED.cancel_at_period_end,
       event_ts                 = EXCLUDED.event_ts,
       interval                 = COALESCE(EXCLUDED.interval, subscriptions.interval),
       amount                   = COALESCE(EXCLUDED.amount, subscriptions.amount),
       currency                 = COALESCE(EXCLUDED.currency, subscriptions.currency),
       seats                    = COALESCE(EXCLUDED.seats, subscriptions.seats),
       list_amount              = COALESCE(EXCLUDED.list_amount, subscriptions.list_amount),
       -- A discount can be removed, so null clears it; only an absent field keeps it.
       discount_id              = CASE WHEN $17 THEN EXCLUDED.discount_id ELSE subscriptions.discount_id END,
       discount_name            = CASE WHEN $17 THEN EXCLUDED.discount_name ELSE subscriptions.discount_name END,
       discount_basis_points    = CASE
                                    WHEN NOT $17 THEN subscriptions.discount_basis_points
                                    WHEN EXCLUDED.discount_basis_points IS NULL
                                     AND EXCLUDED.discount_id IS NOT DISTINCT FROM subscriptions.discount_id
                                      THEN subscriptions.discount_basis_points
                                    ELSE EXCLUDED.discount_basis_points
                                  END,
       discount_duration        = CASE
                                    WHEN NOT $17 THEN subscriptions.discount_duration
                                    WHEN EXCLUDED.discount_duration IS NULL
                                     AND EXCLUDED.discount_id IS NOT DISTINCT FROM subscriptions.discount_id
                                      THEN subscriptions.discount_duration
                                    ELSE EXCLUDED.discount_duration
                                  END,
       discount_duration_months = CASE
                                    WHEN NOT $17 THEN subscriptions.discount_duration_months
                                    WHEN EXCLUDED.discount_duration IS NULL
                                     AND EXCLUDED.discount_id IS NOT DISTINCT FROM subscriptions.discount_id
                                      THEN subscriptions.discount_duration_months
                                    ELSE EXCLUDED.discount_duration_months
                                  END,
       updated_at               = now()
     WHERE subscriptions.event_ts IS NULL
        OR EXCLUDED.event_ts >= subscriptions.event_ts`,
    [
      id,
      orgId,
      state.providerCustomerId || null,
      state.providerSubscriptionId || null,
      state.plan,
      state.status,
      state.currentPeriodEnd,
      state.cancelAtPeriodEnd,
      state.eventTs,
      state.interval,
      state.amount,
      state.currency,
      state.seats ?? null,
      state.listAmount ?? null,
      state.discountId ?? null,
      state.discountName ?? null,
      state.discountId !== undefined,
      state.discountId ? (state.discountBasisPoints ?? null) : null,
      state.discountId ? (state.discountDuration ?? null) : null,
      state.discountId ? (state.discountDurationMonths ?? null) : null,
    ],
  );

  // Bookkeeping, outside the ordering guard (see the file header). `org_name`
  // is refreshed from the live org and otherwise kept — a tombstone has no org
  // to read a name from, and losing the snapshot would leave the owner staring
  // at an unnamed charge. The account is ours too, so it is not guarded either.
  const { rows } = await client.query<SubscriptionRow>(
    `UPDATE subscriptions SET
       org_name      = COALESCE((SELECT name FROM organization WHERE id = $1), org_name),
       owner_user_id = COALESCE(
                         owner_user_id,
                         (SELECT m."userId" FROM member m
                           WHERE m."organizationId" = $1 AND m.role = 'owner'
                           ORDER BY m."createdAt" LIMIT 1),
                         $2),
       deleted_at    = CASE WHEN $3 THEN $4::timestamptz ELSE deleted_at END,
       billing_account_id = COALESCE($6, billing_account_id),
       updated_at    = now()
     WHERE id = $5
     RETURNING ${SUBSCRIPTION_COLUMNS}`,
    [
      orgId,
      state.ownerUserId ?? null,
      accountOnly || state.deletedAt !== undefined,
      accountOnly ? null : (state.deletedAt ?? null),
      id,
      accountId,
    ],
  );
  // Lapse transitions (in or out) re-judge after commit and fan out per vault.
  void onSubscriptionStateChanged(client, { accountId: rows[0]?.billing_account_id ?? accountId, orgId });
  return rows[0] ?? null;
}

/** Point a subscription row at a billing account (or detach it with null). */
export async function setSubscriptionAccount(
  client: Queryable,
  subId: string,
  accountId: string | null,
): Promise<void> {
  await client.query(
    `UPDATE subscriptions SET billing_account_id = $2, updated_at = now() WHERE id = $1`,
    [subId, accountId],
  );
}

/** Read one org's subscription row, or null. */
export async function findByOrg(
  client: Queryable,
  orgId: string,
): Promise<SubscriptionRow | null> {
  const { rows } = await client.query<SubscriptionRow>(
    `SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions WHERE organization_id = $1`,
    [orgId],
  );
  return rows[0] ?? null;
}

/**
 * Find the row that currently holds a given provider subscription.
 *
 * Webhooks resolve through this FIRST and only fall back to
 * `metadata.organization_id`. After a transfer Polar's metadata may still name
 * the vault the subscription came from (the metadata PATCH is best-effort), so
 * trusting metadata would walk a live subscription straight back onto a vault
 * that no longer holds it — and, if that vault had been deleted, resurrect its
 * tombstone as the paid one. Migration 052 adds a partial unique index on the
 * column where the data allows it; most-recent-wins stays for a database whose
 * lingering duplicates made it skip that index.
 */
export async function findByProviderSubscription(
  client: Queryable,
  providerSubscriptionId: string,
): Promise<SubscriptionRow | null> {
  if (!providerSubscriptionId) return null;
  const { rows } = await client.query<SubscriptionRow>(
    `SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions
      WHERE provider_subscription_id = $1
      ORDER BY updated_at DESC LIMIT 1`,
    [providerSubscriptionId],
  );
  return rows[0] ?? null;
}

/**
 * Does another person's subscription or account here use this provider customer
 * too? The provider files a checkout under whatever email was typed on its
 * page, so one customer can end up on two people's records.
 */
export async function customerHeldByOthers(
  customerId: string,
  userId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM (
       SELECT COALESCE(a.owner_user_id, s.owner_user_id) AS owner
         FROM subscriptions s
         LEFT JOIN billing_accounts a ON a.id = s.billing_account_id
        WHERE s.provider_customer_id = $1
       UNION ALL
       SELECT owner_user_id FROM billing_accounts WHERE provider_customer_id = $1
     ) h JOIN "user" u ON u.id = h.owner
      WHERE h.owner <> $2 LIMIT 1`,
    [customerId, userId],
  );
  return rows.length > 0;
}

/**
 * May this user cancel or transfer this subscription?
 *
 * While the vault lives, the answer is the vault's own authority: the `owner`
 * role and only that. Once the vault is gone
 * there are no `member` rows left to ask, so the tombstone's recorded
 * `owner_user_id` is the whole answer — which is exactly why migration 024
 * records it.
 */
export async function canManageSubscriptionRow(
  userId: string,
  row: SubscriptionRow,
  db: Queryable = defaultPool,
): Promise<boolean> {
  if (row.deleted_at) return row.owner_user_id === userId;
  if (!row.organization_id) return false;
  return (await orgRole(row.organization_id, userId, db)) === "owner";
}
