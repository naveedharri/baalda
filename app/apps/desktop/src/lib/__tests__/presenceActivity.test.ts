import { describe, expect, it } from "vitest";
import { ACTIVITY_REPUBLISH_MS, shouldPublishActivity, type PublishedActivity } from "../presenceActivity";

describe("publishing 'editing line N'", () => {
  it("goes out at first, on a new line, and now and then on the same line", () => {
    expect(shouldPublishActivity(null, 3, 1000)).toBe(true);
    expect(shouldPublishActivity({ line: 3, at: 1000 }, 3, 1001)).toBe(false);
    expect(shouldPublishActivity({ line: 3, at: 1000 }, 4, 1001)).toBe(true);
    expect(shouldPublishActivity({ line: 3, at: 1000 }, 3, 1000 + ACTIVITY_REPUBLISH_MS - 1)).toBe(false);
    expect(shouldPublishActivity({ line: 3, at: 1000 }, 3, 1000 + ACTIVITY_REPUBLISH_MS)).toBe(true);
    // A clock set back never silences it.
    expect(shouldPublishActivity({ line: 3, at: 9000 }, 3, 1000)).toBe(true);
  });

  it("a minute of typing on one line is a dozen messages, not one per key", () => {
    let last: PublishedActivity | null = null;
    let sent = 0;
    for (let t = 0; t < 60_000; t += 150) {
      if (shouldPublishActivity(last, 12, t)) {
        last = { line: 12, at: t };
        sent++;
      }
    }
    expect(sent).toBeLessThanOrEqual(13);
    expect(sent).toBeGreaterThanOrEqual(11);
    // What peers see as "last active" is never more than the gap behind.
    expect(60_000 - last!.at).toBeLessThanOrEqual(ACTIVITY_REPUBLISH_MS);
  });
});
