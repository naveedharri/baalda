// SPDX-License-Identifier: Apache-2.0
/**
 * Signing in the Baalda command line (`baalda login`): it asks for a short
 * code, the person approves that code in a browser (`/device`) or in the app,
 * and the command line collects an ordinary sign-in (Better Auth's
 * device-authorization plugin). This file holds what the plugin doesn't: the
 * off switch, limits on asking for codes and on typing them, and clearing
 * codes nobody collected.
 */
import { APIError } from "better-auth/api";
import type pg from "pg";
import { callerAddress } from "../members/join-code-guard.js";

export const CLI_SIGN_IN_FEATURE = "cli-sign-in";
/** The one client the plugin accepts. */
export const CLI_CLIENT_ID = "baalda-cli";
export const CODE_MINUTES = 10;
export const POLL_SECONDS = 5;

/** `CLI_SIGN_IN=off` turns it off (read live). On by default. */
export function cliSignInOn(): boolean {
  const v = (process.env.CLI_SIGN_IN ?? "").trim().toLowerCase();
  return !(v === "off" || v === "0" || v === "false");
}

/** Per internet address in `WINDOW_MS`: codes asked for, codes looked up. */
export const CODES_PER_ADDRESS = 10;
export const LOOKUPS_PER_ADDRESS = 30;
/**
 * A server with no proxy in front names no address: then everyone would share
 * one per-address count, and ten `baalda login`s anywhere would lock out
 * every other one for 15 minutes. Without an address only this server-wide
 * ceiling on new codes applies (it bounds the rows a flood can write).
 */
export const CODES_SERVER_WIDE = 600;
const WINDOW_MS = 15 * 60_000;
const seen = new Map<string, number[]>();

function take(key: string, max: number, now: number): number {
  const stamps = (seen.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  if (stamps.length >= max) {
    seen.set(key, stamps);
    return Math.ceil((stamps[stamps.length - max] + WINDOW_MS - now) / 1000);
  }
  stamps.push(now);
  seen.set(key, stamps);
  if (seen.size > 50_000) {
    for (const [k, v] of seen) if (!v.some((t) => now - t < WINDOW_MS)) seen.delete(k);
  }
  return 0;
}

/**
 * Codes this person looked at or allowed that no command line has collected
 * yet: they end with the sign-ins they were allowed from. Run after those are
 * gone, so none can allow another one.
 */
export async function dropUserCliCodes(db: Pick<pg.Pool, "query">, userId: string): Promise<void> {
  await db.query(`DELETE FROM "deviceCode" WHERE "userId" = $1`, [userId]);
}

export function __resetCliSignIn(): void {
  seen.clear();
}

/** The plugin's endpoints, as Better Auth names them in hooks. */
function isDevicePath(path: string | undefined): boolean {
  return path === "/device" || (path?.startsWith("/device/") ?? false);
}

/**
 * Better Auth `before` hook: refuse when switched off, limit asking for codes
 * and looking codes up by internet address. Collecting (`/device/token`) is
 * limited by the plugin itself (one try per interval per code).
 */
export async function cliSignInBefore(
  ctx: { path?: string; headers?: Headers; request?: Request },
  db: Pick<pg.Pool, "query">,
): Promise<void> {
  if (!isDevicePath(ctx.path)) return;
  if (!cliSignInOn()) {
    throw new APIError("FORBIDDEN", {
      error: "cli_sign_in_off",
      message: "Signing in the command line is turned off on this server.",
    });
  }
  const headers = ctx.headers ?? ctx.request?.headers;
  const ip = headers ? callerAddress(headers) : null;
  const now = Date.now();
  let wait = 0;
  if (ctx.path === "/device/code") {
    wait = ip ? take(`code:${ip}`, CODES_PER_ADDRESS, now) : take("code:*", CODES_SERVER_WIDE, now);
    // Codes nobody collected: cleared here, when someone asks for a new one.
    if (!wait) {
      await db
        .query(`DELETE FROM "deviceCode" WHERE "expiresAt" < now() - interval '1 hour'`)
        .catch(() => undefined);
    }
  } else if (ctx.path === "/device" && ip) {
    // Without an address there is no count: a code is 8 letters and numbers,
    // out of reach of guessing, and allowing one takes a signed-in person.
    wait = take(`look:${ip}`, LOOKUPS_PER_ADDRESS, now);
  }
  if (wait) {
    throw new APIError("TOO_MANY_REQUESTS", {
      error: "rate_limited",
      message: "Too many tries. Wait a few minutes and try again.",
    }, { "Retry-After": String(wait) });
  }
}
