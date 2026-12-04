// SPDX-License-Identifier: Apache-2.0
// Remembered whole-app zoom (lib/appZoom.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import { clampAppZoom, nextAppZoom, readAppZoom } from "../appZoom";

const key = (k: string, mod: "meta" | "ctrl", altKey = false) => ({
  key: k,
  metaKey: mod === "meta",
  ctrlKey: mod === "ctrl",
  altKey,
});

describe("app zoom", () => {
  it("steps 10% with Cmd on macOS and Ctrl elsewhere, 0 resets", () => {
    expect(nextAppZoom(key("=", "meta"), 1, true)).toBe(1.1);
    expect(nextAppZoom(key("+", "meta"), 1.1, true)).toBe(1.2);
    expect(nextAppZoom(key("-", "ctrl"), 1.2, false)).toBe(1.1);
    expect(nextAppZoom(key("0", "meta"), 1.4, true)).toBe(1);
  });

  it("never below 100% (the normal size) or above 150%", () => {
    expect(nextAppZoom(key("-", "meta"), 1, true)).toBe(1);
    expect(nextAppZoom(key("=", "meta"), 1.5, true)).toBe(1.5);
  });

  it("ignores other keys, the other modifier and Alt", () => {
    expect(nextAppZoom(key("=", "ctrl"), 1, true)).toBeNull();
    expect(nextAppZoom(key("k", "meta"), 1, true)).toBeNull();
    expect(nextAppZoom(key("=", "meta", true), 1, true)).toBeNull();
  });

  it("clamps to 100%–150% without float drift", () => {
    expect(clampAppZoom(0.2 + 0.1 + 0.9)).toBe(1.2);
    expect(clampAppZoom(1.1 + 0.1)).toBe(1.2);
    expect(clampAppZoom(0.05)).toBe(1);
    expect(clampAppZoom(42)).toBe(1.5);
    expect(clampAppZoom(Number.NaN)).toBe(1);
  });

  describe("remembered level", () => {
    afterEach(() => vi.unstubAllGlobals());
    const storage = (value: string | null) => ({ getItem: (k: string) => (k === "context.appZoom" ? value : null) });

    it("starts at 100% when nothing is stored or storage is unavailable", () => {
      vi.stubGlobal("localStorage", storage(null));
      expect(readAppZoom()).toBe(1);
      vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); } });
      expect(readAppZoom()).toBe(1);
    });

    it("restores the stored level, clamped, and ignores junk", () => {
      vi.stubGlobal("localStorage", storage("1.4"));
      expect(readAppZoom()).toBe(1.4);
      vi.stubGlobal("localStorage", storage("50"));
      expect(readAppZoom()).toBe(1.5);
      // A level saved before the range narrowed (zoomed out) comes back as 100%.
      vi.stubGlobal("localStorage", storage("0.4"));
      expect(readAppZoom()).toBe(1);
      vi.stubGlobal("localStorage", storage("abc"));
      expect(readAppZoom()).toBe(1);
    });
  });
});
