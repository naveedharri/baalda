// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// Account Settings → Appearance → Zoom (AppearanceRows ZoomRow, lib/appZoom.ts).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const setWebviewZoom = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../lib/ipc", () => ({ setWebviewZoom, webviewWidthPx: vi.fn(async () => 0) }));
vi.mock("../../lib/toast", () => ({ toast: vi.fn(() => 1), dismissToast: vi.fn() }));
vi.mock("../ThemeToggle", () => ({ ThemeToggle: () => null }));
vi.mock("../ContentWidthPreview", () => ({ ContentWidthPreview: () => null }));

const values = {
  theme: "system", autoColors: true, contentWidth: 720, textSize: 16, lineNumbers: false, properties: "visible",
} as never;

describe("Zoom in Appearance", () => {
  let root: Root;
  let host: HTMLDivElement;
  let stop: (() => void) | undefined;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.resetModules();
    setWebviewZoom.mockClear();
    localStorage.clear();
    document.documentElement.dataset.platform = "macos";
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    stop?.();
    stop = undefined;
    localStorage.clear();
  });

  const render = async (mode: "personal" | "vault") => {
    const { AppearanceRows } = await import("../AppearanceRows");
    await act(async () => {
      root.render(createElement(AppearanceRows, { mode, values, onChange: () => {} }));
    });
  };
  const trigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="Zoom"]');

  it("shows this computer's level and the keys, and follows the keys", async () => {
    localStorage.setItem("context.appZoom", "1.2");
    const z = await import("../../lib/appZoom");
    stop = z.initAppZoom(true);
    await render("personal");
    expect(trigger()?.textContent).toContain("120%");
    expect(host.textContent).toContain("⌘ + and ⌘ −");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "=", metaKey: true, bubbles: true, cancelable: true }));
    });
    expect(trigger()?.textContent).toContain("130%");
  });

  it("picking a level zooms the app and remembers it", async () => {
    const z = await import("../../lib/appZoom");
    stop = z.initAppZoom(true);
    await render("personal");
    await act(async () => trigger()!.click());
    const items = [...document.querySelectorAll<HTMLElement>('[role="option"], [role="menuitemradio"], [role="menuitem"]')];
    expect(items.map((i) => i.textContent?.trim())).toEqual(["100% (normal)", "110%", "120%", "130%", "140%", "150%"]);
    const pick = items.find((i) => i.textContent?.trim() === "140%")!;
    await act(async () => pick.click());
    expect(setWebviewZoom).toHaveBeenLastCalledWith(1.4);
    expect(localStorage.getItem("context.appZoom")).toBe("1.4");
    expect(trigger()?.textContent).toContain("140%");
  });

  it("a vault's Appearance has no Zoom: it is each computer's own", async () => {
    await render("vault");
    expect(trigger()).toBeNull();
  });
});
