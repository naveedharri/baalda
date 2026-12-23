// SPDX-License-Identifier: Apache-2.0
import { APIError } from "better-auth/api";
import { config } from "../config.js";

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
    return u.origin === new URL(config.betterAuthUrl).origin && u.pathname === DESKTOP_FINISH;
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
  let data: { callbackURL?: unknown } = {};
  try {
    data = JSON.parse(row.value) as { callbackURL?: unknown };
  } catch {
    return;
  }
  if (handsToDesktop(data.callbackURL)) return;
  const cookie = await ctx.getSignedCookie(ctx.context.createAuthCookie("state").name, ctx.context.secret);
  if (cookie && cookie === state) return;
  throw new APIError("FORBIDDEN", {
    code: "state_mismatch",
    message: "This sign-in was started in another browser. Start it again here.",
  });
}
