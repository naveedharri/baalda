// SPDX-License-Identifier: Apache-2.0
/**
 * Wrong join codes are limited, so nobody can try codes until one opens some
 * vault. Counted per account and per internet address; a right code never
 * counts. Kept in memory: one server process, and a restart only forgives.
 */
export const WRONG_PER_ACCOUNT = 10;
export const WRONG_PER_ADDRESS = 30;
export const WINDOW_MS = 15 * 60_000;

const wrong = new Map<string, number[]>();

function recent(key: string, now: number): number[] {
  const stamps = (wrong.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  if (stamps.length) wrong.set(key, stamps);
  else wrong.delete(key);
  return stamps;
}

function keys(userId: string, ip: string | null): Array<[string, number]> {
  const out: Array<[string, number]> = [[`u:${userId}`, WRONG_PER_ACCOUNT]];
  if (ip) out.push([`ip:${ip}`, WRONG_PER_ADDRESS]);
  return out;
}

/** Seconds until this caller may try another code, or 0. */
export function joinCodeWaitSeconds(userId: string, ip: string | null, now = Date.now()): number {
  let wait = 0;
  for (const [key, max] of keys(userId, ip)) {
    const stamps = recent(key, now);
    if (stamps.length >= max) wait = Math.max(wait, Math.ceil((stamps[stamps.length - max] + WINDOW_MS - now) / 1000));
  }
  return wait;
}

export function recordWrongJoinCode(userId: string, ip: string | null, now = Date.now()): void {
  for (const [key] of keys(userId, ip)) wrong.set(key, [...recent(key, now), now]);
  if (wrong.size > 50_000) for (const k of [...wrong.keys()]) recent(k, now);
}

/** The caller's address as the edge saw it (as Better Auth's limiter reads it). */
export function callerAddress(headers: Headers): string | null {
  const real = headers.get("x-real-ip")?.trim();
  if (real) return real;
  const fwd = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return fwd || null;
}

export function __resetJoinCodeGuard(): void {
  wrong.clear();
}
