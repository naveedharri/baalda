// SPDX-License-Identifier: Apache-2.0
//
// The token list the desktop reads also names the AI apps that signed in to
// this vault themselves (a connector, OAuth), so Getting started can see that
// an AI is connected without a token copied from Baalda.
import { randomBytes } from "node:crypto";
import type { Server } from "@hocuspocus/server";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";

const server = { hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>;
const app = createApp(testAppDeps({ docWriter: createDocWriter(server) }));
const hex = () => randomBytes(4).toString("hex");

async function connections(user: TestUser) {
  const res = await app.request("/api/mcp/tokens", { headers: authHeaders(user) });
  expect(res.status).toBe(200);
  return (await res.json()) as { tokens: unknown[]; connectors: Array<{ name: string; connectedAt: string }> };
}
async function setActive(user: TestUser, organizationId: string) {
  const res = await app.request("/api/auth/organization/set-active", {
    method: "POST",
    headers: authHeaders(user),
    body: JSON.stringify({ organizationId }),
  });
  expect(res.status).toBe(200);
}
async function connector(user: TestUser, name: string, boundTo?: string) {
  const clientId = "client-" + hex();
  await pool.query(
    `INSERT INTO "oauthApplication" (id, name, "clientId", "redirectUrls", type) VALUES ($1, $2, $1, 'https://x', 'public')`,
    [clientId, name],
  );
  await pool.query(
    `INSERT INTO "oauthAccessToken" (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "clientId", "userId", scopes)
     VALUES ($1, $2, $3, now() + interval '1 hour', now() + interval '7 days', $4, $5, 'openid')`,
    ["g-" + hex(), "a-" + hex(), "r-" + hex(), clientId, user.userId],
  );
  if (boundTo) {
    await pool.query("INSERT INTO mcp_oauth_vault (client_id, user_id, organization_id) VALUES ($1, $2, $3)", [clientId, user.userId, boundTo]);
  }
  return clientId;
}
async function signedUpClientOnly(user: TestUser) {
  // Registered, but never issued a token: no connection.
  const clientId = "client-" + hex();
  await pool.query(
    `INSERT INTO "oauthApplication" (id, name, "clientId", "redirectUrls", type, "userId") VALUES ($1, 'Half', $1, 'https://x', 'public', $2)`,
    [clientId, user.userId],
  );
}

describe("connectors in the token list", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("names a connector that signed in to this vault, and no token is needed for that", async () => {
    const me = await signUp(`me-${hex()}@ok.test`);
    const org = await createOrg(me, "Mine", `mine-${hex()}`);
    expect((await connections(me)).connectors).toEqual([]);
    await connector(me, "Claude", org.id);
    await signedUpClientOnly(me);
    const out = await connections(me);
    expect(out.tokens).toEqual([]);
    expect(out.connectors.map((c) => c.name)).toEqual(["Claude"]);
    expect(Number.isNaN(Date.parse(out.connectors[0].connectedAt))).toBe(false);
    // No secret of any kind in what comes back.
    expect(JSON.stringify(out)).not.toMatch(/"a-|"r-|accessToken|refreshToken/);
  });

  it("with no vault chosen, counts for the person's only vault, and for none when they have two", async () => {
    const me = await signUp(`me-${hex()}@ok.test`);
    const first = await createOrg(me, "One", `one-${hex()}`);
    await setActive(me, first.id);
    await connector(me, "ChatGPT");
    expect((await connections(me)).connectors.map((c) => c.name)).toEqual(["ChatGPT"]);
    const second = await createOrg(me, "Two", `two-${hex()}`);
    await setActive(me, second.id);
    expect((await connections(me)).connectors).toEqual([]);
    await setActive(me, first.id);
    expect((await connections(me)).connectors).toEqual([]);
  });

  it("a connector bound to another vault, or another person's, is not this vault's", async () => {
    const me = await signUp(`me-${hex()}@ok.test`);
    const a = await createOrg(me, "A", `a-${hex()}`);
    const b = await createOrg(me, "B", `b-${hex()}`);
    await connector(me, "Claude", b.id);
    const other = await signUp(`other-${hex()}@ok.test`);
    const theirs = await createOrg(other, "Theirs", `t-${hex()}`);
    await connector(other, "Cursor", theirs.id);
    await setActive(me, a.id);
    expect((await connections(me)).connectors).toEqual([]);
    await setActive(me, b.id);
    expect((await connections(me)).connectors.map((c) => c.name)).toEqual(["Claude"]);
    // Two sign-ins by the same connector are one connection.
    await pool.query(
      `INSERT INTO "oauthAccessToken" (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "clientId", "userId", scopes)
       SELECT 'g2-' || id, 'a2-' || id, 'r2-' || id, now() + interval '1 hour', now() + interval '7 days', "clientId", "userId", scopes
         FROM "oauthAccessToken" WHERE "userId" = $1`,
      [me.userId],
    );
    expect((await connections(me)).connectors.map((c) => c.name)).toEqual(["Claude"]);
  });
});
