// SPDX-License-Identifier: Apache-2.0
/**
 * An upload's body, given up on when it stops coming. Its bytes are reserved
 * from the shared budget (`admission.ts`) before the first one arrives, so a
 * body sent at a crawl, or never finished, would keep that room from everyone.
 */
export const BODY_GRACE_MS = 30_000;
/** Slowest average that keeps going once the grace is over. */
export const BODY_MIN_BYTES_PER_S = 8 * 1024;

export class SlowBodyError extends Error {
  constructor() {
    super("upload_too_slow");
  }
}

export async function* pacedBody(
  body: ReadableStream<Uint8Array>,
  graceMs = BODY_GRACE_MS,
  minBytesPerS = BODY_MIN_BYTES_PER_S,
): AsyncGenerator<Buffer> {
  const reader = body.getReader();
  const started = performance.now();
  let received = 0;
  let finished = false;
  try {
    for (;;) {
      const left = started + graceMs + (received / minBytesPerS) * 1000 - performance.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SlowBodyError()), Math.max(0, left));
      });
      const next = reader.read();
      next.catch(() => {}); // it may fail after the wait for it ended
      try {
        const { done, value } = await Promise.race([next, late]);
        if (done) {
          finished = true;
          return;
        }
        received += value.byteLength;
        yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    if (!finished) void reader.cancel().catch(() => {});
  }
}
