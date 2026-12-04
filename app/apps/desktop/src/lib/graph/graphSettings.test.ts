import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY, loadSettings, saveSettings } from "./graphSettings";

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

  it("opens on Ring by default", () => {
    expect(DEFAULT_SETTINGS.shape).toBe("ring");
    expect(loadSettings().shape).toBe("ring");
  });

  it("moves saved older settings to Ring once and keeps their tuned values", () => {
    localStorage.setItem(
      "context.graph.settings.v6",
      JSON.stringify({ ...DEFAULT_SETTINGS, shape: "globe", nodeSize: 0.05 }),
    );
    const loaded = loadSettings();
    expect(loaded.shape).toBe("ring");
    expect(loaded.nodeSize).toBe(0.05);
  });

  it("keeps a shape picked after the change", () => {
    saveSettings({ ...DEFAULT_SETTINGS, shape: "globe" });
    expect(localStorage.getItem(SETTINGS_STORAGE_KEY)).not.toBeNull();
    expect(loadSettings().shape).toBe("globe");
  });
});
