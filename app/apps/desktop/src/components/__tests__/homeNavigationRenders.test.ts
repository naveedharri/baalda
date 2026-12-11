// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// The sidebar's Home and Pinned sections are always mounted. They used to read
// the whole store and re-rendered on every write anywhere in the app (sync
// progress, file dots, presence: 20+ a second during a sync); now only a field
// they show re-renders them.

import { Profiler, act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../FileTree", () => ({ iconForPath: () => null, SidebarPresence: () => null }));
vi.mock("../../lib/sync/docSession", () => ({
  syncManager: { registry: { getFolderId: () => null, getMapping: () => null, getFileId: () => null } },
}));
vi.mock("../../lib/toast", () => ({ toast: vi.fn() }));
vi.mock("../../store", async () => {
  const { create } = await import("zustand");
  const tree = { path: "", name: "", isDir: true, childrenLoaded: true, children: [
    { path: "Notes", name: "Notes", isDir: true, childrenLoaded: true, children: [{ path: "Notes/a.md", name: "a.md", isDir: false }] },
  ] };
  return {
    useStore: create(() => ({
      homeSectionHidden: false, personalHomeDocId: "n1", syncEnabled: true,
      session: { user: { id: "u1" }, activeOrganizationId: "org-1" }, vaultAppearance: {}, titles: [{ id: "n1", path: "Notes/a.md" }],
      members: [], homeNavigationPath: null, openNote: null, activeVirtualTab: null,
      openHome: vi.fn(), setHome: vi.fn(), setHomeSectionHidden: vi.fn(),
      personalPins: [{ kind: "folder", path: "Notes" }, { kind: "note", docId: "n1" }], vault: { epoch: 1, path: "/v" }, tree,
      automaticItemColors: false, treeSort: "name", folderSorts: {}, itemOrder: {}, docIdByPath: {}, itemColors: {},
      locks: [], lifts: [], vaultPresence: [], revealRequest: null, openNoteByPath: vi.fn(), togglePin: vi.fn(),
      loadChildren: vi.fn(async () => {}),
      // Fields neither section shows:
      syncProgress: null, docSyncState: {}, fileSyncState: {},
    })),
  };
});

import { useStore } from "../../store";
import { HomeSection, PinnedSection } from "../HomeNavigation";

describe("Home and Pinned sections", () => {
  let root: Root;
  let host: HTMLDivElement;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("render for what they show, not for every store write", async () => {
    const renders = { home: 0, pinned: 0 };
    await act(async () =>
      root.render([
        createElement(Profiler, { key: "h", id: "home", onRender: () => void renders.home++ }, createElement(HomeSection)),
        createElement(Profiler, { key: "p", id: "pinned", onRender: () => void renders.pinned++ }, createElement(PinnedSection)),
      ]),
    );
    expect(host.querySelectorAll(".pinned-row")).toHaveLength(2);
    expect(host.textContent).toContain("a");
    const base = { ...renders };
    // A sync run: progress, note dots, file dots, many times.
    for (let i = 0; i < 25; i++) {
      await act(async () => {
        useStore.setState({ syncProgress: { phase: "downloading", done: i, total: 25 } } as never);
        useStore.setState({ docSyncState: { ["d" + i]: "synced" } } as never);
        useStore.setState({ fileSyncState: { ["f" + i]: "syncing" } } as never);
      });
    }
    expect(renders).toEqual(base);
    // What they show still moves them.
    await act(async () => useStore.setState({ personalPins: [{ kind: "note", docId: "n1" }] } as never));
    expect(renders.pinned).toBe(base.pinned + 1);
    expect(host.querySelectorAll(".pinned-row")).toHaveLength(1);
    await act(async () => useStore.setState({ homeSectionHidden: true } as never));
    expect(renders.home).toBe(base.home + 1);
    expect(host.querySelector(".home-section")).toBeNull();
    await act(async () => useStore.setState({ vaultPresence: [{ userId: "u2", docId: "n1", name: "Ada", color: "#f00", status: "online" }] } as never));
    expect(renders.pinned).toBeGreaterThan(base.pinned + 1);
  });
});
