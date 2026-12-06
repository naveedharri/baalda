import { createHash, randomBytes } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";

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
