import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// The whole Microsoft sign-in (#404) through Better Auth's real callback, with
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
  /** A browser that started a sign-in carries its cookies back; the desktop's
   *  older start (from its own window) does not. */
  carryCookies = urls.callbackURL !== finish,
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
  const started = start.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const back = await authMod.auth.handler(
    new Request(`${base}/api/auth/callback/microsoft?${q}`, carryCookies ? { headers: { cookie: started } } : {}),
  );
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

describe("Microsoft sign-in, end to end", () => {
  it("a new personal account gets a Baalda account, marked checked, with Microsoft as its way in", async () => {
    const email = `new-${run}@outlook.com`;
    microsoftAnswers(personal(email));
    const loc = await signInWithMicrosoft();
    landsOnFinish(loc);
    expect(errorOf(loc)).toBeNull();
    const rows = await accountsOf(email);
    expect(rows.map((r) => r.providerId)).toEqual(["microsoft"]);
    expect(rows[0]!.emailVerified).toBe(true);

    // The rest of the desktop hand-off: the browser's session becomes a
    // one-time code for the app's listener (state kept), and the app trades it
    // for a sign-in on this very account.
    const { desktopOauthRoutes, DESKTOP_FLOW_COOKIE, flowCookieValue } = await import("../src/http/routes/desktop-oauth.js");
    const flow = `${DESKTOP_FLOW_COOKIE}=${flowCookieValue(new URL(loc.searchParams.get("redirect")!).toString())}`;
    const hop = await desktopOauthRoutes.request(`/desktop-auth/finish${loc.search}`, { headers: { cookie: `${lastCookies}; ${flow}` } });
    const toApp = new URL(hop.headers.get("location")!);
    expect(toApp.searchParams.get("state")).toBe("3f1c9a2e-7b4d-4e8a-9c11-2a6f5b0d8e47");
    expect(toApp.searchParams.get("error")).toBeNull();
    const code = toApp.searchParams.get("code")!;
    const ex = await desktopOauthRoutes.request("/desktop-auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(ex.status).toBe(200);
    const got = (await ex.json()) as { token: string; user: { id: string; email: string } };
    expect(got.user).toEqual({ id: rows[0]!.userId, email });
    expect(got.token.length).toBeGreaterThan(10);
  });

  it("the same Microsoft account again lands in the same account (no second one)", async () => {
    const email = `again-${run}@outlook.com`;
    microsoftAnswers(personal(email));
    await signInWithMicrosoft();
    vi.restoreAllMocks();
    microsoftAnswers(personal(email));
    const loc = await signInWithMicrosoft();
    expect(errorOf(loc)).toBeNull();
    expect(await usersWith(email)).toBe(1);
    expect((await accountsOf(email)).length).toBe(1);
  });

  it("a personal account JOINS an existing password account with that email (any capitals)", async () => {
    const email = `joiner-${run}@gmail.com`;
    const id = await passwordAccount(email);
    microsoftAnswers(personal(email.toUpperCase().replace("@GMAIL.COM", "@Gmail.com")));
    const loc = await signInWithMicrosoft();
    landsOnFinish(loc);
    expect(errorOf(loc)).toBeNull();
    const rows = await accountsOf(email);
    // The address was never confirmed, so the password (made by anyone) goes.
    expect(rows.map((r) => r.providerId)).toEqual(["microsoft"]);
    expect(new Set(rows.map((r) => r.userId))).toEqual(new Set([id]));
    expect(await usersWith(email)).toBe(1);
  });

  it("a password reset removes a Microsoft sign-in from the account", async () => {
    const email = `ms-reset-${run}@contoso.example`;
    // Made through Microsoft from some company tenant (not checked).
    microsoftAnswers(work(OTHER_TENANT, email));
    expect(errorOf(await signInWithMicrosoft())).toBeNull();
    vi.restoreAllMocks();
    const { rows } = await db.pool.query<{ id: string }>(`SELECT id FROM "user" WHERE email = $1`, [email]);
    const ctx = (authMod.auth as unknown as { options: { emailAndPassword: { onPasswordReset: (a: { user: { id: string; email: string } }) => Promise<void> } } }).options;
    await ctx.emailAndPassword.onPasswordReset({ user: { id: rows[0]!.id, email } });
    expect(await accountsOf(email)).toEqual([]);
  });

  it("a stranger's company tenant claiming someone's address is REFUSED, and the app is told why", async () => {
    const email = `victim-${run}@gmail.com`;
    const id = await passwordAccount(email);
    microsoftAnswers(work(OTHER_TENANT, email)); // no xms_edov: Microsoft never checked it
    const loc = await signInWithMicrosoft();
    landsOnFinish(loc);
    expect(errorOf(loc)).toBe("account_not_linked");
    // …and the server's next hop hands the app its own state back with the code
    // (the app's listener refuses anything without it).
    const { desktopOauthRoutes } = await import("../src/http/routes/desktop-oauth.js");
    const hop = await desktopOauthRoutes.request(`/desktop-auth/finish${loc.search}`);
    const toApp = new URL(hop.headers.get("location")!);
    expect(toApp.origin + toApp.pathname).toBe("http://127.0.0.1:5000/cb");
    expect(toApp.searchParams.get("state")).toBe("3f1c9a2e-7b4d-4e8a-9c11-2a6f5b0d8e47");
    expect(toApp.searchParams.get("error")).toBe("account_not_linked");
    expect(toApp.searchParams.has("code")).toBe(false);
    const rows = await accountsOf(email);
    expect(rows.map((r) => r.providerId)).toEqual(["credential"]);
    expect(rows[0]!.userId).toBe(id);
  });

  it("the same with Microsoft saying \"0\" or \"false\": still refused", async () => {
    for (const [i, no] of (["0", "false", 0, false, "", "yes"] as unknown[]).entries()) {
      const email = `victim-${i}-${run}@gmail.com`;
      await passwordAccount(email);
      microsoftAnswers(work(OTHER_TENANT, email, { xms_edov: no }));
      const loc = await signInWithMicrosoft();
      expect(errorOf(loc)).toBe("account_not_linked");
      expect((await accountsOf(email)).map((r) => r.providerId)).toEqual(["credential"]);
      vi.restoreAllMocks();
    }
  });

  it("a work account whose company owns the domain (xms_edov) joins", async () => {
    const email = `staff-${run}@contoso.example`;
    const staff = await passwordAccount(email);
    await db.pool.query(`UPDATE "user" SET "emailVerified" = true WHERE id = $1`, [staff]);
    microsoftAnswers(work(OTHER_TENANT, email, { xms_edov: true }));
    const loc = await signInWithMicrosoft();
    expect(errorOf(loc)).toBeNull();
    expect((await accountsOf(email)).map((r) => r.providerId)).toEqual(["credential", "microsoft"]);
  });

  it("an unchecked address that nobody has yet still gets a NEW account (not checked)", async () => {
    const email = `fresh-${run}@contoso.example`;
    microsoftAnswers(work(OTHER_TENANT, email));
    const loc = await signInWithMicrosoft();
    expect(errorOf(loc)).toBeNull();
    const rows = await accountsOf(email);
    expect(rows.map((r) => r.providerId)).toEqual(["microsoft"]);
    expect(rows[0]!.emailVerified).toBe(false);
  });

  it("a Microsoft account with no email address: refused with email_not_found, nothing created", async () => {
    const sub = `noemail-${run}`;
    microsoftAnswers({ ...work(OTHER_TENANT, "x"), sub, email: undefined, preferred_username: "+15551234567" });
    const loc = await signInWithMicrosoft();
    landsOnFinish(loc);
    expect(errorOf(loc)).toBe("email_not_found");
    const { rowCount } = await db.pool.query(`SELECT 1 FROM account WHERE "accountId" = $1`, [sub]);
    expect(rowCount).toBe(0);
  });

  it("no email claim but a sign-in name that is an address: that address is used (not checked)", async () => {
    const email = `upn-${run}@contoso.example`;
    microsoftAnswers({ ...work(OTHER_TENANT, email), email: undefined, preferred_username: email.toUpperCase() });
    const loc = await signInWithMicrosoft();
    expect(errorOf(loc)).toBeNull();
    const rows = await accountsOf(email);
    expect(rows.map((r) => r.providerId)).toEqual(["microsoft"]);
    expect(rows[0]!.emailVerified).toBe(false);
  });

  it("someone who says No on Microsoft's page comes back to the app with access_denied", async () => {
    microsoftAnswers(personal(`never-${run}@outlook.com`));
    const loc = await signInWithMicrosoft(
      (state) => `error=access_denied&error_description=The+user+declined&state=${encodeURIComponent(state)}`,
    );
    landsOnFinish(loc);
    expect(errorOf(loc)).toBe("access_denied");
  });

  it("a Microsoft photo is kept, in a shape the profile accepts", async () => {
    const email = `photo-${run}@outlook.com`;
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
    microsoftAnswers(personal(email), jpeg);
    await signInWithMicrosoft();
    const image = (await accountsOf(email))[0]!.image;
    expect(image).toBe(`data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`);
    const { isValidProfileImage } = await import("../src/auth/profile-image.js");
    expect(isValidProfileImage(image)).toBe(true);
  });

  it("on the page AI tools connect through, a refusal comes back to that page and says why", async () => {
    const { oauthConnectRoutes } = await import("../src/http/routes/oauth-connect.js");
    const email = `mcp-victim-${run}@gmail.com`;
    await passwordAccount(email);
    const loginQuery = `client_id=some-client&response_type=code&redirect_uri=${encodeURIComponent("https://claude.ai/cb")}&state=abc`;
    // What the page itself sends (its RETRY_URL / AFTER_URL: where a sign-in
    // goes next, here the authorize step; the form is shared with /device).
    const page1 = await (await oauthConnectRoutes.request(`/oauth/login?${loginQuery}`)).text();
    const retry = JSON.parse(/const RETRY_URL = (".*?");/.exec(page1)![1]!) as string;
    const authorize = JSON.parse(/const AFTER_URL = (".*?");/.exec(page1)![1]!) as string;
    expect(page1).toContain('class="err" style="display:none"');
    expect(page1).toContain("errorCallbackURL: RETRY_URL");

    microsoftAnswers(work(OTHER_TENANT, email));
    const loc = await signInWithMicrosoft(undefined, { callbackURL: authorize, errorCallbackURL: retry });
    expect(loc.pathname).toBe("/oauth/login");
    expect(loc.searchParams.get("error")).toBe("account_not_linked");
    expect(loc.searchParams.get("client_id")).toBe("some-client");

    const page2 = await (await oauthConnectRoutes.request(`${loc.pathname}${loc.search}`)).text();
    expect(page2).toContain("This email already has an account. Sign in the way you did before.");
    // The error never leaks into where the next sign-in goes.
    const retry2 = JSON.parse(/const RETRY_URL = (".*?");/.exec(page2)![1]!) as string;
    const authorize2 = JSON.parse(/const AFTER_URL = (".*?");/.exec(page2)![1]!) as string;
    expect(new URL(retry2).searchParams.has("error")).toBe(false);
    expect(new URL(authorize2).searchParams.has("error")).toBe(false);
    expect(new URL(authorize2).searchParams.get("client_id")).toBe("some-client");
  });

  it("a sign-in for the AI connect page comes back only to the browser that started it", async () => {
    const { oauthConnectRoutes } = await import("../src/http/routes/oauth-connect.js");
    const loginQuery = `client_id=some-client&response_type=code&redirect_uri=${encodeURIComponent("https://claude.ai/cb")}&state=abc`;
    const page = await (await oauthConnectRoutes.request(`/oauth/login?${loginQuery}`)).text();
    const authorize = JSON.parse(/const AFTER_URL = (".*?");/.exec(page)![1]!) as string;
    const start = await authMod.auth.handler(
      new Request(`${base}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ provider: "microsoft", callbackURL: authorize, errorCallbackURL: authorize }),
      }),
    );
    const state = new URL(((await start.json()) as { url: string }).url).searchParams.get("state")!;
    // Someone else's browser opening the address the starter stopped at.
    const elsewhere = await authMod.auth.handler(
      new Request(`${base}/api/auth/callback/microsoft?code=the-code&state=${encodeURIComponent(state)}`),
    );
    // Sent back to start again, signed in as nobody.
    expect([302, 303]).toContain(elsewhere.status);
    expect(new URL(elsewhere.headers.get("location")!, base).searchParams.get("error")).toBe("state_mismatch");
    expect(elsewhere.headers.getSetCookie().some((c) => c.includes("session_token=") && !/max-age=0/i.test(c))).toBe(false);
  });

  it("naming the hand-off page does not excuse a new account sent somewhere else", async () => {
    const start = await authMod.auth.handler(
      new Request(`${base}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ provider: "microsoft", callbackURL: finish, errorCallbackURL: finish, newUserCallbackURL: `${base}/` }),
      }),
    );
    const state = new URL(((await start.json()) as { url: string }).url).searchParams.get("state")!;
    microsoftAnswers(personal(`newuser-${run}@outlook.com`));
    const back = await authMod.auth.handler(
      new Request(`${base}/api/auth/callback/microsoft?code=the-code&state=${encodeURIComponent(state)}`),
    );
    expect(new URL(back.headers.get("location")!, base).searchParams.get("error")).toBe("state_mismatch");
    expect(back.headers.getSetCookie().some((c) => c.includes("session_token=") && !/max-age=0/i.test(c))).toBe(false);
  });

  it("the desktop hand-off a browser did not start leaves it signed in as nobody, and Continue still works", async () => {
    const { desktopOauthRoutes } = await import("../src/http/routes/desktop-oauth.js");
    const email = `cookieless-${run}@outlook.com`;
    microsoftAnswers(personal(email));
    const loc = await signInWithMicrosoft();
    expect(loc.pathname).toBe("/api/desktop-auth/finish");
    // The callback set a session; the browser carries it to finish, with no flow cookie.
    const page = await desktopOauthRoutes.request(`/desktop-auth/finish${loc.search}`, { headers: { cookie: lastCookies } });
    expect(page.status).toBe(200);
    const expired = page.headers.getSetCookie().filter((c) => c.includes("session_token="));
    expect(expired.length).toBeGreaterThan(0);
    expect(expired.every((c) => /max-age=0/i.test(c))).toBe(true);
    const html = await page.text();
    const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
    const redirect = /name="redirect" value="([^"]+)"/.exec(html)?.[1]?.replace(/&amp;/g, "&");
    expect(handle).toBeTruthy();
    const form = new URLSearchParams({ redirect: redirect!, handle: handle! });
    const cont = await desktopOauthRoutes.request("/desktop-auth/finish", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
      body: form.toString(),
    });
    expect(cont.status).toBe(302);
    const code = new URL(cont.headers.get("location")!).searchParams.get("code");
    expect(code).toBeTruthy();
    // Once only.
    const again = await desktopOauthRoutes.request("/desktop-auth/finish", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
      body: form.toString(),
    });
    expect(new URL(again.headers.get("location")!).searchParams.get("error")).toBe("no_session");
  });

  it("the connect page shows no message for odd error text, only a plain one", async () => {
    const { oauthConnectRoutes } = await import("../src/http/routes/oauth-connect.js");
    const html = await (
      await oauthConnectRoutes.request(`/oauth/login?client_id=c&error=${encodeURIComponent("<script>alert(1)</script>")}`)
    ).text();
    expect(html).not.toContain("<script>alert(1)");
    expect(html).toContain("That sign-in didn&#39;t work. Try again, or sign in another way.");
  });

  it("someone invited by email can sign up with Microsoft and accept; another address can't", async () => {
    const helpers = await import("./helpers/auth.js");
    const owner = await helpers.signUp(`inv-owner-${run}@example.com`, "password12345", "Olive Owner");
    const org = await helpers.createOrg(owner, "Invite Vault", `inv-ms-${run}`);
    const invitee = `Invitee-${run}@Outlook.com`;
    const inv = (await authMod.auth.api.createInvitation({
      headers: helpers.bearerHeaders(owner),
      body: { email: invitee, role: "member", organizationId: org.id },
    })) as { id: string };

    // Someone else, signed in with Microsoft, can't take it.
    microsoftAnswers(personal(`not-invited-${run}@outlook.com`));
    await signInWithMicrosoft();
    const wrong = await authMod.auth.handler(
      new Request(`${base}/api/auth/organization/accept-invitation`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, cookie: lastCookies },
        body: JSON.stringify({ invitationId: inv.id }),
      }),
    );
    expect(wrong.status).toBeGreaterThanOrEqual(400);
    vi.restoreAllMocks();

    // The invited address, new to Baalda, comes in with Microsoft and accepts.
    microsoftAnswers(personal(invitee));
    const loc = await signInWithMicrosoft();
    expect(errorOf(loc)).toBeNull();
    const ok = await authMod.auth.handler(
      new Request(`${base}/api/auth/organization/accept-invitation`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base, cookie: lastCookies },
        body: JSON.stringify({ invitationId: inv.id }),
      }),
    );
    expect(ok.status).toBe(200);
    const { rows } = await db.pool.query(
      `SELECT m.role FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = $1 AND lower(u.email) = lower($2)`,
      [org.id, invitee],
    );
    expect(rows).toEqual([{ role: "member" }]);
  });

  it("a Google account joins too: Microsoft links onto a Google-made account when checked", async () => {
    const email = `googler-${run}@gmail.com`;
    const userId = `u-${run}-g`;
    await db.pool.query(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, 'G', $2, true, now(), now())`,
      [userId, email],
    );
    await db.pool.query(
      `INSERT INTO account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES ($1, $2, 'google', $3, now(), now())`,
      [`a-${run}-g`, `google-${run}`, userId],
    );
    microsoftAnswers(personal(email));
    const loc = await signInWithMicrosoft();
    expect(errorOf(loc)).toBeNull();
    expect((await accountsOf(email)).map((r) => r.providerId)).toEqual(["google", "microsoft"]);
  });
});
