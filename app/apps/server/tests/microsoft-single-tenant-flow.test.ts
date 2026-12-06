import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// A server limited to ONE company (MICROSOFT_TENANT_ID = its tenant id), the
// setup #404 asked for: the whole sign-in through Better Auth's real callback, with
// only Microsoft's own servers stood in for: the token endpoint answers an ID
// token we write, Graph answers the photo. Everything else (state, PKCE, user
// and account rows, linking, the error redirect the desktop relies on) is the
// production path. Tokens are shaped like the real ones (a personal account
// sends `xms_edov` as the text "1").

type AuthModule = typeof import("../src/auth/auth.js");
type DbModule = typeof import("../src/db/pool.js");
let authMod: AuthModule;
let db: DbModule;

const CONSUMER = "9188040d-6c67-4c5b-b112-36a304b66dad";
const OTHER_TENANT = "2b0f6a3e-1111-4c4c-9a9a-0123456789ab";
const COMPANY = "7c5d1e2f-3a4b-4c6d-8e9f-0a1b2c3d4e5f";
const base = process.env.BETTER_AUTH_URL ?? "http://localhost:3010";
// What the app hands the server: its own listener, with its one-time state.
const loopback = "http://127.0.0.1:5000/cb?state=3f1c9a2e-7b4d-4e8a-9c11-2a6f5b0d8e47";
const finish = `${base}/api/desktop-auth/finish?redirect=${encodeURIComponent(loopback)}`;
const run = `${Date.now()}`;

beforeAll(async () => {
  vi.stubEnv("MICROSOFT_CLIENT_ID", "test-ms-client");
  vi.stubEnv("MICROSOFT_CLIENT_SECRET", "test-ms-secret");
  vi.stubEnv("MICROSOFT_TENANT_ID", COMPANY);
  vi.stubEnv("DISABLE_PASSWORD_SIGNUP", "");
  vi.resetModules();
  authMod = await import("../src/auth/auth.js");
  db = await import("../src/db/pool.js");
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const idToken = (claims: Record<string, unknown>) =>
  `${b64url({ alg: "RS256", kid: "k", typ: "JWT" })}.${b64url({ ver: "2.0", aud: "test-ms-client", iat: 1, exp: 9999999999, ...claims })}.sig`;

/** Microsoft's servers, stood in for. `photo`: bytes Graph returns, or none. */
function microsoftAnswers(claims: Record<string, unknown>, photo?: Uint8Array) {
  const real = globalThis.fetch;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://login.microsoftonline.com/") && url.includes("/oauth2/v2.0/token")) {
      return new Response(
        JSON.stringify({ token_type: "Bearer", access_token: "at", expires_in: 3600, id_token: idToken(claims) }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.startsWith("https://graph.microsoft.com/")) {
      return photo ? new Response(photo, { status: 200, headers: { "content-type": "image/jpeg" } }) : new Response("", { status: 404 });
    }
    return real(input as RequestInfo, init);
  });
}

/** Start like the desktop does, come back through the callback; return where
 *  Better Auth sends the browser next. */
async function signInWithMicrosoft(
  callbackQuery?: (state: string) => string,
  urls: { callbackURL: string; errorCallbackURL: string } = { callbackURL: finish, errorCallbackURL: finish },
): Promise<URL> {
  const start = await authMod.auth.handler(
    new Request(`${base}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ provider: "microsoft", ...urls }),
    }),
  );
  expect(start.status).toBe(200);
  const { url } = (await start.json()) as { url: string };
  const state = new URL(url).searchParams.get("state")!;
  const q = callbackQuery ? callbackQuery(state) : `code=the-code&state=${encodeURIComponent(state)}`;
  const back = await authMod.auth.handler(new Request(`${base}/api/auth/callback/microsoft?${q}`));
  expect([302, 303]).toContain(back.status);
  lastCookies = back.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return new URL(back.headers.get("location")!, base);
}
let lastCookies = "";

async function passwordAccount(email: string) {
  const res = await authMod.auth.handler(
    new Request(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ email, password: "longenough123", name: "Existing" }),
    }),
  );
  expect(res.status).toBe(200);
  const { rows } = await db.pool.query<{ id: string }>(`SELECT id FROM "user" WHERE email = $1`, [email.toLowerCase()]);
  return rows[0]!.id;
}

async function accountsOf(email: string) {
  const { rows } = await db.pool.query<{ userId: string; providerId: string; emailVerified: boolean; image: string | null }>(
    `SELECT a."userId", a."providerId", u."emailVerified", u.image FROM "user" u JOIN account a ON a."userId" = u.id
      WHERE lower(u.email) = lower($1) ORDER BY a."providerId"`,
    [email],
  );
  return rows;
}
const usersWith = async (email: string) =>
  (await db.pool.query(`SELECT 1 FROM "user" WHERE lower(email) = lower($1)`, [email])).rowCount;

/** Success lands on the finish URL with no error; a refusal on the same URL
 *  with `error=<code>`, which /desktop-auth/finish forwards to the app. */
const errorOf = (loc: URL) => loc.searchParams.get("error");
const landsOnFinish = (loc: URL) => {
  expect(loc.pathname).toBe("/api/desktop-auth/finish");
  expect(loc.searchParams.get("redirect")).toBe(loopback);
};

const personal = (email: string, extra: Record<string, unknown> = {}) => ({
  iss: `https://login.microsoftonline.com/${CONSUMER}/v2.0`,
  tid: CONSUMER,
  sub: `sub-${email}`,
  oid: `oid-${email}`,
  name: "Pat Person",
  email,
  preferred_username: email,
  xms_edov: "1",
  ...extra,
});
const work = (tenant: string, email: string, extra: Record<string, unknown> = {}) => ({
  iss: `https://login.microsoftonline.com/${tenant}/v2.0`,
  tid: tenant,
  sub: `sub-${tenant}-${email}`,
  oid: `oid-${tenant}-${email}`,
  name: "Wes Worker",
  email,
  preferred_username: email,
  ...extra,
});

describe("Microsoft sign-in on a server limited to one company", () => {
  it("sends people to that company's own Microsoft sign-in page", async () => {
    const start = await authMod.auth.handler(
      new Request(`${base}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ provider: "microsoft", callbackURL: finish }),
      }),
    );
    const to = new URL(((await start.json()) as { url: string }).url);
    expect(to.origin + to.pathname).toBe(`https://login.microsoftonline.com/${COMPANY}/oauth2/v2.0/authorize`);
  });

  it("a member of the company joins their existing account, even without xms_edov", async () => {
    const email = `member-${run}@company.example`;
    const id = await passwordAccount(email);
    microsoftAnswers(work(COMPANY, email, { acct: 0 }));
    const loc = await signInWithMicrosoft();
    landsOnFinish(loc);
    expect(errorOf(loc)).toBeNull();
    const rows = await accountsOf(email);
    expect(rows.map((r) => r.providerId)).toEqual(["microsoft"]) // never-confirmed address: the password goes;
    expect(new Set(rows.map((r) => r.userId))).toEqual(new Set([id]));
  });

  it("a member's token without the optional acct claim (no idp) also joins", async () => {
    const email = `member2-${run}@company.example`;
    await passwordAccount(email);
    microsoftAnswers(work(COMPANY, email));
    const loc = await signInWithMicrosoft();
    expect(errorOf(loc)).toBeNull();
    expect((await accountsOf(email)).map((r) => r.providerId)).toEqual(["microsoft"]) // never-confirmed address: the password goes;
  });

  it("a GUEST in the company (someone from elsewhere) is refused", async () => {
    for (const [i, guest] of ([{ acct: 1 }, { idp: "https://sts.windows.net/other/" }, { acct: "1" }] as const).entries()) {
      const email = `guest-${i}-${run}@gmail.com`;
      await passwordAccount(email);
      microsoftAnswers(work(COMPANY, email, guest));
      const loc = await signInWithMicrosoft();
      expect(errorOf(loc)).toBe("account_not_linked");
      expect((await accountsOf(email)).map((r) => r.providerId)).toEqual(["credential"]);
      vi.restoreAllMocks();
    }
  });

  it("a token from another company is never treated as a member", async () => {
    const email = `outsider-${run}@company.example`;
    await passwordAccount(email);
    microsoftAnswers(work(OTHER_TENANT, email, { acct: 0 }));
    const loc = await signInWithMicrosoft();
    expect(errorOf(loc)).toBe("account_not_linked");
  });
});
