import { Hono } from "hono";
import { auth, googleEnabled, microsoftEnabled } from "../../auth/auth.js";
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
 * lists SIGNUP_EMAIL_DOMAINS (null = any address). Google and
 * Microsoft are on only when the server has their OAuth creds. The desktop uses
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
    passwordReset: email,
    invitationEmail: email,
    // Email on AND an operator inbox (BUG_REPORT_EMAIL) — the desktop shows
    // its "Report a bug" button only when this is true.
    bugReport: bugReportsEnabled(),
  });
});

/**
 * Only ever redirect back to a loopback address — this endpoint hands out a
 * session-bearing code, so it must never become an open redirector.
 */
function loopbackTarget(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return null;
  return url;
}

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

function confirmPage(target: URL, email: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Sign in to Baalda</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222}
button{font:inherit;padding:.6rem 1.2rem;border-radius:8px;border:0;background:#222;color:#fff;cursor:pointer}</style></head>
<body><h1>Sign in to the Baalda app?</h1>
<p>A program on this computer asks to sign in as <strong>${esc(email)}</strong>.</p>
<p>Continue only if you just clicked <em>Continue with Google</em> or <em>Continue with Microsoft</em> in the Baalda app. If you did not, close this page.</p>
<form method="post" action="/api/desktop-auth/finish">
<input type="hidden" name="redirect" value="${esc(target.toString())}">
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

desktopOauthRoutes.post("/desktop-auth/finish", async (c) => {
  if (!postedFromHere(c.req.header("origin"))) return c.text("Forbidden", 403);
  const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
  const target = loopbackTarget(typeof form.redirect === "string" ? form.redirect : "");
  if (!target) return c.text("Invalid redirect target", 400);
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
  if (!(Date.now() - createdAt < FRESH_SIGN_IN_MS)) {
    c.header("Cache-Control", "no-store");
    return c.html(confirmPage(target, result.user.email));
  }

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
