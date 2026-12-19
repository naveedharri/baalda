import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, SETTING_RANGES, SETTINGS_STORAGE_KEY, loadSettings, saveSettings } from "./graphSettings";

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k) => (m.has(k) ? m.get(k)! : null),
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => { m.delete(k); },
    setItem: (k, v) => { m.set(k, String(v)); },
  };
}

describe("graph settings", () => {
  const original = (globalThis as { localStorage?: Storage }).localStorage;
  beforeEach(() => {
    (globalThis as { localStorage?: Storage }).localStorage = memoryStorage();
  });
  afterEach(() => {
    (globalThis as { localStorage?: Storage }).localStorage = original;
  });

  it("opens on Globe by default", () => {
    expect(DEFAULT_SETTINGS.shape).toBe("globe");
    expect(loadSettings().shape).toBe("globe");
  });

  it("opens on the shape someone picked, every time after", () => {
    saveSettings({ ...DEFAULT_SETTINGS, shape: "orbit" });
    expect(loadSettings().shape).toBe("orbit");
    saveSettings({ ...loadSettings(), shape: "ring" });
    expect(loadSettings().shape).toBe("ring");
  });

  it("moves v8 settings to Globe once, keeping everything else", () => {
    localStorage.setItem(
      "context.graph.settings.v8",
      JSON.stringify({ ...DEFAULT_SETTINGS, shape: "orbit", labelScale: 0.9, charge: -120 }),
    );
    const loaded = loadSettings();
    expect(loaded.shape).toBe("globe");
    expect(loaded.labelScale).toBe(0.9);
    expect(loaded.charge).toBe(-120);
  });

  it("moves older settings to Globe once, keeping the looks but not the old forces", () => {
    for (const version of ["v6", "v7"]) {
      localStorage.clear();
      localStorage.setItem(
        `context.graph.settings.${version}`,
        JSON.stringify({ ...DEFAULT_SETTINGS, shape: "ring", labelScale: 0.9, charge: -1500, linkDistance: 400 }),
      );
      const loaded = loadSettings();
      expect(loaded.shape).toBe("globe");
      expect(loaded.labelScale).toBe(0.9);
      expect(loaded.charge).toBe(DEFAULT_SETTINGS.charge);
      expect(loaded.linkDistance).toBe(DEFAULT_SETTINGS.linkDistance);
    }
  });

  it("brings out-of-range and broken values back inside the sliders", () => {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ nodeSize: 99, gravity: "lots", search: "old" }));
    const loaded = loadSettings();
    expect(loaded.nodeSize).toBe(SETTING_RANGES.nodeSize.max);
    expect(loaded.gravity).toBe(DEFAULT_SETTINGS.gravity);
    expect(loaded.search).toBe("");
  });

  it("keeps a shape picked after the change", () => {
    saveSettings({ ...DEFAULT_SETTINGS, shape: "globe" });
    expect(localStorage.getItem(SETTINGS_STORAGE_KEY)).not.toBeNull();
    expect(loadSettings().shape).toBe("globe");
  });
});
