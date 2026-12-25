// SPDX-License-Identifier: Apache-2.0
import { APIError } from "better-auth/api";
import { config } from "../config.js";
import { loopbackTarget } from "./loopback.js";

/**
 * Ties a Google/Microsoft sign-in to the browser that started it.
 *
 * Better Auth's own check (the signed `state` cookie) is off in auth.ts,
 * because older desktop apps start the sign-in from their own window and the
 * provider sends the browser back without that cookie. Off for everyone, a
 * person could start a sign-in as themselves, stop before the provider sends
 * them back, and get someone else's browser to open that address: that browser
 * would then be signed in as them (what it does next lands in their account).
 *
 * So the check is made here instead, for every sign-in except one that hands
 * over to the desktop app (`/api/desktop-auth/finish`): that page already
 * refuses to pass a sign-in to an app unless this browser started it there,
 * and otherwise asks, naming the account.
 */
type HookCtx = {
  path?: string;
  query?: Record<string, unknown> | undefined;
  body?: unknown;
  getSignedCookie: (name: string, secret: string) => Promise<string | null | false | undefined>;
  redirect: (url: string) => unknown;
  context: {
    secret: string;
    createAuthCookie: (name: string) => { name: string };
    internalAdapter: { findVerificationValue: (id: string) => Promise<{ value: string } | null | undefined> };
  };
};

const DESKTOP_FINISH = "/api/desktop-auth/finish";

function handsToDesktop(callbackURL: unknown): boolean {
  if (typeof callbackURL !== "string") return false;
  try {
    const u = new URL(callbackURL, config.betterAuthUrl);
    if (u.origin !== new URL(config.betterAuthUrl).origin || u.pathname !== DESKTOP_FINISH) return false;
    // Only an address that page really hands over to: anything it would turn
    // away, or answer with an error, leaves this browser signed in as is.
    const to = u.searchParams.getAll("redirect");
    return to.length === 1 && loopbackTarget(to[0]!) !== null && !u.searchParams.has("error");
  } catch {
    return false;
  }
}

export async function oauthStateBoundBefore(ctx: HookCtx): Promise<void> {
  if (!ctx.path?.startsWith("/callback/")) return;
  const fromBody = ctx.body && typeof ctx.body === "object" ? (ctx.body as Record<string, unknown>).state : undefined;
  const state = typeof ctx.query?.state === "string" ? ctx.query.state : typeof fromBody === "string" ? fromBody : null;
  // No state, or one never issued: Better Auth refuses it itself.
  if (!state) return;
  const row = await ctx.context.internalAdapter.findVerificationValue(state);
  if (!row) return;
  let data: { callbackURL?: unknown; errorURL?: unknown } = {};
  try {
    data = JSON.parse(row.value) as { callbackURL?: unknown; errorURL?: unknown };
  } catch {
    return;
  }
  // Every place the callback may send the browser must be the hand-off page,
  // or a sign-in could name it for the check and send a new account elsewhere.
  const d = data as { callbackURL?: unknown; newUserURL?: unknown };
  if (handsToDesktop(d.callbackURL) && (d.newUserURL === undefined || d.newUserURL === null || handsToDesktop(d.newUserURL))) return;
  const cookie = await ctx.getSignedCookie(ctx.context.createAuthCookie("state").name, ctx.context.secret);
  if (cookie && cookie === state) return;
  // Back to the page that started it, which says to start again (both URLs
  // were checked against the trusted origins when the sign-in started). It
  // also catches an honest sign-in that took longer than the cookie lives.
  const back = typeof data.errorURL === "string" ? data.errorURL : typeof data.callbackURL === "string" ? data.callbackURL : null;
  if (back) {
    try {
      const u = new URL(back, config.betterAuthUrl);
      u.searchParams.set("error", "state_mismatch");
      throw ctx.redirect(u.toString());
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
    }
  }
  throw new APIError("FORBIDDEN", {
    code: "state_mismatch",
    message: "This sign-in was started in another browser. Start it again here.",
  });
}
