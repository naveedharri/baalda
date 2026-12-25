import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// "Continue with ChatGPT" through Better Auth's real callback, with only
// OpenAI's servers stood in for: the token endpoint answers an ID token signed
// with a key we made, and the key list serves its public half. State, PKCE,
// nonce, user and account rows, linking and the hand-back to the app are the
// production path.

type AuthModule = typeof import("../src/auth/auth.js");
type DbModule = typeof import("../src/db/pool.js");
let authMod: AuthModule;
let db: DbModule;
let key: CryptoKey;
let strangerKey: CryptoKey;
let jwks: { keys: unknown[] };

const CLIENT = "oaiapp_test";
const SECRET = "s3cret/with+odd chars";
const base = process.env.BETTER_AUTH_URL ?? "http://localhost:3010";
const loopback = "http://127.0.0.1:5000/cb?state=3f1c9a2e-7b4d-4e8a-9c11-2a6f5b0d8e47";
const finish = `${base}/api/desktop-auth/finish?redirect=${encodeURIComponent(loopback)}`;
const run = `${Date.now()}`;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  key = pair.privateKey;
  strangerKey = (await generateKeyPair("RS256")).privateKey;
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" }] };
  vi.stubEnv("CHATGPT_CLIENT_ID", CLIENT);
  vi.stubEnv("CHATGPT_CLIENT_SECRET", SECRET);
  vi.stubEnv("GOOGLE_CLIENT_ID", "");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "");
  vi.stubEnv("MICROSOFT_CLIENT_ID", "");
  vi.stubEnv("MICROSOFT_CLIENT_SECRET", "");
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

interface Answer {
  claims: JWTPayload;
  signWith?: CryptoKey;
  /** Unsigned (`alg: none`) instead. */
  unsigned?: boolean;
  status?: number;
}
let exchange: { headers: Headers; body: URLSearchParams } | null = null;
let nonce = "";

/** OpenAI, stood in for. The nonce of the sign-in under way is added unless the claims name one. */
function openaiAnswers(a: Answer) {
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://auth.openai.com/.well-known/jwks.json") return Response.json(jwks);
    if (url === "https://auth.openai.com/api/accounts/oauth/token") {
      exchange = { headers: new Headers(init?.headers), body: init?.body as URLSearchParams };
      if (a.status) return new Response("{}", { status: a.status });
      const now = Math.floor(Date.now() / 1000);
      const claims = { iss: "https://auth.openai.com", aud: [CLIENT], iat: now, exp: now + 3600, nonce, ...a.claims };
      const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
      const id_token = a.unsigned
        ? `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.`
        : await new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).sign(a.signWith ?? key);
      return Response.json({ id_token, access_token: "openai-access-token", token_type: "Bearer" });
    }
    if (url.includes("openai.com")) throw new Error(`unexpected call: ${url}`);
    return real(input as RequestInfo, init);
  });
}

let lastStart: URL;
let lastCookies = "";
async function signIn(opts: { query?: (state: string) => string; callbackURL?: string; cookies?: boolean } = {}): Promise<URL> {
  const callbackURL = opts.callbackURL ?? finish;
  const start = await authMod.auth.handler(
    new Request(`${base}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ provider: "chatgpt", callbackURL, errorCallbackURL: callbackURL }),
    }),
  );
  expect(start.status).toBe(200);
  lastStart = new URL(((await start.json()) as { url: string }).url);
  nonce = lastStart.searchParams.get("nonce")!;
  const state = lastStart.searchParams.get("state")!;
  const q = opts.query ? opts.query(state) : `code=the-code&state=${encodeURIComponent(state)}`;
  const started = start.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const back = await authMod.auth.handler(
    new Request(`${base}/api/auth/callback/chatgpt?${q}`, opts.cookies ? { headers: { cookie: started } } : {}),
  );
  expect([302, 303]).toContain(back.status);
  lastCookies = back.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return new URL(back.headers.get("location")!, base);
}

async function passwordAccount(email: string, confirmed = false) {
  const res = await authMod.auth.handler(
    new Request(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ email, password: "longenough123", name: "Existing" }),
    }),
  );
  expect(res.status).toBe(200);
  const { rows } = await db.pool.query<{ id: string }>(
    `UPDATE "user" SET "emailVerified" = $2 WHERE email = $1 RETURNING id`,
    [email.toLowerCase(), confirmed],
  );
  return rows[0]!.id;
}
async function waysIn(email: string) {
  const { rows } = await db.pool.query<Record<string, unknown>>(
    `SELECT a.*, u.name, u.image, u."emailVerified" FROM "user" u JOIN account a ON a."userId" = u.id
      WHERE u.email = $1 ORDER BY a."providerId"`,
    [email.toLowerCase()],
  );
  return rows;
}
const errorOf = (loc: URL) => loc.searchParams.get("error");
const person = (email: string, extra: JWTPayload = {}): JWTPayload => ({
  sub: `sub-${email}`,
  email,
  email_verified: true,
  name: "Pat Person",
  picture: "https://example.com/pat.png",
  ...extra,
});

describe("Continue with ChatGPT", () => {
  it("asks OpenAI for identity only, with PKCE and a nonce, and comes back to our callback", async () => {
    openaiAnswers({ claims: person(`ask-${run}@example.com`) });
    await signIn();
    expect(lastStart.origin + lastStart.pathname).toBe("https://auth.openai.com/api/accounts/authorize");
    const q = lastStart.searchParams;
    expect(q.get("client_id")).toBe(CLIENT);
    expect(q.get("scope")).toBe("openid profile email");
    expect(q.get("redirect_uri")).toBe(`${base}/api/auth/callback/chatgpt`);
    expect(q.get("code_challenge_method")).toBe("S256");
    // The verifier sent later is the one whose challenge was sent first.
    const { createHash } = await import("node:crypto");
    const verifier = exchange!.body.get("code_verifier")!;
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(q.get("code_challenge"));
    expect(q.get("nonce")).not.toBe(q.get("code_challenge"));
    // The secret goes in the header only, each half form-encoded.
    expect(exchange!.body.has("client_secret")).toBe(false);
    const [id, secret] = Buffer.from(exchange!.headers.get("authorization")!.slice(6), "base64").toString().split(":");
    expect(id).toBe(CLIENT);
    expect(new URLSearchParams(`v=${secret}`).get("v")).toBe(SECRET);
  });

  it("a new person gets an account, handed to the app; nothing of OpenAI's is kept", async () => {
    const email = `new-${run}@example.com`;
    openaiAnswers({ claims: person(email) });
    const loc = await signIn();
    expect(loc.pathname).toBe("/api/desktop-auth/finish");
    expect(errorOf(loc)).toBeNull();
    const [row, ...more] = await waysIn(email);
    expect(more).toEqual([]);
    expect(row).toMatchObject({ providerId: "chatgpt", accountId: `sub-${email}`, emailVerified: true, name: "Pat Person", image: null });
    expect([row!.idToken, row!.accessToken, row!.refreshToken]).toEqual([null, null, null]);

    const { desktopOauthRoutes, DESKTOP_FLOW_COOKIE, flowCookieValue } = await import("../src/http/routes/desktop-oauth.js");
    const flow = `${DESKTOP_FLOW_COOKIE}=${flowCookieValue(loopback)}`;
    const hop = await desktopOauthRoutes.request(`/desktop-auth/finish${loc.search}`, { headers: { cookie: `${lastCookies}; ${flow}` } });
    const code = new URL(hop.headers.get("location")!).searchParams.get("code")!;
    const ex = await desktopOauthRoutes.request("/desktop-auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(((await ex.json()) as { user: unknown }).user).toEqual({ id: row!.userId, email });
  });

  it("the same person again, even after changing their address at OpenAI, lands in the same account", async () => {
    const email = `again-${run}@example.com`;
    openaiAnswers({ claims: person(email) });
    await signIn();
    vi.restoreAllMocks();
    const moved = `moved-${run}@example.com`;
    openaiAnswers({ claims: person(moved, { sub: `sub-${email}` }) });
    expect(errorOf(await signIn())).toBeNull();
    const rows = await waysIn(email);
    expect(rows.length).toBe(1);
    expect(rows[0]!.idToken).toBeNull();
    expect(await waysIn(moved)).toEqual([]);
  });

  it("joins an existing account with the same confirmed address, password kept", async () => {
    const email = `joins-${run}@example.com`;
    const id = await passwordAccount(email, true);
    openaiAnswers({ claims: person(email.toUpperCase()) });
    expect(errorOf(await signIn())).toBeNull();
    const rows = await waysIn(email);
    expect(rows.map((r) => r.providerId)).toEqual(["chatgpt", "credential"]);
    expect(new Set(rows.map((r) => r.userId))).toEqual(new Set([id]));
  });

  it("joining an account whose address was never confirmed removes the password someone set", async () => {
    const email = `squatted-${run}@example.com`;
    await passwordAccount(email);
    openaiAnswers({ claims: person(email) });
    expect(errorOf(await signIn())).toBeNull();
    expect((await waysIn(email)).map((r) => r.providerId)).toEqual(["chatgpt"]);
  });

  it("an address OpenAI has not confirmed is refused: no new account, no joining", async () => {
    for (const [i, says] of ([false, undefined, "true", 1, null] as unknown[]).entries()) {
      const theirs = `victim-${i}-${run}@example.com`;
      await passwordAccount(theirs, true);
      openaiAnswers({ claims: person(theirs, { email_verified: says }) });
      expect(errorOf(await signIn())).toBe("email_not_found");
      expect((await waysIn(theirs)).map((r) => r.providerId)).toEqual(["credential"]);
      vi.restoreAllMocks();
      const nobodys = `nobody-${i}-${run}@example.com`;
      openaiAnswers({ claims: person(nobodys, { email_verified: says }) });
      expect(errorOf(await signIn())).toBe("email_not_found");
      expect(await waysIn(nobodys)).toEqual([]);
      vi.restoreAllMocks();
    }
    openaiAnswers({ claims: person("x", { email: undefined }) });
    expect(errorOf(await signIn())).toBe("email_not_found");
  });

  it("refuses a token that is not OpenAI's answer to this very sign-in", async () => {
    const email = `forged-${run}@example.com`;
    await passwordAccount(email, true);
    const past = Math.floor(Date.now() / 1000) - 7200;
    const bad: Record<string, Answer> = {
      "another key": { claims: person(email), signWith: strangerKey },
      unsigned: { claims: person(email), unsigned: true },
      "another issuer": { claims: person(email, { iss: "https://auth.openai.com.example.com" }) },
      "another app's token": { claims: person(email, { aud: ["oaiapp_other"] }) },
      expired: { claims: person(email, { iat: past, exp: past + 60 }) },
      "another sign-in's nonce": { claims: person(email, { nonce: "someone-elses" }) },
      "no nonce": { claims: person(email, { nonce: undefined }) },
      "no subject": { claims: person(email, { sub: undefined }) },
      "blank subject": { claims: person(email, { sub: " " }) },
      "code refused": { claims: person(email), status: 400 },
    };
    for (const [name, answer] of Object.entries(bad)) {
      openaiAnswers(answer);
      expect(errorOf(await signIn()), name).toBe("invalid_code");
      vi.restoreAllMocks();
    }
    expect((await waysIn(email)).map((r) => r.providerId)).toEqual(["credential"]);
  });

  it("an ID token posted straight to the server is refused, however real", async () => {
    const now = Math.floor(Date.now() / 1000);
    const email = `posted-${run}@example.com`;
    const token = await new SignJWT({ ...person(email), iss: "https://auth.openai.com", aud: CLIENT, iat: now, exp: now + 600 })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .sign(key);
    openaiAnswers({ claims: {} });
    const res = await authMod.auth.handler(
      new Request(`${base}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ provider: "chatgpt", idToken: { token } }),
      }),
    );
    expect(res.status).toBe(404);
    expect(await waysIn(email)).toEqual([]);
  });

  it("saying No on OpenAI's page comes back as access_denied", async () => {
    openaiAnswers({ claims: person("never@example.com") });
    expect(errorOf(await signIn({ query: (s) => `error=access_denied&state=${encodeURIComponent(s)}` }))).toBe("access_denied");
  });

  it("on a page in the browser, only the browser that started it is signed in", async () => {
    const page = `${base}/oauth/login?client_id=c`;
    const email = `browser-${run}@example.com`;
    openaiAnswers({ claims: person(email) });
    expect(errorOf(await signIn({ callbackURL: page }))).toBe("state_mismatch");
    expect(await waysIn(email)).toEqual([]);
    expect(errorOf(await signIn({ callbackURL: page, cookies: true }))).toBeNull();
    expect((await waysIn(email)).length).toBe(1);
  });

  it("the app is told about it, its start route takes it, and the pages show it", async () => {
    const { desktopOauthRoutes } = await import("../src/http/routes/desktop-oauth.js");
    expect(await (await desktopOauthRoutes.request("/auth-methods")).json()).toMatchObject({ chatgpt: true, google: false, microsoft: false });
    const go = (p: string) => desktopOauthRoutes.request(`/desktop-auth/begin?provider=${p}&redirect=${encodeURIComponent(loopback)}`);
    const res = await go("chatgpt");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("https://auth.openai.com/api/accounts/authorize?");
    for (const p of ["google", "microsoft", "constructor", "__proto__", ""]) expect((await go(p)).status, p).toBe(400);
    const { signInBody } = await import("../src/http/sign-in-form.js");
    const html = signInBody({ subHtml: "", footHtml: "", afterUrl: base, retryUrl: base, refusedMessage: null });
    expect(html).toContain("Continue with ChatGPT");
    expect(html).toContain("data-oai-siwc-button");
    expect(html).not.toContain("Continue with Google");
  });
});

describe("a server's own setup", () => {
  it("a public client (no secret) sends none", async () => {
    const { chatgptSignIn, nonceFor } = await import("../src/auth/chatgpt-provider.js");
    const provider = (chatgptSignIn({ clientId: CLIENT }).init({ socialProviders: [] } as never) as unknown as {
      context: { socialProviders: { validateAuthorizationCode: (p: object) => Promise<{ raw: JWTPayload }> }[] };
    }).context.socialProviders[0]!;
    nonce = nonceFor("v".repeat(64));
    openaiAnswers({ claims: person("public@example.com") });
    const got = await provider.validateAuthorizationCode({ code: "c", codeVerifier: "v".repeat(64), redirectURI: "https://x/cb" });
    expect(got.raw.email).toBe("public@example.com");
    expect(exchange!.headers.has("authorization")).toBe(false);
    expect(exchange!.body.get("client_id")).toBe(CLIENT);
  });

  it("without a client id it is off everywhere", async () => {
    vi.stubEnv("CHATGPT_CLIENT_ID", "");
    vi.resetModules();
    const { desktopOauthRoutes } = await import("../src/http/routes/desktop-oauth.js");
    expect(await (await desktopOauthRoutes.request("/auth-methods")).json()).toMatchObject({ chatgpt: false });
    const res = await desktopOauthRoutes.request(`/desktop-auth/begin?provider=chatgpt&redirect=${encodeURIComponent(loopback)}`);
    expect(res.status).toBe(400);
    const { signInBody } = await import("../src/http/sign-in-form.js");
    expect(signInBody({ subHtml: "", footHtml: "", afterUrl: base, retryUrl: base, refusedMessage: null })).not.toContain("ChatGPT");
  });
});
