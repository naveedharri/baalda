// An in-app rename re-points the open note as soon as the disk move lands,
// BEFORE the server PATCH resolves. The watcher reports the old path as
// `removed` ~150ms after the move; while a slow PATCH was still in flight the
// open note sat on a vanished path and flashed the "was removed" banner.
//
// `authManager`, `docSession` and the Tauri IPC are faked, as in
// `tabStore.test.ts`.

import { beforeEach, describe, expect, it, vi } from "vitest";

const authManager = vi.hoisted(() => ({
  api: {} as Record<string, unknown>,
  init: vi.fn(async () => null as unknown),
  currentSession: vi.fn(async () => null as unknown),
  signOut: vi.fn(async () => {}),
  getServerUrl: () => "http://localhost:3010",
}));

vi.mock("../lib/auth/authManager", () => ({ authManager, api: {} }));

/** The PATCH, held open until the test releases it. */
const patch = vi.hoisted(() => ({
  release: (() => {}) as (ok: boolean) => void,
}));

const sync = vi.hoisted(() => ({
  registry: {
    vaultId: null as string | null,
    getMapping: () => null,
    registerNote: vi.fn(async () => null),
    renamePath: vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          patch.release = (ok) => (ok ? resolve() : reject(new Error("boom")));
        }),
    ),
    // The store calls the answer-keeping twin; it delegates to the held PATCH.
    moveOnServer: vi.fn(async (from: string, to: string) => {
      await (sync.registry.renamePath as unknown as (a: string, b: string) => Promise<void>)(from, to);
      return { ok: true as const };
    }),
    revertRefusedMove: vi.fn(async () => true),
  },
  isSyncable: vi.fn(() => false),
  disable: vi.fn(),
  setViewing: vi.fn(),
  handleRegistryChanged: vi.fn(),
  willSync: vi.fn(() => false),
}));

vi.mock("../lib/sync/docSession", () => ({ syncManager: sync }));

vi.mock("../lib/bridge", () => ({
  bridgeManager: { currentBridge: () => null },
}));

const ipcMock = vi.hoisted(() => ({
  isVaultMismatch: () => false,
  peekVaultStamp: vi.fn(async () => null),
  getNoteMeta: vi.fn(async (path: string) => ({ path, id: `local-${path}`, title: path })),
  getBacklinks: vi.fn(async () => []),
  listChildren: vi.fn(async () => []),
  listTree: vi.fn(async () => ({
    id: "root",
    name: "vault",
    path: "",
    isDir: true,
    children: [],
    childrenLoaded: true,
  })),
  listTags: vi.fn(async () => []),
  listNoteTitles: vi.fn(async () => []),
  clearLastVault: vi.fn(async () => {}),
  getVaultEpoch: vi.fn(async () => 1),
  renamePath: vi.fn(async () => {}),
}));

vi.mock("../lib/ipc", () => ipcMock);

import { useStore } from "../store";

const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.clearAllMocks();
  useStore.setState({
    openNote: null,
    openTabs: [],
    noteRemoved: false,
    vault: null,
    tree: null,
    titles: [],
    syncEnabled: false,
  });
});

describe("local indexed filesystem moves", () => {
  it("follows an HTML identity across split watcher batches without following an identical copy", async () => {
    useStore.setState({
      vault: { path: "/synthetic/rename", name: "rename", epoch: 101 },
      titles: [{ id: "home-id", path: "Home.html", title: "Home" }, { id: "copy-id", path: "Copy.html", title: "Copy" }],
      openNote: { id: "home-id", path: "Home.html", title: "Home" },
      openTabs: ["Home.html", "Copy.html"], personalHomeDocId: "home-id",
      personalPins: [{ kind: "note", docId: "home-id" }],
    });
    await useStore.getState().patchTitles([{ path: "Home.html", kind: "removed" }]);
    ipcMock.getNoteMeta.mockResolvedValueOnce({ id: "home-id", path: "Dashboard.html", title: "Dashboard" });
    await useStore.getState().patchTitles([{ path: "Dashboard.html", kind: "modified" }]);
    expect(useStore.getState().openNote?.path).toBe("Dashboard.html");
    expect(useStore.getState().openTabs).toEqual(["Dashboard.html", "Copy.html"]);
    expect(useStore.getState().personalHomeDocId).toBe("home-id");
    expect(useStore.getState().personalPins).toEqual([{ kind: "note", docId: "home-id" }]);
  });
  it("leaves synced path following to the registry", async () => {
    useStore.setState({ vault: { path: "/synthetic/synced", name: "synced", epoch: 102 }, syncEnabled: true,
      titles: [{ id: "home-id", path: "Home.html", title: "Home" }],
      openNote: { id: "home-id", path: "Home.html", title: "Home" }, openTabs: ["Home.html"] });
    ipcMock.listNoteTitles.mockResolvedValueOnce([{ id: "home-id", path: "Dashboard.html", title: "Dashboard" }] as never);
    await useStore.getState().refreshTitles();
    expect(useStore.getState().openNote?.path).toBe("Home.html");
  });
});

describe("renameNoteFileExact", () => {
  it("re-points the open note before the server rename resolves", async () => {
    await useStore.getState().openNoteByPath("a.md");
    expect(useStore.getState().openNote?.path).toBe("a.md");

    const done = useStore.getState().renameNoteFileExact("a.md", "b.md");
    await flush();
    // The PATCH is still pending, and the note already follows the move.
    expect(sync.registry.renamePath).toHaveBeenCalledWith("a.md", "b.md");
    expect(useStore.getState().openNote?.path).toBe("b.md");
    expect(useStore.getState().openTabs).toEqual(["b.md"]);
    expect(useStore.getState().noteRemoved).toBe(false);

    patch.release(true);
    await expect(done).resolves.toBe(true);
    expect(useStore.getState().openNote?.path).toBe("b.md");
  });

  it("keeps the disk rename and the new path when the PATCH fails", async () => {
    await useStore.getState().openNoteByPath("a.md");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const done = useStore.getState().renameNoteFileExact("a.md", "b.md");
    await flush();
    patch.release(false);
    await expect(done).resolves.toBe(true);
    expect(useStore.getState().openNote?.path).toBe("b.md");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("followNoteRenames (a folder swap)", () => {
  it("moves the open note with its own id and the tabs as one permutation", () => {
    useStore.setState({
      openNote: { id: "x", path: "A/same.md", title: "same" },
      openTabs: ["A/same.md", "B/same.md", "C/other.md"],
    });
    const moves = [
      { docId: "x", from: "A/same.md", to: "B/same.md" },
      { docId: "y", from: "B/same.md", to: "A/same.md" },
    ];
    useStore.getState().followNoteRenames(moves);
    expect(useStore.getState().openNote?.path).toBe("B/same.md");
    expect(useStore.getState().openTabs).toEqual(["B/same.md", "A/same.md", "C/other.md"]);
  });

  it("one rename at a time sent the open note there and straight back", () => {
    useStore.setState({ openNote: { id: "x", path: "A/same.md", title: "same" }, openTabs: ["A/same.md"] });
    useStore.getState().followNoteRename("A/same.md", "B/same.md");
    useStore.getState().followNoteRename("B/same.md", "A/same.md");
    // Why the swap uses the batch: the open note ended up on the OTHER note's path.
    expect(useStore.getState().openNote?.path).toBe("A/same.md");
  });
});
