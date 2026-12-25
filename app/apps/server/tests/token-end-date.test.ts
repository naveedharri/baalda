// SPDX-License-Identifier: Apache-2.0
//
// An AI token can be made with an end date: from then on it opens nothing, and
// a sync connection it holds open is closed. Without one it has no end.
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { closeEndedTokens } from "../src/mcp/token-expiry.js";
import { verifyMcpToken, verifyTokenForSync } from "../src/mcp/tokens.js";
import { mintedByLiveCredential } from "../src/tokens/credential-live.js";
import { setSignedOutPublisher } from "../src/http/routes/computers.js";
import { resetMcpBadTokens } from "../src/http/routes/mcp.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedVault } from "./helpers/seed.js";

const app = createApp(testAppDeps());
let owner: TestUser;
let orgId: string;

async function api(method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { ...authHeaders(owner), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}
const end = (id: string, when: string) => pool.query(`UPDATE mcp_tokens SET expires_at = now() + $2::interval WHERE id = $1`, [id, when]);

describe("an AI token's end date", () => {
  beforeEach(async () => {
    await resetDb();
    resetMcpBadTokens();
    owner = await signUp(`owner-${randomBytes(3).toString("hex")}@end.test`);
    orgId = (await createOrg(owner, "End", `end-${randomBytes(4).toString("hex")}`)).id;
    await seedVault(orgId);
  });
  afterEach(() => setSignedOutPublisher(null));
  afterAll(() => pool.end());

  it("has none unless one is asked for", async () => {
    const plain = await api("POST", "/mcp/tokens", { name: "a" });
    expect(plain.status).toBe(201);
    expect(plain.body.expiresAt).toBeNull();
    const dated = await api("POST", "/mcp/tokens", { name: "b", expiresInDays: 30 });
    const days = (new Date(dated.body.expiresAt).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
    const listed = (await api("GET", "/mcp/tokens")).body.tokens;
    expect(listed.find((t: any) => t.id === dated.body.id).expiresAt).toBe(dated.body.expiresAt);
    expect(listed.find((t: any) => t.id === plain.body.id).expiresAt).toBeNull();
    expect(((await (await app.request("/health")).json()) as any).features).toContain("token-end-date");
  });

  it("refuses an end date that makes no sense, and makes nothing", async () => {
    for (const expiresInDays of [0, -1, 1.5, "30", 1e9, {}, true]) {
      const r = await api("POST", "/mcp/tokens", { name: "x", expiresInDays });
      expect(r.status, String(expiresInDays)).toBe(400);
      expect(r.body.code).toBe("invalid_expiry");
    }
    expect((await api("GET", "/mcp/tokens")).body.tokens).toHaveLength(0);
  });

  it("opens nothing once it ended: AI calls, sync, and a socket token it got before", async () => {
    const { body } = await api("POST", "/mcp/tokens", { name: "c", expiresInDays: 1 });
    expect(await verifyMcpToken(body.token)).not.toBeNull();
    expect(await verifyTokenForSync(body.token, null)).not.toBeNull();
    expect(await mintedByLiveCredential({ tid: body.id })).toBe(true);
    await end(body.id, "-1 second");
    expect(await verifyMcpToken(body.token)).toBeNull();
    expect(await verifyTokenForSync(body.token, null)).toBeNull();
    expect(await mintedByLiveCredential({ tid: body.id })).toBe(false);
    const res = await app.request("/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${body.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    // It stays in the list, so the person sees why their AI stopped.
    expect((await api("GET", "/mcp/tokens")).body.tokens).toHaveLength(1);
  });

  it("closes the person's open connections when it ends, once", async () => {
    const closed: string[] = [];
    setSignedOutPublisher((id) => void closed.push(id));
    const { body } = await api("POST", "/mcp/tokens", { name: "d", expiresInDays: 1 });
    const first = await closeEndedTokens(null);
    expect(closed).toEqual([]);
    expect(first.nextInMs).toBeGreaterThan(86_000_000);
    await end(body.id, "20 milliseconds");
    await new Promise((r) => setTimeout(r, 60));
    const second = await closeEndedTokens(first.at);
    expect(closed).toEqual([owner.userId]);
    expect(second.nextInMs).toBeNull();
    await closeEndedTokens(second.at);
    expect(closed).toHaveLength(1);
  });

  it("an agent's token takes one too", async () => {
    const agent = (await api("POST", `/orgs/${orgId}/agents`, { name: "Robot", access: "view" })).body.agent;
    const key = await api("POST", `/orgs/${orgId}/agents/${agent.userId}/keys`, { name: "k", expiresInDays: 90 });
    expect(key.status).toBe(201);
    expect(key.body.expiresAt).toBeTruthy();
    const bad = await api("POST", `/orgs/${orgId}/agents/${agent.userId}/keys`, { name: "k", expiresInDays: 0 });
    expect(bad.status).toBe(400);
  });
});
