// SPDX-License-Identifier: Apache-2.0
import type { MiddlewareHandler } from "hono";
import { inc } from "../metrics/sync-metrics.js";

/**
 * A bound on the requests that can each hold a lot of memory and database
 * time at once: vault listings, access checks and MCP calls (2026-12 load test
 * at ten times production). Before it, a slow database let them pile up
 * without limit, each holding its own rows and id sets, until the server ran
 * out of memory and restarted for everyone.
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
 * The line is long on purpose (2026-12-10, every member of every vault of a
 * production copy syncing 512 at a time): with 400 places and 20 s, about 40%
 * of the listings were turned away where production's code only slowed down,
 * and a desktop whose FIRST sync is refused (0.1.120 and older) stays off until
 * it is restarted. With 5,000 places and 90 s (under the desktop's 120 s
 * listing limit) nothing was refused, the run took 73 s instead of 126 s, and
 * peak memory stayed below production's: only the 24 running requests hold
 * rows and id sets.
 */
export const HEAVY_SLOTS = 24;
export const HEAVY_QUEUE_MAX = 5_000;
export const HEAVY_WAIT_MS = 90_000;
/** The desktop gives up on an access check after 30 s (`ACCESS_CHECK_TIMEOUT_MS`). */
export const HEAVY_SHORT_WAIT_MS = 20_000;
const RETRY_AFTER_S = 5;

const HEAVY: Array<[method: string, pattern: RegExp, waitMs: number]> = [
  ["GET", /^\/api\/(notes|folders|files)\/?$/, HEAVY_WAIT_MS],
  ["GET", /^\/api\/vaults\/[^/]+\/(blobs|locks|access-board|access-tree|file-tombstones|shrink-events|trash)\/?$/, HEAVY_WAIT_MS],
  ["GET", /^\/api\/graph(\/|$)/, HEAVY_WAIT_MS],
  ["GET", /^\/api\/vaults\/[^/]+\/graph(\/|$)/, HEAVY_WAIT_MS],
  ["POST", /^\/api\/vaults\/[^/]+\/access-check\/?$/, HEAVY_SHORT_WAIT_MS],
  ["POST", /^\/api\/mcp\/?$/, HEAVY_SHORT_WAIT_MS],
];

/** How long a heavy request may wait for its turn, or null for a light one. */
export function heavyWaitMs(method: string, path: string): number | null {
  for (const [m, re, wait] of HEAVY) if (m === method && re.test(path)) return wait;
  return null;
}

export function isHeavyRequest(method: string, path: string): boolean {
  return heavyWaitMs(method, path) !== null;
}

export class Admission {
  private running = 0;
  private readonly waiting: Array<{ go: () => void; timer: ReturnType<typeof setTimeout> }> = [];

  constructor(
    private readonly slots = HEAVY_SLOTS,
    private readonly queueMax = HEAVY_QUEUE_MAX,
    private readonly waitMs = HEAVY_WAIT_MS,
  ) {}

  /**
   * Resolves a release function, or null when the request should be turned
   * away: the line is full, the wait ran out, or `signal` (the caller hung
   * up) fired while it waited.
   */
  acquire(opts: { waitMs?: number; signal?: AbortSignal } = {}): Promise<(() => void) | null> {
    const { signal } = opts;
    if (signal?.aborted) return Promise.resolve(null);
    if (this.running < this.slots) {
      this.running++;
      return Promise.resolve(this.releaser());
    }
    if (this.waiting.length >= this.queueMax) return Promise.resolve(null);
    return new Promise((resolve) => {
      const leave = () => {
        clearTimeout(entry.timer);
        signal?.removeEventListener("abort", leave);
        const i = this.waiting.indexOf(entry);
        if (i >= 0) this.waiting.splice(i, 1);
        resolve(null);
      };
      const entry = {
        go: () => {
          clearTimeout(entry.timer);
          signal?.removeEventListener("abort", leave);
          resolve(this.releaser());
        },
        timer: setTimeout(leave, Math.min(opts.waitMs ?? this.waitMs, this.waitMs)),
      };
      entry.timer.unref?.();
      signal?.addEventListener("abort", leave, { once: true });
      this.waiting.push(entry);
    });
  }

  private releaser(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = this.waiting.shift();
      // The slot passes straight to the next in line; `running` is unchanged.
      if (next) next.go();
      else this.running--;
    };
  }

  get inFlight(): number {
    return this.running;
  }
  get queued(): number {
    return this.waiting.length;
  }
}

export function heavyAdmission(gate = new Admission()): MiddlewareHandler {
  return async (c, next) => {
    const waitMs = heavyWaitMs(c.req.method, c.req.path);
    if (waitMs === null) return next();
    const release = await gate.acquire({ waitMs, signal: c.req.raw.signal });
    if (!release) {
      inc("http.busy");
      c.header("Retry-After", String(RETRY_AFTER_S));
      return c.json({ error: "The server is busy. Try again shortly", code: "server_busy" }, 503);
    }
    try {
      await next();
    } finally {
      release();
    }
  };
}
