import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { blobsDeleted } from "../blobs/gc.js";
import {
  config,
  billingEnabled,
  billingModel,
  abuseMaxNotes,
  abuseMaxStorageBytes,
  teamMaxAgents,
  freeAgents,
  freePeople as freePeopleLimit,
  freeSyncedVaults,
  plusAgents,
  plusNotes,
  plusPeople,
  plusStorageBytes,
  plusSyncedVaults,
} from "../config.js";
import { requiresCloudPlan } from "../deployment-policy.js";
import { ACCOUNT_READ_ONLY_BODY } from "../permissions/http-gates.js";
import {
  orgHasActiveSubscription,
  legacyStorageLimitBytes,
  legacyCanSyncAttachments,
  countOwnedUnsubscribedOrgs,
  freeVaultLimitForUser,
} from "./entitlements.js";

/**
 * ONE plan resolver (pricing rev: Free + Team, user-based seats).
 *
 * The billing unit is a `billing_accounts` row (migration 051): one per owner,
 * every vault they own attached through `billing_account_orgs`. People are
 * counted across the whole account (distinct `member.userId`, any role, owner
 * included); pending unexpired invitations for addresses not already on the
 * account RESERVE a seat.
 *
 * `BILLING_MODEL=vault` (the default until the flip) reproduces today's per-vault
 * semantics through the old entitlement helpers, so nothing changes until the
 * flag does. Every gate reads `limits` from here; nobody re-derives a limit.
 */

type Queryable = Pick<pg.Pool, "query">;

export type PlanName = "free" | "plus" | "team";
export type PlanStatus = "none" | "active" | "past_due" | "canceled";

export interface PlanLimits {
  /** People on the account (Free) or purchased seats (Team); null = no cap. */
  people: number | null;
  /** Synced vaults attached to the account; null = no cap. */
  vaults: number | null;
  /** Attachment bytes per vault; null = no cap. */
  storageBytes: number | null;
  /** Attachment bytes across every vault of the account (Plus); null = no cap. */
  accountStorageBytes: number | null;
  /** Live notes across every vault of the account (Plus); null = no cap. */
  accountNotes: number | null;
  /** Live notes per vault; null = no cap. */
  notesPerVault: number | null;
  fileSync: boolean;
  /** Agent accounts (#435), never a seat: Free allows one; Team has a hidden
   *  ceiling (`TEAM_MAX_AGENTS`); null = no cap. */
  agents: number | null;
}

export interface AccountPlan {
  accountId: string | null;
  plan: PlanName;
  status: PlanStatus;
  seatsPurchased: number | null;
  /** Seats in use: people only (an agent never takes a seat). */
  seatsUsed: number;
  seatsReserved: number;
  /** Agent accounts on the account (#435), whatever the plan. */
  agentsUsed: number;
  vaultsAttached: number;
  /** Computed only (approved plan §3.4); enforcement is a later slice. */
  lapsed: boolean;
  limits: PlanLimits;
}

export type PlanTarget = { orgId: string } | { accountId: string } | { userId: string };

const ACTIVE = ["active", "past_due"];
const MIB = 1024 * 1024;
// Plan limits come from the server's settings (FREE_*, PLUS_*, ABUSE_MAX_*,
// TEAM_*; config.ts), so they can change without a release. Plus (decided
// 2026-12-18): one price for the account, more room, not more people;
// attachments are counted across the account.
/** Today's hardcoded Free note cap (vault mode only). */
const LEGACY_FREE_NOTE_LIMIT = 20_000;

/** Billing limits apply only on Cloud with billing configured; self-host = unlimited. */
export function planEnforced(): boolean {
  return requiresCloudPlan() && billingEnabled();
}

export function teamModel(): boolean {
  return billingModel() === "team";
}

/** Can any account be lapsed (read-only) here at all? Only the enforced team
 *  model ever answers `lapsed: true`, so every other deployment can skip the
 *  plan reads the write gates would otherwise make per request. */
export function lapseEnforced(): boolean {
  return teamModel() && planEnforced();
}

const UNLIMITED: PlanLimits = {
  people: null,
  vaults: null,
  storageBytes: null,
  accountStorageBytes: null,
  accountNotes: null,
  notesPerVault: null,
  fileSync: true,
  agents: null,
};

function normalizeStatus(status: string | null | undefined): PlanStatus {
  return status === "active" || status === "past_due" || status === "canceled" ? status : "none";
}

/** The account a target resolves to (null = not attached / owns nothing). */
async function accountIdFor(db: Queryable, target: PlanTarget): Promise<string | null> {
  if ("accountId" in target) return target.accountId;
  if ("orgId" in target) {
    const { rows } = await db.query<{ id: string }>(
      `SELECT billing_account_id AS id FROM billing_account_orgs WHERE organization_id = $1`,
      [target.orgId],
    );
    return rows[0]?.id ?? null;
  }
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM billing_accounts WHERE owner_user_id = $1`,
    [target.userId],
  );
  return rows[0]?.id ?? null;
}

interface AccountRow {
  free_people_limit: number | null;
  free_synced_vaults: number | null;
  plan_override: string | null;
  complimentary_until: Date | null;
  vaults: number;
  /** People: members who are not agents. */
  people: number;
  /** Agent accounts (#435); absent in older test rows = 0. */
  agents?: number;
  reserved: number;
  sub_status: string | null;
  sub_seats: number | null;
  sub_period_end: Date | null;
  /** The subscription's plan as stored ("plus" for the Plus products, else a
   *  Team or legacy subscription); absent in older test rows = Team. */
  sub_plan?: string | null;
}

/**
 * Account row + attached vault count + distinct people + reserved seats + the
 * best subscription (active/past_due first, else the latest period end), in
 * ONE statement.
 */
async function loadAccount(db: Queryable, accountId: string): Promise<AccountRow | null> {
  const { rows } = await db.query<AccountRow>(
    `WITH orgs AS (
       SELECT organization_id FROM billing_account_orgs WHERE billing_account_id = $1
     ), everyone AS (
       SELECT DISTINCT m."userId" AS user_id, lower(u.email) AS email,
              EXISTS (SELECT 1 FROM agent_accounts a WHERE a.user_id = m."userId") AS agent
         FROM member m JOIN orgs o ON o.organization_id = m."organizationId"
         JOIN "user" u ON u.id = m."userId"
        -- An agent still being set up isn't counted; finishing it checks the cap.
        WHERE NOT EXISTS (SELECT 1 FROM agent_accounts d WHERE d.user_id = m."userId" AND d.draft_since IS NOT NULL)
     ), people AS (
       SELECT user_id, email FROM everyone WHERE NOT agent
     )
     SELECT ba.free_people_limit, ba.free_synced_vaults, ba.plan_override, ba.complimentary_until,
            (SELECT count(*)::int FROM orgs) AS vaults,
            (SELECT count(*)::int FROM people) AS people,
            (SELECT count(*)::int FROM everyone WHERE agent) AS agents,
            (SELECT count(DISTINCT lower(i.email))::int
               FROM invitation i JOIN orgs o ON o.organization_id = i."organizationId"
              WHERE i.status = 'pending' AND i."expiresAt" > now()
                AND lower(i.email) NOT IN (SELECT email FROM people)) AS reserved,
            s.status AS sub_status, s.seats AS sub_seats, s.current_period_end AS sub_period_end,
            s.plan AS sub_plan
       FROM billing_accounts ba
       LEFT JOIN LATERAL (
         SELECT status, seats, current_period_end, plan FROM subscriptions
          WHERE billing_account_id = ba.id
          ORDER BY (status = ANY($2::text[])) DESC, current_period_end DESC NULLS LAST
          LIMIT 1
       ) s ON true
      WHERE ba.id = $1`,
    [accountId, ACTIVE],
  );
  return rows[0] ?? null;
}

/** Pure: turn an account row into the plan (exported for tests). */
export function planFromRow(
  accountId: string | null,
  row: AccountRow | null,
  enforced: boolean,
  now: Date = new Date(),
): AccountPlan {
  const people = row?.people ?? 0;
  const agentsUsed = row?.agents ?? 0;
  const seatsReserved = row?.reserved ?? 0;
  const vaultsAttached = row?.vaults ?? 0;
  const status = normalizeStatus(row?.sub_status);
  const periodLive = row?.sub_period_end ? new Date(row.sub_period_end) > now : false;
  // Polar keeps a scheduled cancel `active`; a `canceled` row still inside its
  // paid period keeps Team until that period ends.
  const subscribed = status === "active" || status === "past_due" || (status === "canceled" && periodLive);
  // Complimentary Team: an override without an end date is open-ended.
  const complimentary =
    row?.plan_override === "team" &&
    (row.complimentary_until === null || new Date(row.complimentary_until) > now);
  // A live subscription is Team unless it was bought on a Plus product; every
  // older (legacy, Team) row keeps Team. Complimentary Team wins over Plus.
  const plusSub = subscribed && row?.sub_plan === "plus";
  const plan: PlanName = complimentary ? "team" : subscribed ? (plusSub ? "plus" : "team") : "free";
  // Agents are counted on their own, never in a person's seat (#435): Free
  // includes one, Team up to a hidden ceiling (decided 2026-12-05).
  const seatsUsed = people;
  const seatsPurchased = subscribed && !plusSub && row?.sub_seats != null ? Number(row.sub_seats) : null;
  const freePeople = row?.free_people_limit ?? freePeopleLimit();
  const freeVaults = row?.free_synced_vaults ?? freeSyncedVaults();

  const lapsed =
    enforced &&
    plan === "free" &&
    row?.sub_status != null &&
    (seatsUsed > freePeople || agentsUsed > freeAgents() || vaultsAttached > freeVaults);

  let limits: PlanLimits;
  if (!enforced) limits = UNLIMITED;
  else if (plan === "team") {
    limits = { ...UNLIMITED, people: seatsPurchased, agents: teamMaxAgents() };
  } else if (plan === "plus") {
    limits = {
      people: plusPeople(),
      vaults: plusSyncedVaults(),
      storageBytes: null,
      accountStorageBytes: plusStorageBytes(),
      accountNotes: plusNotes(),
      notesPerVault: null,
      fileSync: true,
      agents: plusAgents(),
    };
  } else {
    limits = {
      people: freePeople,
      vaults: freeVaults,
      storageBytes: abuseMaxStorageBytes(),
      accountStorageBytes: null,
      accountNotes: null,
      notesPerVault: abuseMaxNotes(),
      fileSync: false,
      agents: freeAgents(),
    };
  }
  return { accountId, plan, status, seatsPurchased, seatsUsed, seatsReserved, agentsUsed, vaultsAttached, lapsed, limits };
}

/** Vault mode: today's per-org semantics, delegated to the old helpers. */
async function legacyPlan(db: Queryable, target: PlanTarget): Promise<AccountPlan> {
  const enforced = billingEnabled();
  const orgId = "orgId" in target ? target.orgId : null;
  const active = orgId ? await orgHasActiveSubscription(orgId, db) : false;
  let seatsUsed = 0;
  let seatsReserved = 0;
  let agentsUsed = 0;
  if (orgId) {
    const { rows } = await db.query<{ m: number; p: number; a: number }>(
      `SELECT (SELECT count(*)::int FROM member m WHERE m."organizationId" = $1
                  AND NOT EXISTS (SELECT 1 FROM agent_accounts d WHERE d.user_id = m."userId" AND d.draft_since IS NOT NULL)) AS m,
              (SELECT count(*)::int FROM invitation WHERE "organizationId" = $1
                  AND status = 'pending' AND "expiresAt" > now()) AS p,
              (SELECT count(*)::int FROM member m JOIN agent_accounts a ON a.user_id = m."userId"
                WHERE m."organizationId" = $1 AND a.draft_since IS NULL) AS a`,
      [orgId],
    );
    // Vault mode counts every member, agents included (per-vault Pro, legacy).
    seatsUsed = rows[0]?.m ?? 0;
    seatsReserved = rows[0]?.p ?? 0;
    agentsUsed = rows[0]?.a ?? 0;
  }
  const limits: PlanLimits = !enforced
    ? { ...UNLIMITED, notesPerVault: requiresCloudPlan() && !active ? LEGACY_FREE_NOTE_LIMIT : null }
    : {
        people: active ? null : config.freeMaxMembers,
        vaults: active ? null : config.freeMaxVaults,
        storageBytes: orgId ? await legacyStorageLimitBytes(orgId, db) : null,
        accountStorageBytes: null,
        accountNotes: null,
        notesPerVault: requiresCloudPlan() && !active ? LEGACY_FREE_NOTE_LIMIT : null,
        fileSync: orgId ? await legacyCanSyncAttachments(orgId, db) : false,
        agents: null,
      };
  return {
    accountId: null,
    plan: active ? "team" : "free",
    status: active ? "active" : "none",
    seatsPurchased: null,
    seatsUsed,
    seatsReserved,
    agentsUsed,
    vaultsAttached: orgId ? 1 : 0,
    lapsed: false,
    limits,
  };
}

/**
 * Resolve the plan for a vault, an account or a user (the account they OWN).
 * One or two queries. Pass a {@link PlanMemo} (e.g. `ResolverCache.planFor`)
 * to share the answer across one request.
 */
export async function resolveAccountPlan(
  db: Queryable,
  target: PlanTarget,
): Promise<AccountPlan> {
  if (!teamModel()) return legacyPlan(db, target);
  const enforced = planEnforced();
  const accountId = await accountIdFor(db, target);
  if (!accountId) {
    // A vault no account claims yet (created between the hook and attach), or
    // a user who owns nothing: Free with only what that vault itself holds.
    let row: AccountRow | null = null;
    if ("orgId" in target) {
      const { rows } = await db.query<{ people: number; agents: number; reserved: number }>(
        `SELECT (SELECT count(*)::int FROM member m WHERE m."organizationId" = $1
                   AND NOT EXISTS (SELECT 1 FROM agent_accounts a WHERE a.user_id = m."userId")) AS people,
                (SELECT count(*)::int FROM member m JOIN agent_accounts a ON a.user_id = m."userId"
                  WHERE m."organizationId" = $1 AND a.draft_since IS NULL) AS agents,
                (SELECT count(DISTINCT lower(email))::int FROM invitation WHERE "organizationId" = $1
                    AND status = 'pending' AND "expiresAt" > now()) AS reserved`,
        [target.orgId],
      );
      row = {
        free_people_limit: null, free_synced_vaults: null, plan_override: null, complimentary_until: null,
        vaults: 1, people: rows[0]?.people ?? 0, agents: rows[0]?.agents ?? 0, reserved: rows[0]?.reserved ?? 0,
        sub_status: null, sub_seats: null, sub_period_end: null, sub_plan: null,
      };
    }
    return planFromRow(null, row, enforced);
  }
  return planFromRow(accountId, await loadAccount(db, accountId), enforced);
}

// ---------------------------------------------------------------------------
// Seat gates (team model). Callers branch on `teamModel()`; vault mode keeps
// the old per-org `canAddMember`.
// ---------------------------------------------------------------------------

export type SeatRefusal =
  | { code: "account_read_only" }
  | { code: "member_limit_reached"; limit: number; scope: "account"; plan: "free" | "plus" }
  | { code: "seat_limit_reached"; seats: number; used: number; pending: number; message: string };

export function seatLimitMessage(seats: number): string {
  return `All ${seats} seats are in use. The vault owner can add seats in Baalda (update the app if you don't see Billing).`;
}

/** Is this address (or user) already one of the account's people? */
async function alreadyOnAccount(
  db: Queryable,
  orgId: string,
  who: { email?: string; userId?: string },
): Promise<boolean> {
  if (!who.email && !who.userId) return false;
  const { rows } = await db.query(
    `SELECT 1
       FROM member m JOIN "user" u ON u.id = m."userId"
      WHERE m."organizationId" IN (
              SELECT organization_id FROM billing_account_orgs
               WHERE billing_account_id = (SELECT billing_account_id FROM billing_account_orgs WHERE organization_id = $1)
              UNION SELECT $1::text)
        AND (u.id = $2 OR lower(u.email) = lower($3))
      LIMIT 1`,
    [orgId, who.userId ?? null, who.email ?? null],
  );
  return rows.length > 0;
}

/** Is this address already holding a reserved seat on the account? */
async function alreadyReserved(db: Queryable, orgId: string, email: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM invitation
      WHERE status = 'pending' AND "expiresAt" > now() AND lower(email) = lower($2)
        AND "organizationId" IN (
              SELECT organization_id FROM billing_account_orgs
               WHERE billing_account_id = (SELECT billing_account_id FROM billing_account_orgs WHERE organization_id = $1)
              UNION SELECT $1::text)
      LIMIT 1`,
    [orgId, email],
  );
  return rows.length > 0;
}

function refusal(plan: AccountPlan, cap: number): SeatRefusal {
  if (plan.plan === "team") {
    return { code: "seat_limit_reached", seats: cap, used: plan.seatsUsed, pending: plan.seatsReserved, message: seatLimitMessage(cap) };
  }
  return { code: "member_limit_reached", limit: cap, scope: "account", plan: plan.plan === "plus" ? "plus" : "free" };
}

/**
 * Invite CREATION (soft gate): members + reserved + this one must fit. An
 * address already on the account, or already reserved, takes no new seat.
 */
export async function checkInviteSeat(
  db: Queryable,
  orgId: string,
  email: string | null,
  plan?: AccountPlan,
): Promise<SeatRefusal | null> {
  const p = plan ?? (await resolveAccountPlan(db, { orgId }));
  // A lapsed account is read-only: say that, not "upgrade to add people".
  if (p.lapsed) return { code: "account_read_only" };
  const cap = p.limits.people;
  if (cap === null) return null;
  if (email && ((await alreadyOnAccount(db, orgId, { email })) || (await alreadyReserved(db, orgId, email)))) {
    return null;
  }
  return p.seatsUsed + p.seatsReserved + 1 > cap ? refusal(p, cap) : null;
}

/**
 * ACCEPTANCE / join-code redemption (hard gate): members + 1 must fit; a
 * person already on the account takes no seat. Reservations are ignored here
 * (the joiner's own invitation is one of them).
 */
export async function checkJoinSeat(
  db: Queryable,
  orgId: string,
  who: { userId?: string; email?: string },
  plan?: AccountPlan,
): Promise<SeatRefusal | null> {
  const p = plan ?? (await resolveAccountPlan(db, { orgId }));
  if (p.lapsed) return { code: "account_read_only" };
  const cap = p.limits.people;
  if (cap === null) return null;
  if (await alreadyOnAccount(db, orgId, who)) return null;
  return p.seatsUsed + 1 > cap ? refusal(p, cap) : null;
}

/**
 * Seat checks and member inserts are separate steps, so people joining at the
 * same moment each passed the check and all got in. Every join therefore takes
 * this per-account lock in the transaction that adds the member (or right
 * after Better Auth's insert) and asks {@link overSeatCapAfterJoin} again.
 */
export async function lockAccountSeats(db: Queryable, orgId: string): Promise<void> {
  const accountId = await accountIdFor(db, { orgId });
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`account-seat:${accountId ?? orgId}`]);
}

/**
 * With the new member already counted: is the account over its people limit
 * because of them? Someone already on the account through another vault took
 * no seat. Only under {@link lockAccountSeats}, so of two people racing for
 * the last seat exactly one keeps it.
 */
export async function overSeatCapAfterJoin(
  db: Queryable,
  orgId: string,
  userId: string,
): Promise<SeatRefusal | null> {
  if (!teamModel()) return null;
  const p = await resolveAccountPlan(db, { orgId });
  const cap = p.limits.people;
  if (cap === null || p.seatsUsed <= cap) return null;
  const { rows } = await db.query(
    `SELECT 1 FROM member m
      WHERE m."userId" = $2 AND m."organizationId" <> $1
        AND m."organizationId" IN (
              SELECT organization_id FROM billing_account_orgs
               WHERE billing_account_id = (SELECT billing_account_id FROM billing_account_orgs WHERE organization_id = $1))
      LIMIT 1`,
    [orgId, userId],
  );
  if (rows.length) return null;
  return refusal(p, cap);
}

/** Per-vault plans: did this join take an unpaid vault over its people limit? */
async function overVaultCapAfterJoin(db: Queryable, orgId: string): Promise<SeatRefusal | null> {
  const p = await legacyPlan(db, { orgId });
  const cap = p.limits.people;
  if (cap === null || p.seatsUsed <= cap) return null;
  return { code: "member_limit_reached", limit: cap, scope: "account", plan: "free" };
}

/**
 * Better Auth has already written the vault when its create hook runs, and
 * creates sent together each passed the check before it. Asked again under the
 * account's lock: a vault that took the account over its limit is taken back
 * (nothing is in it yet). Returns the limit when it was.
 */
export async function undoVaultOverCap(pool: pg.Pool, orgId: string, userId: string): Promise<number | null> {
  if (!planEnforced() && !billingEnabled()) return null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (teamModel()) await lockAccountSeats(client, orgId);
    else await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`account-seat:user:${userId}`]);
    const cap = await vaultCapPassed(client, userId);
    if (cap !== null) await client.query("DELETE FROM organization WHERE id = $1", [orgId]);
    await client.query("COMMIT");
    if (cap !== null) blobsDeleted();
    return cap;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function vaultCapPassed(db: Queryable, userId: string): Promise<number | null> {
  if (teamModel()) {
    const p = await resolveAccountPlan(db, { userId });
    return p.limits.vaults !== null && p.vaultsAttached > p.limits.vaults ? p.limits.vaults : null;
  }
  const limit = await freeVaultLimitForUser(userId, db);
  return (await countOwnedUnsubscribedOrgs(userId, db)) > limit ? limit : null;
}

/**
 * Better Auth has already written the member row when its accept hook runs:
 * re-check under the lock and, when this person is over the limit, take the
 * row back out and leave the invitation pending (it can be accepted once a
 * seat is free).
 */
export async function undoJoinOverSeatCap(
  pool: pg.Pool,
  orgId: string,
  userId: string,
  invitationId: string,
): Promise<SeatRefusal | null> {
  if (!teamModel() && !billingEnabled()) return null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockAccountSeats(client, orgId);
    const over = teamModel()
      ? await overSeatCapAfterJoin(client, orgId, userId)
      : await overVaultCapAfterJoin(client, orgId);
    if (over) {
      await client.query(`DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [orgId, userId]);
      await client.query(`UPDATE invitation SET status = 'pending' WHERE id = $1`, [invitationId]);
    }
    await client.query("COMMIT");
    return over;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Agent creation (#435). An agent never takes a seat. Free: one agent on top
 * of the people (402 `agent_limit_reached`). Team: up to `TEAM_MAX_AGENTS`,
 * a ceiling the app never names (409 `too_many_agents`, the same answer as
 * the per-vault ceiling, so older apps word it too). Lapsed: read-only.
 * Unenforced/legacy: no cap.
 */
export type AgentRefusal =
  | SeatRefusal
  | { code: "agent_limit_reached"; limit: number; plan?: PlanName }
  | { code: "too_many_agents" };

export async function checkAgentSeat(
  db: Queryable,
  orgId: string,
  plan?: AccountPlan,
): Promise<AgentRefusal | null> {
  const p = plan ?? (await resolveAccountPlan(db, { orgId }));
  if (p.lapsed) return { code: "account_read_only" };
  const cap = p.limits.agents;
  if (cap === null) return null;
  if (p.agentsUsed + 1 <= cap) return null;
  return p.plan === "team" ? { code: "too_many_agents" } : { code: "agent_limit_reached", limit: cap, plan: p.plan };
}

/** HTTP status for an agent refusal: the hidden Team ceiling is a 409 like
 *  the per-vault one; the rest are plan refusals (402). */
export function agentRefusalStatus(r: AgentRefusal): 402 | 409 {
  return r.code === "too_many_agents" ? 409 : 402;
}

/** JSON body for an agent refusal (402). */
export function agentRefusalBody(r: AgentRefusal): Record<string, unknown> {
  if (r.code === "too_many_agents") {
    return { error: "too_many_agents", code: "too_many_agents", message: "You can't add more agents. Remove one to add another." };
  }
  if (r.code === "agent_limit_reached") {
    return {
      error: "agent_limit_reached",
      code: "agent_limit_reached",
      limit: r.limit,
      message: `${r.plan === "plus" ? "Plus" : "Free"} includes ${r.limit} agent${r.limit === 1 ? "" : "s"}. Upgrade to Team to add more.`,
    };
  }
  return seatRefusalBody(r);
}

/** JSON body for a seat refusal (402). */
export function seatRefusalBody(r: SeatRefusal): Record<string, unknown> {
  if (r.code === "account_read_only") return { ...ACCOUNT_READ_ONLY_BODY };
  return r.code === "seat_limit_reached"
    ? { error: "seat_limit_reached", code: "seat_limit_reached", message: r.message, seats: r.seats, used: r.used, pending: r.pending }
    : { error: "member_limit_reached", code: "member_limit_reached", message: "member_limit_reached", limit: r.limit, scope: r.scope, plan: r.plan };
}
