import { randomUUID } from "node:crypto";
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { setAuditActor } from "../audit/access.js";
import { orgRole } from "../permissions/lookup.js";
import { applyBulkAccess, type AccessChangeDeps } from "../permissions/access-management.js";
import { addGroupMembers, validGroupIds } from "../groups/service.js";
import { accountIdForOrg } from "../billing/accounts.js";
import { agentRefusalBody, agentRefusalStatus, checkAgentSeat, resolveAccountPlan } from "../billing/plan.js";
import { vaultKeysEnabled } from "../crypto/config.js";
import { agentEmail } from "./address.js";
import { flushMcpTokenUsage } from "../mcp/tokens.js";

/**
 * Agent accounts (#435): create, list, rename, remove. Owners and admins only.
 *
 * An agent is an ordinary member (role `member`, one vault) whose user row has
 * no password and an undeliverable address. What it may read or change comes
 * from its own level, its groups and shares, exactly like a person; its MCP
 * keys follow that. Creation writes the agent row BEFORE the member row so the
 * auto-join groups trigger (migration 105) skips it: an agent starts with what
 * the person creating it picks and nothing else.
 */

type Db = pg.Pool;

export class AgentError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 402 | 403 | 404 | 409,
    readonly code: string,
    readonly body?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const AGENT_NAME_MAX = 60;
/** Most agents one vault may hold, whatever the plan (an abuse ceiling). */
export const MAX_AGENTS_PER_VAULT = 100;

export type AgentAccess = "none" | "view" | "edit";

export interface AgentRow {
  userId: string;
  name: string;
  createdAt: string;
  createdBy: { userId: string; name: string | null } | null;
  keys: number;
  lastUsedAt: string | null;
}

/** Owner or admin of the vault, else a 403 (404 when not a member at all). */
export async function requireAgentManager(orgId: string, actorId: string, db: Db = defaultPool): Promise<void> {
  const role = await orgRole(orgId, actorId, db);
  if (!role) throw new AgentError("Unknown vault", 404, "not_found");
  if (role !== "owner" && role !== "admin") {
    throw new AgentError("Only the vault owner or an admin can manage agents", 403, "agent_manager_required");
  }
}

/** A live agent of this vault (finished or still being set up), else 404. */
export async function requireAgent(orgId: string, agentId: string, db: Db = defaultPool): Promise<{ draft: boolean }> {
  const { rows } = await db.query<{ draft: boolean }>(
    `SELECT (a.draft_since IS NOT NULL) AS draft FROM agent_accounts a
       JOIN member m ON m."userId" = a.user_id AND m."organizationId" = a.organization_id
      WHERE a.user_id = $1 AND a.organization_id = $2 AND a.removed_at IS NULL`,
    [agentId, orgId],
  );
  if (rows.length === 0) throw new AgentError("That agent doesn't exist", 404, "agent_not_found");
  return { draft: !!rows[0]!.draft };
}

/** Unfinished agents (the Add agent window was left open or the app closed)
 *  older than this are deleted the next time an agent is added there. */
export const AGENT_DRAFT_TTL_MS = 60 * 60 * 1000;
/** Agents being set up at once in one vault (each holds no seat until finished). */
export const MAX_DRAFT_AGENTS_PER_VAULT = 10;

export function cleanAgentName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() : "";
  if (!name) throw new AgentError("Give the agent a name", 400, "invalid_name");
  if (name.length > AGENT_NAME_MAX) {
    throw new AgentError(`Agent names can be at most ${AGENT_NAME_MAX} characters`, 400, "invalid_name");
  }
  return name;
}

export async function listAgents(orgId: string, db: Db = defaultPool, opts: { drafts?: boolean } = {}): Promise<AgentRow[]> {
  await flushMcpTokenUsage(db);
  const { rows } = await db.query<{
    user_id: string;
    name: string;
    created_at: Date;
    created_by: string | null;
    created_by_name: string | null;
    keys: number;
    last_used_at: Date | null;
  }>(
    `SELECT a.user_id, u.name, a.created_at, a.created_by, cb.name AS created_by_name,
            (SELECT count(*)::int FROM mcp_tokens t WHERE t.user_id = a.user_id AND t.organization_id = $1) AS keys,
            (SELECT max(t.last_used_at) FROM mcp_tokens t WHERE t.user_id = a.user_id AND t.organization_id = $1) AS last_used_at
       FROM agent_accounts a
       JOIN "user" u ON u.id = a.user_id
       JOIN member m ON m."userId" = a.user_id AND m."organizationId" = a.organization_id
       LEFT JOIN "user" cb ON cb.id = a.created_by
      WHERE a.organization_id = $1 AND a.removed_at IS NULL AND ($2::boolean OR a.draft_since IS NULL)
      ORDER BY lower(u.name), a.user_id`,
    [orgId, !!opts.drafts],
  );
  return rows.map((r) => ({
    userId: r.user_id,
    name: r.name,
    createdAt: new Date(r.created_at).toISOString(),
    createdBy: r.created_by ? { userId: r.created_by, name: r.created_by_name } : null,
    keys: Number(r.keys ?? 0),
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
  }));
}

/**
 * Create an agent. `access`: its own whole-vault level (none = Only what's
 * shared); `groupIds`: groups it joins. One or the other, like an invite.
 * Agent gate (Free: one agent; Team: the hidden ceiling; never a seat) inside
 * the transaction, under an advisory lock on the account so two at once can't
 * both take the last place.
 */
export async function createAgent(
  input: { orgId: string; actorId: string; name: unknown; access?: unknown; groupIds?: unknown; draft?: boolean },
  deps: AccessChangeDeps = {},
  db: Db = defaultPool,
): Promise<AgentRow> {
  await requireAgentManager(input.orgId, input.actorId, db);
  const name = cleanAgentName(input.name);
  const access: AgentAccess =
    input.access === undefined || input.access === null || input.access === "none"
      ? "none"
      : input.access === "view" || input.access === "edit"
        ? input.access
        : (() => {
            throw new AgentError("access must be none, view or edit", 400, "invalid_access");
          })();
  const groupIds = input.groupIds === undefined ? [] : await validGroupIds(db, input.orgId, input.groupIds);
  if (access !== "none" && groupIds.length > 0) {
    throw new AgentError("Choose a level or groups, not both", 400, "access_or_groups");
  }

  // Unfinished agents left behind (a window closed with the app) go first, so
  // they never hold a seat for long.
  const stale = await db.query<{ user_id: string }>(
    `SELECT user_id FROM agent_accounts
      WHERE organization_id = $1 AND removed_at IS NULL AND draft_since < now() - ($2 || ' milliseconds')::interval`,
    [input.orgId, String(AGENT_DRAFT_TTL_MS)],
  );
  for (const r of stale.rows) await deleteAgentEntirely(input.orgId, r.user_id, db).catch(() => {});

  const accountId = await accountIdForOrg(db, input.orgId);
  const userId = randomUUID();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await setAuditActor(client, input.actorId);
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`agent-seat:${accountId ?? input.orgId}`]);
    const count = await client.query<{ n: number; drafts: number }>(
      `SELECT count(*) FILTER (WHERE draft_since IS NULL)::int AS n,
              count(*) FILTER (WHERE draft_since IS NOT NULL)::int AS drafts
         FROM agent_accounts WHERE organization_id = $1 AND removed_at IS NULL`,
      [input.orgId],
    );
    if ((count.rows[0]?.n ?? 0) >= MAX_AGENTS_PER_VAULT) {
      throw new AgentError(`A vault can have at most ${MAX_AGENTS_PER_VAULT} agents`, 409, "too_many_agents");
    }
    if (input.draft && (count.rows[0]?.drafts ?? 0) >= MAX_DRAFT_AGENTS_PER_VAULT) {
      throw new AgentError("Finish or close the other Add agent windows first", 409, "too_many_drafts");
    }
    const plan = await resolveAccountPlan(client, { orgId: input.orgId });
    const refused = await checkAgentSeat(client, input.orgId, plan);
    if (refused) {
      const body = agentRefusalBody(refused);
      throw new AgentError(String(body.message ?? body.error), agentRefusalStatus(refused), String(body.code ?? body.error), body);
    }
    await client.query(
      `INSERT INTO "user" (id, name, email, "emailVerified", image, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, false, NULL, now(), now())`,
      [userId, name, agentEmail(userId)],
    );
    await client.query(
      `INSERT INTO agent_accounts (user_id, organization_id, created_by, draft_since)
       VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN now() END)`,
      [userId, input.orgId, input.actorId, !!input.draft],
    );
    await client.query(
      `INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
       VALUES ($1, $2, $3, 'member', now())`,
      [randomUUID(), input.orgId, userId],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  // Its starting access, by the same writers a person's goes through. If that
  // fails the agent is taken back out: never an agent nobody chose access for.
  try {
    if (access !== "none") {
      await applyBulkAccess(
        {
          organizationId: input.orgId,
          actorUserId: input.actorId,
          resources: [{ resourceType: "vault", resourceId: input.orgId }],
          audience: { type: "users", userIds: [userId] },
          mode: access === "edit" ? "open" : "readonly",
        },
        deps,
        db,
      );
    }
    for (const groupId of groupIds) {
      await addGroupMembers(input.orgId, input.actorId, groupId, [userId], deps, db);
    }
  } catch (err) {
    await deleteAgentEntirely(input.orgId, userId, db).catch(() => {});
    throw err;
  }

  const [row] = (await listAgents(input.orgId, db, { drafts: true })).filter((a) => a.userId === userId);
  if (!row) throw new AgentError("That agent doesn't exist", 404, "agent_not_found");
  return row;
}

/**
 * Finish an agent made unfinished (`draft`): from now on teammates see it and it
 * can get keys. `groupIds`: the groups it joins now, chosen in the window.
 */
export async function finishAgent(
  input: { orgId: string; actorId: string; agentId: string },
  db: Db = defaultPool,
): Promise<AgentRow> {
  await requireAgentManager(input.orgId, input.actorId, db);
  const { draft } = await requireAgent(input.orgId, input.agentId, db);
  if (draft) {
    // An unfinished agent isn't counted, so the cap is checked again here,
    // under the same lock as creating one (two finishing at once can't both
    // take the last place).
    const accountId = await accountIdForOrg(db, input.orgId);
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`agent-seat:${accountId ?? input.orgId}`]);
      const plan = await resolveAccountPlan(client, { orgId: input.orgId });
      const refused = await checkAgentSeat(client, input.orgId, plan);
      if (refused) {
        const body = agentRefusalBody(refused);
        throw new AgentError(String(body.message ?? body.error), agentRefusalStatus(refused), String(body.code ?? body.error), body);
      }
      const done = await client.query(
        "UPDATE agent_accounts SET draft_since = NULL WHERE user_id = $1 AND organization_id = $2 AND removed_at IS NULL",
        [input.agentId, input.orgId],
      );
      if (done.rowCount === 0) throw new AgentError("That agent doesn't exist", 404, "agent_not_found");
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  const [row] = (await listAgents(input.orgId, db)).filter((a) => a.userId === input.agentId);
  if (!row) throw new AgentError("That agent doesn't exist", 404, "agent_not_found");
  return row;
}

/** Cancel an unfinished agent: nothing of it stays (no history to keep). */
export async function discardDraftAgent(orgId: string, agentId: string, db: Db = defaultPool): Promise<void> {
  await deleteAgentEntirely(orgId, agentId, db);
}

export async function renameAgent(
  input: { orgId: string; actorId: string; agentId: string; name: unknown },
  db: Db = defaultPool,
): Promise<{ name: string }> {
  await requireAgentManager(input.orgId, input.actorId, db);
  await requireAgent(input.orgId, input.agentId, db);
  const name = cleanAgentName(input.name);
  await db.query(`UPDATE "user" SET name = $2, "updatedAt" = now() WHERE id = $1`, [input.agentId, name]);
  return { name };
}

/**
 * After an agent's membership is gone (`revokeMembership`): its keys go and
 * the row is marked removed. The user row stays so history still names it.
 * Idempotent; also run when an older desktop removes the agent as a member.
 */
export async function retireAgent(orgId: string, agentId: string, db: Db = defaultPool): Promise<void> {
  const tokens = await db.query<{ id: string }>(
    "DELETE FROM mcp_tokens WHERE user_id = $1 AND organization_id = $2 RETURNING id",
    [agentId, orgId],
  );
  const ids = tokens.rows.map((r) => r.id);
  if (ids.length > 0 && vaultKeysEnabled()) {
    // Explicit cleanup: the key tables have no FK cascade (migration 075).
    await db.query("DELETE FROM mcp_token_keys WHERE token_id = ANY($1::text[])", [ids]);
    await db.query("DELETE FROM mcp_token_allow WHERE token_id = ANY($1::text[])", [ids]);
  }
  await db.query(
    "UPDATE agent_accounts SET removed_at = now() WHERE user_id = $1 AND organization_id = $2 AND removed_at IS NULL",
    [agentId, orgId],
  );
}

/** Undo a creation whose access step failed: nothing of it stays. */
async function deleteAgentEntirely(orgId: string, agentId: string, db: Db): Promise<void> {
  await db.query(`DELETE FROM shares WHERE org_id = $1 AND principal_type = 'user' AND principal_id = $2`, [orgId, agentId]);
  await db.query(`DELETE FROM access_group_members WHERE organization_id = $1 AND user_id = $2`, [orgId, agentId]);
  await db.query(`DELETE FROM access_group_raises WHERE organization_id = $1 AND user_id = $2`, [orgId, agentId]);
  await db.query(`DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [orgId, agentId]);
  await db.query(`DELETE FROM "user" WHERE id = $1`, [agentId]);
  // Never added for anyone, so its access history goes too (the deletes above
  // just wrote rows of their own): Activity never names an agent that wasn't.
  await db.query(
    `DELETE FROM access_audit WHERE organization_id = $1
        AND $2 IN (before_state->>'userId', after_state->>'userId', before_state->>'principalId', after_state->>'principalId')`,
    [orgId, agentId],
  );
}
