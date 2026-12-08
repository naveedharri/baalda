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
 * up to {@link HEAVY_WAIT_MS}; a waiting request holds almost nothing. Only
 * when the wait would be longer, or {@link HEAVY_QUEUE_MAX} are already
 * waiting, is it answered 503 `server_busy` with `Retry-After`, which every
 * caller treats as "try again later": a desktop's listing failing changes
 * nothing on disk, and its next pull asks again. Light requests (sign-in,
 * keys, sync tokens, health) never wait here.
 */
export const HEAVY_SLOTS = 24;
export const HEAVY_QUEUE_MAX = 400;
export const HEAVY_WAIT_MS = 20_000;
const RETRY_AFTER_S = 5;

const HEAVY: Array<[method: string, pattern: RegExp]> = [
  ["GET", /^\/api\/(notes|folders|files)\/?$/],
  ["GET", /^\/api\/vaults\/[^/]+\/(blobs|locks|access-board|access-tree|file-tombstones|shrink-events|trash)\/?$/],
  ["GET", /^\/api\/graph(\/|$)/],
  ["GET", /^\/api\/vaults\/[^/]+\/graph(\/|$)/],
  ["POST", /^\/api\/vaults\/[^/]+\/access-check\/?$/],
  ["POST", /^\/api\/mcp\/?$/],
];

export function isHeavyRequest(method: string, path: string): boolean {
  return HEAVY.some(([m, re]) => m === method && re.test(path));
}

export class Admission {
  private running = 0;
  private readonly waiting: Array<{ go: () => void; timer: ReturnType<typeof setTimeout> }> = [];

  constructor(
    private readonly slots = HEAVY_SLOTS,
    private readonly queueMax = HEAVY_QUEUE_MAX,
    private readonly waitMs = HEAVY_WAIT_MS,
  ) {}

  /** Resolves a release function, or null when the request should be turned away. */
  acquire(): Promise<(() => void) | null> {
    if (this.running < this.slots) {
      this.running++;
      return Promise.resolve(this.releaser());
    }
    if (this.waiting.length >= this.queueMax) return Promise.resolve(null);
    return new Promise((resolve) => {
      const entry = {
        go: () => {
          clearTimeout(entry.timer);
          resolve(this.releaser());
        },
        timer: setTimeout(() => {
          const i = this.waiting.indexOf(entry);
          if (i >= 0) this.waiting.splice(i, 1);
          resolve(null);
        }, this.waitMs),
      };
      entry.timer.unref?.();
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
    if (!isHeavyRequest(c.req.method, c.req.path)) return next();
    const release = await gate.acquire();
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
