import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  clipboardWrite: vi.fn(async (_t: string) => {}),
  clipboardWriteSecret: vi.fn(async (_t: string) => {}),
  clipboardClearSecret: vi.fn(async () => true),
}));
vi.mock("./ipc", () => native);

import {
  copySensitiveText,
  copyText,
  createClipboardClearer,
  SENSITIVE_CLIPBOARD_CLEAR_MS,
  SENSITIVE_COPIED_MESSAGE,
} from "./clipboard";

describe("sensitive clipboard clear", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    return () => void vi.useRealTimers();
  });

  it("copies a secret as a secret and clears it once, 60 s after the latest copy", async () => {
    expect(await copySensitiveText("first words")).toBe(true);
    expect(native.clipboardWriteSecret).toHaveBeenCalledWith("first words");
    expect(native.clipboardWrite).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    await copySensitiveText("second words");
    await vi.advanceTimersByTimeAsync(SENSITIVE_CLIPBOARD_CLEAR_MS - 1);
    expect(native.clipboardClearSecret).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(native.clipboardClearSecret).toHaveBeenCalledTimes(1);
    // The page never says what it expects to find there.
    expect(native.clipboardClearSecret.mock.calls[0]).toEqual([]);
  });

  it("an ordinary copy is no secret and is never cleared", async () => {
    await copyText("hello");
    expect(native.clipboardWrite).toHaveBeenCalledWith("hello");
    await vi.advanceTimersByTimeAsync(SENSITIVE_CLIPBOARD_CLEAR_MS * 2);
    expect(native.clipboardClearSecret).not.toHaveBeenCalled();
  });

  it("a failing native clear is swallowed", async () => {
    const clearer = createClipboardClearer({
      clear: async () => {
        throw new Error("not under Tauri");
      },
      setTimer: (fn, ms) => setTimeout(fn, ms),
      cancelTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    });
    clearer.schedule(10);
    await vi.advanceTimersByTimeAsync(10);
  });

  it("tells the person in the copy toast", () => {
    expect(SENSITIVE_COPIED_MESSAGE).toBe("Copied. Cleared from the clipboard in 60 seconds.");
  });
});
