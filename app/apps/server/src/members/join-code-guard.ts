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

/**
 * Count this attempt as wrong NOW, before the code is looked up, and hand back
 * what takes it back once the code turns out right. Checked and counted in the
 * same tick: counted only after the lookup, every request already in flight
 * passed the check, so parallel guesses were never limited.
 */
export function reserveJoinCodeAttempt(userId: string, ip: string | null, now = Date.now()): () => void {
  recordWrongJoinCode(userId, ip, now);
  return () => {
    for (const [key] of keys(userId, ip)) {
      const stamps = wrong.get(key);
      if (!stamps) continue;
      const at = stamps.lastIndexOf(now);
      if (at >= 0) stamps.splice(at, 1);
      if (stamps.length === 0) wrong.delete(key);
    }
  };
}

export function recordWrongJoinCode(userId: string, ip: string | null, now = Date.now()): void {
  for (const [key] of keys(userId, ip)) wrong.set(key, [...recent(key, now), now]);
  if (wrong.size > 50_000) for (const k of [...wrong.keys()]) recent(k, now);
}

/**
 * The caller's address as the edge saw it (as Better Auth's limiter reads it):
 * `x-real-ip`, which the platform edge sets, else the LAST `x-forwarded-for`
 * entry, the one the nearest proxy added. The first entry is whatever the
 * caller wrote, so it could name any address (or someone else's, to lock
 * them out).
 */
export function callerAddress(headers: Headers): string | null {
  const real = headers.get("x-real-ip")?.trim();
  if (real) return real;
  const hops = (headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return hops[hops.length - 1] ?? null;
}

export function __resetJoinCodeGuard(): void {
  wrong.clear();
}
