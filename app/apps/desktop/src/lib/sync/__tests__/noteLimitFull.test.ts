// A full vault: once the server answers `note_limit_reached`, every other new
// note would get the same answer. They stay on this computer without asking,
// are not reported one by one, and one note asks again when the wait is over;
// room made here (an upgrade, notes deleted) asks at once.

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
import {
  HELD_REFUSAL_RETRY_MS,
  VaultRegistry,
} from "../registry";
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


/** A server with room for `room` more notes, answering batches item by item. */
function fullServer(room: number) {
  const notes: Array<{ id: string; rel_path: string }> = [];
  let left = room;
  const sent: string[][] = [];
  const api = {
    listVaults: vi.fn(async () => [{ id: "v1", name: "v", organization_id: ORG }]),
    createVault: vi.fn(),
    listFolders: vi.fn(async () => []),
    listFolderRegistry: vi.fn(async () => ({ folders: [], tombstones: [] })),
    createFolder: vi.fn(async (input: { path: string }) => ({ id: `folder-${input.path}`, path: input.path })),
    listNotes: vi.fn(async () => notes),
    listNoteRegistry: vi.fn(async () => ({ notes, tombstones: [] })),
    listNoteRegistryPaged: vi.fn(async () => ({ notes, tombstones: [] })),
    deleteNote: vi.fn(async () => ({})),
    createNote: vi.fn(async (input: { relPath: string; docId?: string }) => {
      sent.push([input.relPath]);
      if (left <= 0) throw new ApiError(402, "Payment Required", { code: "note_limit_reached", error: "note limit" });
      left--;
      const row = { id: input.docId ?? `note-${input.relPath}`, rel_path: input.relPath };
      notes.push(row);
      return { ...row, created: true };
    }),
    batchCreateNotes: vi.fn(async (_vaultId: string, items: Array<{ relPath: string; docId?: string }>) => {
      sent.push(items.map((i) => i.relPath));
      return items.map((i) => {
        if (left <= 0) {
          return { relPath: i.relPath, docId: null, status: "error", folderId: null, title: null, code: "note_limit_reached", error: "Your plan's note limit has been reached." };
        }
        left--;
        const id = i.docId ?? `note-${i.relPath}`;
        notes.push({ id, rel_path: i.relPath });
        return { relPath: i.relPath, docId: id, status: "created", folderId: null, title: null, code: null, error: null };
      });
    }),
    updateFolder: vi.fn(async () => ({})),
    makeRoom: (n: number) => {
      left += n;
    },
  };
  return { api, sent, notes };
}

const names = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `n${String(i + from).padStart(4, "0")}.md`);

beforeEach(() => {
  vi.mocked(ipc.getVaultConfig).mockResolvedValue(null);
});
afterEach(() => {
  vi.useRealTimers();
});

async function setup(paths: string[], room: number) {
  const srv = fullServer(room);
  const reg = new VaultRegistry(srv.api as unknown as ApiClient);
  const failures = vi.fn();
  reg.setFailureListener(failures);
  const pullAfter = vi.fn();
  reg.setInboundHost({ pullAfter } as never);
  vi.mocked(ipc.listTree).mockResolvedValue(fullTree(tree(paths)));
  await reconcileWithTree(reg, { organizationId: ORG, vaultName: "v" }, tree(paths));
  return { ...srv, reg, failures, pullAfter };
}
const itemsSent = (sent: string[][]) => sent.reduce((n, s) => n + s.length, 0);

describe("VaultRegistry — a vault full for new notes", () => {
  it("stops sending at the first refusal and reports no note on its own", async () => {
    const { sent, reg, failures, notes } = await setup(names(300), 10);
    expect(notes).toHaveLength(10);
    // One batch of 100 found the limit; nothing after it was sent.
    expect(itemsSent(sent)).toBeLessThanOrEqual(100 * 4);
    expect(sent.length).toBeLessThanOrEqual(4);
    expect(failures.mock.calls.filter(([f]) => f.code === "note_limit_reached")).toHaveLength(0);
    // Every note not taken is held and counted for the vault-full card.
    expect(reg.noteLimitRefusalCount()).toBe(290);
    expect(reg.limitCode()).toBe("note_limit_reached");
    expect(reg.isNoteLimitFull()).toBe(true);
  });

  it("asks nothing on later passes, and a new note made meanwhile is held too", async () => {
    const { sent, reg } = await setup(names(300), 10);
    const before = sent.length;
    vi.mocked(ipc.listTree).mockResolvedValue(fullTree(tree([...names(300), "new.md"])));
    for (let i = 0; i < 5; i++) await reg.pull();
    expect(sent.length).toBe(before);
    expect(reg.isNoteLimitRefused("new.md")).toBe(true);
  });

  it("when the wait is over, one note asks; refused, the wait doubles", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { sent, reg } = await setup(names(300), 10);
    const before = sent.length;
    vi.setSystemTime(Date.now() + HELD_REFUSAL_RETRY_MS + 1000);
    await reg.pull();
    expect(sent.length).toBe(before + 1);
    expect(sent[sent.length - 1]).toHaveLength(1);
    // Refused again: nothing until twice the wait.
    vi.setSystemTime(Date.now() + HELD_REFUSAL_RETRY_MS + 1000);
    await reg.pull();
    expect(sent.length).toBe(before + 1);
    vi.setSystemTime(Date.now() + HELD_REFUSAL_RETRY_MS + 1000);
    await reg.pull();
    expect(sent.length).toBe(before + 2);
  });

  it("room made elsewhere: the one note that asks is taken, then everything held goes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { api, sent, reg, pullAfter, notes } = await setup(names(300), 10);
    api.makeRoom(1000);
    vi.setSystemTime(Date.now() + HELD_REFUSAL_RETRY_MS + 1000);
    await reg.pull();
    expect(sent[sent.length - 1]).toHaveLength(1);
    expect(reg.isNoteLimitFull()).toBe(false);
    expect(pullAfter).toHaveBeenCalled();
    await reg.pull();
    expect(notes).toHaveLength(300);
    expect(reg.noteLimitRefusalCount()).toBe(0);
  });

  it("deleting notes here asks with one note at once; an upgrade sends them all", async () => {
    const { api, sent, reg, notes } = await setup(names(300), 10);
    const before = sent.length;
    reg.probeNoteLimitSoon();
    await reg.pull();
    expect(sent.length).toBe(before + 1);
    expect(sent[sent.length - 1]).toHaveLength(1);
    // An upgrade: no probe needed, everything goes on the next pass.
    api.makeRoom(1000);
    expect(reg.retryNoteLimitRefusals()).toBe(true);
    await reg.pull();
    expect(notes).toHaveLength(300);
  });

  it("a note made in the app while the vault is full waits with the others, unasked", async () => {
    const { sent, reg, failures, api } = await setup(names(30), 10);
    const before = sent.length;
    api.createNote.mockClear();
    expect(await reg.registerNote("Made now.md", "Made now", "doc-made-now")).toBeNull();
    expect(api.createNote).not.toHaveBeenCalled();
    expect(sent.length).toBe(before);
    expect(failures.mock.calls.filter(([f]) => f.code === "note_limit_reached")).toHaveLength(0);
    expect(reg.noteLimitRefusalCount()).toBe(21);
  });

  it("while the pass's one check is still out (or its answer never came), a note made in the app still waits", async () => {
    const { reg, api, sent } = await setup(names(30), 10);
    // The check went out and nothing came back yet.
    (reg as unknown as { noteLimitFull: { probing: boolean } }).noteLimitFull.probing = true;
    const before = sent.length;
    api.createNote.mockClear();
    expect(await reg.registerNote("Made now.md", "Made now", "doc-made-now")).toBeNull();
    expect(await reg.registerNote("Made too.md", "Made too", "doc-made-too")).toBeNull();
    expect(api.createNote).not.toHaveBeenCalled();
    expect(sent.length).toBe(before);
    expect(reg.isNoteLimitFull()).toBe(true);
  });

  it("round after round: exactly one note asks each time the wait is due, re-opening a held note changes nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { sent, reg, api } = await setup(names(300), 10);
    const STEP = 10 * 60_000;
    const gaps: number[] = [];
    let last = Date.now();
    for (let round = 0; round < 5; round++) {
      const before = sent.length;
      let asked = 0;
      // Step through time until one note asks; nothing may ask before that.
      for (let i = 0; i < 60 && asked === 0; i++) {
        vi.setSystemTime(Date.now() + STEP);
        // A held note opened in the app meanwhile: no request, no new failure.
        api.createNote.mockClear();
        await reg.registerNote("n0200.md", "n0200", "note-n0200.md");
        expect(api.createNote).not.toHaveBeenCalled();
        await reg.pull();
        asked = sent.length - before;
      }
      expect(asked).toBe(1);
      expect(sent[sent.length - 1]).toHaveLength(1);
      // The same pass again asks nothing more.
      await reg.pull();
      expect(sent.length).toBe(before + 1);
      gaps.push(Date.now() - last);
      last = Date.now();
    }
    // Each refused round waits longer than the one before, up to the cap.
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]).toBeGreaterThanOrEqual(gaps[i - 1]);
    expect(gaps[gaps.length - 1]).toBeGreaterThan(gaps[0]);
    // A delete after all that still asks with one note at once.
    const before = sent.length;
    reg.probeNoteLimitSoon();
    await reg.pull();
    expect(sent.length).toBe(before + 1);
    expect(reg.noteLimitRefusalCount()).toBe(290);
  });
});
