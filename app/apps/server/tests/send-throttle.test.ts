import { describe, expect, it } from "vitest";
import { MailThrottle } from "../src/email/send-throttle.js";

describe("MailThrottle", () => {
  it("allows max per window per key, then again once the window passed", () => {
    const t = new MailThrottle(1000, 2);
    expect(t.take("a", 0)).toBe(true);
    expect(t.take("a", 10)).toBe(true);
    expect(t.take("a", 20)).toBe(false);
    expect(t.take("b", 20)).toBe(true);
    expect(t.take("a", 1011)).toBe(true);
  });

  it("stays bounded under a stream of new keys, without walking the whole map", () => {
    const t = new MailThrottle(60_000, 5, 1000);
    const start = performance.now();
    for (let i = 0; i < 200_000; i++) t.take(`x${i}@example.com`, i);
    expect(t.size).toBeLessThanOrEqual(1000);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
