// A note registered before its folder is on the server (a folder of notes
// dropped into the sidebar, or a note opened right after): the server refused it
// ("No folder at …"), and the refusal then kept it off the server for ten
// minutes although the next pass made the folder.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../ipc", () => ({
  getVaultConfig: vi.fn(async () => null),
  setVaultConfig: vi.fn(async () => {}),
  listTree: vi.fn(async () => ({ id: "root", name: "", path: "", isDir: true, children: [], childrenLoaded: true })),
  listTags: vi.fn(async () => []),
  listNoteTitles: vi.fn(async () => []),
  writeNote: vi.fn(async () => {}),
  writeNoteIfMissing: vi.fn(async () => true),
  rebindNoteId: vi.fn(async () => true),
  isVaultMismatch: () => false,
}));
vi.mock("../../vault/seed", () => ({ seedWelcomeContent: vi.fn(async () => {}) }));
vi.mock("../../toast", () => ({ toast: vi.fn() }));

import { ApiError, type ApiClient } from "../../api";
import * as ipc from "../../ipc";
import type { TreeNode } from "../../ipc";
import { VaultRegistry } from "../registry";
import { fullTree, reconcileWithTree } from "./helpers/reconcile";

const ORG = "org-1";

function tree(paths: string[]): TreeNode {
  const root: TreeNode = { id: "root", name: "", path: "", isDir: true, children: [] };
  const byPath = new Map<string, TreeNode>([["", root]]);
  const ensure = (p: string): TreeNode => {
    const hit = byPath.get(p);
    if (hit) return hit;
    const i = p.lastIndexOf("/");
    const parent = ensure(i === -1 ? "" : p.slice(0, i));
    const n: TreeNode = { id: p, name: p.slice(i + 1), path: p, isDir: true, children: [] };
    parent.children!.push(n);
    byPath.set(p, n);
    return n;
  };
  for (const f of paths) {
    const i = f.lastIndexOf("/");
    ensure(i === -1 ? "" : f.slice(0, i)).children!.push({ id: f, name: f, path: f, isDir: false });
  }
  return root;
}

const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** Like the server: a note or folder whose parent it does not have is refused. */
function fakeApi() {
  const notes: Array<{ id: string; rel_path: string }> = [];
  const folders: Array<{ id: string; path: string }> = [];
  const state = { failFolders: false, noteCalls: [] as string[] };
  const mismatch = (dir: string) =>
    new ApiError(400, `No folder at "${dir}". Create it first.`, { code: "path_folder_mismatch" });
  const api = {
    listVaults: vi.fn(async () => [{ id: "v1", name: "v", organization_id: ORG }]),
    createVault: vi.fn(),
    listFolders: vi.fn(async () => [...folders]),
    listFolderRegistry: vi.fn(async () => ({ folders: [...folders], tombstones: [] })),
    createFolder: vi.fn(async (input: { path: string }) => {
      if (state.failFolders) throw new ApiError(400, "not now", {});
      const hit = folders.find((f) => f.path === input.path);
      if (hit) return hit;
      const dir = parentOf(input.path);
      if (dir && !folders.some((f) => f.path === dir)) throw mismatch(dir);
      const row = { id: `folder-${input.path}`, path: input.path };
      folders.push(row);
      return row;
    }),
    listNotes: vi.fn(async () => [...notes]),
    listNoteRegistry: vi.fn(async () => ({ notes: [...notes], tombstones: [] })),
    listNoteRegistryPaged: vi.fn(async () => ({ notes: [...notes], tombstones: [] })),
    createNote: vi.fn(async (input: { relPath: string; docId?: string; folderId?: string | null }) => {
      state.noteCalls.push(input.relPath);
      const dir = parentOf(input.relPath);
      const folder = folders.find((f) => f.path.toLowerCase() === dir.toLowerCase());
      if (dir && (!folder || folder.id !== input.folderId)) throw mismatch(dir);
      const row = { id: input.docId ?? `note-${input.relPath}`, rel_path: input.relPath };
      notes.push(row);
      return row;
    }),
    updateFolder: vi.fn(async () => ({})),
  };
  return { api, folders, notes, state };
}

async function setup(paths: string[] = ["top.md"]) {
  const f = fakeApi();
  const reg = new VaultRegistry(f.api as unknown as ApiClient);
  vi.mocked(ipc.listTree).mockResolvedValue(fullTree(tree(paths)));
  await reconcileWithTree(reg, { organizationId: ORG, vaultName: "v" }, tree(paths));
  f.state.noteCalls.length = 0;
  const onDisk = (p: string[]) => vi.mocked(ipc.listTree).mockResolvedValue(fullTree(tree(p)));
  return { ...f, reg, onDisk };
}

beforeEach(() => {
  vi.mocked(ipc.getVaultConfig).mockResolvedValue(null);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("registering one note in a folder the server does not have yet", () => {
  it("makes the folders first, parents first, then the note", async () => {
    const { reg, api } = await setup();
    const m = await reg.registerNote("Drop/Clients/a.md", "a", "doc-a");
    expect(m?.docId).toBe("doc-a");
    expect(api.createFolder.mock.calls.map((c) => c[0].path)).toEqual(["Drop", "Drop/Clients"]);
    expect(reg.hasFailures()).toBe(false);
  });

  it("uses the folder's id when only its capitals differ", async () => {
    const { reg, api } = await setup(["Docs/x.md"]);
    api.createFolder.mockClear();
    expect((await reg.registerNote("docs/a.md", "a", "doc-a"))?.docId).toBe("doc-a");
    expect(api.createFolder).not.toHaveBeenCalled();
  });

  it("leaves it to the pass while a removed file is still being judged", async () => {
    const { reg, api, state } = await setup();
    const pullSoon = vi.fn();
    reg.setInboundHost({ renamesUndecided: () => true, pullSoon } as never);
    expect(await reg.registerNote("New/a.md", "a", "doc-a")).toBeNull();
    expect(api.createFolder).not.toHaveBeenCalled();
    expect(state.noteCalls).toEqual([]);
    expect(reg.hasFailures()).toBe(false);
    expect(pullSoon).toHaveBeenCalled();
  });

  it("does not remake a folder the server no longer has, and is not held after it", async () => {
    const { reg, api, folders, state, onDisk } = await setup(["A/x.md"]);
    const pullSoon = vi.fn();
    reg.setInboundHost({ pullSoon } as never);
    // Replaced on the server under another id: ours is stale.
    folders[0] = { id: "folder-new", path: "A" };
    api.createFolder.mockClear();
    expect(await reg.registerNote("A/b.md", "b", "doc-b")).toBeNull();
    expect(api.createFolder).not.toHaveBeenCalled();
    expect(reg.hasFailures()).toBe(false);
    expect(pullSoon).toHaveBeenCalled();
    onDisk(["A/x.md", "A/b.md"]);
    await reg.pull();
    expect(state.noteCalls).toEqual(["A/b.md", "A/b.md"]);
    expect(reg.getMapping("A/b.md")).not.toBeNull();
  });
});

describe("what only a pass may decide", () => {
  it("makes no folder before this session's first pass (it may be a renamed one)", async () => {
    const { api, state } = fakeApi();
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(
      JSON.stringify({ serverVaultId: "v1", organizationId: ORG, docs: {}, folders: { Old: "f-old" } }),
    );
    const reg = new VaultRegistry(api as unknown as ApiClient);
    const pullSoon = vi.fn();
    reg.setInboundHost({ pullSoon } as never);
    expect(await reg.primeLocal(ORG)).toBeTruthy();
    expect(await reg.registerNote("Renamed/a.md", "a", "doc-a")).toBeNull();
    expect(api.createFolder).not.toHaveBeenCalled();
    expect(state.noteCalls).toEqual([]);
    expect(pullSoon).toHaveBeenCalled();
  });

  it("does not ask again for a folder that was refused, however often a note in it is opened", async () => {
    const { reg, api } = await setup();
    const pullSoon = vi.fn();
    reg.setInboundHost({ pullSoon } as never);
    api.createFolder.mockImplementation(async () => {
      throw new ApiError(403, "Forbidden", { code: "no_write_access" });
    });
    for (let i = 0; i < 4; i++) expect(await reg.registerNote("New/a.md", "a", "doc-a")).toBeNull();
    expect(api.createFolder).toHaveBeenCalledTimes(1);
    expect(pullSoon).not.toHaveBeenCalled();
  });

  it("makes the parents of a new subfolder first", async () => {
    const { reg, api } = await setup();
    expect(await reg.registerFolder("Made outside/Sub", "Sub")).toBe("folder-Made outside/Sub");
    expect(api.createFolder.mock.calls.map((c) => c[0].path)).toEqual(["Made outside", "Made outside/Sub"]);
    expect(reg.hasFailures()).toBe(false);
  });
});

describe("a pass whose folder could not be made", () => {
  it("does not send its notes, asks again by itself, and they go once the folder exists", async () => {
    const { reg, state, onDisk } = await setup();
    const pullAfter = vi.fn();
    reg.setInboundHost({ pullAfter } as never);
    onDisk(["top.md", "New/a.md", "New/Sub/b.md"]);
    state.failFolders = true;
    await reg.pull();
    expect(state.noteCalls).toEqual([]);
    expect(reg.failures().map((f) => f.kind)).toContain("folder");
    expect(pullAfter).toHaveBeenCalledTimes(1);
    state.failFolders = false;
    await reg.pull();
    expect(reg.getMapping("New/a.md")).not.toBeNull();
    expect(reg.getMapping("New/Sub/b.md")).not.toBeNull();
    expect(reg.hasFailures()).toBe(false);
  });

  it("stops asking by itself after a few tries", async () => {
    const { reg, state, onDisk } = await setup();
    const pullAfter = vi.fn();
    reg.setInboundHost({ pullAfter } as never);
    onDisk(["top.md", "New/a.md"]);
    state.failFolders = true;
    for (let i = 0; i < 9; i++) await reg.pull();
    expect(pullAfter).toHaveBeenCalledTimes(5);
  });
});

describe("a note refused because its folder was missing", () => {
  it("goes on the next pass once its folder is there, not ten minutes later", async () => {
    const { reg, api, folders, state, onDisk } = await setup(["A/x.md"]);
    onDisk(["A/x.md", "A/b.md"]);
    // The folder goes between the pass's listing and its create.
    const real = api.createNote.getMockImplementation()!;
    api.createNote.mockImplementationOnce(async (input) => {
      folders.length = 0;
      return real(input);
    });
    await reg.pull();
    expect(reg.getMapping("A/b.md")).toBeNull();
    // Still missing for good? Then it is not asked again on every pass.
    const asked = state.noteCalls.length;
    folders.push({ id: "folder-again", path: "A" });
    await reg.pull();
    expect(state.noteCalls.length).toBe(asked + 1);
    expect(reg.getMapping("A/b.md")).not.toBeNull();
    expect(reg.hasFailures()).toBe(false);
  });

  it("is not re-sent while the server keeps naming the same folder", async () => {
    const { reg, api, state, onDisk } = await setup(["A/x.md"]);
    onDisk(["A/x.md", "A/b.md"]);
    api.createNote.mockImplementation(async (input) => {
      state.noteCalls.push(input.relPath);
      throw new ApiError(400, "mismatch", { code: "path_folder_mismatch" });
    });
    for (let i = 0; i < 4; i++) await reg.pull();
    expect(state.noteCalls).toEqual(["A/b.md"]);
  });
});
