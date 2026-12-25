// Giving a vault to another member (#452).
//
// The owner OFFERS the vault to someone who is already a member (a person, not
// an agent account). Nothing changes until that person ACCEPTS; either of them
// can end the offer first (the owner cancels, the member declines), and an
// offer nobody answers ends after 7 days. On accept, in one transaction:
//   - the member becomes the owner and starts on Can edit everything, like a
//     promotion to admin (their other settings just for them are replaced);
//   - the previous owner becomes an admin and keeps Can edit everything;
//   - everyone else's role and access stay exactly as they were;
//   - with billing on, a vault on Team goes only to someone whose own account
//     is on Team (refused at the offer and again at the accept; decided
//     2026-12-14), and the vault moves to the new owner's account, which must
//     have room for it (its vault, people and agent limits); the previous
//     owner's subscription stays with their own account, so nobody is charged
//     anything extra. Without billing there is nothing to check.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { withAuditActor } from "../audit/access.js";
import { pool as defaultPool } from "../db/pool.js";
import { isAgent } from "../agents/identity.js";
import { nextAccessRevision } from "../permissions/access-management.js";
import { ensureAccountForOrg, ensureAccountForUser } from "../billing/accounts.js";
import { planEnforced, resolveAccountPlan, teamModel } from "../billing/plan.js";
import { orgHasActiveSubscription } from "../billing/entitlements.js";
import { findByOrg } from "../billing/store.js";

type Db = Pick<pg.Pool, "query">;

/** How long an unanswered offer stays open. */
export const TRANSFER_DAYS = 7;

export class TransferError extends Error {
  constructor(
    readonly status: 400 | 402 | 403 | 404 | 409,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
  body(): Record<string, unknown> {
    return { error: this.code, code: this.code, message: this.message, ...this.extra };
  }
}

export interface TransferOffer {
  orgId: string;
  orgName: string;
  fromUserId: string;
  fromName: string;
  fromEmail: string;
  toUserId: string;
  toName: string;
  toEmail: string;
  createdAt: string;
  expiresAt: string;
}

/**
 * Open offers matching the filter: unexpired, the giver still the owner, the
 * receiver still a member. Anything else is stale and is not an offer.
 */
async function openOffers(db: Db, where: { orgId?: string; toUserId?: string }): Promise<TransferOffer[]> {
  const { rows } = await db.query<{
    org_id: string; org_name: string; from_id: string; from_name: string | null; from_email: string;
    to_id: string; to_name: string | null; to_email: string; created_at: Date; expires_at: Date;
  }>(
    `SELECT t.organization_id AS org_id, o.name AS org_name,
            t.from_user_id AS from_id, fu.name AS from_name, fu.email AS from_email,
            t.to_user_id AS to_id, tu.name AS to_name, tu.email AS to_email,
            t.created_at, t.expires_at
       FROM vault_transfers t
       JOIN organization o ON o.id = t.organization_id
       JOIN "user" fu ON fu.id = t.from_user_id
       JOIN "user" tu ON tu.id = t.to_user_id
      WHERE t.expires_at > now()
        AND ($1::text IS NULL OR t.organization_id = $1)
        AND ($2::text IS NULL OR t.to_user_id = $2)
        AND EXISTS (SELECT 1 FROM member m WHERE m."organizationId" = t.organization_id
                      AND m."userId" = t.from_user_id AND m.role = 'owner')
        AND EXISTS (SELECT 1 FROM member m WHERE m."organizationId" = t.organization_id
                      AND m."userId" = t.to_user_id AND m.role <> 'owner')
      ORDER BY t.created_at`,
    [where.orgId ?? null, where.toUserId ?? null],
  );
  return rows.map((r) => ({
    orgId: r.org_id,
    orgName: r.org_name,
    fromUserId: r.from_id,
    fromName: r.from_name?.trim() || r.from_email,
    fromEmail: r.from_email,
    toUserId: r.to_id,
    toName: r.to_name?.trim() || r.to_email,
    toEmail: r.to_email,
    createdAt: r.created_at.toISOString(),
    expiresAt: r.expires_at.toISOString(),
  }));
}

export async function offerForVault(orgId: string, db: Db = defaultPool): Promise<TransferOffer | null> {
  return (await openOffers(db, { orgId }))[0] ?? null;
}

export async function offersForUser(userId: string, db: Db = defaultPool): Promise<TransferOffer[]> {
  return openOffers(db, { toUserId: userId });
}

async function roleOf(db: Db, orgId: string, userId: string): Promise<string | null> {
  const { rows } = await db.query<{ role: string }>(
    `SELECT role FROM member WHERE "organizationId" = $1 AND "userId" = $2`,
    [orgId, userId],
  );
  return rows[0]?.role ?? null;
}

/** The owner offers the vault to a member. Replaces an earlier open offer. */
export async function offerVault(
  input: { orgId: string; ownerId: string; toUserId: string },
  db: Db = defaultPool,
): Promise<TransferOffer> {
  if ((await roleOf(db, input.orgId, input.ownerId)) !== "owner") {
    throw new TransferError(403, "owner_required", "Only the vault owner can give the vault to someone else.");
  }
  if (input.toUserId === input.ownerId) {
    throw new TransferError(400, "transfer_to_self", "You already own this vault.");
  }
  if (!(await roleOf(db, input.orgId, input.toUserId))) {
    throw new TransferError(404, "not_a_member", "That person isn't a member of this vault.");
  }
  if (await isAgent(input.toUserId)) {
    throw new TransferError(409, "agent_cannot_own", "An agent account can't own a vault.");
  }
  await requireTeamReceiver(db, input.orgId, input.toUserId, "owner");
  await db.query(
    `INSERT INTO vault_transfers (organization_id, from_user_id, to_user_id, created_at, expires_at)
     VALUES ($1, $2, $3, now(), now() + make_interval(days => $4))
     ON CONFLICT (organization_id) DO UPDATE
       SET from_user_id = EXCLUDED.from_user_id, to_user_id = EXCLUDED.to_user_id,
           created_at = now(), expires_at = EXCLUDED.expires_at`,
    [input.orgId, input.ownerId, input.toUserId, TRANSFER_DAYS],
  );
  const offer = await offerForVault(input.orgId, db);
  if (!offer) throw new TransferError(409, "transfer_failed", "The offer could not be made. Try again.");
  return offer;
}

/**
 * The owner cancels, or the member it is for declines. Returns the offer that
 * ended (for the notices), or null when there was none.
 */
export async function endOffer(
  input: { orgId: string; userId: string },
  db: Db = defaultPool,
): Promise<{ offer: TransferOffer; by: "owner" | "receiver" } | null> {
  const offer = await offerForVault(input.orgId, db);
  if (!offer) {
    await db.query(`DELETE FROM vault_transfers WHERE organization_id = $1 AND (expires_at <= now() OR from_user_id = $2)`, [input.orgId, input.userId]);
    return null;
  }
  const by = offer.fromUserId === input.userId ? "owner" : offer.toUserId === input.userId ? "receiver" : null;
  if (!by) throw new TransferError(403, "not_your_offer", "Only the owner or the person it was offered to can end this offer.");
  const ended = await db.query(
    `DELETE FROM vault_transfers WHERE organization_id = $1 AND from_user_id = $2 AND to_user_id = $3`,
    [input.orgId, offer.fromUserId, offer.toUserId],
  );
  // Accepted (or replaced) at this very moment: this call ended nothing.
  if (ended.rowCount === 0) return null;
  return { offer, by };
}

/** Can the receiver's account take this vault? Throws the refusal. In the transaction. */
/**
 * A vault on Team goes only to someone on Team, and a vault on Plus only to
 * someone on Plus or Team: it never drops to a smaller plan by being given
 * away. Asked when the owner offers it and again when the person accepts (they
 * may have left their plan meanwhile).
 */
async function requireTeamReceiver(db: Db, orgId: string, toUserId: string, asker: "owner" | "receiver"): Promise<void> {
  if (!planEnforced() || !teamModel()) return;
  const ours = (await resolveAccountPlan(db, { orgId })).plan;
  if (ours === "free") return;
  const theirs = await resolveAccountPlan(db, { userId: toUserId });
  if (!theirs.lapsed && (theirs.plan === "team" || (ours === "plus" && theirs.plan === "plus"))) return;
  if (ours === "plus") {
    throw new TransferError(
      402,
      "paid_plan_required",
      asker === "owner"
        ? "This vault is on a Plus plan, so only someone on Plus or Team can own it. Ask them to upgrade first."
        : "This vault is on a Plus plan, so you need Plus or Team to own it. Upgrade, then accept.",
    );
  }
  throw new TransferError(
    402,
    "team_plan_required",
    asker === "owner"
      ? "This vault is on a Team plan, so only someone on a Team plan can own it. Ask them to upgrade to Team first."
      : "This vault is on a Team plan, so you need a Team plan to own it. Upgrade to Team, then accept.",
  );
}

async function checkReceiverPlan(client: pg.PoolClient, orgId: string, toUserId: string): Promise<string | null> {
  if (!planEnforced()) return null;
  if (!teamModel()) {
    // Per-vault plans: the subscription is the vault's, paid by the giver.
    if (await orgHasActiveSubscription(orgId, client)) {
      throw new TransferError(
        409,
        "transfer_has_vault_plan",
        "This vault has its own paid plan. The owner needs to cancel it before giving the vault away.",
      );
    }
    return null;
  }
  await requireTeamReceiver(client, orgId, toUserId, "receiver");
  const toAccount = await ensureAccountForUser(client, toUserId);
  if (!toAccount) throw new TransferError(404, "not_a_member", "That person isn't a member of this vault.");
  await checkAccountTakes(client, toAccount, orgId, "accept");
  return toAccount;
}

/** Does this vault fit the account's plan? Throws the refusal. In the transaction that attaches it. */
export async function checkAccountTakes(
  client: pg.PoolClient,
  toAccount: string,
  orgId: string,
  when: "accept" | "move",
): Promise<void> {
  const [your, Your] = when === "accept" ? ["your", "Your"] : ["that account's", "That account's"];
  const then = when === "accept" ? "Upgrade to Team, then accept." : "Upgrade it to Team first.";
  // The same per-account lock joins take, so a join racing the transfer can't
  // slip past either check.
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`account-seat:${toAccount}`]);
  const plan = await resolveAccountPlan(client, { accountId: toAccount });
  if (plan.lapsed) {
    throw new TransferError(402, "account_read_only", `${Your} plan has ended. ${when === "accept" ? "Renew it, then accept the vault." : "Renew it first."}`);
  }
  if (plan.limits.vaults !== null && plan.vaultsAttached + 1 > plan.limits.vaults) {
    throw new TransferError(
      402,
      "vault_limit_reached",
      plan.plan === "plus"
        ? `${Your} Plus plan includes ${plan.limits.vaults} synced vaults, and they're all in use. ${then}`
        : `${when === "accept" ? "Your account" : "That account"} already has its synced vault on the Free plan. ${then}`,
      { limit: plan.limits.vaults },
    );
  }
  const { rows } = await client.query<{ people: number; agents: number }>(
    `WITH orgs AS (
       SELECT organization_id FROM billing_account_orgs WHERE billing_account_id = $1
       UNION SELECT $2::text)
     SELECT count(DISTINCT m."userId") FILTER (WHERE a.user_id IS NULL)::int AS people,
            count(DISTINCT m."userId") FILTER (WHERE a.user_id IS NOT NULL AND a.draft_since IS NULL)::int AS agents
       FROM member m
       LEFT JOIN agent_accounts a ON a.user_id = m."userId"
      WHERE m."organizationId" IN (SELECT organization_id FROM orgs)`,
    [toAccount, orgId],
  );
  const people = rows[0]?.people ?? 0;
  const agents = rows[0]?.agents ?? 0;
  const cap = plan.limits.people;
  if (cap !== null && people > cap) {
    throw plan.plan === "team"
      ? new TransferError(402, "seat_limit_reached", `This vault would bring you to ${people} people, and ${when === "accept" ? "you have" : "that account has"} ${cap} seats. Add seats${when === "accept" ? ", then accept" : " first"}.`, { seats: cap, used: people })
      : new TransferError(402, "member_limit_reached", `The ${plan.plan === "plus" ? "Plus" : "Free"} plan includes ${cap} people, and this vault would bring you to ${people}. ${then}`, { limit: cap });
  }
  if (plan.limits.agents !== null && agents > plan.limits.agents) {
    throw new TransferError(402, "agent_limit_reached", `This vault has more agent accounts than ${your} plan includes. ${then}`, { limit: plan.limits.agents });
  }
  await checkAccountTotals(client, plan, toAccount, orgId, when);
}

/**
 * Plus counts notes and attachments across the whole account: a vault taken
 * in must fit with what the account already holds, as checkout checks before
 * Plus is bought. Without this, one accepted vault could put the account over
 * and stop new notes in every vault of it.
 */
export async function checkAccountTotals(
  client: pg.PoolClient | pg.Pool,
  plan: { limits: { accountNotes: number | null; accountStorageBytes: number | null } },
  toAccount: string,
  orgId: string,
  /** Taking a vault someone offered ("accept") or moving one onto this account
   *  ("move", where there is nothing to accept): only the last words differ. */
  when: "accept" | "move" = "accept",
): Promise<void> {
  const then = when === "accept" ? "Upgrade to Team, then accept." : "Upgrade to Team first.";
  const noteCap = plan.limits.accountNotes;
  const byteCap = plan.limits.accountStorageBytes;
  if (noteCap === null && byteCap === null) return;
  const { rows } = await client.query<{ notes: number; bytes: string }>(
    `WITH orgs AS (
       SELECT organization_id FROM billing_account_orgs WHERE billing_account_id = $1
       UNION SELECT $2::text)
     SELECT (SELECT count(*)::int FROM notes n JOIN vaults v ON v.id = n.vault_id
              WHERE v.organization_id IN (SELECT organization_id FROM orgs) AND n.deleted_at IS NULL) AS notes,
            (SELECT coalesce(sum(b.size), 0)::bigint FROM blobs b JOIN vaults v ON v.id = b.vault_id
              WHERE v.organization_id IN (SELECT organization_id FROM orgs) AND b.status IN ('pending', 'ready')) AS bytes`,
    [toAccount, orgId],
  );
  const notes = rows[0]?.notes ?? 0;
  const bytes = Number(rows[0]?.bytes ?? 0);
  if (noteCap !== null && notes > noteCap) {
    throw new TransferError(402, "note_limit_reached", `This vault would take you past the notes your plan includes. ${then}`, { limit: noteCap });
  }
  if (byteCap !== null && bytes > byteCap) {
    throw new TransferError(402, "storage_limit_reached", `This vault would take you past the attachment storage your plan includes. ${then}`, { limitBytes: byteCap });
  }
}

/** Move the vault onto `toAccount`, leaving the giver's subscription with their account. */
async function moveBilling(client: pg.PoolClient, orgId: string, toAccount: string, actorId: string): Promise<void> {
  await client.query(
    `INSERT INTO billing_account_orgs (organization_id, billing_account_id, attached_by)
     VALUES ($1, $2, $3)
     ON CONFLICT (organization_id) DO UPDATE
       SET billing_account_id = EXCLUDED.billing_account_id,
           attached_by = EXCLUDED.attached_by, attached_at = now()`,
    [orgId, toAccount, actorId],
  );
  const sub = await findByOrg(client, orgId);
  if (sub && sub.billing_account_id) {
    // The subscription belongs to the giver's ACCOUNT (a migrated one may still
    // name this vault). Only the vault moves, as in a billing move.
    await client.query(`UPDATE subscriptions SET organization_id = NULL, updated_at = now() WHERE id = $1`, [sub.id]);
  }
}

/** Give one person their own Can edit everything (a vault `edit` row). */
async function ensureVaultEdit(client: pg.PoolClient, orgId: string, userId: string, actorId: string): Promise<void> {
  const revision = await nextAccessRevision(client, orgId);
  await client.query(
    `INSERT INTO shares
       (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by, access_revision)
     VALUES ($1, $2, 'vault', $2, 'user', $3, 'edit', $4, $5)
     ON CONFLICT (resource_type, resource_id, principal_type, principal_id)
     DO UPDATE SET permission = 'edit', access_revision = EXCLUDED.access_revision`,
    [randomUUID(), orgId, userId, actorId, revision],
  );
}

export interface AcceptResult {
  offer: TransferOffer;
  fromAccount: string | null;
  toAccount: string | null;
}

/** The member accepts: roles swap and billing moves, all or nothing. */
export async function acceptOffer(
  input: { orgId: string; userId: string },
  clearOwnSettings: (client: pg.PoolClient, orgId: string, userId: string, opts: { keepVaultEdit?: boolean }) => Promise<void>,
  db: pg.Pool = defaultPool,
): Promise<AcceptResult> {
  return withAuditActor(
    input.userId,
    async (client) => {
      // One accept per vault at a time, and nothing else changes the members
      // underneath it.
      const org = await client.query(`SELECT id FROM organization WHERE id = $1 FOR UPDATE`, [input.orgId]);
      if (org.rows.length === 0) throw new TransferError(404, "vault_not_found", "This vault no longer exists.");
      const offer = await offerForVault(input.orgId, client);
      if (!offer || offer.toUserId !== input.userId) {
        throw new TransferError(404, "no_offer", "This vault isn't being offered to you any more.");
      }
      // Taken here, not at the end: ended or replaced at this moment, there is
      // nothing left to accept (a refusal below puts it back).
      const taken = await client.query(
        `DELETE FROM vault_transfers
          WHERE organization_id = $1 AND to_user_id = $2 AND from_user_id = $3 AND expires_at > now()`,
        [input.orgId, input.userId, offer.fromUserId],
      );
      if (taken.rowCount !== 1) throw new TransferError(404, "no_offer", "This vault isn't being offered to you any more.");
      if (await isAgent(input.userId)) throw new TransferError(409, "agent_cannot_own", "An agent account can't own a vault.");
      const fromAccount = planEnforced() && teamModel() ? await ensureAccountForOrg(client, input.orgId) : null;
      const toAccount = await checkReceiverPlan(client, input.orgId, input.userId);

      // Either person may have left or changed role since the offer was read
      // (removal and role changes don't take the org lock): require both rows,
      // or the vault could end up with no owner.
      const demoted = await client.query(
        `UPDATE member SET role = 'admin' WHERE "organizationId" = $1 AND "userId" = $2 AND role = 'owner'`,
        [input.orgId, offer.fromUserId],
      );
      const promoted = await client.query(
        `UPDATE member SET role = 'owner' WHERE "organizationId" = $1 AND "userId" = $2 AND role <> 'owner'`,
        [input.orgId, input.userId],
      );
      if (demoted.rowCount !== 1 || promoted.rowCount !== 1) {
        throw new TransferError(404, "no_offer", "This vault isn't being offered to you any more.");
      }
      // New owner: Can edit everything, replacing settings just for them (as a
      // promotion to admin does). Previous owner: keeps Can edit everything.
      await clearOwnSettings(client, input.orgId, input.userId, { keepVaultEdit: true });
      await ensureVaultEdit(client, input.orgId, input.userId, input.userId);
      await ensureVaultEdit(client, input.orgId, offer.fromUserId, input.userId);
      if (toAccount && toAccount !== fromAccount) await moveBilling(client, input.orgId, toAccount, input.userId);
      return { offer, fromAccount, toAccount };
    },
    db,
  );
}