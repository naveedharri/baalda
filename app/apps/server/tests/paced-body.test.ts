import { describe, expect, it } from "vitest";
import { pacedBody, SlowBodyError } from "../src/blobs/paced-body.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function bodyOf(pieces: number, everyMs: number, end = true) {
  let cancelled = false;
  let n = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      if (n >= pieces) {
        if (end) c.close();
        else await new Promise(() => {});
        return;
      }
      n++;
      await wait(everyMs);
      if (!cancelled) c.enqueue(new Uint8Array(100).fill(n));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, cancelled: () => cancelled };
}

describe("an upload's body", () => {
  it("comes through whole while it keeps coming, past the grace too", async () => {
    const got: Buffer[] = [];
    for await (const b of pacedBody(bodyOf(10, 20).body, 100, 1_000)) got.push(b);
    expect(Buffer.concat(got).byteLength).toBe(1000);
  });

  it("is given up on when it stops, or crawls, and the request is let go", async () => {
    for (const { body, cancelled } of [bodyOf(1, 0, false), bodyOf(50, 40)]) {
      await expect(
        (async () => {
          for await (const _ of pacedBody(body, 100, 1_000_000)) void _;
        })(),
      ).rejects.toBeInstanceOf(SlowBodyError);
      expect(cancelled()).toBe(true);
    }
  });
});
