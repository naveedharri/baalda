// SPDX-License-Identifier: Apache-2.0
// An outside file drop's position in page px (lib/appZoom.ts dropUnitsPerCss).
import { describe, expect, it, vi } from "vitest";
vi.mock("../ipc", () => ({ setWebviewZoom: vi.fn(), webviewWidthPx: vi.fn(), windowScaleFactor: vi.fn() }));
vi.mock("../toast", () => ({ toast: vi.fn(), dismissToast: vi.fn() }));
import { dropUnitsPerCss } from "../appZoom";

describe("drop position units", () => {
  it("a Mac reports points: a Retina screen at 100% is one unit per page px, not two", () => {
    expect(dropUnitsPerCss(2400, 2, 1200, false)).toBe(1);
  });
  it("a Mac zoomed to 150% reads 1.5 points per page px", () => {
    expect(dropUnitsPerCss(2400, 2, 800, false)).toBe(1.5);
  });
  it("Windows reports physical px: 150% screen scale and 125% app zoom", () => {
    expect(dropUnitsPerCss(1500, 1.5, 800, true)).toBe(1.875);
  });
  it("every Mac screen and zoom: a point maps back to the page px it was drawn at", () => {
    for (const scale of [1, 1.5, 2, 3]) {
      for (const zoom of [1, 1.1, 1.2, 1.3, 1.4, 1.5]) {
        const points = 1440;
        const page = points / zoom;
        const per = dropUnitsPerCss(points * scale, scale, page, false)!;
        expect(Math.abs(per - zoom)).toBeLessThan(1e-9);
      }
    }
  });
  it("nothing measured gives no answer, so the caller falls back", () => {
    expect(dropUnitsPerCss(0, 2, 1200, false)).toBeNull();
    expect(dropUnitsPerCss(2400, 2, 0, false)).toBeNull();
  });
});
