import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { emailDomainAllowed, parseSignupDomains } from "../src/auth/signup-domains.js";

// SIGNUP_EMAIL_DOMAINS (#447): only addresses at the listed domains may create
// an account, by password or by Google/Microsoft. Fresh module graphs so config
// reads each block's environment.

type AuthModule = typeof import("../src/auth/auth.js");
type RoutesModule = typeof import("../src/http/routes/desktop-oauth.js");
const base = process.env.BETTER_AUTH_URL ?? "http://localhost:3010";
const run = `${Date.now()}`;

function post(auth: AuthModule, path: string, body: unknown): Promise<Response> {
  return auth.auth.handler(
    new Request(`${base}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify(body),
    }),
  );
}

describe("parseSignupDomains / emailDomainAllowed", () => {
  it("reads a list in any reasonable shape", () => {
    expect(parseSignupDomains(undefined)).toBeNull();
    expect(parseSignupDomains("  ")).toBeNull();
    expect(parseSignupDomains("Example.com, @example.ORG;sub.example.net example.com")).toEqual([
      "example.com",
      "example.org",
      "sub.example.net",
    ]);
  });

  it("stops the server on a value that is not a domain list", () => {
    for (const bad of ["example", "*.example.com", "exa mple.com,", "user@example.com", ",,", "http://example.com"]) {
      expect(() => parseSignupDomains(bad), bad).toThrow(/SIGNUP_EMAIL_DOMAINS/);
    }
  });

  it("matches the address's own domain exactly, in any letter case", () => {
    const d = ["example.com"];
    expect(emailDomainAllowed("a@example.com", d)).toBe(true);
    expect(emailDomainAllowed(" A@EXAMPLE.COM ", d)).toBe(true);
    expect(emailDomainAllowed("a@sub.example.com", d)).toBe(false);
    expect(emailDomainAllowed("a@example.com.evil.test", d)).toBe(false);
    expect(emailDomainAllowed("a@notexample.com", d)).toBe(false);
    expect(emailDomainAllowed('"x@example.com"@evil.test', d)).toBe(false);
    expect(emailDomainAllowed("example.com", d)).toBe(false);
    expect(emailDomainAllowed("", d)).toBe(false);
    expect(emailDomainAllowed(null, d)).toBe(false);
    expect(emailDomainAllowed("anyone@anywhere.test", null)).toBe(true);
  });

  it("agrees with the plain rule on generated addresses", () => {
    let seed = 11;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const pieces = ["a", "@", ".", "example", "com", "EXAMPLE", "org", "sub", "-", "evil", "test", " "];
    const domains = ["example.com", "example.org"];
    for (let i = 0; i < 5000; i++) {
      let s = "";
      for (let j = 0, n = 1 + Math.floor(rand() * 8); j < n; j++) s += pieces[Math.floor(rand() * pieces.length)];
      const t = s.trim().toLowerCase();
      const at = t.lastIndexOf("@");
      const plain = at >= 1 && domains.includes(t.slice(at + 1).replace(/\.$/, ""));
      expect(emailDomainAllowed(s, domains), s).toBe(plain);
    }
  });
});

describe("with SIGNUP_EMAIL_DOMAINS set", () => {
  let outsider: string;
  let authMod: AuthModule;
  let routes: RoutesModule;

  beforeAll(async () => {
    // An account made before the setting existed.
    vi.stubEnv("SIGNUP_EMAIL_DOMAINS", "");
    vi.stubEnv("DISABLE_PASSWORD_SIGNUP", "");
    vi.resetModules();
    const before = (await import("../src/auth/auth.js")) as AuthModule;
    outsider = `old-${run}@elsewhere.test`;
    const made = await post(before, "/sign-up/email", { email: outsider, password: "longenough123", name: "Old" });
    expect(made.status).toBe(200);

    vi.stubEnv("SIGNUP_EMAIL_DOMAINS", "Example.com, @example.org");
    vi.stubEnv("MICROSOFT_CLIENT_ID", "test-ms-client");
    vi.stubEnv("MICROSOFT_CLIENT_SECRET", "test-ms-secret");
    vi.stubEnv("MICROSOFT_TENANT_ID", "common");
    vi.resetModules();
    authMod = await import("../src/auth/auth.js");
    routes = await import("../src/http/routes/desktop-oauth.js");
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("refuses a password account outside the domains, with a code the app knows", async () => {
    const res = await post(authMod, "/sign-up/email", { email: `x-${run}@elsewhere.test`, password: "longenough123", name: "X" });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { message?: string };
    expect(body.message).toBe("email_domain_not_allowed");
    const { pool } = await import("../src/db/pool.js");
    const { rowCount } = await pool.query(`SELECT 1 FROM "user" WHERE email = $1`, [`x-${run}@elsewhere.test`]);
    expect(rowCount).toBe(0);
  });

  it("makes a password account at an allowed domain, any letter case", async () => {
    for (const email of [`in-${run}@example.com`, `In2-${run}@EXAMPLE.ORG`]) {
      const res = await post(authMod, "/sign-up/email", { email, password: "longenough123", name: "In" });
      expect(res.status, email).toBe(200);
    }
  });

  /** One Microsoft sign-in for `email` (vouched for); the callback's redirect. */
  async function microsoftSignIn(email: string): Promise<URL> {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const consumer = "9188040d-6c67-4c5b-b112-36a304b66dad";
    const token = `${b64({ alg: "RS256", kid: "k" })}.${b64({ iss: `https://login.microsoftonline.com/${consumer}/v2.0`, tid: consumer, sub: `s-${email}`, email, name: "N", xms_edov: "1" })}.sig`;
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (u.includes("/oauth2/v2.0/token"))
        return new Response(JSON.stringify({ token_type: "Bearer", access_token: "a", id_token: token }), { headers: { "content-type": "application/json" } });
      if (u.startsWith("https://graph.microsoft.com/")) return new Response("", { status: 404 });
      return real(input as RequestInfo, init);
    });
    try {
      const loopback = "http://127.0.0.1:5000/cb?state=s";
      const finish = `${base}/api/desktop-auth/finish?redirect=${encodeURIComponent(loopback)}`;
      const start = await post(authMod, "/sign-in/social", { provider: "microsoft", callbackURL: finish, errorCallbackURL: finish });
      const state = new URL(((await start.json()) as { url: string }).url).searchParams.get("state")!;
      const back = await authMod.auth.handler(new Request(`${base}/api/auth/callback/microsoft?code=c&state=${state}`));
      return new URL(back.headers.get("location")!, base);
    } finally {
      spy.mockRestore();
    }
  }

  it("refuses a Microsoft sign-up outside the domains and tells the app why", async () => {
    const email = `ms-${run}@outlook.com`;
    const to = await microsoftSignIn(email);
    expect(to.searchParams.get("error")).toBe("email_domain_not_allowed");
    // The server's hand-back to the app keeps the code.
    const handed = await routes.desktopOauthRoutes.request(`/desktop-auth/finish${to.search}`);
    expect(new URL(handed.headers.get("location")!).searchParams.get("error")).toBe("email_domain_not_allowed");
    const { pool } = await import("../src/db/pool.js");
    const { rowCount } = await pool.query(`SELECT 1 FROM "user" WHERE email = $1`, [email]);
    expect(rowCount).toBe(0);
  });

  it("an account made before the setting still signs in", async () => {
    const res = await post(authMod, "/sign-in/email", { email: outsider, password: "longenough123" });
    expect(res.status).toBe(200);
  });

  it("an account made before the setting still gets in with Microsoft (same address)", async () => {
    const to = await microsoftSignIn(outsider);
    expect(to.searchParams.get("error")).toBeNull();
    const { pool } = await import("../src/db/pool.js");
    const { rows } = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM account a JOIN "user" u ON u.id = a."userId" WHERE u.email = $1 AND a."providerId" = 'microsoft'`,
      [outsider],
    );
    expect(rows[0]?.n).toBe("1");
  });

  it("still lets an owner add an agent, whose made-up address is at no allowed domain", async () => {
    const { signUp, createOrg } = await import("./helpers/auth.js");
    const { createAgent } = await import("../src/agents/service.js");
    const { pool } = await import("../src/db/pool.js");
    const owner = await signUp(`owner-${run}@example.com`);
    const org = await createOrg(owner, "Domains", `domains-${run}`);
    const agent = await createAgent({ orgId: org.id, actorId: owner.userId, name: "Helper" });
    const { rows } = await pool.query<{ email: string }>(`SELECT email FROM "user" WHERE id = $1`, [agent.userId]);
    expect(rows[0]?.email).toMatch(/@agents\.baalda\.invalid$/);
  });

  it("tells the app which domains may sign up", async () => {
    const res = await routes.desktopOauthRoutes.request("/auth-methods");
    const body = (await res.json()) as { signUpDomains: string[] | null; passwordSignUp: boolean };
    expect(body.signUpDomains).toEqual(["example.com", "example.org"]);
    expect(body.passwordSignUp).toBe(true);
  });
});
