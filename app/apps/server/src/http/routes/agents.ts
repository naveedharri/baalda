import { Hono, type Context } from "hono";
import { noteTokenSeen } from "../../mcp/token-seen.js";
import { pool } from "../../db/pool.js";
import { getSession } from "../session.js";
import {
  AgentError,
  createAgent,
  listAgents,
  renameAgent,
  requireAgent,
  requireAgentManager,
  retireAgent,
  finishAgent,
  discardDraftAgent,
} from "../../agents/service.js";
import { GroupError } from "../../groups/service.js";
import { AccessManagementError } from "../../permissions/access-management.js";
import { createMcpToken, TooManyTokensError, listMcpTokens, readExpiryDays, revokeMcpToken } from "../../mcp/tokens.js";
import { closeUserConnections } from "./computers.js";
import { keysForMint } from "../../mcp/token-keys.js";
import { vaultKeysEnabled } from "../../crypto/config.js";
import { keyRequiredResponse, VK_HEADER } from "../../crypto/transport.js";
import { onMembershipTrimmed } from "../../billing/lapse.js";
import { announceMemberJoined } from "../../sync/member-events.js";
import { revokeMembership, type OrgDeps } from "./orgs.js";
import { readTokenSecret } from "../../mcp/token-secret.js";

/** Advertised in `GET /health` `features` once these routes ship. */
export const AGENT_ACCOUNTS_FEATURE = "agent-accounts";

const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const KEY_NAME_MAX = 80;

/**
 * Agent accounts (#435): owners and admins create a member that is not a
 * person, give it access like anyone, and make MCP keys for it. Every route is
 * session-only (an agent never has a session) and owner/admin only.
 */
export function createAgentRoutes(deps: OrgDeps): Hono {
  const app = new Hono();
  const accessDeps = { disconnectDoc: deps.disconnectDoc, onAclChanged: deps.onAclChanged };

  const fail = (c: Context, err: unknown) => {
    if (err instanceof AgentError) {
      return c.json(err.body ?? { error: err.code, code: err.code, message: err.message }, err.status);
    }
    if (err instanceof TooManyTokensError) return c.json({ error: err.code, code: err.code, message: err.message }, 409);
    if (err instanceof GroupError || err instanceof AccessManagementError) {
      return c.json({ error: err.code, code: err.code, message: err.message }, err.status);
    }
    throw err;
  };

  /** Session + well-formed ids + owner/admin (+ a live agent when named). */
  const guard = async (c: Context, opts: { agent?: boolean } = {}) => {
    const session = await getSession(c);
    if (!session) return { res: c.json({ error: "Authentication required" }, 401) } as const;
    const orgId = c.req.param("orgId") ?? "";
    const agentId = c.req.param("agentId") ?? "";
    if (!ID_RE.test(orgId) || (opts.agent && !ID_RE.test(agentId))) {
      return { res: c.json({ error: "Malformed id" }, 400) } as const;
    }
    await requireAgentManager(orgId, session.userId);
    if (opts.agent) await requireAgent(orgId, agentId);
    return { session, orgId, agentId } as const;
  };

  app.get("/orgs/:orgId/agents", async (c) => {
    try {
      const g = await guard(c);
      if ("res" in g) return g.res;
      return c.json({ agents: await listAgents(g.orgId) });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/orgs/:orgId/agents", async (c) => {
    try {
      const g = await guard(c);
      if ("res" in g) return g.res;
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const agent = await createAgent(
        { orgId: g.orgId, actorId: g.session.userId, name: body.name, access: body.access, groupIds: body.groupIds, draft: body.draft === true },
        accessDeps,
      );
      // Teammates' rosters refresh, as when someone joins (an unfinished one
      // stays out of sight until it is finished).
      if (body.draft !== true) void announceMemberJoined(g.orgId, agent.name);
      return c.json({ agent }, 201);
    } catch (e) {
      return fail(c, e);
    }
  });

  // The Add agent window's last step: the agent appears for everyone.
  app.post("/orgs/:orgId/agents/:agentId/finish", async (c) => {
    try {
      const g = await guard(c, { agent: true });
      if ("res" in g) return g.res;
      const agent = await finishAgent({ orgId: g.orgId, actorId: g.session.userId, agentId: g.agentId });
      void announceMemberJoined(g.orgId, agent.name);
      return c.json({ agent });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.patch("/orgs/:orgId/agents/:agentId", async (c) => {
    try {
      const g = await guard(c, { agent: true });
      if ("res" in g) return g.res;
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      return c.json(await renameAgent({ orgId: g.orgId, actorId: g.session.userId, agentId: g.agentId, name: body.name }));
    } catch (e) {
      return fail(c, e);
    }
  });

  app.delete("/orgs/:orgId/agents/:agentId", async (c) => {
    try {
      const g = await guard(c, { agent: true });
      if ("res" in g) return g.res;
      if ((await requireAgent(g.orgId, g.agentId)).draft) {
        // Never finished: no keys, nobody saw it. Gone without a trace.
        await discardDraftAgent(g.orgId, g.agentId);
        return c.json({ removed: true });
      }
      if (!(await revokeMembership(deps, g.orgId, g.agentId, "removed", g.session.userId))) {
        return c.json({ error: "role_changed", message: "Only the vault owner or an admin can remove an agent." }, 403);
      }
      await retireAgent(g.orgId, g.agentId);
      await onMembershipTrimmed(pool, g.orgId);
      return c.json({ removed: true });
    } catch (e) {
      return fail(c, e);
    }
  });

  // ── Its MCP keys. Plaintext is returned once, at creation. ───────────────
  app.get("/orgs/:orgId/agents/:agentId/keys", async (c) => {
    try {
      const g = await guard(c, { agent: true });
      if ("res" in g) return g.res;
      return c.json({ keys: await listMcpTokens({ userId: g.agentId, organizationId: g.orgId }) });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/orgs/:orgId/agents/:agentId/keys", async (c) => {
    let vaultKeys: Array<{ vaultId: string; key: Buffer; generation: number }> = [];
    try {
      const g = await guard(c, { agent: true });
      if ("res" in g) return g.res;
      if ((await requireAgent(g.orgId, g.agentId)).draft) {
        return c.json({ error: "agent_not_finished", code: "agent_not_finished", message: "Finish adding the agent first" }, 409);
      }
      const body = (await c.req.json().catch(() => ({}))) as { name?: unknown; expiresInDays?: unknown };
      const expiresInDays = readExpiryDays(body.expiresInDays);
      if (expiresInDays === undefined) return c.json({ error: "invalid_expiry", code: "invalid_expiry", message: "Choose an end date between 1 day and 10 years" }, 400);
      const raw = typeof body.name === "string" ? body.name.trim() : "";
      const name = (raw || "Agent key").slice(0, KEY_NAME_MAX);
      // A key the admin's app presents is wrapped under the new key's own
      // secret; without one the agent uses the server's copy of the vault key.
      if (vaultKeysEnabled()) {
        const mint = await keysForMint(g.orgId, c.req.header(VK_HEADER), pool);
        vaultKeys = mint.keys;
        if (mint.missing.length > 0) return keyRequiredResponse(c, mint.missing[0] ?? null);
      }
      const { token, row } = await createMcpToken(
        { userId: g.agentId, organizationId: g.orgId },
        name,
        pool,
        vaultKeys,
        expiresInDays,
      );
      await noteTokenSeen(row.id, g.session);
      return c.json({ token, ...row }, 201);
    } catch (e) {
      return fail(c, e);
    } finally {
      for (const k of vaultKeys) k.key.fill(0);
    }
  });

  // A key again, to copy (owners and admins, like making one).
  app.get("/orgs/:orgId/agents/:agentId/keys/:keyId/secret", async (c) => {
    try {
      const g = await guard(c, { agent: true });
      if ("res" in g) return g.res;
      const keyId = c.req.param("keyId");
      if (!ID_RE.test(keyId)) return c.json({ error: "Malformed id" }, 400);
      const found = await readTokenSecret(keyId, g.agentId, g.orgId);
      c.header("Cache-Control", "no-store");
      if ("token" in found) {
        await noteTokenSeen(keyId, g.session);
        return c.json({ token: found.token });
      }
      if (found.missing === "token") return c.json({ error: "Key not found" }, 404);
      return c.json({ error: "not_kept", code: "not_kept", message: "This token can't be shown again" }, 409);
    } catch (e) {
      return fail(c, e);
    }
  });

  app.delete("/orgs/:orgId/agents/:agentId/keys/:keyId", async (c) => {
    try {
      const g = await guard(c, { agent: true });
      if ("res" in g) return g.res;
      const keyId = c.req.param("keyId");
      if (!ID_RE.test(keyId)) return c.json({ error: "Malformed id" }, 400);
      const revoked = await revokeMcpToken(g.agentId, keyId);
      if (!revoked) return c.json({ error: "Key not found" }, 404);
      // A command line syncing with it (#435) stops now, not when its socket
      // tokens run out: their live sockets close, and only it fails to
      // reconnect (the person's apps reconnect at once, as after "Sign it out").
      closeUserConnections(g.agentId);
      return c.json({ revoked: keyId });
    } catch (e) {
      return fail(c, e);
    }
  });

  return app;
}
