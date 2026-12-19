// A folder this device deleted moments ago and the user made again under the
// same name is held back while the delete's mark lasts (it may be the deleted
// folder itself, its removal still to come). Notes held that way asked for a
// pull once the mark ended; a folder did not, so a re-made folder holding only
// files (or nothing) stayed off the server, every file inside it waiting, until
// some unrelated change came along.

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

import type { ApiClient } from "../../api";
import * as ipc from "../../ipc";
import type { TreeNode } from "../../ipc";
import { VaultRegistry, type InboundHost } from "../registry";
import { fullTree, reconcileWithTree } from "./helpers/reconcile";

const ORG = "org-1";

function fakeApi() {
  const folders: { id: string; path: string; name: string }[] = [{ id: "fa", path: "A", name: "A" }];
  const notes = [{ id: "a1", rel_path: "A/a.md" }];
  const listing = () => ({ notes: notes.map((n) => ({ ...n })), tombstones: [] });
  return {
    folders,
    listVaults: vi.fn(async () => [{ id: "v1", name: "v", organization_id: ORG }]),
    createVault: vi.fn(),
    listFolders: vi.fn(async () => folders),
    listFolderRegistry: vi.fn(async () => ({ folders: folders.map((f) => ({ ...f })), tombstones: [] })),
    createFolder: vi.fn(async (input: { path: string }) => {
      const f = { id: `folder-${input.path}`, path: input.path, name: input.path };
      folders.push(f);
      return { id: f.id };
    }),
    listNotes: vi.fn(async () => notes),
    listNoteRegistry: vi.fn(async () => listing()),
    listNoteRegistryPaged: vi.fn(async () => listing()),
    createNote: vi.fn(async (input: { relPath: string; id?: string }) => ({ id: input.id ?? `note-${input.relPath}`, rel_path: input.relPath })),
    updateNote: vi.fn(async () => ({})),
    updateFolder: vi.fn(async () => ({})),
  };
}

function treeWith(extraDirs: TreeNode[]): TreeNode {
  return {
    id: "root",
    name: "",
    path: "",
    isDir: true,
    children: [
      { id: "A", name: "A", path: "A", isDir: true, children: [{ id: "A/a.md", name: "a.md", path: "A/a.md", isDir: false }] },
      ...extraDirs,
    ],
  };
}

beforeEach(() => {
  vi.useRealTimers();
  vi.mocked(ipc.getVaultConfig).mockResolvedValue(null);
  vi.mocked(ipc.listNoteTitles).mockResolvedValue([{ id: "a1", path: "A/a.md" }] as never);
  vi.mocked(ipc.listBinaries).mockResolvedValue([] as never);
});

describe("VaultRegistry — a folder re-made where this device just deleted one", () => {
  it("waits while the delete's mark lasts, asks for a pull when it ends, and then registers", async () => {
    const api = fakeApi();
    const reg = new VaultRegistry(api as unknown as ApiClient);
    const pullAfter = vi.fn();
    const host: InboundHost = {
      releaseDoc: async () => {},
      notePathChanged: () => {},
      noteRemoved: () => {},
      materializeContent: async () => false,
      pullAfter,
    };
    reg.setInboundHost(host);
    await reconcileWithTree(reg, { organizationId: ORG, vaultName: "v" }, treeWith([]));
    expect(reg.getFolderId("A")).toBe("fa");

    const t0 = Date.now();
    vi.useFakeTimers({ now: t0, toFake: ["Date"] });
    reg.markOwnDeletes(["Files"]);
    // Made again a moment later, holding only a picture.
    const files: TreeNode = { id: "Files", name: "Files", path: "Files", isDir: true, children: [] };
    vi.mocked(ipc.listTree).mockResolvedValue(fullTree(treeWith([files])));
    vi.mocked(ipc.listBinaries).mockResolvedValue([{ path: "Files/pic.png", size: 10, modifiedMs: t0 }] as never);

    await reg.pull();
    expect(api.createFolder).not.toHaveBeenCalled();
    expect(pullAfter).toHaveBeenCalled();
    const wait = pullAfter.mock.calls[pullAfter.mock.calls.length - 1][0] as number;
    expect(wait).toBeGreaterThan(50_000);
    expect(wait).toBeLessThanOrEqual(61_000);

    vi.setSystemTime(t0 + wait);
    await reg.pull();
    expect(api.createFolder).toHaveBeenCalledWith(expect.objectContaining({ path: "Files" }));
    expect(reg.getFolderId("Files")).toBe("folder-Files");
  });
});
