import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// DISABLE_PASSWORD_SIGNUP + a configured Microsoft app (#404), on a fresh
// module graph so config reads this file's environment.

type AuthModule = typeof import("../src/auth/auth.js");
type RoutesModule = typeof import("../src/http/routes/desktop-oauth.js");
let authMod: AuthModule;
let routes: RoutesModule;

beforeAll(async () => {
  vi.stubEnv("DISABLE_PASSWORD_SIGNUP", "true");
  vi.stubEnv("MICROSOFT_CLIENT_ID", "test-ms-client");
  vi.stubEnv("MICROSOFT_CLIENT_SECRET", "test-ms-secret");
  vi.stubEnv("MICROSOFT_TENANT_ID", "common");
  vi.resetModules();
  authMod = await import("../src/auth/auth.js");
  routes = await import("../src/http/routes/desktop-oauth.js");
});

afterAll(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const base = process.env.BETTER_AUTH_URL ?? "http://localhost:3010";

function post(path: string, body: unknown): Request {
  return new Request(`${base}/api/auth${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify(body),
  });
}

describe("DISABLE_PASSWORD_SIGNUP", () => {
  it("refuses a new email+password account", async () => {
    const res = await authMod.auth.handler(
      post("/sign-up/email", { email: `nobody-${Date.now()}@example.com`, password: "longenough123", name: "N" }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("EMAIL_PASSWORD_SIGN_UP_DISABLED");
    // An older app still shows Sign up and prints the server's message as is.
    expect((body as { message?: string }).message).toMatch(/sign.?up/i);
  });

  it("tells the app: no Sign up tab, Microsoft offered", async () => {
    const res = await routes.desktopOauthRoutes.request("/auth-methods");
    const body = (await res.json()) as { passwordSignUp: boolean; microsoft: boolean; emailPassword: boolean };
    expect(body).toMatchObject({ passwordSignUp: false, microsoft: true, emailPassword: true });
  });
});

describe("with the switch on, Microsoft still makes new accounts", () => {
  it("a new person signing in with Microsoft gets an account", async () => {
    const { pool } = await import("../src/db/pool.js");
    const email = `switch-new-${Date.now()}@outlook.com`;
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
      const start = await authMod.auth.handler(post("/sign-in/social", { provider: "microsoft", callbackURL: `${base}/` }));
      const state = new URL(((await start.json()) as { url: string }).url).searchParams.get("state")!;
      // The browser that started it comes back with its cookies.
      const cookie = start.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
      const back = await authMod.auth.handler(
        new Request(`${base}/api/auth/callback/microsoft?code=c&state=${state}`, { headers: { cookie } }),
      );
      expect(back.headers.get("location")).not.toContain("error=");
      const { rows } = await pool.query(`SELECT a."providerId" FROM "user" u JOIN account a ON a."userId" = u.id WHERE u.email = $1`, [email]);
      expect(rows.map((r) => r.providerId)).toEqual(["microsoft"]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("Microsoft sign-in start", () => {
  it("sends people to Microsoft's account picker, without offline_access", async () => {
    const res = await authMod.auth.handler(
      post("/sign-in/social", {
        provider: "microsoft",
        callbackURL: `${base}/api/desktop-auth/finish?redirect=${encodeURIComponent("http://127.0.0.1:5000/cb")}`,
        errorCallbackURL: `${base}/api/desktop-auth/finish?redirect=${encodeURIComponent("http://127.0.0.1:5000/cb")}`,
      }),
    );
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    const to = new URL(url);
    expect(to.origin + to.pathname).toBe("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
    expect(to.searchParams.get("client_id")).toBe("test-ms-client");
    expect(to.searchParams.get("prompt")).toBe("select_account");
    expect(to.searchParams.get("redirect_uri")).toBe(`${base}/api/auth/callback/microsoft`);
    const scopes = (to.searchParams.get("scope") ?? "").split(" ");
    expect(scopes).toEqual(expect.arrayContaining(["openid", "profile", "email", "User.Read"]));
    expect(scopes).not.toContain("offline_access");
  });
});
