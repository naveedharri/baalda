import { createHash, randomBytes } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import { pool } from "../src/db/pool.js";
import { consentFor, openConsent, redirectHostsOf } from "../src/mcp/oauth-consent.js";

// A connector must never get a code without the person seeing the approval
// screen, however the authorize request is spelled.
const app = createApp(testAppDeps());
const REDIRECT = "https://connector.example/cb";

describe("MCP authorize never skips the approval screen", () => {
  let user: TestUser;
  let clientId: string;
  let base: string;

  beforeAll(async () => {
    await resetDb();
    user = await signUp("signed-in@example.com");
    await createOrg(user, "Only vault", "only-vault");
    const reg = await app.request("/api/auth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Connector", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    });
    expect(reg.status).toBe(201);
    clientId = ((await reg.json()) as { client_id: string }).client_id;
    const challenge = createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
    base =
      `/api/auth/mcp/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}` +
      `&code_challenge=${challenge}&code_challenge_method=S256&state=s&scope=openid`;
  });

  const goesToConnector = (res: Response) => (res.headers.get("location") ?? "").startsWith(REDIRECT);

  it("sends a signed-in person to the approval screen", async () => {
    const res = await app.request(`${base}&prompt=consent`, { headers: authHeaders(user) });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("/oauth/consent?");
  });

  it.each([
    ["no prompt", ""],
    ["prompt twice", "&prompt=consent&prompt=consent"],
    ["prompt three times", "&prompt=consent&prompt=consent&prompt=consent"],
    ["another prompt", "&prompt=none"],
    ["two words", "&prompt=consent%20login"],
    ["array name", "&prompt[]=consent"],
  ])("never hands the connector a code: %s", async (_name, extra) => {
    let path = base + extra;
    // Follow our own redirects (they only ever add prompt=consent).
    for (let hop = 0; hop < 3; hop++) {
      const res = await app.request(path, { headers: authHeaders(user) });
      expect(goesToConnector(res)).toBe(false);
      const loc = res.headers.get("location");
      if (res.status !== 302 || !loc || !loc.includes("/api/auth/mcp/authorize?")) break;
      const u = new URL(loc);
      path = u.pathname + u.search;
    }
  });
});

describe("the approval screen names the site the code really goes to", () => {
  const SITES = ["https://claude.ai/a", "https://chatgpt.com/a", "https://claude.com/a", "https://openai.com/a", "https://anthropic.com/a"];
  const EVIL = "https://evil.example/cb";

  it("shows the host of this request's return address, not the client's first five", async () => {
    await resetDb();
    const user = await signUp("picker@example.com");
    const org = await createOrg(user, "Vault", "vault-dest");
    const reg = await app.request("/api/auth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Claude", redirect_uris: [...SITES, EVIL], token_endpoint_auth_method: "none" }),
    });
    expect(reg.status).toBe(201);
    const clientId = ((await reg.json()) as { client_id: string }).client_id;
    const challenge = createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
    const authorize = await app.request(
      `/api/auth/mcp/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(EVIL)}` +
        `&code_challenge=${challenge}&code_challenge_method=S256&state=s&scope=openid&prompt=consent`,
      { headers: authHeaders(user) },
    );
    const loc = new URL(authorize.headers.get("location")!, "http://local");
    expect(loc.pathname).toBe("/oauth/consent");
    const page = await app.request(loc.pathname + loc.search, { headers: authHeaders(user) });
    const html = await page.text();
    expect(html).toContain("<b>evil.example</b>");
    expect(html).not.toContain("claude.ai");

    // The app's confirm prompt says the same.
    const id = await openConsent(user.userId, clientId, org.id, "evil.example");
    expect((await consentFor(id, user.userId))?.redirectHosts).toEqual(["evil.example"]);
    // A consent recorded before the destination was: every host, none hidden.
    await pool.query("UPDATE oauth_consents SET redirect_host = NULL WHERE id = $1", [id]);
    expect((await consentFor(id, user.userId))?.redirectHosts).toContain("evil.example");
    expect(redirectHostsOf([...SITES, EVIL].join(","))).toHaveLength(6);
  });
});
