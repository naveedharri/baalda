import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pool } from "../src/db/pool.js";
import { createMcpToken, revokeMcpToken, verifyMcpToken } from "../src/mcp/tokens.js";
import { orgRole } from "../src/permissions/lookup.js";
import { resetDb } from "./helpers/db.js";
import { seedMember, seedOrg, seedUser } from "./helpers/seed.js";

/**
 * MCP token sign-in reads the token and the caller's membership in ONE
 * statement (2026-12 efficiency pass). Every outcome must match the plain
 * definition: a token row whose user is still a member of its vault, else null.
 */

/** Statements that answer "which token, and is its user still a member". */
function signInQueries(spy: ReturnType<typeof vi.spyOn>): number {
  return spy.mock.calls.filter(([sql]) => {
    const text = typeof sql === "string" ? sql : (sql as { text?: string })?.text ?? "";
    return /FROM\s+mcp_tokens\b/i.test(text) || /FROM\s+member\b/i.test(text);
  }).length;
}

async function expected(token: string): Promise<{ userId: string; organizationId: string; tokenId: string } | null> {
  if (!token.startsWith("mcp_")) return null;
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256").update(token).digest("hex");
  const { rows } = await pool.query("SELECT id, user_id, organization_id FROM mcp_tokens WHERE token_hash = $1", [hash]);
  if (!rows[0]) return null;
  if (!(await orgRole(rows[0].organization_id, rows[0].user_id))) return null;
  return { userId: rows[0].user_id, organizationId: rows[0].organization_id, tokenId: rows[0].id };
}

describe("verifyMcpToken: one sign-in statement, same outcomes", () => {
  let org: string;
  let org2: string;
  beforeEach(async () => {
    await resetDb();
    org = await seedOrg("Vault", `v-${randomUUID()}`);
    org2 = await seedOrg("Other", `o-${randomUUID()}`);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
  });

  async function check(token: string, want: "ok" | "null"): Promise<void> {
    const plain = await expected(token);
    const spy = vi.spyOn(pool, "query");
    const got = await verifyMcpToken(token, pool);
    const n = signInQueries(spy);
    spy.mockRestore();
    if (want === "null") {
      expect(got).toBeNull();
      expect(plain).toBeNull();
    } else {
      expect(got).not.toBeNull();
      expect({ userId: got!.userId, organizationId: got!.organizationId, tokenId: got!.tokenId }).toEqual(plain);
    }
    // Never more than one round trip for the token + membership question.
    expect(n).toBeLessThanOrEqual(1);
  }

  it("each role signs in, with one statement", async () => {
    for (const role of ["owner", "admin", "member"] as const) {
      const u = await seedUser(`${role}-${randomUUID()}@x.test`);
      await seedMember(org, u, role);
      const { token } = await createMcpToken({ userId: u, organizationId: org }, role);
      await check(token, "ok");
    }
  });

  it("an agent account signs in like any member", async () => {
    const u = await seedUser(`agent-${randomUUID()}@agents.baalda.invalid`);
    await seedMember(org, u, "member");
    await pool.query("INSERT INTO agent_accounts (user_id, organization_id) VALUES ($1, $2)", [u, org]);
    const { token } = await createMcpToken({ userId: u, organizationId: org }, "agent");
    await check(token, "ok");
  });

  it("unknown, malformed and revoked tokens are refused", async () => {
    await check("mcp_" + "0".repeat(40), "null");
    await check("not-a-token", "null");
    await check("", "null");
    const u = await seedUser(`r-${randomUUID()}@x.test`);
    await seedMember(org, u, "member");
    const { token, row } = await createMcpToken({ userId: u, organizationId: org }, "gone");
    await check(token, "ok");
    expect(await revokeMcpToken(u, row.id)).toBe(true);
    await check(token, "null");
  });

  it("a member removed after minting is refused; membership elsewhere does not count", async () => {
    const u = await seedUser(`m-${randomUUID()}@x.test`);
    await seedMember(org, u, "member");
    await seedMember(org2, u, "owner");
    const { token } = await createMcpToken({ userId: u, organizationId: org }, "left");
    await check(token, "ok");
    await pool.query(`DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [org, u]);
    await check(token, "null");
    // A token for a vault they were never in.
    const stranger = await seedUser(`s-${randomUUID()}@x.test`);
    const { token: t2 } = await createMcpToken({ userId: stranger, organizationId: org }, "never");
    await check(t2, "null");
  });

  it("another user's membership of the same vault does not let a token in", async () => {
    const a = await seedUser(`a-${randomUUID()}@x.test`);
    const b = await seedUser(`b-${randomUUID()}@x.test`);
    await seedMember(org, b, "owner");
    const { token } = await createMcpToken({ userId: a, organizationId: org }, "a");
    await check(token, "null");
  });
});
