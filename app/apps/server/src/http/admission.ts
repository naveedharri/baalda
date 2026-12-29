// SPDX-License-Identifier: Apache-2.0
import type { Context, MiddlewareHandler } from "hono";
import { createHash, createHmac } from "node:crypto";
import { config } from "../config.js";
import { inc } from "../metrics/sync-metrics.js";
import { callerAddress } from "../members/join-code-guard.js";

/**
 * A bound on the requests that can each hold a lot of memory and database
 * time at once: vault listings, access checks and MCP calls, so they cannot
 * pile up without limit, each holding its own rows and id sets.
 *
 * Up to {@link HEAVY_SLOTS} run at once. Others wait their turn, in order, for
 * up to {@link HEAVY_WAIT_MS} (a vault listing) or {@link HEAVY_SHORT_WAIT_MS}
 * (an access check or MCP call, whose callers give up sooner); a waiting
 * request holds almost nothing, and one whose caller hangs up leaves the line
 * at once, so the line never fills with requests nobody waits for. Only
 * when the wait would be longer, or {@link HEAVY_QUEUE_MAX} are already
 * waiting, is it answered 503 `server_busy` with `Retry-After`: a desktop's
 * listing failing changes nothing on disk, and its next pull asks again.
 * Light requests (sign-in, keys, sync tokens, health) never wait here.
 *
 * The line is long on purpose: a desktop whose FIRST sync is refused (0.1.120
 * and older) stays off until it is restarted, so a busy moment should slow a
 * listing down, not turn it away. The wait stays under the desktop's 120 s
 * listing limit. Only the running requests hold rows and id sets.
 */
export const HEAVY_SLOTS = 24;
export const HEAVY_QUEUE_MAX = 5_000;
export const HEAVY_WAIT_MS = 90_000;
/** The desktop gives up on an access check after 30 s (`ACCESS_CHECK_TIMEOUT_MS`). */
export const HEAVY_SHORT_WAIT_MS = 20_000;
const RETRY_AFTER_S = 5;
/**
 * Most slots one caller (one sign-in or token) holds at once. More of its
 * requests wait in the same line, so one caller can't take every slot and
 * leave everyone else to wait out their turn. A desktop's listings at launch
 * fit well under it.
 */
export const HEAVY_PER_CALLER = 8;

/** Most requests one caller has waiting: past it, its own are refused, not
 *  everyone else's once the shared line is full. */
export const HEAVY_WAITING_PER_CALLER = 200;

/**
 * `byRoute`: the route takes its own turn ({@link takeHeavyTurn}) once it knows
 * who is asking and has read the body, so a body sent slowly holds no slot and
 * nobody unknown gets one.
 */
const HEAVY: Array<[method: string, pattern: RegExp, waitMs: number, byRoute?: true]> = [
  ["GET", /^\/api\/(notes|folders|files)\/?$/, HEAVY_WAIT_MS],
  ["GET", /^\/api\/vaults\/[^/]+\/(blobs|locks|access-board|access-tree|file-tombstones|shrink-events|trash|recovery)\/?$/, HEAVY_WAIT_MS],
  ["GET", /^\/api\/graph(\/|$)/, HEAVY_WAIT_MS],
  ["GET", /^\/api\/vaults\/[^/]+\/graph(\/|$)/, HEAVY_WAIT_MS],
  ["GET", /^\/api\/skills\/manifest\/?$/, HEAVY_WAIT_MS],
  ["GET", /^\/api\/orgs\/[^/]+\/skills\/?$/, HEAVY_WAIT_MS],
  ["GET", /^\/api\/vaults\/[^/]+\/search\/?$/, HEAVY_SHORT_WAIT_MS],
  ["POST", /^\/api\/vaults\/[^/]+\/bootstrap\/?$/, HEAVY_WAIT_MS, true],
  ["POST", /^\/api\/vaults\/[^/]+\/access-check\/?$/, HEAVY_SHORT_WAIT_MS, true],
  ["POST", /^\/api\/vaults\/[^/]+\/notes\/confirm-empty\/?$/, HEAVY_SHORT_WAIT_MS, true],
  ["POST", /^\/api\/mcp\/?$/, HEAVY_SHORT_WAIT_MS, true],
  ["POST", /^\/api\/orgs\/[^/]+\/access\/summar(y|ies)\/?$/, HEAVY_SHORT_WAIT_MS, true],
];

function heavyEntry(method: string, path: string) {
  // The router answers HEAD with the GET handler, so it costs the same.
  const asked = method === "HEAD" ? "GET" : method;
  for (const e of HEAVY) if (e[0] === asked && e[1].test(path)) return e;
  return null;
}

/** How long a heavy request may wait for its turn, or null for a light one. */
export function heavyWaitMs(method: string, path: string): number | null {
  return heavyEntry(method, path)?.[2] ?? null;
}

export function isHeavyRequest(method: string, path: string): boolean {
  return heavyWaitMs(method, path) !== null;
}

/**
 * With both kinds waiting, this many short-wait requests in a row go ahead of
 * the listings before one listing takes a turn, so neither starves the other.
 */
export const SHORT_TURNS_IN_A_ROW = 3;

/**
 * What {@link Admission.acquire} hands out: call it when done. `passOn` gives
 * the place to the next in line early, while the work still counts against its
 * caller until the release itself.
 */
export type Release = (() => void) & { passOn: () => void };

interface Waiter {
  go: () => void;
  timer: ReturnType<typeof setTimeout>;
  key: string | undefined;
}

export class Admission {
  private running = 0;
  /** Listings: they may wait the whole {@link HEAVY_WAIT_MS}. */
  private readonly waiting: Waiter[] = [];
  /**
   * Requests that asked for a shorter wait than the line's own (access checks,
   * MCP calls). They are served ahead of the listings: behind a line longer
   * than their wait every one of them waited it out and was refused. They are
   * few, and each still takes one of the same slots, so memory is unchanged.
   */
  private readonly waitingShort: Waiter[] = [];
  private shortRun = 0;
  /** Slots held per caller key ({@link HEAVY_PER_CALLER}). */
  private readonly byKey = new Map<string, number>();
  /** Requests waiting per caller key ({@link HEAVY_WAITING_PER_CALLER}). */
  private readonly waitingByKey = new Map<string, number>();

  constructor(
    private readonly slots = HEAVY_SLOTS,
    private readonly queueMax = HEAVY_QUEUE_MAX,
    private readonly waitMs = HEAVY_WAIT_MS,
    private readonly perKey = Number.POSITIVE_INFINITY,
    private readonly waitingPerKey = Number.POSITIVE_INFINITY,
  ) {}

  private underCap(key: string | undefined): boolean {
    return key === undefined || (this.byKey.get(key) ?? 0) < this.perKey;
  }

  private count(counts: Map<string, number>, key: string | undefined, by: 1 | -1): void {
    if (key === undefined) return;
    const n = (counts.get(key) ?? 0) + by;
    if (n <= 0) counts.delete(key);
    else counts.set(key, n);
  }

  /**
   * Resolves a release function, or null when the request should be turned
   * away: the line is full, the wait ran out, or `signal` (the caller hung
   * up) fired while it waited.
   */
  acquire(opts: { waitMs?: number; signal?: AbortSignal; key?: string } = {}): Promise<Release | null> {
    const { signal, key } = opts;
    if (signal?.aborted) return Promise.resolve(null);
    if (this.running < this.slots && this.underCap(key)) {
      this.running++;
      this.count(this.byKey, key, 1);
      return Promise.resolve(this.releaser(key));
    }
    if (this.queued >= this.queueMax) return Promise.resolve(null);
    if (key !== undefined && (this.waitingByKey.get(key) ?? 0) >= this.waitingPerKey) return Promise.resolve(null);
    const wait = Math.min(opts.waitMs ?? this.waitMs, this.waitMs);
    const line = wait < this.waitMs ? this.waitingShort : this.waiting;
    return new Promise((resolve) => {
      const leave = () => {
        clearTimeout(entry.timer);
        signal?.removeEventListener("abort", leave);
        const i = line.indexOf(entry);
        if (i >= 0) line.splice(i, 1);
        this.count(this.waitingByKey, key, -1);
        resolve(null);
      };
      const entry: Waiter = {
        go: () => {
          clearTimeout(entry.timer);
          signal?.removeEventListener("abort", leave);
          this.count(this.waitingByKey, key, -1);
          this.count(this.byKey, key, 1);
          resolve(this.releaser(key));
        },
        timer: setTimeout(leave, wait),
        key,
      };
      entry.timer.unref?.();
      signal?.addEventListener("abort", leave, { once: true });
      line.push(entry);
      this.count(this.waitingByKey, key, 1);
    });
  }

  /** Who goes next: short-wait requests first, a listing after every few;
   *  a caller already at its cap is passed over, keeping its place. */
  private nextWaiter(): Waiter | undefined {
    const shortAt = this.waitingShort.findIndex((w) => this.underCap(w.key));
    const longAt = this.waiting.findIndex((w) => this.underCap(w.key));
    const shortFirst = shortAt >= 0 && (longAt < 0 || this.shortRun < SHORT_TURNS_IN_A_ROW);
    if (shortFirst) {
      this.shortRun++;
      return this.waitingShort.splice(shortAt, 1)[0];
    }
    if (longAt < 0) return undefined;
    this.shortRun = 0;
    return this.waiting.splice(longAt, 1)[0];
  }

  private releaser(key: string | undefined): Release {
    let done = false;
    let hasSlot = true;
    const passOn = () => {
      if (!hasSlot) return;
      hasSlot = false;
      this.running--;
      this.fill();
    };
    const release = () => {
      if (done) return;
      done = true;
      this.count(this.byKey, key, -1);
      if (hasSlot) passOn();
      else this.fill(); // one of this caller's own may have been waiting for this
    };
    return Object.assign(release, { passOn });
  }

  /** Give every free slot to whoever may go next. */
  private fill(): void {
    while (this.running < this.slots) {
      const next = this.nextWaiter();
      if (!next) return;
      this.running++;
      next.go();
    }
  }

  get inFlight(): number {
    return this.running;
  }
  get queued(): number {
    return this.waiting.length + this.waitingShort.length;
  }
}

const SESSION_COOKIE = /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=([^;]*)/;

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Would the sign-in check read this bearer (one with no signature is always read)? */
function signedByUs(bearer: string): boolean {
  if (!bearer.includes(".")) return true;
  const [token, signature] = decoded(bearer).split(".") as [string, string];
  const plain = (s: string) => s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return plain(createHmac("sha256", config.jwtSecret).update(token).digest("base64")) === plain(signature);
}

/**
 * Who is asking, before the route has checked it, for {@link HEAVY_PER_CALLER}:
 * the sign-in's token (from the bearer or the session cookie, never the whole
 * header, which a caller could vary at will), else the caller's address. A
 * made-up token counts as its own caller, but it is refused at once and holds
 * its slot only that long.
 */
export function callerKey(headers: Headers): string {
  const sent = /^Bearer\s+(\S+)/i.exec(headers.get("authorization") ?? "")?.[1];
  const cookie = SESSION_COOKIE.exec(headers.get("cookie") ?? "")?.[1];
  // Beside a cookie, a bearer that isn't one of ours is passed over by the
  // sign-in check and the cookie decides: so it does here.
  const bearer = sent && (!cookie || signedByUs(sent)) ? sent : undefined;
  const who = bearer ? `t:${bearer}` : cookie ? `t:${decoded(cookie).split(".")[0]}` : `a:${callerAddress(headers) ?? ""}`;
  return createHash("sha256").update(who).digest("base64url").slice(0, 22);
}

type TakeTurn = (key: string) => Promise<(() => void) | null>;
const TURN = "heavyTurn";

function busy(c: Context): Response {
  inc("http.busy");
  c.header("Retry-After", String(RETRY_AFTER_S));
  return c.json({ error: "The server is busy. Try again shortly", code: "server_busy" }, 503);
}

/**
 * For a route the gate leaves to itself (`byRoute` above): take a turn for
 * `key` (the person or token the route has verified). Resolves the release
 * function (call it when done), a 503 response to return, or null when no gate
 * is mounted.
 */
export async function takeHeavyTurn(c: Context, key: string): Promise<(() => void) | Response | null> {
  const take = (c.get as (k: string) => TakeTurn | undefined)(TURN);
  if (!take) return null;
  const release = await take(`u:${key}`);
  return release ?? busy(c);
}

/**
 * Skill files read over MCP, in a line of their own: Claude asks for every file
 * of a skill at once, one request each. A few run at a time per person and the
 * rest wait, for less than the time Claude gives a whole skill. Each holds one
 * file, so few run at once in all.
 */
const SKILL_SLOTS = 16;
const SKILL_PER_CALLER = 8;
const SKILL_WAIT_MS = 50_000;
/** Two skills of the most files Claude takes. */
const SKILL_WAITING_PER_CALLER = 1_024;
const skillGate = new Admission(SKILL_SLOTS, HEAVY_QUEUE_MAX, SKILL_WAIT_MS, SKILL_PER_CALLER, SKILL_WAITING_PER_CALLER);

/** Like {@link takeHeavyTurn}, for one skill read. */
export async function takeSkillTurn(c: Context, key: string): Promise<(() => void) | Response> {
  return (await skillGate.acquire({ signal: c.req.raw.signal, key: `u:${key}` })) ?? busy(c);
}

export function heavyAdmission(gate = new Admission(HEAVY_SLOTS, HEAVY_QUEUE_MAX, HEAVY_WAIT_MS, HEAVY_PER_CALLER, HEAVY_WAITING_PER_CALLER)): MiddlewareHandler {
  return async (c, next) => {
    const entry = heavyEntry(c.req.method, c.req.path);
    if (!entry) return next();
    const [, , waitMs, byRoute] = entry;
    const signal = c.req.raw.signal;
    if (byRoute) {
      (c.set as (k: string, v: TakeTurn) => void)(TURN, (key) => gate.acquire({ waitMs, signal, key }));
      return next();
    }
    const release = await gate.acquire({ waitMs, signal, key: callerKey(c.req.raw.headers) });
    if (!release) return busy(c);
    try {
      await next();
    } finally {
      release();
    }
  };
}
