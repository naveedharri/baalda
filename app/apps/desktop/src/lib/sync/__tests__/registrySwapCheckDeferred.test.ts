// Two folders that traded names on disk become ONE server swap (`folderSwap.ts`).
//
// The hint that asks for that check used to be spent before the check had
// looked: a pass that bailed out first (the index read failing for a moment,
// the health call answering nothing, the pass going stale) cleared it, and the
// swapped notes then went up one by one. Each folder's sharing stayed with its
// NAME, so a member who could read one folder read the other folder's notes.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../ipc", () => ({
  getVaultConfig: vi.fn(async () => null),
  setVaultConfig: vi.fn(async () => {}),
  listTree: vi.fn(async () => ({ id: "root", name: "", path: "", isDir: true, children: [], childrenLoaded: true })),
  listTags: vi.fn(async () => []),
  listNoteTitles: vi.fn(async () => []),
  writeNote: vi.fn(async () => {}),
  writeNoteIfMissing: vi.fn(async () => true),
  rebindNoteId: vi.fn(async () => true),
  ensureFolder: vi.fn(async () => true),
  listBinaries: vi.fn(async () => []),
  readNote: vi.fn(async () => ""),
  contentEvidence: vi.fn(async () => ({ bases: [], files: [] })),
  swapNoteIds: vi.fn(async () => {}),
  renamePath: vi.fn(async () => {}),
  isVaultMismatch: () => false,
}));
vi.mock("../../vault/seed", () => ({ seedWelcomeContent: vi.fn(async () => {}) }));

import { ApiError, type ApiClient } from "../../api";
import * as ipc from "../../ipc";
import type { TreeNode } from "../../ipc";
import { VaultRegistry, type InboundHost } from "../registry";
import { fullTree, reconcileWithTree } from "./helpers/reconcile";

const ORG = "org-1";

function tree(paths: string[]): TreeNode {
  const root: TreeNode = { id: "root", name: "", path: "", isDir: true, children: [] };
  const dirs = new Map<string, TreeNode>();
  for (const f of paths) {
    const d = f.slice(0, f.indexOf("/"));
    let dir = dirs.get(d);
    if (!dir) {
      dir = { id: d, name: d, path: d, isDir: true, children: [] };
      dirs.set(d, dir);
      root.children!.push(dir);
    }
    dir.children!.push({ id: f, name: f.slice(d.length + 1), path: f, isDir: false });
  }
  return root;
}

function fakeApi() {
  const folders = [
    { id: "fa", path: "A", name: "A" },
    { id: "fb", path: "B", name: "B" },
  ];
  const notes = [
    { id: "ra", rel_path: "A/readme.md" },
    { id: "a1", rel_path: "A/a.md" },
    { id: "rb", rel_path: "B/readme.md" },
    { id: "b1", rel_path: "B/b.md" },
  ];
  const listing = () => ({ notes: notes.map((n) => ({ ...n })), tombstones: [] });
  return {
    folders,
    notes,
    listVaults: vi.fn(async () => [{ id: "v1", name: "v", organization_id: ORG }]),
    createVault: vi.fn(),
    listFolders: vi.fn(async () => folders),
    listFolderRegistry: vi.fn(async () => ({ folders: folders.map((f) => ({ ...f })), tombstones: [] })),
    createFolder: vi.fn(async (input: { path: string }) => ({ id: `folder-${input.path}` })),
    listNotes: vi.fn(async () => notes),
    listNoteRegistry: vi.fn(async () => listing()),
    listNoteRegistryPaged: vi.fn(async () => listing()),
    createNote: vi.fn(async (input: { relPath: string; id?: string }) => ({ id: input.id ?? `note-${input.relPath}`, rel_path: input.relPath })),
    updateNote: vi.fn(async () => ({})),
    updateFolder: vi.fn(async () => ({})),
    swapFolders: vi.fn(async (a: string, b: string) => {
      const fa = folders.find((f) => f.id === a)!;
      const fb = folders.find((f) => f.id === b)!;
      const [pa, pb] = [fa.path, fb.path];
      for (const n of notes) {
        if (n.rel_path.startsWith(pa + "/")) n.rel_path = pb + n.rel_path.slice(pa.length);
        else if (n.rel_path.startsWith(pb + "/")) n.rel_path = pa + n.rel_path.slice(pb.length);
      }
      fa.path = fa.name = pb;
      fb.path = fb.name = pa;
      return {};
    }),
  };
}

const BEFORE = ["A/readme.md", "A/a.md", "B/readme.md", "B/b.md"];
/** `mv A t; mv B A; mv t B`: the same names, each folder holding the other's notes. */
const AFTER = ["A/readme.md", "A/b.md", "B/readme.md", "B/a.md"];
const SWAPPED_INDEX = [
  { id: "ra", path: "B/readme.md" },
  { id: "a1", path: "B/a.md" },
  { id: "rb", path: "A/readme.md" },
  { id: "b1", path: "A/b.md" },
];

async function setup(features: () => Promise<ReadonlySet<string>>) {
  const api = fakeApi();
  const reg = new VaultRegistry(api as unknown as ApiClient);
  const pullAfter = vi.fn();
  const host: InboundHost = {
    releaseDoc: async () => {},
    notePathChanged: () => {},
    noteRemoved: () => {},
    materializeContent: async () => false,
    serverFeatures: features,
    pullAfter,
  };
  reg.setInboundHost(host);
  vi.mocked(ipc.listNoteTitles).mockResolvedValue(
    BEFORE.map((p) => ({ id: api.notes.find((n) => n.rel_path === p)!.id, path: p })) as never,
  );
  await reconcileWithTree(reg, { organizationId: ORG, vaultName: "v" }, tree(BEFORE));
  expect(reg.getFolderId("A")).toBe("fa");
  // The swap, then the watcher's hint.
  vi.mocked(ipc.listTree).mockResolvedValue(fullTree(tree(AFTER)));
  vi.mocked(ipc.listNoteTitles).mockResolvedValue(SWAPPED_INDEX as never);
  reg.hintFolderSwapCheck();
  return { api, reg, pullAfter };
}

const SWAP = new Set(["folder-swap"]);

beforeEach(() => {
  vi.mocked(ipc.getVaultConfig).mockResolvedValue(null);
  vi.mocked(ipc.listNoteTitles).mockReset();
});

describe("VaultRegistry — a folder swap check a pass could not run", () => {
  it("a passing index failure keeps the check due; the next pass swaps both folders in one step", async () => {
    const { api, reg, pullAfter } = await setup(async () => SWAP);
    vi.mocked(ipc.listNoteTitles).mockRejectedValueOnce(new Error("index busy"));

    await reg.pull();
    expect(api.swapFolders).not.toHaveBeenCalled();
    expect(reg.swapCheckOwed()).toBe(true);
    expect(pullAfter).toHaveBeenCalled();

    await reg.pull();
    expect(api.swapFolders).toHaveBeenCalledTimes(1);
    expect(reg.swapCheckOwed()).toBe(false);
    expect(reg.getFolderId("A")).toBe("fb");
    expect(reg.getFolderId("B")).toBe("fa");
    expect(reg.getMapping("A/readme.md")?.docId).toBe("rb");
    expect(reg.getMapping("B/readme.md")?.docId).toBe("ra");
    expect(reg.getMapping("A/b.md")?.docId).toBe("b1");
    // Nothing went up one by one.
    expect(api.updateNote).not.toHaveBeenCalled();
    expect(api.updateFolder).not.toHaveBeenCalled();
  });

  it("two folders holding only videos trade as folders too: sharing goes with the videos", async () => {
    const { api, reg } = await setup(async () => SWAP);
    vi.mocked(ipc.listNoteTitles).mockResolvedValue([] as never);
    for (const p of BEFORE) (reg as unknown as { byPath: Map<string, unknown> }).byPath.delete(p);
    const add = (p: string, id: string, sha: string) => {
      reg.setFileId(p, id);
      reg.setFileBase(id, sha);
    };
    add("A/x.mp4", "ax", "sha-ax");
    add("A/y.mp4", "ay", "sha-ay");
    add("B/x.mp4", "bx", "sha-bx");
    const disk = (rows: Record<string, string | null>) =>
      vi.mocked(ipc.listBinaries).mockResolvedValue(
        Object.entries(rows).map(([relPath, sha256]) => ({ relPath, sha256, size: 1 })) as never,
      );
    // Nobody has read them since: no evidence, so nothing is moved on a guess.
    disk({ "A/x.mp4": null, "B/x.mp4": null, "B/y.mp4": null });
    const checked = reg as unknown as { pairFolderSwaps: (...a: unknown[]) => Promise<boolean> };
    const run = () => {
      reg.hintFolderSwapCheck();
      return checked.pairFolderSwaps(
        [{ path: "A" }, { path: "B" }], [{ id: "fa", path: "A", name: "A" }, { id: "fb", path: "B", name: "B" }], [], async () => [],
      );
    };
    await run();
    expect(api.swapFolders).not.toHaveBeenCalled();
    disk({ "A/x.mp4": "sha-bx", "B/x.mp4": "sha-ax", "B/y.mp4": "sha-ay" });
    await run();
    expect(api.swapFolders).toHaveBeenCalledTimes(1);
    expect(reg.getFolderId("B")).toBe("fa");
    expect(Object.fromEntries(reg.mappedFiles().map((f) => [f.relPath, f.fileId]))).toEqual({
      "B/x.mp4": "ax", "B/y.mp4": "ay", "A/x.mp4": "bx",
    });
    vi.mocked(ipc.listBinaries).mockResolvedValue([]);
  });

  it("the check stays due while its server call runs, until the remap is done", async () => {
    const { api, reg } = await setup(async () => SWAP);
    let duringCall: boolean | null = null;
    const settled = vi.fn();
    (reg as unknown as { host: InboundHost }).host.swapCheckSettled = settled;
    const swap = api.swapFolders.getMockImplementation()!;
    api.swapFolders.mockImplementation(async (a: string, b: string) => {
      // A teammate's update landing now must still wait: the maps are old.
      duringCall = reg.swapCheckOwed();
      expect(reg.getMapping("A/readme.md")?.docId).toBe("ra");
      return swap(a, b);
    });
    await reg.pull();
    expect(duringCall).toBe(true);
    expect(reg.swapCheckOwed()).toBe(false);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(reg.getMapping("A/readme.md")?.docId).toBe("rb");
  });

  it("server features that could not be read keep it due too", async () => {
    let calls = 0;
    const { api, reg } = await setup(async () => (++calls === 1 ? new Set<string>() : SWAP));
    calls = 0;
    await reg.pull();
    expect(api.swapFolders).not.toHaveBeenCalled();
    expect(reg.swapCheckOwed()).toBe(true);
    await reg.pull();
    expect(api.swapFolders).toHaveBeenCalledTimes(1);
  });

  it("a server without folder swaps spends it at once", async () => {
    const { api, reg, pullAfter } = await setup(async () => new Set(["notes-with-state"]));
    pullAfter.mockClear();
    await reg.pull();
    expect(api.swapFolders).not.toHaveBeenCalled();
    expect(reg.swapCheckOwed()).toBe(false);
    expect(pullAfter).not.toHaveBeenCalled();
  });

  it("lets each swapped note go WITHOUT a write and re-points them as one permutation", async () => {
    const { api, reg } = await setup(async () => SWAP);
    const host = (reg as unknown as { host: InboundHost }).host;
    const released: Array<[string, { write?: boolean } | undefined]> = [];
    host.releaseDoc = async (id, opts) => {
      released.push([id, opts]);
    };
    const single = vi.fn();
    host.notePathChanged = single;
    const batches: Array<ReadonlyArray<{ docId: string; from: string; to: string }>> = [];
    host.notePathsChanged = (moves) => {
      batches.push(moves);
    };
    await reg.pull();
    expect(api.swapFolders).toHaveBeenCalledTimes(1);
    // The disk already swapped: a write at a note's old path lands on the
    // other folder's same-named note.
    expect(released.map(([id]) => id).sort()).toEqual(["a1", "b1", "ra", "rb"]);
    expect(released.every(([, o]) => o?.write === false)).toBe(true);
    // One batch: one by one, the two readme.md moves re-pointed the open note
    // to the other folder and straight back.
    expect(single).not.toHaveBeenCalled();
    expect(batches).toHaveLength(1);
    const to = Object.fromEntries(batches[0]!.map((m) => [m.docId, m.to]));
    expect(to).toEqual({ ra: "B/readme.md", a1: "B/a.md", rb: "A/readme.md", b1: "A/b.md" });
  });

  it("a swap the server refuses lets no note go: the disk goes back and the open note stays open", async () => {
    const { api, reg } = await setup(async () => SWAP);
    const host = (reg as unknown as { host: InboundHost }).host;
    const released: string[] = [];
    host.releaseDoc = async (id) => {
      released.push(id);
    };
    api.swapFolders.mockRejectedValueOnce(new ApiError(403, "not yours", { code: "rename_not_creator" }));
    await reg.pull();
    expect(api.swapFolders).toHaveBeenCalledTimes(1);
    expect(released).toEqual([]);
    expect(reg.getMapping("A/readme.md")?.docId).toBe("ra");
  });

  it("an index that keeps failing gives the check up after a few passes", async () => {
    const { api, reg } = await setup(async () => SWAP);
    vi.mocked(ipc.listNoteTitles).mockRejectedValue(new Error("index gone"));
    for (let i = 0; i < 10 && reg.swapCheckOwed(); i++) await reg.pull().catch(() => undefined);
    expect(reg.swapCheckOwed()).toBe(false);
    expect(api.swapFolders).not.toHaveBeenCalled();
  });
});
