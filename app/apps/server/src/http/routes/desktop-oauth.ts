import { createHmac, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { auth, chatgptEnabled, googleEnabled, microsoftEnabled } from "../../auth/auth.js";
import { loopbackTarget } from "../../auth/loopback.js";
import { config } from "../../config.js";
import { emailEnabled } from "../../email/mailer.js";
import { mintDesktopCode, redeemDesktopCode } from "../../tokens/desktop-code.js";
import { bugReportsEnabled } from "./bug-reports.js";

/**
 * Desktop Google sign-in handoff (spec 04 §7).
 *
 * These live OUTSIDE `/api/auth/*` on purpose: Better Auth owns that prefix via
 * a catch-all, so a route under it would be shadowed. The flow:
 *
 *   1. App binds a loopback listener and POSTs /api/auth/sign-in/social with
 *      callbackURL = `<server>/api/desktop-auth/finish?redirect=http://127.0.0.1:<port>/cb`.
 *   2. System browser does the Google/Microsoft consent → Better Auth callback
 *      creates the session (cookie on this origin) and redirects to `finish`.
 *      The app passes the same `finish` URL as `errorCallbackURL`, so a refused
 *      sign-in arrives there with `?error=<code>` and is forwarded to the app,
 *      instead of stranding the browser on Better Auth's error page while the
 *      app waits out its timeout.
 *   3. `finish` reads that session, mints a one-time code, and 302s to the
 *      app's loopback URL with `?code=…` (or `?error=…`).
 *   4. App redeems the code at `exchange` for the bearer token + user, then
 *      stores the token in the OS keychain exactly like an email/password login.
 */
export const desktopOauthRoutes = new Hono();

/**
 * Which sign-in methods this server offers. Email+password sign-in is always
 * on; `passwordSignUp` is off under DISABLE_PASSWORD_SIGNUP; `signUpDomains`
 * lists SIGNUP_EMAIL_DOMAINS (null = any address). Google,
 * Microsoft and ChatGPT are on only when the server has their OAuth creds. The desktop uses
 * this to decide which "Continue with …" buttons and tabs to render.
 *
 * `passwordReset` / `invitationEmail` (issue #99) are both simply "can this
 * server send email" — kept as two flags so the client keys off the one it
 * needs (a "Forgot password?" link; "Invitation emailed" vs "copy this link").
 */
desktopOauthRoutes.get("/auth-methods", (c) => {
  const email = emailEnabled();
  return c.json({
    emailPassword: true,
    passwordSignUp: !config.disablePasswordSignup,
    // SIGNUP_EMAIL_DOMAINS (#447): the domains a new account's address must be
    // at, or null when anyone may sign up. Shown under Sign up.
    signUpDomains: config.signupEmailDomains,
    google: googleEnabled,
    microsoft: microsoftEnabled,
    chatgpt: chatgptEnabled,
    passwordReset: email,
    invitationEmail: email,
    // Email on AND an operator inbox (BUG_REPORT_EMAIL) — the desktop shows
    // its "Report a bug" button only when this is true.
    bugReport: bugReportsEnabled(),
  });
});

/** Better Auth's error codes are short snake_case (`email_doesn't_match` has
 *  an apostrophe); anything else becomes `unknown`. */
export function safeErrorCode(raw: string): string {
  const code = raw.trim().toLowerCase();
  return /^[a-z_']{1,64}$/.test(code) ? code : "unknown";
}

/**
 * A sign-in made in this flow is minutes old when the browser lands here. An
 * older one is a session the browser kept from before (a connector login, an
 * earlier sign-in); any web page could send the browser here with some other
 * program's port, and that program would get the account. Such a session is
 * handed over only after the person clicks Continue on this page.
 */
export const FRESH_SIGN_IN_MS = 10 * 60_000;

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

/** The "Continue with …" sign-ins this server offers, by the id the app sends. */
const OFFERED: Record<string, { on: boolean; label: string }> = {
  google: { on: googleEnabled, label: "Google" },
  microsoft: { on: microsoftEnabled, label: "Microsoft" },
  chatgpt: { on: chatgptEnabled, label: "ChatGPT" },
};

function offeredSignIns(): string {
  const on = Object.values(OFFERED).filter((p) => p.on);
  return on.length === 0
    ? "a <em>Continue with…</em> button"
    : on.map((p) => `<em>Continue with ${p.label}</em>`).join(" or ");
}

function confirmPage(target: URL, email: string, handle: string | null = null): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Sign in to Baalda</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222}
button{font:inherit;padding:.6rem 1.2rem;border-radius:8px;border:0;background:#222;color:#fff;cursor:pointer}</style></head>
<body><h1>Sign in to the Baalda app?</h1>
<p>A program on this computer asks to sign in as <strong>${esc(email)}</strong>.</p>
<p>Continue only if you just clicked ${offeredSignIns()} in the Baalda app. If you did not, close this page.</p>
<form method="post" action="/api/desktop-auth/finish">
<input type="hidden" name="redirect" value="${esc(target.toString())}">${handle ? `
<input type="hidden" name="handle" value="${esc(handle)}">` : ""}
<button type="submit">Continue</button></form></body></html>`;
}

/** Only a form posted from this server's own page counts as the click. */
function postedFromHere(origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    return new URL(origin).origin === new URL(config.betterAuthUrl).origin;
  } catch {
    return false;
  }
}

/**
 * Ties a sign-in to the browser that started it. The app opens
 * `/desktop-auth/begin` in the browser, which sets this cookie (naming the
 * app's loopback address) and goes on to the provider. At `finish`, only a
 * browser carrying it for that same address is handed over without a click;
 * a page that merely sends the browser to `finish` with some other program's
 * port meets the Continue page, however fresh the session.
 */
export const DESKTOP_FLOW_COOKIE = "baalda_desktop_flow";
export const DESKTOP_AUTH_BEGIN_FEATURE = "desktop-auth-begin";

function flowMac(redirect: string, exp: number): string {
  return createHmac("sha256", config.jwtSecret).update(`desktop-flow\0${redirect}\0${exp}`).digest("base64url");
}

export function flowCookieValue(redirect: string): string {
  const exp = Date.now() + FRESH_SIGN_IN_MS;
  return `${exp}.${flowMac(redirect, exp)}`;
}

/** Did this browser start a sign-in for exactly this loopback address? */
export function flowCookieMatches(value: string | undefined, redirect: string): boolean {
  if (!value) return false;
  const dot = value.indexOf(".");
  const exp = Number(value.slice(0, dot));
  if (dot < 1 || !Number.isFinite(exp) || exp < Date.now()) return false;
  const want = Buffer.from(flowMac(redirect, exp));
  const got = Buffer.from(value.slice(dot + 1));
  return want.length === got.length && timingSafeEqual(want, got);
}

desktopOauthRoutes.get("/desktop-auth/begin", async (c) => {
  const target = loopbackTarget(c.req.query("redirect") ?? "");
  if (!target) return c.text("Invalid redirect target", 400);
  const provider = c.req.query("provider");
  if (!provider || !Object.hasOwn(OFFERED, provider) || !OFFERED[provider]!.on) {
    return c.text("Unknown sign-in provider", 400);
  }
  const finish = `${config.betterAuthUrl}/api/desktop-auth/finish?redirect=${encodeURIComponent(target.toString())}`;
  const started = (await auth.api.signInSocial({
    body: { provider, callbackURL: finish, errorCallbackURL: finish },
    headers: c.req.raw.headers,
    asResponse: true,
  })) as Response;
  const body = (await started.json().catch(() => null)) as { url?: string } | null;
  if (!started.ok || !body?.url) return c.text("Sign-in could not start", 502);
  for (const cookie of started.headers.getSetCookie?.() ?? []) c.header("Set-Cookie", cookie, { append: true });
  // Opened by a program, a browser says `none`; sent here by a web page, it
  // names that. Such a page may have picked the address, so the person is asked
  // at the end (no cookie: `finish` shows Continue and keeps no sign-in).
  const openedBy = c.req.header("sec-fetch-site");
  if (openedBy === undefined || openedBy === "none") {
    setCookie(c, DESKTOP_FLOW_COOKIE, flowCookieValue(target.toString()), {
      path: "/api/desktop-auth",
      httpOnly: true,
      sameSite: "Lax",
      secure: config.betterAuthUrl.startsWith("https:"),
      maxAge: FRESH_SIGN_IN_MS / 1000,
    });
  } else {
    deleteCookie(c, DESKTOP_FLOW_COOKIE, { path: "/api/desktop-auth" });
  }
  c.header("Cache-Control", "no-store");
  return c.redirect(body.url);
});

desktopOauthRoutes.post("/desktop-auth/finish", async (c) => {
  if (!postedFromHere(c.req.header("origin"))) return c.text("Forbidden", 403);
  const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
  const target = loopbackTarget(typeof form.redirect === "string" ? form.redirect : "");
  if (!target) return c.text("Invalid redirect target", 400);
  // A sign-in this browser did not start here: the page carried it, not the
  // browser's cookie (see the GET below).
  if (typeof form.handle === "string" && form.handle) {
    const held = redeemDesktopCode(form.handle);
    if (!held) {
      target.searchParams.set("error", "no_session");
      return c.redirect(target.toString());
    }
    target.searchParams.set("code", mintDesktopCode(held));
    return c.redirect(target.toString());
  }
  const result = await auth.api.getSession({ headers: c.req.raw.headers });
  const token = (result?.session as { token?: string } | undefined)?.token;
  if (!result?.user || !token) {
    target.searchParams.set("error", "no_session");
    return c.redirect(target.toString());
  }
  target.searchParams.set("code", mintDesktopCode({ token, userId: result.user.id, email: result.user.email }));
  return c.redirect(target.toString());
});

desktopOauthRoutes.get("/desktop-auth/finish", async (c) => {
  const target = loopbackTarget(c.req.query("redirect") ?? "");
  if (!target) return c.text("Invalid redirect target", 400);

  // Better Auth refused the sign-in (account_not_linked, signup_disabled,
  // email_not_found, access_denied…). Pass its code on, reduced to a safe
  // token; the app turns it into words.
  const refused = c.req.query("error");
  if (refused !== undefined) {
    target.searchParams.set("error", safeErrorCode(refused));
    return c.redirect(target.toString());
  }

  const result = await auth.api.getSession({ headers: c.req.raw.headers });
  const token = (result?.session as { token?: string } | undefined)?.token;

  if (!result?.user || !token) {
    target.searchParams.set("error", "no_session");
    return c.redirect(target.toString());
  }
  const createdAt = new Date((result.session as { createdAt?: string | Date }).createdAt ?? 0).getTime();
  const startedHere = flowCookieMatches(getCookie(c, DESKTOP_FLOW_COOKIE), target.toString());
  const fresh = Date.now() - createdAt < FRESH_SIGN_IN_MS;
  if (!startedHere && fresh) {
    // A sign-in made just now that this browser did not start through
    // `begin`: an older app starting it from its own window, or someone who
    // started a sign-in as themselves and got this browser to finish it. The
    // browser must not stay signed in as that account (what it did next would
    // land there), so its cookie goes now; the Continue page carries the
    // sign-in instead, for ten minutes, once.
    const ctx = await auth.$context;
    for (const cookie of [ctx.authCookies.sessionToken, ctx.authCookies.sessionData, ctx.authCookies.dontRememberToken]) {
      if (!cookie) continue;
      const o = cookie.attributes ?? {};
      deleteCookie(c, cookie.name, { path: o.path ?? "/", secure: o.secure, domain: o.domain, sameSite: o.sameSite as "Lax" | undefined });
    }
    const handle = mintDesktopCode({ token, userId: result.user.id, email: result.user.email }, FRESH_SIGN_IN_MS);
    c.header("Cache-Control", "no-store");
    return c.html(confirmPage(target, result.user.email, handle));
  }
  if (!startedHere || !fresh) {
    c.header("Cache-Control", "no-store");
    return c.html(confirmPage(target, result.user.email));
  }

  deleteCookie(c, DESKTOP_FLOW_COOKIE, { path: "/api/desktop-auth" });
  const code = mintDesktopCode({
    token,
    userId: result.user.id,
    email: result.user.email,
  });
  target.searchParams.set("code", code);
  return c.redirect(target.toString());
});

desktopOauthRoutes.post("/desktop-auth/exchange", async (c) => {
  let body: { code?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const code = body.code;
  if (typeof code !== "string" || code.length === 0) {
    return c.json({ error: "code is required" }, 400);
  }

  const redeemed = redeemDesktopCode(code);
  if (!redeemed) return c.json({ error: "Invalid or expired code" }, 400);

  return c.json({
    token: redeemed.token,
    user: { id: redeemed.userId, email: redeemed.email },
  });
});
