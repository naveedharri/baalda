import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Google after the #404 refactor, and the PREVIOUS desktop's exact requests
// against this server, through Better Auth's real callback, with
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
const base = process.env.BETTER_AUTH_URL ?? "http://localhost:3010";
// What the app hands the server: its own listener, with its one-time state.
const loopback = "http://127.0.0.1:5000/cb?state=3f1c9a2e-7b4d-4e8a-9c11-2a6f5b0d8e47";
const finish = `${base}/api/desktop-auth/finish?redirect=${encodeURIComponent(loopback)}`;
const run = `${Date.now()}`;

beforeAll(async () => {
  vi.stubEnv("MICROSOFT_CLIENT_ID", "test-ms-client");
  vi.stubEnv("MICROSOFT_CLIENT_SECRET", "test-ms-secret");
  vi.stubEnv("MICROSOFT_TENANT_ID", "common");
  vi.stubEnv("GOOGLE_CLIENT_ID", "test-google-client");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-google-secret");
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

/** Google's token endpoint, stood in for. */
function googleAnswers(claims: Record<string, unknown>) {
  const real = globalThis.fetch;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      return new Response(
        JSON.stringify({ token_type: "Bearer", access_token: "at", expires_in: 3600, id_token: idToken({ iss: "https://accounts.google.com", ...claims }) }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return real(input as RequestInfo, init);
  });
}

async function googleRound(body: Record<string, unknown>, callbackQuery?: (state: string) => string): Promise<URL> {
  const start = await authMod.auth.handler(
    new Request(`${base}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ provider: "google", ...body }),
    }),
  );
  expect(start.status).toBe(200);
  const { url } = (await start.json()) as { url: string };
  expect(new URL(url).origin).toBe("https://accounts.google.com");
  const state = new URL(url).searchParams.get("state")!;
  const q = callbackQuery ? callbackQuery(state) : `code=the-code&state=${encodeURIComponent(state)}`;
  const back = await authMod.auth.handler(new Request(`${base}/api/auth/callback/google?${q}`));
  expect([302, 303]).toContain(back.status);
  lastCookies = back.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return new URL(back.headers.get("location")!, base);
}

/** The browser lands on finish; `started`: it began the sign-in at
 *  /desktop-auth/begin (what a current app does), so it carries that cookie. */
async function handOff(loc: URL, started = true) {
  const { desktopOauthRoutes, DESKTOP_FLOW_COOKIE, flowCookieValue } = await import("../src/http/routes/desktop-oauth.js");
  const redirect = new URL(loc.searchParams.get("redirect")!).toString();
  const cookie = started ? `${lastCookies}; ${DESKTOP_FLOW_COOKIE}=${flowCookieValue(redirect)}` : lastCookies;
  const hop = await desktopOauthRoutes.request(`/desktop-auth/finish${loc.search}`, { headers: { cookie } });
  if (hop.status === 200) {
    // The Continue page: the person clicks it.
    const ok = await desktopOauthRoutes.request("/desktop-auth/finish", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded", origin: new URL(base).origin },
      body: new URLSearchParams({ redirect }).toString(),
    });
    return new URL(ok.headers.get("location")!);
  }
  return new URL(hop.headers.get("location")!);
}

const gUser = (email: string, extra: Record<string, unknown> = {}) => ({ sub: `g-${email}`, email, email_verified: true, name: "Gia Google", ...extra });

describe("Google after the change (new app)", () => {
  it("a new Google account signs in and the app gets its one-time code", async () => {
    const email = `g-new-${run}@gmail.com`;
    googleAnswers(gUser(email));
    const loc = await googleRound({ callbackURL: finish, errorCallbackURL: finish });
    landsOnFinish(loc);
    const toApp = await handOff(loc);
    expect(toApp.searchParams.get("state")).toBe("3f1c9a2e-7b4d-4e8a-9c11-2a6f5b0d8e47");
    expect(toApp.searchParams.get("code")).toBeTruthy();
    expect((await accountsOf(email)).map((r) => r.providerId)).toEqual(["google"]);
  });

  it("Google joins an existing password account, and keeps its password when the address was confirmed", async () => {
    const email = `g-join-${run}@gmail.com`;
    const id = await passwordAccount(email);
    await db.pool.query(`UPDATE "user" SET "emailVerified" = true WHERE id = $1`, [id]);
    googleAnswers(gUser(email));
    const loc = await googleRound({ callbackURL: finish, errorCallbackURL: finish });
    expect(errorOf(loc)).toBeNull();
    const rows = await accountsOf(email);
    expect(rows.map((r) => r.providerId)).toEqual(["credential", "google"]);
    expect(new Set(rows.map((r) => r.userId))).toEqual(new Set([id]));
  });

  it("Google joining an account whose address was never confirmed shuts out whoever made it", async () => {
    const email = `g-squat-${run}@gmail.com`;
    // Someone else signs up with the owner's address and a password of their own.
    const id = await passwordAccount(email);
    const signIn = () =>
      authMod.auth.handler(
        new Request(`${base}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: base },
          body: JSON.stringify({ email, password: "longenough123" }),
        }),
      );
    expect((await signIn()).status).toBe(200);
    const before = (await db.pool.query(`SELECT count(*)::int AS n FROM session WHERE "userId" = $1`, [id])).rows[0].n;
    expect(before).toBeGreaterThan(0);
    // The real owner signs in with Google.
    googleAnswers(gUser(email));
    const loc = await googleRound({ callbackURL: finish, errorCallbackURL: finish });
    expect(errorOf(loc)).toBeNull();
    const rows = await accountsOf(email);
    expect(rows.map((r) => r.providerId)).toEqual(["google"]);
    expect(rows[0]!.userId).toBe(id);
    expect(rows[0]!.emailVerified).toBe(true);
    // The other person's sessions are gone (only the owner's new one is left),
    // and their password no longer opens it.
    const left = (await db.pool.query(`SELECT count(*)::int AS n FROM session WHERE "userId" = $1`, [id])).rows[0].n;
    expect(left).toBe(1);
    expect((await signIn()).status).not.toBe(200);
  });

  it("someone who says No on Google's page: the app is told (new), state kept", async () => {
    googleAnswers(gUser(`g-no-${run}@gmail.com`));
    const loc = await googleRound({ callbackURL: finish, errorCallbackURL: finish }, (s) => `error=access_denied&state=${encodeURIComponent(s)}`);
    const toApp = await handOff(loc);
    expect(toApp.searchParams.get("error")).toBe("access_denied");
    expect(toApp.searchParams.get("state")).toBe("3f1c9a2e-7b4d-4e8a-9c11-2a6f5b0d8e47");
  });
});

describe("a current app starts the sign-in in the browser", () => {
  it("begin sets the browser's sign-in cookie and goes on to Google", async () => {
    const { desktopOauthRoutes, DESKTOP_FLOW_COOKIE, flowCookieMatches } = await import("../src/http/routes/desktop-oauth.js");
    const redirect = "http://127.0.0.1:54321/cb?state=abc";
    const res = await desktopOauthRoutes.request(
      `/desktop-auth/begin?provider=google&redirect=${encodeURIComponent(redirect)}`,
    );
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location")!).origin).toBe("https://accounts.google.com");
    const flow = res.headers.getSetCookie().find((c) => c.startsWith(`${DESKTOP_FLOW_COOKIE}=`))!;
    expect(flow).toContain("HttpOnly");
    const value = decodeURIComponent(flow.split(";")[0]!.split("=")[1]!);
    expect(flowCookieMatches(value, new URL(redirect).toString())).toBe(true);
    expect(flowCookieMatches(value, "http://127.0.0.1:1/cb")).toBe(false);
    expect((await desktopOauthRoutes.request("/desktop-auth/begin?provider=google&redirect=https%3A%2F%2Fevil.example")).status).toBe(400);
  });

  it("begin opened by a web page, not by the app, leaves the question at the end", async () => {
    const { desktopOauthRoutes, DESKTOP_FLOW_COOKIE } = await import("../src/http/routes/desktop-oauth.js");
    const url = `/desktop-auth/begin?provider=google&redirect=${encodeURIComponent("http://127.0.0.1:54321/cb?state=abc")}`;
    const cookie = async (site?: string) =>
      (await desktopOauthRoutes.request(url, { headers: site ? { "sec-fetch-site": site } : {} })).headers
        .getSetCookie()
        .find((c) => c.startsWith(`${DESKTOP_FLOW_COOKIE}=`)) ?? "";
    expect(await cookie("none")).not.toContain("Max-Age=0");
    expect(await cookie("cross-site")).toContain("Max-Age=0");
    expect(await cookie("same-site")).toContain("Max-Age=0");
  });
});

describe("the previous app version against this server", () => {
  it("still reads the sign-in options it knows (google, emailPassword)", async () => {
    const { desktopOauthRoutes } = await import("../src/http/routes/desktop-oauth.js");
    const m = (await (await desktopOauthRoutes.request("/auth-methods")).json()) as Record<string, unknown>;
    expect(m.google).toBe(true);
    expect(m.emailPassword).toBe(true);
    expect(typeof m.passwordReset).toBe("boolean");
  });

  it("its Google sign-in (no errorCallbackURL) works end to end, as before", async () => {
    const email = `g-old-${run}@gmail.com`;
    googleAnswers(gUser(email));
    const loc = await googleRound({ callbackURL: finish });
    landsOnFinish(loc);
    // It never visits /desktop-auth/begin, so it meets the Continue page.
    const toApp = await handOff(loc, false);
    expect(toApp.searchParams.get("code")).toBeTruthy();
    const { desktopOauthRoutes } = await import("../src/http/routes/desktop-oauth.js");
    const ex = await desktopOauthRoutes.request("/desktop-auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: toApp.searchParams.get("code") }),
    });
    expect(ex.status).toBe(200);
  });

  it("its refused Google sign-in lands where it always did (Better Auth's error page)", async () => {
    googleAnswers(gUser(`g-old-no-${run}@gmail.com`));
    const loc = await googleRound({ callbackURL: finish }, (s) => `error=access_denied&state=${encodeURIComponent(s)}`);
    expect(loc.pathname).toBe("/api/auth/error");
  });

  it("its password sign-up and sign-in are unchanged", async () => {
    const email = `old-pw-${run}@example.com`;
    await passwordAccount(email);
    const res = await authMod.auth.handler(
      new Request(`${base}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ email, password: "longenough123" }),
      }),
    );
    expect(res.status).toBe(200);
  });
});
