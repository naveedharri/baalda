// SPDX-License-Identifier: Apache-2.0
import { setImmediate as nextTurn } from "node:timers/promises";

/**
 * For a long loop that does no I/O of its own: call the returned function once
 * per step and await what it gives. Every few milliseconds it lets everything
 * else on the server (other requests, live sync, health checks) run first;
 * otherwise it costs one clock read per `every` steps (1 for steps that are
 * large themselves).
 */
const SLICE_MS = 10;

export function breather(every = 64): () => Promise<void> | void {
  let since = performance.now();
  let steps = 0;
  return () => {
    if (++steps % every !== 0 || performance.now() - since < SLICE_MS) return;
    return nextTurn().then(() => {
      since = performance.now();
    });
  };
}
