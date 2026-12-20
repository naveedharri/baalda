import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { config, billingEnabled, freeStorageExistingExtraBytes } from "../config.js";
import type { BillingInterval } from "./provider.js";
import { resolveAccountPlan, teamModel, checkInviteSeat } from "./plan.js";

/**
 * Entitlement checks. These read ONLY our own tables (`subscriptions`, `member`,
 * `invitation`) — never the payment provider — so they're cheap and correct on
 * the request path. The `subscriptions` table is the single source of truth,
 * written only through `billing/store.ts`.
 *
 * Every gate returns "allowed" when billing is disabled (self-host = unlimited).
 */

type Queryable = Pick<pg.Pool, "query">;

/** A vault counts as paid (unlimited) while active or in the past_due grace. */
const ACTIVE_STATUSES = ["active", "past_due"] as const;

export interface Entitlement {
  plan: "free" | "pro";
  status: "none" | "active" | "past_due" | "canceled";
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  /** Provider customer id, when a subscription row exists (for the portal). */
  providerCustomerId: string | null;
  providerSubscriptionId: string | null;
  /** True when the org has an active (or past_due grace) subscription. */
  active: boolean;
  /**
   * Price the provider is actually charging, persisted from its snapshots so
   * "Subscriptions" can render a real figure without a provider round trip on
   * the request path. Null on rows written before migration 024, and on any
   * row the provider never reported a price for.
   */
  interval: BillingInterval | null;
  /** Minor units (cents). */
  amount: number | null;
  currency: string | null;
}

interface SubRow {
  plan: string;
  status: string;
  current_period_end: Date | null;
  cancel_at_period_end: boolean;
  provider_customer_id: string | null;
  provider_subscription_id: string | null;
  interval: string | null;
  amount: number | null;
  currency: string | null;
}

/**
 * Read the current entitlement for an org from OUR subscriptions table.
 *
 * A tombstone row (`deleted_at` set, the vault deleted) resolves exactly like a
 * live one on purpose: the subscription is still real and still being charged,
 * which is the whole point of keeping the row (#109). Callers that care about
 * the difference read `deleted_at` through `billing/store.ts` instead.
 */
export async function getEntitlement(
  orgId: string,
  db: Queryable = defaultPool,
): Promise<Entitlement> {
  const { rows } = await db.query<SubRow>(
    `SELECT plan, status, current_period_end, cancel_at_period_end,
            provider_customer_id, provider_subscription_id,
            interval, amount, currency
       FROM subscriptions WHERE organization_id = $1`,
    [orgId],
  );
  const row = rows[0];
  if (!row) {
    return {
      plan: "free",
      status: "none",
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      providerCustomerId: null,
      providerSubscriptionId: null,
      active: false,
      interval: null,
      amount: null,
      currency: null,
    };
  }
  const active = (ACTIVE_STATUSES as readonly string[]).includes(row.status);
  return {
    plan: active ? "pro" : "free",
    status: normalizeStatusForApi(row.status),
    currentPeriodEnd: row.current_period_end
      ? new Date(row.current_period_end).toISOString()
      : null,
    cancelAtPeriodEnd: row.cancel_at_period_end,
    providerCustomerId: row.provider_customer_id,
    providerSubscriptionId: row.provider_subscription_id,
    active,
    interval: normalizeIntervalForApi(row.interval),
    amount: row.amount === null ? null : Number(row.amount),
    currency: row.currency,
  };
}

function normalizeStatusForApi(status: string): Entitlement["status"] {
  if (status === "active" || status === "past_due" || status === "canceled") {
    return status;
  }
  return "none";
}

/** Only the two intervals we sell survive to the wire; anything else is null. */
export function normalizeIntervalForApi(interval: string | null): BillingInterval | null {
  return interval === "month" || interval === "year" ? interval : null;
}

/** Does the org have an active (unlimited-members) subscription right now? */
export async function orgHasActiveSubscription(
  orgId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const { rows } = await db.query<{ status: string }>(
    `SELECT status FROM subscriptions WHERE organization_id = $1`,
    [orgId],
  );
  return rows[0] ? (ACTIVE_STATUSES as readonly string[]).includes(rows[0].status) : false;
}

/**
 * Number of vaults this user OWNS that do NOT have an active subscription.
 * Paid vaults never count toward the free-tier vault cap.
 */
export async function countOwnedUnsubscribedOrgs(
  userId: string,
  db: Queryable = defaultPool,
): Promise<number> {
  const { rows } = await db.query<{ count: string }>(
    `SELECT count(*)::int AS count
       FROM member m
       LEFT JOIN subscriptions s ON s.organization_id = m."organizationId"
      WHERE m."userId" = $1
        AND m.role = 'owner'
        AND (s.status IS NULL OR s.status <> ALL($2::text[]))`,
    [userId, ACTIVE_STATUSES as unknown as string[]],
  );
  return Number(rows[0]?.count ?? 0);
}

/** Members + pending (non-expired) invitations for an org. */
export async function seatCount(
  orgId: string,
  db: Queryable = defaultPool,
): Promise<{ members: number; pendingInvitations: number }> {
  const { rows: memberRows } = await db.query<{ count: string }>(
    `SELECT count(*)::int AS count FROM member m WHERE m."organizationId" = $1
        AND NOT EXISTS (SELECT 1 FROM agent_accounts d WHERE d.user_id = m."userId" AND d.draft_since IS NOT NULL)`,
    [orgId],
  );
  const { rows: inviteRows } = await db.query<{ count: string }>(
    `SELECT count(*)::int AS count FROM invitation
      WHERE "organizationId" = $1 AND status = 'pending' AND "expiresAt" > now()`,
    [orgId],
  );
  return {
    members: Number(memberRows[0]?.count ?? 0),
    pendingInvitations: Number(inviteRows[0]?.count ?? 0),
  };
}

/**
 * Attachment-storage ceiling for one vault's org, in bytes — or `null` for "no
 * limit", which is what self-host and every paid vault get.
 *
 * Returns a number rather than an allow/deny the way `canCreateOrganization` /
 * `canAddMember` do, because the caller needs the figure twice over: once to
 * decide, and once to put in the 402 body so a client can say how much room is
 * left. Summing the vault's bytes is the CALLER's job and happens only after
 * this returns non-null — a query nobody with an unlimited vault should pay
 * for.
 */
export async function storageLimitBytes(
  orgId: string,
  db: Queryable = defaultPool,
): Promise<number | null> {
  if (teamModel()) return (await resolveAccountPlan(db, { orgId })).limits.storageBytes;
  return legacyStorageLimitBytes(orgId, db);
}

/**
 * Plus: attachment bytes allowed across every vault of the vault's account, or
 * null when its plan counts per vault (or not at all).
 */
export async function accountStorageLimitBytes(
  orgId: string,
  db: Queryable = defaultPool,
): Promise<number | null> {
  if (!teamModel()) return null;
  return (await resolveAccountPlan(db, { orgId })).limits.accountStorageBytes;
}

/**
 * Attachment bytes (ready and pending uploads, like the per-vault count) in
 * every vault of the account this vault belongs to; a vault no account claims
 * counts alone.
 */
export async function accountStorageUsed(
  orgId: string,
  excludeBlobId: string | null = null,
  db: Queryable = defaultPool,
): Promise<number> {
  const { rows } = await db.query<{ used: string }>(
    `WITH orgs AS (
       SELECT bao.organization_id FROM billing_account_orgs bao
        WHERE bao.billing_account_id = (SELECT billing_account_id FROM billing_account_orgs WHERE organization_id = $1)
       UNION SELECT $1::text)
     SELECT coalesce(sum(b.size), 0)::bigint AS used
       FROM blobs b JOIN vaults v ON v.id = b.vault_id
      WHERE v.organization_id IN (SELECT organization_id FROM orgs)
        AND b.status IN ('pending', 'ready')
        AND ($2::text IS NULL OR b.id <> $2)`,
    [orgId, excludeBlobId],
  );
  return Number(rows[0]?.used ?? 0);
}

/**
 * The attachment limit one vault meets: the plan's, or for a vault that
 * existed when the Free limit came in, max(plan limit, what it held then +
 * FREE_STORAGE_EXISTING_EXTRA_MB), so no vault is stopped the day the limit
 * arrives. No plan limit stays no limit.
 */
export function effectiveStorageLimit(
  planLimit: number | null,
  baselineBytes: number | null | undefined,
  extraBytes: number = freeStorageExistingExtraBytes(),
): number | null {
  if (planLimit === null) return null;
  if (baselineBytes == null) return planLimit;
  return Math.max(planLimit, baselineBytes + Math.max(0, extraBytes));
}

/** Vault-model storage cap (today's per-org rule). */
export async function legacyStorageLimitBytes(
  orgId: string,
  db: Queryable = defaultPool,
): Promise<number | null> {
  if (!billingEnabled()) return null;
  if (await orgHasActiveSubscription(orgId, db)) return null;
  return config.freeMaxStorageMb * 1024 * 1024;
}

interface AccountEntitlementRow {
  free_vault_limit: number;
}

/** Durable benefits granted to accounts that existed at the rollout boundary. */
async function accountEntitlement(
  userId: string,
  db: Queryable,
): Promise<AccountEntitlementRow | null> {
  const { rows } = await db.query<AccountEntitlementRow>(
    `SELECT free_vault_limit
       FROM account_entitlements
      WHERE user_id = $1`,
    [userId],
  );
  return rows[0] ?? null;
}

/** The account-specific free-vault cap, including a persisted legacy grant. */
export async function freeVaultLimitForUser(
  userId: string,
  db: Queryable = defaultPool,
): Promise<number> {
  if (!billingEnabled()) return config.freeMaxVaults;
  return (await accountEntitlement(userId, db))?.free_vault_limit ?? config.freeMaxVaults;
}

/**
 * Whether this vault may mirror standalone binary files. Embedded attachments
 * use the Free note-sync path instead. An active or past-due Pro
 * subscription unlocks every member. Billing-disabled self-hosts remain
 * unlimited. Account-level legacy grants affect only the free-vault count.
 */
export async function canSyncAttachments(
  orgId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  if (teamModel()) return (await resolveAccountPlan(db, { orgId })).limits.fileSync;
  return legacyCanSyncAttachments(orgId, db);
}

/** Vault-model standalone-file sync rule (today's per-org rule). */
export async function legacyCanSyncAttachments(
  orgId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  if (!billingEnabled()) return true;
  return orgHasActiveSubscription(orgId, db);
}

/**
 * Can this user create another vault? Allowed when billing is off, or when
 * they own fewer than the cap in UNSUBSCRIBED vaults.
 */
export async function canCreateOrganization(
  userId: string,
  db: Queryable = defaultPool,
): Promise<{ allowed: boolean; limit: number }> {
  if (teamModel()) {
    // Team model: the creator's account (the one they own) gets the new vault.
    const plan = await resolveAccountPlan(db, { userId });
    const cap = plan.limits.vaults;
    return { allowed: cap === null || plan.vaultsAttached < cap, limit: cap ?? plan.vaultsAttached + 1 };
  }
  let limit = config.freeMaxVaults;
  if (!billingEnabled()) return { allowed: true, limit };
  limit = await freeVaultLimitForUser(userId, db);
  const owned = await countOwnedUnsubscribedOrgs(userId, db);
  return { allowed: owned < limit, limit };
}

/**
 * Can a seat be added to this org (invitation or join-code redemption)? Allowed
 * when billing is off, when the org has an active subscription (unlimited), or
 * when members + pending invitations are below the cap.
 */
export async function canAddMember(
  orgId: string,
  db: Queryable = defaultPool,
): Promise<{ allowed: boolean; limit: number }> {
  if (teamModel()) {
    // Compat answer only; the call sites use `checkInviteSeat` / `checkJoinSeat`
    // directly so they can say which limit (people vs seats) was hit.
    const refused = await checkInviteSeat(db, orgId, null);
    if (!refused) return { allowed: true, limit: config.freeMaxMembers };
    return {
      allowed: false,
      limit:
        refused.code === "seat_limit_reached" ? refused.seats
        : refused.code === "member_limit_reached" ? refused.limit
        : config.freeMaxMembers,
    };
  }
  const limit = config.freeMaxMembers;
  if (!billingEnabled()) return { allowed: true, limit };
  if (await orgHasActiveSubscription(orgId, db)) return { allowed: true, limit };
  const { members, pendingInvitations } = await seatCount(orgId, db);
  return { allowed: members + pendingInvitations < limit, limit };
}
