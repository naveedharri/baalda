// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// Whole-app zoom wired to the window (lib/appZoom.ts initAppZoom).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const setWebviewZoom = vi.hoisted(() => vi.fn(async () => {}));
const toast = vi.hoisted(() => vi.fn(() => 1));
const webviewWidthPx = vi.hoisted(() => vi.fn(async () => 0));
const windowScaleFactor = vi.hoisted(() => vi.fn(async () => 1));
vi.mock("../ipc", () => ({ setWebviewZoom, webviewWidthPx, windowScaleFactor }));
vi.mock("../toast", () => ({ toast, dismissToast: vi.fn() }));

const key = (k: string, init: KeyboardEventInit = {}) =>
  new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });

describe("app zoom in the window", () => {
  let stop: (() => void) | undefined;
  beforeEach(() => {
    vi.resetModules();
    setWebviewZoom.mockClear();
    toast.mockClear();
    localStorage.clear();
  });
  afterEach(() => { stop?.(); stop = undefined; localStorage.clear(); });

  it("a saved level is put back at start, quietly", async () => {
    localStorage.setItem("context.appZoom", "1.4");
    const z = await import("../appZoom");
    stop = z.initAppZoom(true);
    expect(setWebviewZoom).toHaveBeenCalledWith(1.4);
    expect(z.getAppZoom()).toBe(1.4);
    expect(toast).not.toHaveBeenCalled();
  });

  it("a computer that never picked a level starts at 100%: nothing applied, nothing stored", async () => {
    const z = await import("../appZoom");
    stop = z.initAppZoom(true);
    expect(setWebviewZoom).not.toHaveBeenCalled();
    expect(z.getAppZoom()).toBe(1);
    expect(localStorage.getItem("context.appZoom")).toBeNull();
    expect(toast).not.toHaveBeenCalled();
  });

  it("Cmd+= zooms in, says so with a way back, and is remembered", async () => {
    const z = await import("../appZoom");
    stop = z.initAppZoom(true);
    const e = key("=", { metaKey: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(setWebviewZoom).toHaveBeenLastCalledWith(1.1);
    expect(localStorage.getItem("context.appZoom")).toBe("1.1");
    expect(toast).toHaveBeenLastCalledWith("Zoom 110%. Press ⌘0 to go back to 100%.", "neutral", expect.objectContaining({ action: expect.objectContaining({ label: "Reset" }) }));
    window.dispatchEvent(key("0", { metaKey: true }));
    expect(setWebviewZoom).toHaveBeenLastCalledWith(1);
    expect(toast).toHaveBeenLastCalledWith("Zoom 100%", "neutral");
    expect(z.getAppZoom()).toBe(1);
  });

  it("a key something else already used (an image preview's zoom) is left alone", async () => {
    const z = await import("../appZoom");
    stop = z.initAppZoom(true);
    setWebviewZoom.mockClear();
    const e = key("=", { metaKey: true });
    e.preventDefault();
    window.dispatchEvent(e);
    expect(setWebviewZoom).not.toHaveBeenCalled();
    expect(z.getAppZoom()).toBe(1);
  });

  it("at a limit nothing more happens and nothing is said", async () => {
    localStorage.setItem("context.appZoom", "1");
    const z = await import("../appZoom");
    stop = z.initAppZoom(false);
    setWebviewZoom.mockClear();
    window.dispatchEvent(key("-", { ctrlKey: true }));
    expect(setWebviewZoom).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it("stops at 150% and says nothing more", async () => {
    localStorage.setItem("context.appZoom", "1.5");
    const z = await import("../appZoom");
    stop = z.initAppZoom(true);
    setWebviewZoom.mockClear();
    window.dispatchEvent(key("=", { metaKey: true }));
    expect(setWebviewZoom).not.toHaveBeenCalled();
    expect(z.getAppZoom()).toBe(1.5);
  });

  it("Ctrl+wheel (Windows, Linux): a pinch's many small events make one step, not a jump to the limit", async () => {
    const z = await import("../appZoom");
    stop = z.initAppZoom(false);
    for (let i = 0; i < 9; i++) window.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, ctrlKey: true, cancelable: true }));
    expect(z.getAppZoom()).toBe(1);
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, ctrlKey: true, cancelable: true }));
    expect(z.getAppZoom()).toBe(1.1);
    // A mouse notch is one step.
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, ctrlKey: true, cancelable: true }));
    expect(z.getAppZoom()).toBe(1);
  });

  it("no wheel zoom on macOS (a trackpad pinch there is the page's own)", async () => {
    const z = await import("../appZoom");
    stop = z.initAppZoom(true);
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: -300, ctrlKey: true, cancelable: true }));
    expect(z.getAppZoom()).toBe(1);
  });
});

describe("zoom helpers", () => {
  it("wheel steps count travel, lines count as a notch", async () => {
    const { wheelZoomStep } = await import("../appZoom");
    expect(wheelZoomStep(0, { deltaY: -40, deltaMode: 0 })).toEqual({ acc: -40, step: 0 });
    expect(wheelZoomStep(-60, { deltaY: -40, deltaMode: 0 })).toEqual({ acc: 0, step: 1 });
    expect(wheelZoomStep(0, { deltaY: 3, deltaMode: 1 })).toEqual({ acc: 0, step: -1 });
  });

  it("a linked dashboard's box is placed in window px, scaled by the zoom", async () => {
    const { toLogicalBounds } = await import("../appZoom");
    expect(toLogicalBounds({ x: 10, y: 20, width: 300, height: 200 }, 1.5)).toEqual({ x: 15, y: 30, width: 450, height: 300 });
    expect(toLogicalBounds({ x: 10, y: 20, width: 300, height: 200 }, 1)).toEqual({ x: 10, y: 20, width: 300, height: 200 });
  });

  it("a file drop's position (points on a Mac) becomes page px with the zoom included", async () => {
    vi.resetModules();
    const { measurePhysicalPerCss, physicalToCss } = await import("../appZoom");
    // Not measured yet on a Mac: the app zoom (100%), never devicePixelRatio,
    // since a Mac reports points, not physical px.
    vi.stubGlobal("devicePixelRatio", 2);
    expect(physicalToCss(300)).toBe(300);
    // A Retina Mac at 150%: 1200 page px in a 3600 physical px (1800 point) webview.
    vi.stubGlobal("innerWidth", 1200);
    webviewWidthPx.mockResolvedValueOnce(3600);
    windowScaleFactor.mockResolvedValueOnce(2);
    await measurePhysicalPerCss();
    expect(physicalToCss(300)).toBe(200);
    // Outside Tauri the measure fails and the fallback holds.
    webviewWidthPx.mockRejectedValueOnce(new Error("no tauri"));
    await measurePhysicalPerCss();
    expect(physicalToCss(300)).toBe(300);
    vi.unstubAllGlobals();
  });

  it("Shift+Cmd+- (an underscore) zooms out too", async () => {
    const { nextAppZoom } = await import("../appZoom");
    expect(nextAppZoom({ key: "_", metaKey: true, ctrlKey: false }, 1.3, true)).toBe(1.2);
  });
});
