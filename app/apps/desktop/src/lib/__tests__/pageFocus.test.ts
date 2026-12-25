// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// Shortcuts work as soon as the window is in front (lib/pageFocus.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  focusPageWebview: vi.fn(async () => {}),
  windowIsFocused: vi.fn(async () => true),
  focusThisWindow: vi.fn(async () => {}),
  wakePage: vi.fn(async () => {}),
  onWindowFocusChanged: vi.fn(async (_cb: (f: boolean) => void) => () => {}),
}));
vi.mock("../ipc", () => ipc);
vi.mock("@tauri-apps/plugin-log", () => ({ info: async () => {} }));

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

describe("a page that missed its window becoming active (Mac): no hover until clicked", () => {
  let pageHasFocus = false;
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    pageHasFocus = false;
    document.documentElement.dataset.platform = "macos";
    vi.spyOn(document, "hasFocus").mockImplementation(() => pageHasFocus);
    ipc.windowIsFocused.mockResolvedValue(true);
    ipc.onWindowFocusChanged.mockImplementation(async () => () => {});
  });
  afterEach(() => {
    delete document.documentElement.dataset.platform;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("window in front, page still asleep after being given the keyboard: told again, not in a loop", async () => {
    const { claimPageFocus } = await import("../pageFocus");
    await claimPageFocus();
    await vi.advanceTimersByTimeAsync(1000);
    expect(ipc.wakePage).toHaveBeenCalledTimes(1);
    await claimPageFocus(); // the notice itself reports "came to the front"
    await vi.advanceTimersByTimeAsync(1000);
    expect(ipc.wakePage).toHaveBeenCalledTimes(1);
  });

  it("a page that woke by itself is left alone", async () => {
    ipc.focusPageWebview.mockImplementationOnce(async () => void (pageHasFocus = true));
    const { claimPageFocus } = await import("../pageFocus");
    await claimPageFocus();
    await vi.advanceTimersByTimeAsync(1000);
    expect(ipc.wakePage).not.toHaveBeenCalled();
  });

  it("checked after a resize, and only while the window is the active one", async () => {
    const { initPageFocus } = await import("../pageFocus");
    ipc.windowIsFocused.mockResolvedValue(false);
    const stop = initPageFocus();
    window.dispatchEvent(new Event("resize"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(ipc.wakePage).not.toHaveBeenCalled();
    expect(ipc.focusThisWindow).not.toHaveBeenCalled();
    ipc.windowIsFocused.mockResolvedValue(true);
    window.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("resize"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(ipc.wakePage).toHaveBeenCalledTimes(1);
    stop();
  });

  it("a press in a window that stayed behind brings it forward; a Cmd-press does not", async () => {
    const { initPageFocus } = await import("../pageFocus");
    ipc.windowIsFocused.mockResolvedValue(false);
    const stop = initPageFocus();
    window.dispatchEvent(new MouseEvent("pointerdown", { metaKey: true }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(ipc.focusThisWindow).not.toHaveBeenCalled();
    window.dispatchEvent(new MouseEvent("pointerdown"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(ipc.focusThisWindow).toHaveBeenCalledTimes(1);
    stop();
  });
});
