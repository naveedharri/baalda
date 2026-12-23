// Deleting your own account (#453). Route: http/routes/account-delete.ts.
//
// What goes, in this order (the route runs it):
//   1. Refused while the person owns a vault other people use: they give it
//      away (vault-transfer.ts) or delete it first. Nobody else's vault is ever
//      deleted or left without an owner by this.
//   2. Money first: an account plan (Team) is cancelled at the end of its
//      period; a provider that won't cancel stops everything (502), before
//      anything is destroyed. A legacy per-vault plan is cancelled by the
//      vault's own teardown in step 3, the same way.
//   3. Every vault they own and use alone is deleted with the one vault
//      teardown (orgs.ts deleteVaultEverywhere), like Delete vault.
//   4. In one transaction: still owning any vault refuses (an offer accepted
//      on another computer since the preview); invitations to their address
//      in the vaults they leave are withdrawn (as Leave does); rows that name
//      the person without a foreign key go (keys, their own access settings,
//      sign-in counters); then the "user" row, which takes sessions,
//      memberships, tokens and the rest with it. Authorship columns become
//      empty (ON DELETE SET NULL); the billing account stays as a record with
//      no owner (122).
//   5. After the commit, every live connection of theirs is closed. Their apps
//      reconnect, find no session and sign out like any ended session: files
//      stay on every computer. They are NOT told "you left" (member-removed):
//      that frame makes an app delete the vault's folder, and it would reach
//      only the apps that happen to be open.
import { clearAccountThrottles } from "../auth/signin-throttle.js";
import { pool } from "../db/pool.js";
import { isActiveStatus } from "../billing/store.js";

export interface OwnedVault {
  orgId: string;
  name: string;
  /** Other people in it (agents not counted). */
  people: number;
}

export interface DeletionPreview {
  email: string;
  hasPassword: boolean;
  /** Vaults they own that other people use: these block the delete. */
  ownedShared: OwnedVault[];
  /** Vaults they own and use alone: deleted with the account. */
  ownedAlone: OwnedVault[];
  /** Vaults they are a member of: they leave them. */
  memberOf: Array<{ orgId: string; name: string }>;
  /** Their account's paid plan, if one is running. */
  plan: { periodEnd: string | null } | null;
}

export async function deletionPreview(userId: string): Promise<DeletionPreview | null> {
  const { rows: me } = await pool.query<{ email: string; has_password: boolean }>(
    `SELECT u.email,
            EXISTS (SELECT 1 FROM account a
                     WHERE a."userId" = u.id AND a."providerId" = 'credential' AND a.password IS NOT NULL) AS has_password
       FROM "user" u WHERE u.id = $1`,
    [userId],
  );
  if (!me[0]) return null;
  const { rows: vaults } = await pool.query<{ org_id: string; name: string; role: string; people: string }>(
    `SELECT o.id AS org_id, o.name, m.role,
            (SELECT count(*) FROM member x
              WHERE x."organizationId" = o.id AND x."userId" <> $1
                AND NOT EXISTS (SELECT 1 FROM agent_accounts a WHERE a.user_id = x."userId"))::text AS people
       FROM member m JOIN organization o ON o.id = m."organizationId"
      WHERE m."userId" = $1
      ORDER BY lower(o.name), o.id`,
    [userId],
  );
  const owned = vaults.filter((v) => v.role === "owner").map((v) => ({ orgId: v.org_id, name: v.name, people: Number(v.people) }));
  const { rows: subs } = await pool.query<{ status: string; current_period_end: Date | null }>(
    `SELECT s.status, s.current_period_end FROM subscriptions s
       JOIN billing_accounts b ON b.id = s.billing_account_id
      WHERE b.owner_user_id = $1 AND s.deleted_at IS NULL
      ORDER BY s.current_period_end DESC NULLS LAST`,
    [userId],
  );
  const live = subs.find((s) => isActiveStatus(s.status));
  return {
    email: me[0].email,
    hasPassword: me[0].has_password,
    ownedShared: owned.filter((v) => v.people > 0),
    ownedAlone: owned.filter((v) => v.people === 0),
    memberOf: vaults.filter((v) => v.role !== "owner").map((v) => ({ orgId: v.org_id, name: v.name })),
    plan: live ? { periodEnd: live.current_period_end ? live.current_period_end.toISOString() : null } : null,
  };
}

/** They own a vault again (an offer was accepted since the preview). */
export class StillOwnerError extends Error {}

/**
 * Step 4: the rows that name this person without a foreign key, then the
 * person. One transaction; the caller has done steps 1–3.
 */
export async function removeUserRows(userId: string, email: string, leftOrgIds: readonly string[]): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Lock EVERY membership row, then look at the roles: a row an accept is
    // promoting right now isn't 'owner' yet in this snapshot, so a WHERE on the
    // role skipped it; FOR UPDATE waits for that commit and reads the new role.
    const mine = await client.query<{ role: string }>(`SELECT role FROM member WHERE "userId" = $1 FOR UPDATE`, [userId]);
    if (mine.rows.some((r) => r.role === "owner")) throw new StillOwnerError("still owns a vault");
    if (leftOrgIds.length) {
      await client.query(
        `UPDATE invitation SET status = 'canceled'
          WHERE "organizationId" = ANY($1::text[]) AND status = 'pending' AND lower(email) = lower($2)`,
        [leftOrgIds, email],
      );
    }
    // Their own access settings in vaults they left are rows about nobody now.
    await client.query(`DELETE FROM shares WHERE principal_type = 'user' AND principal_id = $1`, [userId]);
    for (const sql of [
      "DELETE FROM vault_key_wraps WHERE user_id = $1",
      "DELETE FROM vault_key_wrap_history WHERE user_id = $1",
      "DELETE FROM vault_key_requests WHERE user_id = $1",
      "DELETE FROM vault_pending_key_shares WHERE user_id = $1",
      "DELETE FROM user_device_keys WHERE user_id = $1",
      "DELETE FROM user_device_registrations WHERE user_id = $1",
      "DELETE FROM user_key_history WHERE user_id = $1",
      "DELETE FROM user_keys WHERE user_id = $1",
      "DELETE FROM oauth_consents WHERE user_id = $1",
      "DELETE FROM bootstrap_sessions WHERE user_id = $1",
      "DELETE FROM shrink_brake_events WHERE user_id = $1",
    ]) {
      await client.query(sql, [userId]);
    }
    await clearAccountThrottles(email, userId, client);
    await client.query(`DELETE FROM "user" WHERE id = $1`, [userId]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
