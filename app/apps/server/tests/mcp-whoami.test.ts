// MCP whoami (#423): who a connection acts for, and the rules applied to it.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { seedMember, seedOrg, seedUser, seedVault } from "./helpers/seed.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { resetMcpBadTokens } from "../src/http/routes/mcp.js";

const app = createApp(recordingAppDeps().deps);
let rpcId = 0;
async function call(token: string, name: string) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: {} } }),
    }),
  );
  const body = (await res.json()) as { result?: { structuredContent?: any; isError?: boolean }; error?: unknown };
  return { status: res.status, isError: body.result?.isError ?? false, data: body.result?.structuredContent, error: body.error };
}

let org: string;
let owner: string;
let member: string;
beforeEach(async () => {
  await resetDb();
  resetMcpBadTokens();
  owner = await seedUser("owner@whoami.test");
  member = await seedUser("member@whoami.test");
  await pool.query(`UPDATE "user" SET name = 'Mia' WHERE id = $1`, [member]);
  org = await seedOrg("Team", `team-${Date.now()}`);
  await seedMember(org, owner, "owner");
  await seedMember(org, member, "member");
  await seedVault(org);
});
afterAll(async () => {
  await pool.end();
});

describe("whoami", () => {
  it("names the member, the vault, the role, and the creator rule", async () => {
    const { token } = await createMcpToken({ userId: member, organizationId: org }, "test");
    const r = await call(token, "whoami");
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      userId: member,
      name: "Mia",
      email: "member@whoami.test",
      agent: false,
      vault: { orgId: org, name: "Team" },
      role: "member",
    });
    expect(r.data.rules.join(" ")).toMatch(/only what it created/);
    expect(r.data.rules.join(" ")).toMatch(/%%Name: text%%/);
  });

  it("an owner may change anything it can edit", async () => {
    const { token } = await createMcpToken({ userId: owner, organizationId: org }, "test");
    const r = await call(token, "whoami");
    expect(r.data.role).toBe("owner");
    expect(r.data.rules.join(" ")).toMatch(/anything it can edit/);
  });

  it("a token whose person left the vault answers nothing about it", async () => {
    const { token } = await createMcpToken({ userId: member, organizationId: org }, "test");
    await pool.query(`DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [org, member]);
    const r = await call(token, "whoami");
    // The token stops working with the membership: refused before any tool runs.
    expect(r.status).toBe(401);
    expect(r.data).toBeUndefined();
  });
});
