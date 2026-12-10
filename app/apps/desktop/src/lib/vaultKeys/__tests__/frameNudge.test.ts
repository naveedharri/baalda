import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FRAME_NUDGE_MIN_GAP_MS, createFrameNudge } from "../frameNudge";

describe("key check on a teammate's change", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("the first change looks at once", () => {
    const run = vi.fn();
    createFrameNudge(run).nudge();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a burst of changes costs two looks, not one per change", () => {
    const run = vi.fn();
    const n = createFrameNudge(run);
    for (let i = 0; i < 200; i++) {
      n.nudge();
      vi.advanceTimersByTime(100); // 200 changes in 20 s
    }
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(FRAME_NUDGE_MIN_GAP_MS);
    expect(run).toHaveBeenCalledTimes(2); // the one owed look, covering the whole burst
    vi.advanceTimersByTime(10 * FRAME_NUDGE_MIN_GAP_MS);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("no change is ever left without a look after it", () => {
    const run = vi.fn();
    const n = createFrameNudge(run);
    n.nudge(); // t = 0, looks
    vi.advanceTimersByTime(FRAME_NUDGE_MIN_GAP_MS - 1);
    n.nudge(); // just inside the gap: owed
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(FRAME_NUDGE_MIN_GAP_MS);
    n.nudge(); // gap over: at once again
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("leaving the vault drops the owed look", () => {
    const run = vi.fn();
    const n = createFrameNudge(run);
    n.nudge();
    n.nudge();
    n.cancel();
    vi.advanceTimersByTime(10 * FRAME_NUDGE_MIN_GAP_MS);
    expect(run).toHaveBeenCalledTimes(1);
    n.nudge(); // a new vault starts fresh
    expect(run).toHaveBeenCalledTimes(2);
  });
});
