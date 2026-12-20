// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import {
  RELOAD_RESTORE_MAX_AGE_MS,
  foldersInOpenOrder,
  parseSnapshot,
  tabsToRestore,
} from "../reloadRestore";

const snap = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ v: 1, vault: "/v/A", tabs: ["a.md", "b/c.md"], active: "b/c.md", folders: ["b"], at: 1000, ...over });

describe("parseSnapshot", () => {
  it("reads a fresh snapshot for the same vault", () => {
    expect(parseSnapshot(snap(), "/v/A", 2000)).toEqual({
      v: 1, vault: "/v/A", tabs: ["a.md", "b/c.md"], active: "b/c.md", folders: ["b"], at: 1000,
    });
  });
  it("ignores another vault, a stale one, a future one and junk", () => {
    expect(parseSnapshot(snap(), "/v/B", 2000)).toBeNull();
    expect(parseSnapshot(snap(), "/v/A", 1000 + RELOAD_RESTORE_MAX_AGE_MS + 1)).toBeNull();
    expect(parseSnapshot(snap({ at: 60_000 }), "/v/A", 1000)).toBeNull();
    expect(parseSnapshot("{", "/v/A", 2000)).toBeNull();
    expect(parseSnapshot(null, "/v/A", 2000)).toBeNull();
    expect(parseSnapshot(snap({ v: 2 }), "/v/A", 2000)).toBeNull();
  });
  it("keeps only strings, once each", () => {
    const p = parseSnapshot(snap({ tabs: ["a.md", 3, "", "a.md", null], folders: "b", active: 7 }), "/v/A", 2000);
    expect(p?.tabs).toEqual(["a.md"]);
    expect(p?.folders).toEqual([]);
    expect(p?.active).toBeNull();
  });
});

describe("foldersInOpenOrder", () => {
  it("opens parents before children, once each", () => {
    expect(foldersInOpenOrder(["x/y/z", "b", "x", "x/y", "a/b", "b"])).toEqual(["b", "x", "a/b", "x/y", "x/y/z"]);
  });
});

describe("tabsToRestore", () => {
  it("drops files that are gone and keeps the order", () => {
    expect(tabsToRestore({ tabs: ["a.md", "gone.md", "c.md"], active: "c.md" }, (p) => p !== "gone.md")).toEqual({
      tabs: ["a.md", "c.md"],
      active: "c.md",
    });
  });
  it("shows the last tab when the one showing is gone", () => {
    expect(tabsToRestore({ tabs: ["a.md", "c.md"], active: "c.md" }, (p) => p === "a.md")).toEqual({
      tabs: ["a.md"],
      active: "a.md",
    });
    expect(tabsToRestore({ tabs: ["a.md"], active: null }, () => false)).toEqual({ tabs: [], active: null });
  });
});
