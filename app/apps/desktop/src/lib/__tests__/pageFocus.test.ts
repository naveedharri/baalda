// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// Shortcuts work as soon as the window is in front (lib/pageFocus.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  focusPageWebview: vi.fn(async () => {}),
  windowIsFocused: vi.fn(async () => true),
  onWindowFocusChanged: vi.fn(async (_cb: (f: boolean) => void) => () => {}),
}));
vi.mock("../ipc", () => ipc);

describe("the page takes the keyboard when its window is in front", () => {
  let pageHasFocus = false;
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    pageHasFocus = false;
    vi.spyOn(document, "hasFocus").mockImplementation(() => pageHasFocus);
    ipc.windowIsFocused.mockResolvedValue(true);
  });
  afterEach(() => vi.restoreAllMocks());

  it("window in front, page without the keyboard (after opening or a reload): the page gets it", async () => {
    const { claimPageFocus } = await import("../pageFocus");
    expect(await claimPageFocus()).toBe(true);
    expect(ipc.focusPageWebview).toHaveBeenCalledTimes(1);
  });

  it("never from behind: another app in front means nothing happens", async () => {
    ipc.windowIsFocused.mockResolvedValue(false);
    const { claimPageFocus } = await import("../pageFocus");
    expect(await claimPageFocus()).toBe(false);
    expect(ipc.focusPageWebview).not.toHaveBeenCalled();
  });

  it("a page that already has the keyboard is left alone (its focused field keeps it)", async () => {
    pageHasFocus = true;
    const { claimPageFocus } = await import("../pageFocus");
    expect(await claimPageFocus()).toBe(false);
    expect(ipc.windowIsFocused).not.toHaveBeenCalled();
    expect(ipc.focusPageWebview).not.toHaveBeenCalled();
  });

  it("a linked Claude/ChatGPT tab on screen keeps the keyboard it had", async () => {
    const { claimPageFocus, linkedViewShown } = await import("../pageFocus");
    const release = linkedViewShown();
    expect(await claimPageFocus()).toBe(false);
    release();
    release(); // twice is once
    expect(await claimPageFocus()).toBe(true);
  });

  it("at start, and each time the window comes back to the front", async () => {
    let onFocus: ((f: boolean) => void) | undefined;
    const unlisten = vi.fn();
    ipc.onWindowFocusChanged.mockImplementation(async (cb) => {
      onFocus = cb;
      return unlisten;
    });
    const { initPageFocus } = await import("../pageFocus");
    const stop = initPageFocus();
    await vi.waitFor(() => expect(ipc.focusPageWebview).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(onFocus).toBeDefined());
    onFocus!(false);
    onFocus!(true);
    await vi.waitFor(() => expect(ipc.focusPageWebview).toHaveBeenCalledTimes(2));
    stop();
    expect(unlisten).toHaveBeenCalled();
  });
});
