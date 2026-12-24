/**
 * Admission control for the upload path. Moved verbatim out of
 * `http/routes/blobs.ts` when that file became routes-only; the behaviour is
 * unchanged, it just finally has somewhere to be unit-tested from.
 */

/** Requests allowed to WAIT for budget before we start shedding with 503. */
export const MAX_UPLOAD_QUEUE = 16;

/** How long a queued upload waits for budget before giving up with 503. */
export const UPLOAD_WAIT_MS = 30_000;

/**
 * FIFO admission control over a byte budget.
 *
 * Peak memory on the upload path is proportional to the size of the bodies
 * being handled, and nothing else bounded it: the size cap limited one request
 * while any number of compliant requests could run at once. Callers reserve
 * their (declared, clamped) body size before touching the body and release it
 * when done.
 */
export class ByteBudget {
  private inflight = 0;
  /** Bytes reserved per caller. */
  private readonly held = new Map<string, number>();
  private readonly waiters: Array<{
    bytes: number;
    key: string | undefined;
    resolve: (ok: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(
    private readonly budget: number,
    private readonly maxQueue: number = MAX_UPLOAD_QUEUE,
    private readonly waitMs: number = UPLOAD_WAIT_MS,
    /** Most bytes one caller reserves at once, and most of its requests waiting. */
    private readonly perKey: number = Number.POSITIVE_INFINITY,
    private readonly maxQueuePerKey: number = maxQueue,
  ) {}

  /** Bytes currently reserved. Test/observability helper. */
  get reserved(): number {
    return this.inflight;
  }

  /** Requests currently waiting for budget. Test/observability helper. */
  get waiting(): number {
    return this.waiters.length;
  }

  /**
   * Reserve `bytes`. Resolves true once admitted, false if the queue is
   * saturated or the wait timed out (caller should shed the request).
   *
   * `inflight === 0` always admits, so a request larger than the whole budget
   * still makes progress instead of deadlocking. Admission is strictly FIFO —
   * a newcomer never jumps a queue — so a large upload can't be starved by a
   * stream of small ones. Only a caller already holding its own share is passed
   * over, so its waiting uploads never hold up anyone else's.
   */
  acquire(bytes: number, key?: string): Promise<boolean> {
    if (this.fits(bytes) && this.underShare(bytes, key) && !this.waiters.some((w) => this.underShare(w.bytes, w.key))) {
      this.reserve(bytes, key);
      return Promise.resolve(true);
    }
    if (this.waiters.length >= this.maxQueue) return Promise.resolve(false);
    if (key !== undefined && this.waiters.filter((w) => w.key === key).length >= this.maxQueuePerKey) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      const waiter = {
        bytes,
        key,
        resolve,
        timer: setTimeout(() => {
          const i = this.waiters.indexOf(waiter);
          if (i >= 0) this.waiters.splice(i, 1);
          resolve(false);
          this.admit(); // it may have been the one the others waited behind
        }, this.waitMs),
      };
      // Never hold the process open just for a queued upload.
      if (typeof waiter.timer.unref === "function") waiter.timer.unref();
      this.waiters.push(waiter);
    });
  }

  /** Give back a previous successful reservation. Always call from a `finally`. */
  release(bytes: number, key?: string): void {
    this.inflight = Math.max(0, this.inflight - bytes);
    if (key !== undefined) {
      const left = (this.held.get(key) ?? 0) - bytes;
      if (left > 0) this.held.set(key, left);
      else this.held.delete(key);
    }
    this.admit();
  }

  private admit(): void {
    for (;;) {
      const i = this.waiters.findIndex((w) => this.underShare(w.bytes, w.key));
      if (i < 0 || !this.fits(this.waiters[i].bytes)) return;
      const [waiter] = this.waiters.splice(i, 1);
      clearTimeout(waiter.timer);
      this.reserve(waiter.bytes, waiter.key);
      waiter.resolve(true);
    }
  }

  private reserve(bytes: number, key: string | undefined): void {
    this.inflight += bytes;
    if (key !== undefined) this.held.set(key, (this.held.get(key) ?? 0) + bytes);
  }

  /** One upload always fits a share, whatever its size. */
  private underShare(bytes: number, key: string | undefined): boolean {
    const held = key === undefined ? 0 : (this.held.get(key) ?? 0);
    return held === 0 || held + bytes <= this.perKey;
  }

  private fits(bytes: number): boolean {
    return this.inflight === 0 || this.inflight + bytes <= this.budget;
  }
}
