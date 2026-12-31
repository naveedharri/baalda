import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

vi.mock("../../ipc", () => ({
  getVaultConfig: vi.fn(),
  setVaultConfig: vi.fn(),
  listTree: vi.fn(),
  listTags: vi.fn(async () => []),
  listNoteTitles: vi.fn(),
  writeNote: vi.fn(),
  writeNoteIfMissing: vi.fn(),
  readNote: vi.fn(),
  ensureFolder: vi.fn(),
  renamePath: vi.fn(),
  flushDeferredLinks: vi.fn(async () => true),
  trashNote: vi.fn(),
  deletePath: vi.fn(),
  deleteFile: vi.fn(),
  deleteFilesBatch: vi.fn(),
  deleteFolderIfEmpty: vi.fn(),
  fileStat: vi.fn(),
  binaryExists: vi.fn(),
  listBinaries: vi.fn(),
  getDiskBase: vi.fn(),
  listDiskDrift: vi.fn(),
  copyToTrash: vi.fn(),
  writeTrashCopy: vi.fn(),
  rebindNoteId: vi.fn(async () => true),
  isVaultMismatch: vi.fn(() => false),
}));
vi.mock("../../vault/seed", () => ({ seedWelcomeContent: vi.fn(async () => {}) }));

import { ACCESS_CHECK_MAX, ApiError, type ApiClient } from "../../api";
import * as ipc from "../../ipc";
import type { TreeNode } from "../../ipc";
import {
  CHANGED_ON_DISK,
  OWN_DELETE_TTL_MS,
  OWN_REMOVAL_TTL_MS,
  VaultRegistry,
  setAccessCheckRetryDelaysForTests,
  type InboundHost,
} from "../registry";
import { sha256Hex } from "../../bridge/adapter";
import { reconcileReport } from "../reconcileReport";

/**
 * Inbound reconciliation, wired end to end against a fake disk.
 *
 * `inbound.test.ts` covers the decision rules in isolation. This covers the
 * things only the wiring can get wrong: that the right IPC is called, that a doc
 * is RELEASED before its file moves, that the tree is re-read afterwards (without
 * which the outbound half undoes the move), and that nothing inbound happens at
 * all without a persisted baseline for this collection.
 *
 * The fake disk MUTATES, deliberately. A rename mock that returned a path without
 * moving anything would hide the exact bug this feature fixes: after the move, the
 * old path must no longer look like a local note the server has never heard of.
 */

const ORG = "org-1";
const VAULT = "vault-1";

/** A mutable stand-in for the vault folder. */
class FakeDisk {
  /** relPath → docId, for the notes the local index knows. */
  notes = new Map<string, string>();
  folders = new Set<string>();
  /** relPath → body, for the emptiness check on unconfirmed notes. */
  bodies = new Map<string, string>();
  trashed: Array<{ from: string; to: string }> = [];
  /** Paths removed outright (revocations) — never in the trash. */
  deleted: string[] = [];
  /** Tree binaries on disk (a `.pdf`, a `.docx`). NOT notes: they have no index
   *  row, no CRDT and no `GET /api/notes` entry — their only identity here is
   *  the registry's `files` map. */
  binaries = new Set<string>();
  /** relPath → sha256 of a binary edited since its agreed base; every other
   *  binary hashes to {@link agreedSha}. */
  editedBinaries = new Map<string, string>();
  /** docIds whose file moved on since the last agreed disk base: UNSEEN WORK
   *  (offline reconciliation). Everything else is in sync with its base. */
  unseen = new Set<string>();
  /** Recovery copies made before an inbound removal. */
  copies: Array<{ from: string; to: string }> = [];

  tree(): TreeNode {
    const dirs = [...this.folders].map((f) => ({
      id: f,
      name: f,
      path: f,
      isDir: true,
      children: [],
      childrenLoaded: true,
    }));
    const files = [...this.notes.keys()].map((p) => ({
      id: p,
      name: p,
      path: p,
      isDir: false,
    }));
    return {
      id: "root",
      name: "vault",
      path: "",
      isDir: true,
      childrenLoaded: true,
      children: [...dirs, ...files],
    };
  }

  titles() {
    return [...this.notes].map(([path, id]) => ({ path, id, title: null }));
  }
}

/** The sha a fake binary holds while unedited, and the base `twoPasses` records. */
const agreedSha = (relPath: string) => `agreed:${relPath}`;

function install(disk: FakeDisk) {
  vi.mocked(ipc.binaryExists).mockImplementation(async (path) => disk.binaries.has(path));
  vi.mocked(ipc.listBinaries).mockImplementation(async () =>
    [...disk.binaries].map((relPath) => ({
      relPath,
      size: 1,
      sha256: disk.editedBinaries.get(relPath) ?? agreedSha(relPath),
    })),
  );
  vi.mocked(ipc.deleteFilesBatch).mockImplementation(async (items) => Promise.all(items.map(async (item) => {
    try {
      await ipc.deleteFile(item.path);
      return { path: item.path, error: null };
    } catch (e) {
      return { path: item.path, error: String(e) };
    }
  })));

  vi.mocked(ipc.listTree).mockImplementation((async () => disk.tree()) as never);
  vi.mocked(ipc.listNoteTitles).mockImplementation((async () => disk.titles()) as never);
  vi.mocked(ipc.readNote).mockImplementation((async (p: string) =>
    disk.bodies.get(p) ?? "") as never);
  vi.mocked(ipc.ensureFolder).mockImplementation((async (p: string) => {
    if (disk.folders.has(p)) return false; // already there — not a disk change
    disk.folders.add(p);
    return true;
  }) as never);
  vi.mocked(ipc.writeNoteIfMissing).mockImplementation((async (p: string) => {
    if (disk.notes.has(p)) return false;
    disk.notes.set(p, `local-${p}`);
    return true;
  }) as never);
  vi.mocked(ipc.renamePath).mockImplementation((async (from: string, to: string) => {
    const docId = disk.notes.get(from);
    if (docId === undefined) throw new Error("source path does not exist");
    if (disk.notes.has(to)) throw new Error("destination already exists");
    disk.notes.delete(from);
    disk.notes.set(to, docId);
    const body = disk.bodies.get(from);
    if (body !== undefined) {
      disk.bodies.delete(from);
      disk.bodies.set(to, body);
    }
    return to;
  }) as never);
  vi.mocked(ipc.deleteFolderIfEmpty).mockImplementation((async (p: string) => {
    if (!disk.folders.has(p)) return false; // already gone — nothing removed
    const prefix = p + "/";
    const occupied =
      [...disk.notes.keys()].some((n) => n.startsWith(prefix)) ||
      [...disk.folders].some((f) => f.startsWith(prefix));
    if (occupied) return false;
    disk.folders.delete(p);
    return true;
  }) as never);
  vi.mocked(ipc.deletePath).mockImplementation((async (p: string) => {
    if (!disk.notes.has(p)) throw new Error("path does not exist");
    disk.notes.delete(p);
    disk.bodies.delete(p);
    disk.deleted.push(p);
  }) as never);
  // The revocation removal's own call: single file, never a directory (Rust
  // refuses one). Same book-keeping so the assertions below read the same.
  // Matches `notefile.rs delete_file`, which returns Ok for a path that is
  // already gone. A mock that threw instead would make the reconciler look
  // broken on the one case Rust deliberately makes idempotent.
  vi.mocked(ipc.deleteFile).mockImplementation((async (p: string) => {
    if (disk.binaries.delete(p)) {
      disk.deleted.push(p);
      return;
    }
    if (!disk.notes.has(p)) return;
    disk.notes.delete(p);
    disk.bodies.delete(p);
    disk.deleted.push(p);
  }) as never);
  vi.mocked(ipc.fileStat).mockImplementation((async (p: string) => {
    if (!disk.notes.has(p) && !disk.binaries.has(p)) throw new Error("no such file");
    return { size: 1 };
  }) as never);
  vi.mocked(ipc.listDiskDrift).mockImplementation((async (entries: Array<{ docId: string; path: string }>) =>
    entries
      .filter((e) => disk.unseen.has(e.docId) && disk.notes.has(e.path))
      .map((e) => ({ ...e, sha256: "drifted" }))) as never);
  vi.mocked(ipc.getDiskBase).mockImplementation((async (docId: string) => {
    if (disk.unseen.has(docId)) return "base-before-the-offline-edit";
    const path = [...disk.notes].find(([, id]) => id === docId)?.[0];
    return path === undefined ? null : sha256Hex(disk.bodies.get(path) ?? "");
  }) as never);
  vi.mocked(ipc.copyToTrash).mockImplementation((async (p: string, stamp: string) => {
    if (!disk.notes.has(p) && !disk.binaries.has(p)) throw new Error("path does not exist");
    const dest = `.context/trash/${stamp}/${p}`;
    disk.copies.push({ from: p, to: dest });
    return dest;
  }) as never);
  vi.mocked(ipc.trashNote).mockImplementation((async (p: string, stamp: string) => {
    // `trash_note` is a rename, so it moves any bytes — a binary needs no twin.
    const isBinary = disk.binaries.delete(p);
    if (!isBinary) {
      if (!disk.notes.has(p)) throw new Error("path does not exist");
      disk.notes.delete(p);
      disk.bodies.delete(p);
    }
    const dest = `.context/trash/${stamp}/${p}`;
    disk.trashed.push({ from: p, to: dest });
    return dest;
  }) as never);
}

interface ServerState {
  notes: Array<{ id: string; rel_path: string; created_by?: string }>;
  tombstones?: string[] | null;
  folders?: Array<{ id: string; path: string }>;
  folderTombstones?: string[] | null;
  /**
   * What `POST /vaults/:id/access-check` answers — the resolver's independent
   * second opinion, which every removal past the revocation cap has to clear.
   *
   * `"confirm"` (the default): the resolver agrees the caller has lost access to
   * every id asked about. `"grant"`: it says they can still read them, so the
   * two server answers disagree and nothing may be removed. `"fail"`: the
   * request throws, which is "no answer" and also removes nothing.
   */
  accessCheck?: "confirm" | "grant" | "fail";
  /** Answer this many access-check calls, then throw — the partial-answer case. */
  accessCheckFailAfter?: number;
  /** Per-call answers, consumed in order before `accessCheck` applies. */
  accessCheckSeq?: Array<"confirm" | "grant" | "busy">;
}

function fakeApi(state: ServerState) {
  let accessCheckCalls = 0;
  return {
    listVaults: vi.fn(async () => [{ id: VAULT, name: "v", organization_id: ORG }]),
    createVault: vi.fn(),
    listFolders: vi.fn(async () => state.folders ?? []),
    listFolderRegistry: vi.fn(async () => ({
      folders: state.folders ?? [],
      tombstones: state.folderTombstones === undefined ? [] : state.folderTombstones,
    })),
    createFolder: vi.fn(async (i: { path: string }) => ({ id: `folder-${i.path}`, path: i.path })),
    listNotes: vi.fn(async () => state.notes),
    listNoteRegistry: vi.fn(async () => ({
      notes: state.notes,
      tombstones: state.tombstones === undefined ? [] : state.tombstones,
    })),
    // The paged twin the reconciler actually calls; identical answer.
    listNoteRegistryPaged: vi.fn(async () => ({
      notes: state.notes,
      tombstones: state.tombstones === undefined ? [] : state.tombstones,
    })),
    createNote: vi.fn(async (i: { relPath: string; docId?: string }) => ({
      id: i.docId ?? `note-${i.relPath}`,
      rel_path: i.relPath,
    })),
    deleteNote: vi.fn(async () => {}),
    deleteFolder: vi.fn(async () => {}),
    accessCheck: vi.fn(async (_vaultId: string, docIds: string[]) => {
      const mode = state.accessCheckSeq?.shift() ?? state.accessCheck ?? "confirm";
      if (mode === "fail") throw new Error("network down");
      // The server's load gate: "not now", not "no".
      if (mode === "busy") throw new ApiError(503, "The server is busy. Try again shortly");
      // The real route answers 400 above `ACCESS_CHECK_MAX`, and the client reads
      // a 400 as "no answer" — so a fake that silently accepted any size would
      // hide exactly the bug this models.
      if (docIds.length > ACCESS_CHECK_MAX) throw new Error("at most 2000 docIds per request");
      accessCheckCalls++;
      if (state.accessCheckFailAfter !== undefined && accessCheckCalls > state.accessCheckFailAfter) {
        throw new Error("network down");
      }
      return mode === "grant" ? [] : docIds;
    }),
  } as unknown as ApiClient;
}

/** The signed-in user, for account-scoped legacy authorship metadata. */
const ME = "user-me";

function recordingHost(authority = false, named: ReadonlySet<string> | null = null) {
  const refused: string[] = [];
  const released: string[] = [];
  const renamed: Array<{ from: string; to: string }> = [];
  const removed: Array<{ path: string; trashedTo: string | null; reason: string }> = [];
  /** Paths the registry asked to fill in from a local CRDT after materializing.
   *  This host has no doc store, so it answers "nothing to fill in" — which is
   *  the fresh-device case, i.e. today's empty placeholder. */
  const hydrated: Array<{ docId: string; path: string }> = [];
  /** Paths claimed with the binary delete queue before they were removed. An
   *  unclaimed one would be propagated back as `DELETE /api/files/:id`. */
  const suppressed: string[] = [];
  const filesRemoved: Array<{ path: string; trashedTo: string | null }> = [];
  const host: InboundHost = {
    releaseDoc: async (docId) => {
      released.push(docId);
    },
    notePathChanged: (_docId, from, to) => renamed.push({ from, to }),
    noteRemoved: (_docId, path, trashedTo, reason) => removed.push({ path, trashedTo, reason }),
    materializeContent: async (docId, path) => {
      hydrated.push({ docId, path });
      return false;
    },
    // Off by default: an inbound pass only treats a shrunken listing as fact
    // when the session is live AND the server just announced an access change.
    revocationAuthority: () => authority,
    // Which docs the server NAMED. Null is the old wholesale-lift path; a set
    // narrows the lift to those ids, which is what production always carries
    // once the vault channel has sent a `ready.revoked` or a `drop`.
    authoritativeRevoked: () => named,
    revocationRefused: (ids) => refused.push(...ids),
    localUserId: () => ME,
    suppressBinaryDelete: (relPath) => suppressed.push(relPath),
    fileRemoved: (_docId, path, trashedTo) => filesRemoved.push({ path, trashedTo }),
  };
  return { host, released, renamed, removed, hydrated, refused, suppressed, filesRemoved };
}

/**
 * Reconcile once so a baseline exists, hand that baseline back the way a relaunch
 * would (through `.context/config.json`), then reconcile again against a changed
 * server. Inbound compares against a prior agreement, so a single pass can never
 * exercise it.
 */
async function twoPasses(opts: {
  disk: FakeDisk;
  first: ServerState;
  then: ServerState;
  /** Does the SECOND pass carry revocation authority (session live AND an
   *  `acl-changed` frame just arrived)? Only then may it act on a wholesale
   *  loss of access. */
  authority?: boolean;
  /** Tree binaries this device holds a `files` row for, spliced into the config
   *  the relaunch reads — the same route `adoptConfigFiles` takes in production.
   *  relPath → `files` id. */
  files?: Record<string, string>;
  /**
   * Which of those `files` ids this device has confirmed the server's copy of
   * (`registry.confirmFileBytes` — a completed upload, a download, a dedupe, or
   * a listing sha match).
   *
   * Defaults to ALL of them, which is the ordinary state of a synced binary and
   * what every revocation test means. Pass `[]` for the state this guard exists
   * for: a `files` row minted before an upload that was then refused for good.
   */
  filesConfirmed?: readonly string[];
  /** `files` id → last agreed sha. Defaults to each file's unedited sha
   *  ({@link agreedSha}), the ordinary state of a synced binary. */
  fileBases?: Record<string, string>;
  /** Which docs the server NAMED on `ready.revoked` / `drop`. A binary is only
   *  ever removed when it is on this list; there is no listing absence to read
   *  for one. */
  named?: ReadonlySet<string>;
  /** Re-wire an IPC mock AFTER `install` has laid down the fake disk (a slow or
   *  refusing `trashNote`, say). `install` overwrites every mock, so a test that
   *  patched one before calling this would silently get the default back. */
  patch?: () => void;
}) {
  install(opts.disk);
  opts.patch?.();
  const reg1 = new VaultRegistry(fakeApi(opts.first));
  reg1.setInboundHost(recordingHost().host);
  await reg1.reconcile({ organizationId: ORG, vaultName: "v" });

  const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
  let written = writes[writes.length - 1]?.[0] as string;
  if (opts.files) {
    written = JSON.stringify({
      ...JSON.parse(written),
      files: opts.files,
      filesConfirmed: opts.filesConfirmed ?? Object.values(opts.files),
      fileBases:
        opts.fileBases ??
        Object.fromEntries(Object.entries(opts.files).map(([path, id]) => [id, agreedSha(path)])),
    });
  }
  vi.mocked(ipc.getVaultConfig).mockResolvedValue(written as never);
  vi.mocked(ipc.renamePath).mockClear();
  vi.mocked(ipc.trashNote).mockClear();
  vi.mocked(ipc.ensureFolder).mockClear();

  const api = fakeApi(opts.then);
  const reg = new VaultRegistry(api);
  const host = recordingHost(opts.authority === true, opts.named ?? null);
  reg.setInboundHost(host.host);
  await reg.reconcile({ organizationId: ORG, vaultName: "v" });
  return { reg, api, ...host };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(ipc.getVaultConfig).mockResolvedValue(null as never);
  vi.mocked(ipc.setVaultConfig).mockResolvedValue(undefined as never);
  vi.mocked(ipc.isVaultMismatch).mockReturnValue(false);
});

describe("inbound is disabled without a baseline", () => {
  it("does not move or remove anything on a first reconcile", async () => {
    // A fresh device has no record of a prior agreement, so every difference is
    // ambiguous. It must degrade to outbound-only — the behaviour we had before —
    // rather than guess which side moved.
    const disk = new FakeDisk();
    disk.notes.set("local.md", "d1");
    install(disk);
    const reg = new VaultRegistry(fakeApi({ notes: [{ id: "d1", rel_path: "server.md" }] }));
    reg.setInboundHost(recordingHost().host);

    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(ipc.renamePath).not.toHaveBeenCalled();
    expect(ipc.trashNote).not.toHaveBeenCalled();
  });
});

describe("inbound folder creation", () => {
  it("creates a server-only folder locally — what makes an MCP folder appear at all", async () => {
    // The reported bug. `create_folder` over MCP always produces an EMPTY folder,
    // and an empty folder has no note to drag it onto disk, so it was invisible on
    // every device forever.
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "a.md" }] },
      then: {
        notes: [{ id: "d1", rel_path: "a.md" }],
        folders: [{ id: "f1", path: "Ideas" }],
      },
    });
    expect(ipc.ensureFolder).toHaveBeenCalledWith("Ideas", null);
    expect(disk.folders.has("Ideas")).toBe(true);
  });

  it("is idempotent — a second pass creates nothing", async () => {
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.folders.add("Ideas");
    await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "a.md" }], folders: [{ id: "f1", path: "Ideas" }] },
      then: { notes: [{ id: "d1", rel_path: "a.md" }], folders: [{ id: "f1", path: "Ideas" }] },
    });
    expect(ipc.ensureFolder).not.toHaveBeenCalled();
  });
});

describe("a folder that leaves the disk just before the watcher says so", () => {
  const server = { notes: [{ id: "d1", rel_path: "a.md" }], folders: [{ id: "f1", path: "Ideas" }] };
  for (const taken of [true, false]) {
    it(taken ? "is handed over once, not made again" : "is made again when the session can't take it", async () => {
      const disk = new FakeDisk();
      disk.notes.set("a.md", "d1");
      disk.folders.add("Ideas");
      const left: string[] = [];
      const { reg, host, api } = await twoPasses({ disk, first: server, then: server });
      host.folderLeftDisk = (p) => (left.push(p), taken);
      // Renamed on disk: the new name must not register as a new folder yet.
      disk.folders.delete("Ideas");
      disk.folders.add("Thoughts");
      vi.mocked(api.createFolder).mockClear();
      await reg.pull();
      expect(left).toEqual(["Ideas"]);
      expect(vi.mocked(ipc.ensureFolder).mock.calls.length).toBe(taken ? 0 : 1);
      expect(vi.mocked(api.createFolder).mock.calls.length).toBe(taken ? 0 : 1);
      // Judged and kept: the next pass puts it back.
      if (taken) {
        await reg.pull();
        expect(left).toEqual(["Ideas"]);
        expect(ipc.ensureFolder).toHaveBeenCalledWith("Ideas", null);
      }
    });
  }
});

describe("inbound rename", () => {
  it("moves the file and leaves exactly ONE note behind", async () => {
    const disk = new FakeDisk();
    disk.notes.set("old.md", "d1");
    const r = await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "old.md" }] },
      then: { notes: [{ id: "d1", rel_path: "new.md" }] },
    });

    expect(ipc.renamePath).toHaveBeenCalledWith("old.md", "new.md", null);
    // One rename keeps its own link pass: nothing deferred, nothing to flush.
    expect(ipc.flushDeferredLinks).not.toHaveBeenCalled();
    // The whole point: one file at the new path. Before this, the old path kept
    // the content and the new path was materialized as a second, empty file.
    expect([...disk.notes.keys()]).toEqual(["new.md"]);
    // Released BEFORE the move — a bridge still holding the old path would egest
    // afterwards, recreating the file AND forking it under a fresh doc_id.
    expect(r.released).toEqual(["d1"]);
    expect(r.renamed).toEqual([{ from: "old.md", to: "new.md" }]);
    // And the old path is not pushed back up as a new note.
    expect(vi.mocked(r.api.createNote)).not.toHaveBeenCalled();
  });

  it("follows a teammate's move of a folder holding most of the vault, past the rename cap", async () => {
    // A folder move is proven by the folder's own server id moving, so its notes
    // are not a "mass rename". Refused, every other device wrote each note again
    // at the new path and left the old files behind: the whole folder twice.
    vi.mocked(ipc.flushDeferredLinks).mockClear();
    const disk = new FakeDisk();
    disk.folders.add("Big");
    disk.folders.add("Big/sub");
    const before: Array<{ id: string; rel_path: string }> = [];
    const after: Array<{ id: string; rel_path: string }> = [];
    for (let i = 0; i < 40; i++) {
      const rest = i % 2 === 0 ? `n${i}.md` : `sub/n${i}.md`;
      disk.notes.set(`Big/${rest}`, `d${i}`);
      before.push({ id: `d${i}`, rel_path: `Big/${rest}` });
      after.push({ id: `d${i}`, rel_path: `Big2/${rest}` });
    }
    disk.notes.set("top.md", "dtop");
    before.push({ id: "dtop", rel_path: "top.md" });
    after.push({ id: "dtop", rel_path: "top.md" });
    const r = await twoPasses({
      disk,
      first: { notes: before, folders: [{ id: "fb", path: "Big" }, { id: "fs", path: "Big/sub" }] },
      then: { notes: after, folders: [{ id: "fb", path: "Big2" }, { id: "fs", path: "Big2/sub" }] },
    });
    const paths = [...disk.notes.keys()];
    expect(paths.filter((p) => p.startsWith("Big/"))).toEqual([]);
    expect(paths.filter((p) => p.startsWith("Big2/"))).toHaveLength(40);
    expect(r.renamed).toHaveLength(40);
    expect(vi.mocked(r.api.createNote)).not.toHaveBeenCalled();
    // Each rename skipped the index's whole-vault link pass and ONE ran after
    // the loop: paid per rename, a big folder move took minutes to follow.
    const moves = vi.mocked(ipc.renamePath).mock.calls.filter(([from]) => String(from).startsWith("Big/"));
    expect(moves).toHaveLength(40);
    expect(moves.every((c) => (c[3] as { deferLinks?: boolean } | undefined)?.deferLinks === true)).toBe(true);
    expect(ipc.flushDeferredLinks).toHaveBeenCalledTimes(1);
  });

  it("moves a note renamed between a pass's two listings in the NEXT pass, never writing it twice", async () => {
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.notes.set("b.md", "d2");
    install(disk);
    const state: ServerState = { notes: [{ id: "d1", rel_path: "a.md" }, { id: "d2", rel_path: "b.md" }] };
    const api = fakeApi(state);
    const reg = new VaultRegistry(api);
    const asked: number[] = [];
    reg.setInboundHost({ ...recordingHost().host, pullAfter: (ms) => asked.push(ms) });
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    // The first listing has only a's rename. While it is applied, b is renamed.
    const mid = [{ id: "d1", rel_path: "a2.md" }, { id: "d2", rel_path: "b.md" }];
    const last = [{ id: "d1", rel_path: "a2.md" }, { id: "d2", rel_path: "b2.md" }];
    state.notes = last;
    vi.mocked(api.listNoteRegistryPaged).mockImplementationOnce(async () => ({ notes: mid, tombstones: [] }) as never);
    await reg.pull();
    expect([...disk.notes].sort()).toEqual([["a2.md", "d1"], ["b.md", "d2"]]);
    expect(asked).toContain(0);

    await reg.pull();
    expect([...disk.notes].sort()).toEqual([["a2.md", "d1"], ["b2.md", "d2"]]);
    expect(api.createNote).not.toHaveBeenCalled();
    expect(reg.failures()).toEqual([]);
  });

  it("says where a moved file IS while its pass still runs", async () => {
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    install(disk);
    const state: ServerState = { notes: [{ id: "d1", rel_path: "a.md" }] };
    const api = fakeApi(state);
    const reg = new VaultRegistry(api);
    const seen: unknown[] = [];
    reg.setInboundHost({
      ...recordingHost().host,
      releaseDoc: async () => void seen.push(["moving", reg.isBeingMoved("d1")]),
    });
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    // A teammate's text for it lands between the move and the end of the pass.
    state.notes = [{ id: "d1", rel_path: "b.md" }];
    const list = vi.mocked(api.listNoteRegistryPaged).getMockImplementation()!;
    let calls = 0;
    vi.mocked(api.listNoteRegistryPaged).mockImplementation(async (...a) => {
      if (++calls === 2) seen.push([reg.isBeingMoved("d1"), reg.filePathForDocId("d1")]);
      return list(...a);
    });
    await reg.pull();
    expect(seen).toEqual([["moving", true], [false, "b.md"]]);
    expect(reg.pathForDocId("d1")).toBe("b.md");
  });

  it("follows every note of a big rename, once each", async () => {
    // 30 notes renamed one by one in a 30-note vault (a script, an AI tidying
    // names). This was past a safety limit and refused again on every pass, so
    // this computer kept the old names for good.
    const disk = new FakeDisk();
    const before: Array<{ id: string; rel_path: string }> = [];
    const after: Array<{ id: string; rel_path: string }> = [];
    for (let i = 0; i < 30; i++) {
      disk.notes.set(`n${i}.md`, `d${i}`);
      before.push({ id: `d${i}`, rel_path: `n${i}.md` });
      after.push({ id: `d${i}`, rel_path: `renamed ${i}.md` });
    }
    install(disk);
    const state: ServerState = { notes: before };
    const api = fakeApi(state);
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    state.notes = after;
    vi.mocked(ipc.renamePath).mockClear();
    vi.mocked(ipc.writeNoteIfMissing).mockClear();
    vi.mocked(api.createNote).mockClear();

    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(ipc.renamePath).toHaveBeenCalledTimes(30);
    expect(ipc.writeNoteIfMissing).not.toHaveBeenCalled();
    expect(vi.mocked(api.createNote)).not.toHaveBeenCalled();
    expect([...disk.notes.keys()].sort()).toEqual(after.map((n) => n.rel_path).sort());
    expect(reg.getMapping("renamed 0.md")?.docId).toBe("d0");
    expect(reg.failures()).toEqual([]);
  });

  it("removes a followed file whose id was released while its move ran", async () => {
    // A teammate moved a folder and then deleted a file in it; a device that was
    // offline learns both at once. The folder carry renamed the file while the
    // blob pass removed it as deleted: the removal found nothing at the old path,
    // so the bytes survived at the new one with no id and were uploaded again.
    const disk = new FakeDisk();
    install(disk);
    const reg = new VaultRegistry(fakeApi({ notes: [] }));
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    (reg as unknown as { fileByPath: Map<string, string> }).fileByPath.set("Old/a.png", "f1");
    vi.mocked(ipc.renamePath).mockImplementationOnce((async () => {
      (reg as unknown as { dropFileId(p: string): void }).dropFileId("Old/a.png");
      return "New/a.png";
    }) as never);
    vi.mocked(ipc.deleteFile).mockClear();

    expect(await reg.followFileMove("Old/a.png", "New/a.png")).toBe(false);
    expect(vi.mocked(ipc.deleteFile).mock.calls.map((c) => c[0])).toEqual(["New/a.png"]);
    expect(reg.isOwnRemoval("New/a.png")).toBe(true);
  });

  it("never maps a followed file's id back onto the name it moved away from", async () => {
    // A blob pass whose listings were read mid-move reported the OLD path as
    // agreed; mapping it again made the old name's echo a user delete that
    // removed the moved file for everyone.
    const disk = new FakeDisk();
    install(disk);
    const reg = new VaultRegistry(fakeApi({ notes: [] }));
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    (reg as unknown as { fileByPath: Map<string, string> }).fileByPath.set("Old/a.png", "f1");
    const movedSeen: Array<[string, string, string]> = [];
    reg.setFileMovedListener((from, to, id) => movedSeen.push([from, to, id]));
    vi.mocked(ipc.renamePath).mockImplementationOnce((async () => "New/a.png") as never);
    expect(await reg.followFileMove("Old/a.png", "New/a.png")).toBe(true);

    reg.setFileId("Old/a.png", "f1");
    expect(reg.getFileId("Old/a.png")).toBeNull();
    // …and the blob mirror's own id cache was told, so it drops the old name too.
    expect(movedSeen).toEqual([["Old/a.png", "New/a.png", "f1"]]);
    expect(reg.getFileId("New/a.png")).toBe("f1");
    // Another id at that name (a new file the person put there) still maps.
    reg.setFileId("Old/a.png", "f2");
    expect(reg.getFileId("Old/a.png")).toBe("f2");
  });

  it("removes a deleted file inside a moved folder instead of carrying it to the new path", async () => {
    // Offline device learns a folder move AND a delete inside it at once. The
    // carry moved the deleted file too, re-creating its folder at the new path,
    // which then registered as new folders: the delete came back, empty.
    const disk = new FakeDisk();
    disk.folders.add("Big");
    disk.folders.add("Big/sub");
    disk.notes.set("Big/n.md", "d1");
    install(disk);
    const state: ServerState = {
      notes: [{ id: "d1", rel_path: "Big/n.md" }],
      folders: [{ id: "fb", path: "Big" }, { id: "fs", path: "Big/sub" }],
    };
    const reg = new VaultRegistry(fakeApi(state));
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    const files = (reg as unknown as { fileByPath: Map<string, string> }).fileByPath;
    files.set("Big/a.png", "f1");
    files.set("Big/sub/b.png", "f2");
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    state.notes = [{ id: "d1", rel_path: "Big2/n.md" }];
    state.folders = [{ id: "fb", path: "Big2" }];
    state.folderTombstones = ["fs"];
    state.tombstones = ["f2"];
    vi.mocked(ipc.renamePath).mockClear();
    vi.mocked(ipc.deleteFile).mockClear();
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    const moved = vi.mocked(ipc.renamePath).mock.calls.map((c) => `${c[0]} → ${c[1]}`);
    expect(moved).toContain("Big/a.png → Big2/a.png");
    expect(moved.some((m) => m.includes("b.png"))).toBe(false);
    expect(vi.mocked(ipc.deleteFile).mock.calls.map((c) => c[0])).toContain("Big/sub/b.png");
    expect(files.has("Big/sub/b.png")).toBe(false);
    expect([...files.keys()].some((p) => p.startsWith("Big2/sub"))).toBe(false);
  });

  it("never registers a moved folder's old name while deleted notes a cap kept are still in it", async () => {
    // A teammate moved Big to Big2 and deleted Big/sub with more notes than one
    // pass may delete. The leftovers kept Big non-empty, and the old name was
    // registered as a brand-new folder: the move left an empty twin for everyone.
    const disk = new FakeDisk();
    disk.folders.add("Big");
    disk.folders.add("Big/sub");
    disk.notes.set("Big/n.md", "d0");
    const before: Array<{ id: string; rel_path: string }> = [{ id: "d0", rel_path: "Big/n.md" }];
    for (let i = 1; i <= 12; i++) {
      disk.notes.set(`Big/sub/s${i}.md`, `d${i}`);
      before.push({ id: `d${i}`, rel_path: `Big/sub/s${i}.md` });
    }
    install(disk);
    const state: ServerState = { notes: before, folders: [{ id: "fb", path: "Big" }, { id: "fs", path: "Big/sub" }] };
    const api = fakeApi(state);
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    for (let i = 0; i <= 12; i++) reg.markPushed(`d${i}`);
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    state.notes = [{ id: "d0", rel_path: "Big2/n.md" }];
    state.folders = [{ id: "fb", path: "Big2" }];
    state.folderTombstones = ["fs"];
    state.tombstones = before.slice(1).map((n) => n.id);
    vi.mocked(api.createFolder).mockClear();
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    const created = vi.mocked(api.createFolder).mock.calls.map((c) => (c[0] as { path: string }).path);
    expect(created.filter((p) => p === "Big" || p.startsWith("Big/"))).toEqual([]);
    expect(disk.notes.has("Big2/n.md")).toBe(true);
  });

  it("removes a deleted folder whose only contents are empty directories no server folder owns", async () => {
    // A teammate's move made the subdirectories while the folder was being
    // deleted; nothing recorded them, so the empty-only removal of the folder
    // never succeeded and an empty tree stayed on this one disk.
    const disk = new FakeDisk();
    disk.folders.add("Dead");
    disk.notes.set("keep.md", "d0");
    install(disk);
    const state: ServerState = { notes: [{ id: "d0", rel_path: "keep.md" }], folders: [{ id: "fd", path: "Dead" }] };
    const reg = new VaultRegistry(fakeApi(state));
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    disk.folders.add("Dead/a");
    disk.folders.add("Dead/a/b");
    state.folders = [];
    state.folderTombstones = ["fd"];
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect([...disk.folders].filter((p) => p.startsWith("Dead"))).toEqual([]);
  });

  for (const mode of ["listed", "throws"] as const) {
    it(`asks the server which files were deleted before carrying a moved folder (${mode})`, async () => {
      // A pass that runs before the vault channel named the deleted files.
      const disk = new FakeDisk();
      disk.folders.add("Big");
      disk.notes.set("Big/n.md", "d1");
      install(disk);
      const state: ServerState = { notes: [{ id: "d1", rel_path: "Big/n.md" }], folders: [{ id: "fb", path: "Big" }] };
      const api = fakeApi(state) as unknown as { listFileTombstones?: () => Promise<string[]> };
      api.listFileTombstones = vi.fn(async () => {
        if (mode === "throws") throw new Error("network down");
        return ["f2"];
      });
      const reg = new VaultRegistry(api as unknown as ApiClient);
      reg.setInboundHost(recordingHost().host);
      await reg.reconcile({ organizationId: ORG, vaultName: "v" });
      const files = (reg as unknown as { fileByPath: Map<string, string> }).fileByPath;
      files.set("Big/a.png", "f1");
      files.set("Big/b.png", "f2");
      const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
      vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
      state.notes = [{ id: "d1", rel_path: "Big2/n.md" }];
      state.folders = [{ id: "fb", path: "Big2" }];
      vi.mocked(ipc.renamePath).mockClear();
      vi.mocked(ipc.deleteFile).mockClear();
      await reg.reconcile({ organizationId: ORG, vaultName: "v" });
      const moved = vi.mocked(ipc.renamePath).mock.calls.map((c) => `${c[0]} → ${c[1]}`);
      const deleted = vi.mocked(ipc.deleteFile).mock.calls.map((c) => c[0]);
      expect(moved).toContain("Big/a.png → Big2/a.png");
      if (mode === "listed") {
        expect(deleted).toContain("Big/b.png");
        expect(moved).not.toContain("Big/b.png → Big2/b.png");
      } else {
        // No answer: today's behaviour, the file is carried and nothing removed.
        expect(deleted).not.toContain("Big/b.png");
        expect(moved).toContain("Big/b.png → Big2/b.png");
      }
    });
  }

  it("keeps a deleted folder pending while this app is still removing its deleted files", async () => {
    // The attachment pass removes a teammate's deleted file and forgets its id
    // while the registry pass runs: the file it is taking away is not new work,
    // so the deleted folder must not be registered again.
    const disk = new FakeDisk();
    disk.folders.add("Keep");
    disk.folders.add("Gone");
    disk.notes.set("Keep/n.md", "d1");
    disk.binaries.add("Gone/a.png");
    // The real tree lists binaries beside notes; this fake's does not by default.
    const baseTree = disk.tree.bind(disk);
    disk.tree = () => {
      const t = baseTree();
      return {
        ...t,
        children: [
          ...(t.children ?? []),
          ...[...disk.binaries].map((p) => ({ id: p, name: p, path: p, isDir: false })),
        ],
      } as TreeNode;
    };
    install(disk);
    vi.mocked(ipc.deleteFolderIfEmpty).mockImplementation((async (p: string) => {
      const prefix = p + "/";
      if ([...disk.binaries, ...disk.notes.keys()].some((x) => x.startsWith(prefix))) return false;
      disk.folders.delete(p);
      return true;
    }) as never);
    const state: ServerState = {
      notes: [{ id: "d1", rel_path: "Keep/n.md" }],
      folders: [{ id: "fk", path: "Keep" }, { id: "fg", path: "Gone" }],
    };
    const api = fakeApi(state);
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    const files = (reg as unknown as { fileByPath: Map<string, string> }).fileByPath;
    files.set("Gone/a.png", "fa");
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    state.folders = [{ id: "fk", path: "Keep" }];
    state.folderTombstones = ["fg"];
    state.tombstones = ["fa"];
    // Mid-removal: the attachment pass has claimed the file and dropped its id.
    reg.markOwnRemovals(["Gone/a.png"]);
    files.delete("Gone/a.png");
    const mkFolder = vi.mocked((api as unknown as { createFolder: (i: { path: string }) => unknown }).createFolder);
    mkFolder.mockClear();
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(mkFolder.mock.calls.map((c) => c[0].path)).not.toContain("Gone");
    // The file has gone: the next pass removes the folder, still registering nothing.
    disk.binaries.delete("Gone/a.png");
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(disk.folders.has("Gone")).toBe(false);
    expect(mkFolder.mock.calls.map((c) => c[0].path)).toEqual([]);
  });

  it("forgets a named revocation once the file is listed as readable again", async () => {
    // Access taken away and given back: the session's named set must not keep
    // the files, or the next access signal plans to remove them all.
    const disk = new FakeDisk();
    disk.notes.set("n.md", "d1");
    install(disk);
    const state: ServerState = { notes: [{ id: "d1", rel_path: "n.md" }] };
    const api = fakeApi(state) as unknown as Record<string, unknown>;
    api.listFiles = vi.fn(async () => [{ id: "f-back", relPath: "a.png" }]);
    const reg = new VaultRegistry(api as unknown as ApiClient);
    const rec = recordingHost(false, new Set(["f-back", "f-gone"]));
    reg.setInboundHost(rec.host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    await vi.waitFor(() => expect(rec.refused).toContain("f-back"));
    expect(rec.refused).not.toContain("f-gone");
  });

  it("never registers a note as new when it vanished from the listing while the pass ran", async () => {
    // A teammate deletes folder A, then folder B, while this pass runs: the plan
    // removes A's note, the re-read listing no longer has B's either. B's note
    // must wait for the next pull, not be re-registered as a new note.
    const disk = new FakeDisk();
    for (const f of ["A", "B", "C"]) disk.folders.add(f);
    disk.notes.set("A/a.md", "d1");
    disk.notes.set("B/b.md", "d2");
    disk.notes.set("C/c.md", "d3");
    install(disk);
    const all = [
      { id: "d1", rel_path: "A/a.md" },
      { id: "d2", rel_path: "B/b.md" },
      { id: "d3", rel_path: "C/c.md" },
    ];
    const state: ServerState = {
      notes: all,
      folders: [{ id: "fa", path: "A" }, { id: "fbb", path: "B" }, { id: "fc", path: "C" }],
    };
    const api = fakeApi(state);
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    state.folders = [{ id: "fbb", path: "B" }, { id: "fc", path: "C" }];
    state.folderTombstones = ["fa"];
    const paged = vi.mocked((api as unknown as { listNoteRegistryPaged: (...a: unknown[]) => unknown }).listNoteRegistryPaged);
    paged.mockImplementationOnce(async () => ({ notes: all.slice(1), tombstones: ["d1"] }) as never);
    paged.mockImplementationOnce(async () => ({ notes: all.slice(2), tombstones: ["d1", "d2"] }) as never);
    vi.mocked((api as unknown as { createNote: (...a: unknown[]) => unknown }).createNote).mockClear();
    state.folders = [{ id: "fc", path: "C" }];
    state.folderTombstones = ["fa", "fbb"];
    const mkFolder = vi.mocked((api as unknown as { createFolder: (i: { path: string }) => unknown }).createFolder);
    mkFolder.mockClear();
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(disk.notes.has("A/a.md")).toBe(false);
    const created = vi.mocked((api as unknown as { createNote: (i: { relPath: string }) => unknown }).createNote).mock.calls.map((c) => c[0].relPath);
    expect(created).not.toContain("B/b.md");
    // The next pull, with the delete settled: B's note and folder leave this
    // disk, and nothing is registered again.
    state.notes = all.slice(2);
    state.tombstones = ["d1", "d2"];
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(disk.notes.has("B/b.md")).toBe(false);
    expect(disk.folders.has("B")).toBe(false);
    expect(mkFolder.mock.calls.map((c) => c[0].path)).toEqual([]);
    expect(vi.mocked((api as unknown as { createNote: (i: { relPath: string }) => unknown }).createNote).mock.calls.map((c) => c[0].relPath)).toEqual([]);
  });

  it("never registers notes or folders a teammate moved and then deleted while the pass ran", async () => {
    // A teammate moves Src to Dst and deletes its subfolder moments later. This
    // pass follows the move (the notes now sit under Dst), the re-read listing
    // has none of them, and the next pass removes them. Neither the notes nor
    // the emptied Dst/lang/docs (no server folder owns it) may register as new.
    const disk = new FakeDisk();
    disk.folders.add("Src");
    disk.folders.add("Src/lang");
    disk.folders.add("Src/lang/docs");
    const ids = Array.from({ length: 8 }, (_, i) => `d${i}`);
    for (const id of ids) disk.notes.set(`Src/lang/docs/${id}.md`, id);
    install(disk);
    // The real tree lists binaries beside notes; this fake's does not by default.
    const baseTree = disk.tree.bind(disk);
    disk.tree = () => {
      const tr = baseTree();
      return {
        ...tr,
        children: [
          ...(tr.children ?? []),
          ...[...disk.binaries].map((p) => ({ id: p, name: p, path: p, isDir: false })),
        ],
      } as TreeNode;
    };
    // Like Rust, a rename creates the destination's parent folders.
    const baseRename = vi.mocked(ipc.renamePath).getMockImplementation()!;
    vi.mocked(ipc.renamePath).mockImplementation((async (from: string, to: string, ...rest: unknown[]) => {
      const parts = to.split("/");
      for (let i = 1; i < parts.length; i++) disk.folders.add(parts.slice(0, i).join("/"));
      return (baseRename as (...a: unknown[]) => unknown)(from, to, ...rest);
    }) as never);
    const state: ServerState = {
      notes: ids.map((id) => ({ id, rel_path: `Src/lang/docs/${id}.md` })),
      folders: [{ id: "fs", path: "Src" }, { id: "fl", path: "Src/lang" }, { id: "fd", path: "Src/lang/docs" }],
    };
    const api = fakeApi(state);
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    // The move lands; the delete lands while the pass runs.
    state.notes = ids.map((id) => ({ id, rel_path: `Dst/lang/docs/${id}.md` }));
    // The note listing still has them; the folder listing, read a moment
    // later, already lacks the deleted subfolders.
    state.folders = [{ id: "fs", path: "Dst" }];
    state.folderTombstones = ["fl", "fd"];
    const paged = vi.mocked((api as unknown as { listNoteRegistryPaged: (...a: unknown[]) => unknown }).listNoteRegistryPaged);
    paged.mockImplementationOnce(async () => ({ notes: state.notes, tombstones: [] }) as never);
    paged.mockImplementationOnce(async () => {
      state.notes = [];
      state.tombstones = ids;
      // Only the subfolder went: Dst itself stays.
      state.folders = [{ id: "fs", path: "Dst" }];
      state.folderTombstones = ["fl", "fd"];
      return { notes: [], tombstones: ids } as never;
    });
    const mkNote = vi.mocked((api as unknown as { createNote: (i: { relPath: string }) => unknown }).createNote);
    const mkFolder = vi.mocked((api as unknown as { createFolder: (i: { path: string }) => unknown }).createFolder);
    mkNote.mockClear();
    mkFolder.mockClear();
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    // A file the move carried, deleted since and not yet removed by the
    // attachment pass, sits beside the held notes.
    disk.binaries.add("Dst/lang/a.png");
    (reg as unknown as { fileByPath: Map<string, string> }).fileByPath.set("Dst/lang/a.png", "fx");
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(mkNote.mock.calls.map((c) => c[0].relPath)).toEqual([]);
    expect(mkFolder.mock.calls.map((c) => c[0].path)).toEqual([]);
    expect([...disk.notes.keys()].filter((p) => p.startsWith("Dst/lang/docs/"))).toEqual([]);
    expect(disk.folders.has("Dst/lang/docs")).toBe(false);
  });

  it("removes, never re-registers, notes a teammate moved and then deleted while the pass ran", async () => {
    // Under the delete limit this time: the next pass must judge the moved
    // notes as deleted (by id, at the path this pass moved them to) and remove
    // them, not find unmapped files at the new path and register them.
    const disk = new FakeDisk();
    disk.folders.add("Keep");
    disk.folders.add("Src");
    const keep = Array.from({ length: 20 }, (_, i) => `k${i}`);
    for (const id of keep) disk.notes.set(`Keep/${id}.md`, id);
    disk.notes.set("Src/a.md", "da");
    disk.notes.set("Src/b.md", "db");
    install(disk);
    const keepRows = keep.map((id) => ({ id, rel_path: `Keep/${id}.md` }));
    const state: ServerState = {
      notes: [...keepRows, { id: "da", rel_path: "Src/a.md" }, { id: "db", rel_path: "Src/b.md" }],
      folders: [{ id: "fk", path: "Keep" }, { id: "fs", path: "Src" }],
    };
    const api = fakeApi(state);
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    // The local index may know a note under another id than the server's (the
    // registry map is the authority): seen on a real device for 563 notes.
    disk.notes.set("Src/a.md", "local-a");
    disk.notes.set("Src/b.md", "local-b");
    vi.mocked(ipc.rebindNoteId).mockImplementation(async (p: string, id: string) => {
      if (!disk.notes.has(p)) return false;
      disk.notes.set(p, id);
      return true;
    });
    state.notes = [...keepRows, { id: "da", rel_path: "Dst/a.md" }, { id: "db", rel_path: "Dst/b.md" }];
    state.folders = [{ id: "fk", path: "Keep" }, { id: "fs", path: "Dst" }];
    const paged = vi.mocked((api as unknown as { listNoteRegistryPaged: (...a: unknown[]) => unknown }).listNoteRegistryPaged);
    paged.mockImplementationOnce(async () => ({ notes: state.notes, tombstones: [] }) as never);
    paged.mockImplementationOnce(async () => {
      state.notes = keepRows;
      state.tombstones = ["da", "db"];
      return { notes: keepRows, tombstones: ["da", "db"] } as never;
    });
    const mkNote = vi.mocked((api as unknown as { createNote: (i: { relPath: string }) => unknown }).createNote);
    mkNote.mockClear();
    // The pass that follows the move (and meets the delete), then the next
    // one, which must remove the files where they now are.
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(mkNote.mock.calls.map((c) => c[0].relPath)).toEqual([]);
    expect(disk.notes.has("Dst/a.md")).toBe(false);
    expect(disk.notes.has("Dst/b.md")).toBe(false);
  });

  it("the folder follow never carries deleted files to the new folder; it removes them", async () => {
    // Eight deleted files: carried to the new folder they would re-create the
    // delete. Deletions have no limit, so they go.
    const disk = new FakeDisk();
    disk.folders.add("Big");
    disk.notes.set("Big/n.md", "d1");
    install(disk);
    const state: ServerState = { notes: [{ id: "d1", rel_path: "Big/n.md" }], folders: [{ id: "fb", path: "Big" }] };
    const reg = new VaultRegistry(fakeApi(state));
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    const files = (reg as unknown as { fileByPath: Map<string, string> }).fileByPath;
    files.set("Big/keep.png", "fk");
    for (let i = 0; i < 8; i++) files.set(`Big/gone${i}.png`, `fg${i}`);
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    state.notes = [{ id: "d1", rel_path: "Big2/n.md" }];
    state.folders = [{ id: "fb", path: "Big2" }];
    state.tombstones = Array.from({ length: 8 }, (_, i) => `fg${i}`);
    vi.mocked(ipc.renamePath).mockClear();
    vi.mocked(ipc.deleteFile).mockClear();
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    const moved = vi.mocked(ipc.renamePath).mock.calls.map((c) => `${c[0]} → ${c[1]}`);
    expect(moved).toContain("Big/keep.png → Big2/keep.png");
    expect(moved.some((m) => m.includes("gone"))).toBe(false);
    expect(vi.mocked(ipc.deleteFile).mock.calls.filter((c) => String(c[0]).includes("gone"))).toHaveLength(8);
  });

  it("marks a teammate's rename as its own move, so the watcher echo is never a user rename", async () => {
    const disk = new FakeDisk();
    disk.notes.set("old.md", "d1");
    let marked: [boolean, boolean] | null = null;
    let reg: VaultRegistry | null = null;
    install(disk);
    const inner = vi.mocked(ipc.renamePath).getMockImplementation()!;
    vi.mocked(ipc.renamePath).mockImplementation((async (from: string, to: string, epoch: unknown) => {
      marked = [reg!.isOwnMoveSource(from), reg!.isOwnMove(to)];
      return (inner as (...a: unknown[]) => unknown)(from, to, epoch);
    }) as never);
    const state: ServerState = { notes: [{ id: "d1", rel_path: "old.md" }] };
    reg = new VaultRegistry(fakeApi(state));
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    state.notes = [{ id: "d1", rel_path: "new.md" }];
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(marked).toEqual([true, true]);
    expect([...disk.notes.keys()]).toEqual(["new.md"]);
  });

  it("refuses a rename onto a path another note already occupies (#129)", async () => {
    // The doomed rename. A second file is sitting at the destination — a copy, a
    // half-finished move, a placeholder materialized before the rename was
    // planned. Rust refuses a rename onto an existing file, so executing this
    // move can only throw, leave the SOURCE in place, and record the identical
    // failure on the next pass, and the next, forever — while `releaseDoc` tears
    // down the open note's provider every single time.
    //
    // So the plan refuses it instead: no IPC, no doc release, one honest failure
    // naming the conflict. Both files stay exactly where they are; choosing
    // between two copies of someone's note is not this reconciler's call.
    const disk = new FakeDisk();
    disk.notes.set("old.md", "d1");
    install(disk);
    const state: ServerState = { notes: [{ id: "d1", rel_path: "old.md" }] };
    const reg = new VaultRegistry(fakeApi(state));
    const host = recordingHost();
    reg.setInboundHost(host.host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    // Hand the baseline back the way a relaunch reads it.
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(
      writes[writes.length - 1]?.[0] as never,
    );
    // …and now the destination is occupied by a note of its own, while the
    // server says `d1` moved there.
    disk.notes.set("new.md", "local-new.md");
    state.notes = [{ id: "d1", rel_path: "new.md" }];
    vi.mocked(ipc.renamePath).mockClear();

    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(ipc.renamePath).not.toHaveBeenCalled();
    // Nothing was released either — the tear-down only exists to free the path.
    expect(host.released).toEqual([]);
    // Both files untouched. Least of all the source, which holds the content.
    expect([...disk.notes.keys()].sort()).toEqual(["new.md", "old.md"]);
    // And it is REPORTED, not swallowed: the user is the only one who can say
    // which of the two copies they meant.
    const refused = reg.failures().find((f) => f.kind === "inbound-blocked" && f.path === "new.md");
    expect(refused?.reason).toContain("already occupies that path");
  });

  it("does not re-materialize the old path afterwards", async () => {
    // The re-read guard: without it, the outbound half still sees `old.md` as a
    // local note missing from the server and `new.md` as server-only.
    const disk = new FakeDisk();
    disk.notes.set("old.md", "d1");
    await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "old.md" }] },
      then: { notes: [{ id: "d1", rel_path: "new.md" }] },
    });
    expect(disk.notes.size).toBe(1);
  });
});

describe("inbound delete", () => {
  it("permanently removes a tombstoned note", async () => {
    const disk = new FakeDisk();
    disk.notes.set("bye.md", "d1");
    const r = await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "bye.md" }] },
      then: { notes: [], tombstones: ["d1"] },
    });

    expect(disk.notes.has("bye.md")).toBe(false);
    // Final, but only after the reconciler's identity, tombstone and cap guards.
    expect(ipc.deletePath).not.toHaveBeenCalled();
    expect(ipc.deleteFile).toHaveBeenCalledWith("bye.md", null);
    expect(disk.trashed).toEqual([]);
    expect(disk.deleted).toEqual(["bye.md"]);
    expect(r.released).toEqual(["d1"]);
    expect(r.removed[0]?.path).toBe("bye.md");
    // Crucially it is NOT pushed back up, which is what produced the ghost note.
    expect(vi.mocked(r.api.createNote)).not.toHaveBeenCalled();
  });

  it("removes a MATERIALIZED note the server deleted, while the path→docId join is live", async () => {
    // The undeletable-note bug. Nothing is on disk to begin with: the file
    // arrives via `writeNoteIfMissing`, and Rust's indexer mints a local id for
    // it that is NOT the server's docId (the mock mirrors that). `registry.byPath`
    // is the only place the two identities are joined, and inbound wasn't
    // consulting it — so the tombstone matched nothing, the doc read as "already
    // gone locally", and the outbound half re-registered the still-present file
    // under a brand-new docId. The deleted note came back, and deleting THAT just
    // repeated the cycle.
    const disk = new FakeDisk();
    install(disk);
    const state: ServerState = {
      notes: [{ id: "srv-1", rel_path: "naveed-test.md" }],
      tombstones: [],
    };
    const api = fakeApi(state);
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    // The premise: materialized under an identity of its own.
    expect(disk.notes.get("naveed-test.md")).toBe("local-naveed-test.md");

    // Hand the baseline back the way the next pass reads it, then delete the note
    // server-side — same app session, so the registry still holds the join.
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(
      writes[writes.length - 1]?.[0] as never,
    );
    state.notes = [];
    state.tombstones = ["srv-1"];
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(disk.trashed).toEqual([]);
    expect(disk.deleted).toEqual(["naveed-test.md"]);
    expect(disk.notes.has("naveed-test.md")).toBe(false);
    expect(vi.mocked(api.createNote)).not.toHaveBeenCalled();
  });

  it("removes it across a relaunch too, from the persisted path→docId join", async () => {
    // The common MCP shape: the note is deleted while the app isn't running, so
    // the in-memory join is gone by the time anyone reconciles. `config.json`'s
    // `docs` map was being written every pass and read by nobody, which left the
    // relaunch with no way to recognise the file as the deleted doc.
    const disk = new FakeDisk();
    const r = await twoPasses({
      disk,
      first: { notes: [{ id: "srv-1", rel_path: "naveed-test.md" }] },
      then: { notes: [], tombstones: ["srv-1"] },
    });

    expect(disk.trashed).toEqual([]);
    expect(disk.deleted).toEqual(["naveed-test.md"]);
    expect(disk.notes.has("naveed-test.md")).toBe(false);
    expect(vi.mocked(r.api.createNote)).not.toHaveBeenCalled();
  });

  it("leaves a note the user deleted and recreated at the same path alone", async () => {
    // The reason inbound cannot just trash on a path match. `docs` is what makes
    // this safe: it tracks the CURRENT docId at each path, so the recreated note
    // carries a new id there and the old doc's tombstone finds nothing to remove.
    const disk = new FakeDisk();
    install(disk);
    const state: ServerState = { notes: [{ id: "old", rel_path: "reused.md" }], tombstones: [] };
    const api = fakeApi(state);
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    // The user deletes it in the app and makes a new note at the same path.
    await reg.deletePath("reused.md");
    disk.notes.set("reused.md", "local-new");
    disk.bodies.set("reused.md", "a completely different note");
    await reg.registerNote("reused.md", null, "brand-new");

    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    state.notes = [{ id: "brand-new", rel_path: "reused.md" }];
    state.tombstones = ["old"];

    const reg2 = new VaultRegistry(fakeApi(state));
    reg2.setInboundHost(recordingHost().host);
    await reg2.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(disk.notes.has("reused.md")).toBe(true);
    expect(ipc.trashNote).not.toHaveBeenCalled();
  });

  it("REMOVES a file whose access was revoked outright, and stops re-registering it", async () => {
    // `GET /api/notes` is ACL-filtered, so a revoked share looks like a delete;
    // the tombstone set is what tells them apart. A DELETED note goes to the
    // vault trash (the undo for a deliberate removal); a REVOKED one is removed
    // outright — a copy in `.context/trash` would hand the ex-reader exactly the
    // readable `.md` the revocation exists to take away, and the server still
    // holds the content, so nothing is lost.
    const disk = new FakeDisk();
    disk.notes.set("shared.md", "d1");
    const r = await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "shared.md" }] },
      then: { notes: [], tombstones: [] },
    });

    expect(disk.notes.has("shared.md")).toBe(false);
    expect(disk.deleted).toEqual(["shared.md"]);
    expect(disk.trashed).toEqual([]);
    expect(ipc.trashNote).not.toHaveBeenCalled();
    // The UI learns WHY, so it can say "access removed" rather than "deleted".
    expect(r.removed).toEqual([{ path: "shared.md", trashedTo: null, reason: "revoked" }]);
    // And it is NOT re-registered on the way out, which would resurrect it as an
    // unsyncable ghost.
    expect(vi.mocked(r.api.createNote)).not.toHaveBeenCalled();
    expect(r.reg.hasFailures()).toBe(false);
  });

  it("marks each file it removes as its own BEFORE removing it, while its mapping still stands (#419)", async () => {
    // The watcher reports this removal like a user's, and the mapping is only
    // pruned at the end of the pass. The mark is what tells the disk-delete
    // drain the two apart, so it has to be in place when the file goes.
    const disk = new FakeDisk();
    disk.notes.set("shared.md", "d1");
    install(disk);
    const reg1 = new VaultRegistry(fakeApi({ notes: [{ id: "d1", rel_path: "shared.md" }] }));
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);

    const reg = new VaultRegistry(fakeApi({ notes: [], tombstones: [] }));
    reg.setInboundHost(recordingHost().host);
    const seen: Array<{ path: string; own: boolean; mapped: string | null }> = [];
    const watch = (path: string) =>
      seen.push({ path, own: reg.isOwnRemoval(path), mapped: reg.getMapping(path)?.docId ?? null });
    const single = vi.mocked(ipc.deleteFile).getMockImplementation()!;
    vi.mocked(ipc.deleteFile).mockImplementation(async (path, epoch) => {
      watch(path);
      return single(path, epoch);
    });
    const batch = vi.mocked(ipc.deleteFilesBatch).getMockImplementation();
    if (batch) {
      vi.mocked(ipc.deleteFilesBatch).mockImplementation(async (items, epoch) => {
        for (const item of items) watch(item.path);
        return batch(items, epoch);
      });
    }
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(disk.notes.has("shared.md")).toBe(false);
    // Every removal call (the guarded batch delegates to the single one in
    // this fake) saw the mark and the mapping.
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) expect(s).toEqual({ path: "shared.md", own: true, mapped: "d1" });
    // Still ours after the pass, under any spelling the OS reports it by…
    expect(reg.isOwnRemoval("shared.md")).toBe(true);
    expect(reg.isOwnRemoval("Shared.md")).toBe(true);
    expect(reg.isOwnRemoval("other.md")).toBe(false);
    // …until the app writes it back (access restored), when a later removal
    // is news again.
    reg.markMaterialized("shared.md");
    expect(reg.isOwnRemoval("shared.md")).toBe(false);
  });

  it("holds a teammate's updates for a note from its release until its file is gone", async () => {
    // Between letting the note's bridge go and removing its file, an update a
    // teammate sent before deleting it could open a fresh bridge on the file,
    // which then wrote the note back after the removal: unmapped, kept forever.
    const disk = new FakeDisk();
    disk.notes.set("gone.md", "d1");
    install(disk);
    const reg1 = new VaultRegistry(fakeApi({ notes: [{ id: "d1", rel_path: "gone.md" }] }));
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);

    const reg = new VaultRegistry(fakeApi({ notes: [], tombstones: ["d1"] }));
    const h = recordingHost();
    const atRelease: boolean[] = [];
    const atDelete: boolean[] = [];
    reg.setInboundHost({
      ...h.host,
      releaseDoc: async (docId) => {
        atRelease.push(reg.isBeingRemoved("d1"));
        await h.host.releaseDoc(docId);
      },
    });
    const single = vi.mocked(ipc.deleteFile).getMockImplementation()!;
    vi.mocked(ipc.deleteFile).mockImplementation(async (path, epoch) => {
      atDelete.push(reg.isBeingRemoved("d1"));
      return single(path, epoch);
    });
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(disk.notes.has("gone.md")).toBe(false);
    expect(atRelease).toEqual([true]);
    expect(atDelete.length).toBeGreaterThan(0);
    expect(atDelete.every(Boolean)).toBe(true);
    // Once it is gone the hold lifts (the store's dropped-doc guard takes over).
    expect(reg.isBeingRemoved("d1")).toBe(false);
  });

  it("a huge removal keeps every fresh mark (no wholesale clear)", () => {
    const reg = new VaultRegistry(fakeApi({ notes: [] }));
    const paths = Array.from({ length: 30_000 }, (_, i) => `n${i}.md`);
    for (let i = 0; i < paths.length; i += 64) reg.markOwnRemovals(paths.slice(i, i + 64));
    expect(reg.isOwnRemoval("n0.md")).toBe(true);
    expect(reg.isOwnRemoval("n29999.md")).toBe(true);
  });

  it("an own-removal mark ages out", () => {
    const reg = new VaultRegistry(fakeApi({ notes: [] }));
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      reg.markOwnRemovals(["a.md"]);
      now.mockReturnValue(1_000_000 + OWN_REMOVAL_TTL_MS - 1);
      expect(reg.isOwnRemoval("a.md")).toBe(true);
      now.mockReturnValue(1_000_000 + OWN_REMOVAL_TTL_MS + 1);
      expect(reg.isOwnRemoval("a.md")).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it("brings a revoked note BACK when access is restored", async () => {
    // The round trip that makes the removal safe to do at all. Private takes the
    // file; setting the item back to Shared or Read-only has to return it, or a
    // permission toggle would be a one-way door. The server kept the content, so
    // the file is re-materialised empty and hydrates on open.
    const disk = new FakeDisk();
    disk.notes.set("shared.md", "d1");
    install(disk);

    // Pass 1: agreed it is ours.
    const reg1 = new VaultRegistry(fakeApi({ notes: [{ id: "d1", rel_path: "shared.md" }] }));
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const carry = () => {
      const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
      vi.mocked(ipc.getVaultConfig).mockResolvedValue(
        writes[writes.length - 1]?.[0] as never,
      );
    };
    carry();

    // Pass 2: access revoked — gone from the listing, no tombstone.
    const reg2 = new VaultRegistry(fakeApi({ notes: [], tombstones: [] }));
    reg2.setInboundHost(recordingHost().host);
    await reg2.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(disk.notes.has("shared.md")).toBe(false);
    carry();

    // Pass 3: access restored — the server lists it again.
    vi.mocked(ipc.writeNoteIfMissing).mockClear();
    const reg3 = new VaultRegistry(fakeApi({ notes: [{ id: "d1", rel_path: "shared.md" }] }));
    reg3.setInboundHost(recordingHost().host);
    await reg3.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(vi.mocked(ipc.writeNoteIfMissing)).toHaveBeenCalledWith("shared.md", "", null, expect.any(String));
    expect(disk.notes.has("shared.md")).toBe(true);
  });

  it("refuses to trash when the server reports no tombstones field", async () => {
    // `null` means "this server cannot answer", which must never be read as
    // "nothing is deleted" and certainly not as "everything is".
    const disk = new FakeDisk();
    disk.notes.set("bye.md", "d1");
    await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "bye.md" }] },
      then: { notes: [], tombstones: null },
    });
    expect(disk.notes.has("bye.md")).toBe(true);
    expect(ipc.trashNote).not.toHaveBeenCalled();
  });

  it.each(["Untitled.md", "Dashboards/Home.html"])("accepts an admin delete of a newly registered owner file: %s", async (path) => {
    const disk = new FakeDisk();
    install(disk);
    const state: ServerState = { notes: [] };
    const api = fakeApi(state);
    const reg = new VaultRegistry(api);
    const host = recordingHost();
    reg.setInboundHost(host.host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    // Eager registration happens after the last full reconcile, so this new
    // file is mapped but has no per-document baseline yet.
    disk.notes.set(path, "owner-new");
    disk.bodies.set(path, "owner content");
    await reg.registerNote(path, "New", "owner-new");
    state.notes = [];
    state.tombstones = ["owner-new"];
    vi.mocked(api.createNote).mockClear();
    await reg.pull();
    expect(disk.notes.has(path)).toBe(false);
    expect(host.removed).toEqual([expect.objectContaining({ path, reason: "deleted" })]);
    await reg.pull();
    expect(api.createNote).not.toHaveBeenCalled();
  });

  it("removes a note with unseen work outright when a teammate deletes it (D1)", async () => {
    // Deleted means deleted (2026-11-19): no local copy, no report.
    reconcileReport.clear();
    const disk = new FakeDisk();
    disk.notes.set("mine.md", "d1");
    disk.bodies.set("mine.md", "words nobody else has");
    disk.unseen.add("d1");
    const r = await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "mine.md" }] },
      then: { notes: [], tombstones: ["d1"] },
    });

    expect(disk.notes.has("mine.md")).toBe(false);
    expect(disk.copies).toEqual([]);
    expect(disk.deleted).toEqual(["mine.md"]);
    expect(r.reg.failures().map((f) => f.kind)).not.toContain("orphan");
    expect(reconcileReport.items()).toEqual([expect.objectContaining({ kind: "deletedByTeammate", path: "mine.md" })]);
  });

  it("removes a stale device's copy outright, with no recovery copy", async () => {
    // Nothing new since the last agreement with the server: accept the delete.
    reconcileReport.clear();
    const disk = new FakeDisk();
    disk.notes.set("old.md", "d1");
    disk.bodies.set("old.md", "the text everyone already has");
    await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "old.md" }] },
      then: { notes: [], tombstones: ["d1"] },
    });
    expect(disk.deleted).toEqual(["old.md"]);
    expect(disk.copies).toEqual([]);
    expect(reconcileReport.items()).toEqual([]);
  });

  it("removes a matching deleted document outright when its content baseline is missing", async () => {
    // The index proves identity even though content acknowledgement is absent.
    const disk = new FakeDisk();
    disk.notes.set("mine.md", "d1");
    disk.bodies.set("mine.md", "words nobody else has");
    const r = await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "mine.md" }] },
      then: { notes: [], tombstones: ["d1"] },
      patch: () => vi.mocked(ipc.getDiskBase).mockResolvedValue(null as never),
    });
    expect(disk.notes.has("mine.md")).toBe(false);
    expect(disk.copies).toEqual([]);
    expect(r.reg.failures().map((f) => f.kind)).not.toContain("orphan");
  });

  it("does not remove a different local identity merely reusing a deleted path", async () => {
    const disk = new FakeDisk();
    disk.notes.set("mine.md", "d1");
    disk.bodies.set("mine.md", "new independent content");
    const r = await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "mine.md" }] },
      then: { notes: [], tombstones: ["d1"] },
      patch: () => {
        vi.mocked(ipc.getDiskBase).mockResolvedValue(null as never);
        vi.mocked(ipc.listNoteTitles).mockResolvedValue([
          { id: "different-local-id", path: "mine.md", title: "mine" },
        ] as never);
      },
    });
    expect(disk.notes.has("mine.md")).toBe(true);
    expect(disk.copies).toEqual([]);
    expect(r.reg.failures().map((f) => f.kind)).toContain("orphan");
  });

  it("never tries to save a copy of deleted content, so a full trash cannot block the delete", async () => {
    const disk = new FakeDisk();
    disk.notes.set("mine.md", "d1");
    disk.bodies.set("mine.md", "only local content");
    await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "mine.md" }] },
      then: { notes: [], tombstones: ["d1"] },
      patch: () => {
        vi.mocked(ipc.getDiskBase).mockResolvedValue(null as never);
        vi.mocked(ipc.copyToTrash).mockRejectedValue(new Error("disk full"));
      },
    });
    expect(disk.notes.has("mine.md")).toBe(false);
    expect(disk.deleted).toEqual(["mine.md"]);
    expect(vi.mocked(ipc.copyToTrash)).not.toHaveBeenCalled();
  });

  it("never re-registers the dead id after a teammate's delete removed it", async () => {
    // Prod 2026-09-23 shape: a dead doc_id going back up every ~30 s. With the
    // file gone, later passes must stay quiet.
    const disk = new FakeDisk();
    disk.notes.set("mine.md", "d1");
    disk.bodies.set("mine.md", "words nobody else has");
    disk.unseen.add("d1");
    const then = { notes: [], tombstones: ["d1"] };
    await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "mine.md" }] },
      then,
    });
    expect(disk.copies).toEqual([]);
    expect(disk.notes.has("mine.md")).toBe(false);

    for (let pass = 0; pass < 2; pass++) {
      const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
      vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
      const api = fakeApi(then);
      const reg = new VaultRegistry(api);
      reg.setInboundHost(recordingHost().host);
      await reg.reconcile({ organizationId: ORG, vaultName: "v" });
      expect(vi.mocked(api.createNote)).not.toHaveBeenCalled();
      expect(reg.getMapping("mine.md")).toBeNull();
    }
    expect(disk.copies).toHaveLength(0);
  });
});


describe("a teammate's delete of a note this disk spells in another case", () => {
  it("removes the file instead of re-registering it as a new note", async () => {
    // The registry maps the SERVER's spelling (casef/b.md); this disk's folder
    // is CaseF/, so the tree names CaseF/b.md, and an older index holds it under
    // a fresh local id beside the server's. An exact-case claim missed the
    // mapping, the plan took the fresh id, found no local note for the
    // tombstone, and the file came back for everyone as a new note.
    const disk = new FakeDisk();
    disk.folders.add("casef");
    disk.notes.set("casef/b.md", "d1");
    disk.bodies.set("casef/b.md", "# b");
    install(disk);
    const reg1 = new VaultRegistry(fakeApi({ notes: [{ id: "d1", rel_path: "casef/b.md" }], folders: [{ id: "f1", path: "casef" }] }));
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);

    disk.folders.delete("casef");
    disk.folders.add("CaseF");
    disk.notes.delete("casef/b.md");
    disk.bodies.delete("casef/b.md");
    disk.notes.set("CaseF/b.md", "fresh-local-id");
    disk.bodies.set("CaseF/b.md", "# b");
    // Rust keys `yjs_disk_base` by doc id, not by the index row, so d1 keeps
    // the base it had before the second row appeared.
    vi.mocked(ipc.getDiskBase).mockImplementation((async (docId: string) =>
      docId === "d1" || docId === "fresh-local-id" ? sha256Hex("# b") : null) as never);

    const api = fakeApi({ notes: [], tombstones: ["d1"], folders: [], folderTombstones: ["f1"] });
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(reg.failures().map((f) => [f.kind, f.code, f.reason])).toEqual([]);
    expect(disk.notes.has("CaseF/b.md")).toBe(false);
    expect(vi.mocked(api.createNote)).not.toHaveBeenCalled();
    expect(reg.failures().map((f) => f.code)).not.toContain("resurrected_local_note");
  });

  it("while the server still lists it: no rename, no new note, and a second pass changes nothing", async () => {
    const disk = new FakeDisk();
    disk.folders.add("casef");
    disk.notes.set("casef/b.md", "d1");
    disk.bodies.set("casef/b.md", "# b");
    install(disk);
    const listed = { notes: [{ id: "d1", rel_path: "casef/b.md" }], folders: [{ id: "f1", path: "casef" }] };
    const reg1 = new VaultRegistry(fakeApi(listed));
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });

    disk.folders.delete("casef");
    disk.folders.add("CaseF");
    disk.notes.delete("casef/b.md");
    disk.bodies.delete("casef/b.md");
    disk.notes.set("CaseF/b.md", "fresh-local-id");
    disk.bodies.set("CaseF/b.md", "# b");
    vi.mocked(ipc.getDiskBase).mockImplementation((async (docId: string) =>
      docId === "d1" || docId === "fresh-local-id" ? sha256Hex("# b") : null) as never);

    for (let pass = 0; pass < 2; pass++) {
      const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
      vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
      vi.mocked(ipc.renamePath).mockClear();
      const api = fakeApi(listed);
      const reg = new VaultRegistry(api);
      reg.setInboundHost(recordingHost().host);
      await reg.reconcile({ organizationId: ORG, vaultName: "v" });
      expect(vi.mocked(ipc.renamePath)).not.toHaveBeenCalled();
      expect(vi.mocked(api.createNote)).not.toHaveBeenCalled();
      expect(reg.failures()).toEqual([]);
      expect(disk.notes.get("CaseF/b.md")).toBe("fresh-local-id");
      expect(reg.getMappingCi("CaseF/b.md")?.docId).toBe("d1");
    }
  });
});

describe("inbound folder deletion", () => {
  it("retries a failed remote folder removal without registering a replacement, including after restart", async () => {
    const disk = new FakeDisk();
    disk.folders.add("Team");
    disk.folders.add("Team/Sub");
    const { api } = await twoPasses({
      disk,
      first: { notes: [], folders: [{ id: "f1", path: "Team" }, { id: "f2", path: "Team/Sub" }] },
      then: { notes: [], folders: [], folderTombstones: ["f1", "f2"] },
      patch: () => vi.mocked(ipc.deleteFolderIfEmpty).mockRejectedValueOnce(new Error("directory temporarily busy")),
    });
    expect(api.createFolder).not.toHaveBeenCalled();
    expect(disk.folders.has("Team")).toBe(true);
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1][0]);
    const restarted = new VaultRegistry(api);
    restarted.setInboundHost(recordingHost().host);
    await restarted.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(api.createFolder).not.toHaveBeenCalled();
    expect(disk.folders.has("Team")).toBe(false);
  });

  it("never asks for a local subfolder of a deleted folder it could not remove", async () => {
    const disk = new FakeDisk();
    disk.folders.add("Team");
    // Made here and never on the server: it is what keeps "Team" from emptying.
    disk.folders.add("Team/Local");
    disk.folders.add("Team/Local/Deeper");
    const { api, reg } = await twoPasses({
      disk,
      first: { notes: [], folders: [{ id: "f1", path: "Team" }] },
      then: { notes: [], folders: [], folderTombstones: ["f1"] },
      patch: () => vi.mocked(ipc.deleteFolderIfEmpty).mockRejectedValue(new Error("directory not empty")),
    });
    const asked = () => vi.mocked(api.createFolder).mock.calls.map(([f]) => (f as { path: string }).path);
    expect(asked()).not.toContain("Team/Local");
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(asked().filter((p) => p.startsWith("Team"))).toEqual([]);
    // The file uploader asks the same question (`isHeldCreate`).
    expect(reg.isInsideDeadFolder("Team/Local/report.pdf")).toBe(true);
    expect(reg.isInsideDeadFolder("Other/report.pdf")).toBe(false);
  });

  it("re-registers a deleted folder whose removal failed once the user adds a note to it", async () => {
    const disk = new FakeDisk();
    disk.folders.add("Team");
    const { api, reg } = await twoPasses({
      disk,
      first: { notes: [], folders: [{ id: "f1", path: "Team" }] },
      then: { notes: [], folders: [], folderTombstones: ["f1"] },
      // A lasting I/O failure (Windows lock, EACCES): every removal throws.
      patch: () => vi.mocked(ipc.deleteFolderIfEmpty).mockRejectedValue(new Error("access denied")),
    });
    expect(api.createFolder).not.toHaveBeenCalled();
    // The user writes a note into the folder the teammate deleted.
    disk.notes.set("Team/new.md", "local");
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(api.createFolder).toHaveBeenCalledWith(expect.objectContaining({ path: "Team" }));
    expect(api.createNote).toHaveBeenCalledWith(expect.objectContaining({ relPath: "Team/new.md" }));
    // Once kept, the folder is no longer a pending removal.
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    const cfg = JSON.parse(writes[writes.length - 1][0] as string);
    expect(cfg.revokedFolders?.Team).toBeUndefined();
  });

  it("removes an emptied local folder the server deleted and does not re-register it", async () => {
    // THE reappearing-folder bug, end to end: without a tombstone this device
    // saw "missing from the server" and re-registered the folder, resurrecting
    // it for the whole team on every pull.
    const disk = new FakeDisk();
    disk.folders.add("Team");
    disk.notes.set("Team/plan.md", "d1");
    const { api } = await twoPasses({
      disk,
      first: {
        notes: [{ id: "d1", rel_path: "Team/plan.md" }],
        folders: [{ id: "f1", path: "Team" }],
      },
      then: { notes: [], tombstones: ["d1"], folders: [], folderTombstones: ["f1"] },
    });

    // The note left via its own tombstone first, then the emptied folder.
    expect(disk.trashed).toEqual([]);
    expect(disk.deleted).toEqual(["Team/plan.md"]);
    expect(disk.folders.has("Team")).toBe(false);
    expect(vi.mocked(api.createFolder)).not.toHaveBeenCalled();
  });

  it("removes a deleted folder with its mapped notes, unseen work included", async () => {
    // Delete wins: every note inside was a MAPPED doc, so it goes outright and
    // the folder has nothing of this device's left and goes too.
    const disk = new FakeDisk();
    disk.folders.add("Team");
    disk.notes.set("Team/mine.md", "d1");
    disk.bodies.set("Team/mine.md", "words nobody else has");
    disk.unseen.add("d1");
    const { api } = await twoPasses({
      disk,
      first: {
        notes: [{ id: "d1", rel_path: "Team/mine.md" }],
        folders: [{ id: "f1", path: "Team" }],
      },
      then: { notes: [], tombstones: ["d1"], folders: [], folderTombstones: ["f1"] },
    });

    expect(disk.copies).toEqual([]);
    expect(disk.folders.has("Team")).toBe(false);
    expect(vi.mocked(api.createFolder)).not.toHaveBeenCalledWith(
      expect.objectContaining({ path: "Team" }),
    );
  });

  it("removes a folder made private along with its notes, and does not re-adopt it", async () => {
    // The reported bug: the Access page set "Getting Started" to Private. On the
    // teammate's device the notes left as revoked, but the folder — neither
    // tombstoned nor moved, merely absent from the permission-filtered listing —
    // stayed in the sidebar as an empty shell, and the outbound half re-adopted
    // its hidden id on every pull.
    const disk = new FakeDisk();
    disk.folders.add("Getting Started");
    disk.notes.set("Getting Started/welcome.md", "d1");
    const { api } = await twoPasses({
      disk,
      first: {
        notes: [{ id: "d1", rel_path: "Getting Started/welcome.md" }],
        folders: [{ id: "f1", path: "Getting Started" }],
      },
      // Nothing deleted: both tombstone lists are answered and empty.
      then: { notes: [], tombstones: [], folders: [], folderTombstones: [] },
    });

    expect(disk.deleted).toEqual(["Getting Started/welcome.md"]);
    expect(disk.trashed).toEqual([]);
    expect(disk.folders.has("Getting Started")).toBe(false);
    expect(vi.mocked(api.createFolder)).not.toHaveBeenCalled();
  });

  it("removes a private folder with its mapped notes, unsent edits included (D7)", async () => {
    reconcileReport.clear();
    const disk = new FakeDisk();
    disk.folders.add("Getting Started");
    disk.notes.set("Getting Started/mine.md", "d1");
    disk.bodies.set("Getting Started/mine.md", "words nobody else has");
    disk.unseen.add("d1");
    await twoPasses({
      disk,
      first: {
        notes: [{ id: "d1", rel_path: "Getting Started/mine.md" }],
        folders: [{ id: "f1", path: "Getting Started" }],
      },
      then: { notes: [], tombstones: [], folders: [], folderTombstones: [] },
    });

    expect(disk.copies).toEqual([]);
    expect(disk.folders.has("Getting Started")).toBe(false);
    // Removed, and said so: the unsent words are gone (decided 2026-11-26).
    expect(reconcileReport.items()).toEqual([
      expect.objectContaining({ kind: "unsentRemoved", docId: "d1", path: "Getting Started/mine.md" }),
    ]);
  });

  it("removes the emptied old directory after a server-side folder move, and does not re-register it", async () => {
    const disk = new FakeDisk();
    disk.folders.add("Projects");
    disk.folders.add("Projects/vid");
    disk.notes.set("Projects/vid/a.md", "d1");
    const { api } = await twoPasses({
      disk,
      first: {
        notes: [{ id: "d1", rel_path: "Projects/vid/a.md" }],
        folders: [{ id: "fp", path: "Projects" }, { id: "f1", path: "Projects/vid" }],
      },
      then: {
        notes: [{ id: "d1", rel_path: "Archive/vid/a.md" }],
        folders: [
          { id: "fp", path: "Projects" },
          { id: "fa", path: "Archive" },
          { id: "f1", path: "Archive/vid" },
        ],
      },
    });
    // The note followed the move, the emptied old directory is gone, and — the
    // part that used to bite the whole team — no empty twin was created upstream.
    expect(disk.notes.has("Archive/vid/a.md")).toBe(true);
    expect(disk.folders.has("Projects/vid")).toBe(false);
    expect(vi.mocked(api.createFolder)).not.toHaveBeenCalledWith(
      expect.objectContaining({ path: "Projects/vid" }),
    );
  });

  it("a note made in a folder the server MOVED away from follows the folder and registers there", async () => {
    // Production case ("1 not synced", forever): the server moved
    // `Projects/vid` to `Archive/vid`. The old directory stayed on disk (it held
    // a file the per-note rename never carried), the old path → id entry stayed
    // in the map, and every later file dropped into the old directory was
    // registered with the MOVED folder's id — refused as path_folder_mismatch.
    const disk = new FakeDisk();
    disk.folders.add("Projects");
    disk.folders.add("Projects/vid");
    const first: ServerState = {
      notes: [],
      folders: [{ id: "f1", path: "Projects/vid" }],
    };
    install(disk);
    const reg1 = new VaultRegistry(fakeApi(first));
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(reg1.getFolderId("Projects/vid")).toBe("f1");
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);

    // The server moved the folder; a new note appears in the OLD directory.
    disk.notes.set("Projects/vid/new.md", "d-new");
    const api = fakeApi({
      notes: [],
      folders: [
        { id: "folder-Projects", path: "Projects" },
        { id: "fa", path: "Archive" },
        { id: "f1", path: "Archive/vid" },
      ],
    });
    vi.mocked(api.createFolder).mockClear();
    vi.mocked(api.createNote).mockClear();
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    // The note goes where its folder went and registers against the moved id;
    // the old name never comes back as a second folder. (Before, the old path
    // was registered again, a twin of the moved folder holding just this note.)
    expect(disk.notes.has("Archive/vid/new.md")).toBe(true);
    expect(disk.notes.has("Projects/vid/new.md")).toBe(false);
    expect(vi.mocked(api.createFolder)).not.toHaveBeenCalledWith(
      expect.objectContaining({ path: "Projects/vid" }),
    );
    expect(reg.getFolderId("Projects/vid")).toBeNull();
    expect(reg.getFolderId("Archive/vid")).toBe("f1");
    expect(vi.mocked(api.createNote)).toHaveBeenCalledWith(
      expect.objectContaining({ relPath: "Archive/vid/new.md", folderId: "f1" }),
    );
    expect(reg.getMapping("Archive/vid/new.md")?.docId).toBe("d-new");
    expect(reg.failures()).toEqual([]);
  });

  it("removes an EMPTY leftover of a deleted note that the plan could only suppress", async () => {
    // The file at the deleted note's path is still on disk, but the local index
    // keys it under a different id (a re-indexed placeholder). The plan can't
    // prove it is the same note, so it only suppresses re-registration; for an
    // empty file that left a zero-byte stub nobody could sync or count.
    const disk = new FakeDisk();
    disk.folders.add("Team");
    disk.notes.set("Team/stub.md", "d1");
    const { api } = await twoPasses({
      disk,
      // Between passes the local index re-keyed the file: swap its id below.
      first: {
        notes: [{ id: "d1", rel_path: "Team/stub.md" }],
        folders: [{ id: "f1", path: "Team" }],
      },
      then: { notes: [], tombstones: ["d1"], folders: [{ id: "f1", path: "Team" }] },
    });
    // twoPasses already removed the file under its ORIGINAL id (the plain path,
    // covered elsewhere). Re-run the deleted state with the file re-keyed and
    // present again, as the production stubs were.
    disk.notes.set("Team/stub.md", "local-rekeyed");
    disk.trashed.length = 0;
    vi.mocked(api.createNote).mockClear();
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(disk.trashed).toEqual([]);
    expect(disk.deleted).toContain("Team/stub.md");
    expect(vi.mocked(api.createNote)).not.toHaveBeenCalled();
  });

  it("leaves a NON-empty suppressed leftover alone (it may be someone's work)", async () => {
    const disk = new FakeDisk();
    disk.folders.add("Team");
    disk.notes.set("Team/stub.md", "d1");
    const { api } = await twoPasses({
      disk,
      first: {
        notes: [{ id: "d1", rel_path: "Team/stub.md" }],
        folders: [{ id: "f1", path: "Team" }],
      },
      then: { notes: [], tombstones: ["d1"], folders: [{ id: "f1", path: "Team" }] },
    });
    disk.notes.set("Team/stub.md", "local-rekeyed");
    disk.bodies.set("Team/stub.md", "typed here after the delete");
    disk.trashed.length = 0;
    vi.mocked(api.createNote).mockClear();
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(disk.trashed).toEqual([]);
    expect(vi.mocked(api.createNote)).not.toHaveBeenCalled(); // still no ghost
  });

  it("stops claiming a non-empty leftover, so a LATER pass syncs the user's content", async () => {
    // The regression behind "dragging a folder in doesn't start syncing, and on
    // reload it never does". A previously-synced folder was deleted server-side,
    // leaving tombstones AND baseline entries for its paths. Re-importing the
    // folder puts files back on those exact paths under fresh local index ids, so
    // `planInbound` hits `dead && loc === undefined` and suppresses every one of
    // them — in production, all 176 `Daily/*` notes: `0/174`, nothing queued, no
    // error shown, and only opening a note synced it (the editor calls
    // `registerNote` directly, bypassing `suppress`).
    //
    // The pass that discovers this still suppresses (no mid-pass ghost), but it
    // must RELEASE the baseline claim so the next pass can register the file as
    // the new local note it is.
    const disk = new FakeDisk();
    disk.folders.add("Team");
    disk.notes.set("Team/stub.md", "d1");
    const { api } = await twoPasses({
      disk,
      first: {
        notes: [{ id: "d1", rel_path: "Team/stub.md" }],
        folders: [{ id: "f1", path: "Team" }],
      },
      then: { notes: [], tombstones: ["d1"], folders: [{ id: "f1", path: "Team" }] },
    });
    // Re-imported: same path, fresh local id, real content.
    disk.notes.set("Team/stub.md", "local-rekeyed");
    disk.bodies.set("Team/stub.md", "# a day\n\nreal content the user dropped in");
    disk.trashed.length = 0;

    // Pass 3 discovers the dead-but-present file: suppressed, not trashed, and
    // the claim is dropped (surfaced, not silent).
    vi.mocked(api.createNote).mockClear();
    const reg = new VaultRegistry(api);
    const h3 = recordingHost().host;
    const claimsReleased = vi.fn();
    (h3 as { claimsReleased?: () => void }).claimsReleased = claimsReleased;
    reg.setInboundHost(h3);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    // …and asks for that next pass: with no later disk change, nothing else
    // would run it and the file stayed unsynced while the app said Synced.
    expect(claimsReleased).toHaveBeenCalledTimes(1);
    expect(disk.trashed).toEqual([]); // never destroy content we can't identify
    expect(vi.mocked(api.createNote)).not.toHaveBeenCalled(); // no ghost this pass
    expect(reg.failures().map((f) => f.reason).join(" ")).toContain(
      "deleted on the server",
    );

    // Pass 4 — the reload. THIS is what used to never happen. Feed it the config
    // pass 3 actually persisted (the harness pins `getVaultConfig` otherwise), so
    // this is a genuine restart against the released baseline.
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(
      writes[writes.length - 1]?.[0] as never,
    );
    vi.mocked(api.createNote).mockClear();
    const reg2 = new VaultRegistry(api);
    reg2.setInboundHost(recordingHost().host);
    await reg2.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(vi.mocked(api.createNote)).toHaveBeenCalledWith(
      expect.objectContaining({ relPath: "Team/stub.md" }),
    );
    expect(reg2.getMapping("Team/stub.md")).not.toBeNull();
    expect(disk.trashed).toEqual([]); // still never trashed
  });

  it("does nothing on folder tombstones the server did not answer about (null)", async () => {
    const disk = new FakeDisk();
    disk.folders.add("Team");
    disk.notes.set("a.md", "d1");
    await twoPasses({
      disk,
      first: {
        notes: [{ id: "d1", rel_path: "a.md" }],
        folders: [{ id: "f1", path: "Team" }],
      },
      then: {
        notes: [{ id: "d1", rel_path: "a.md" }],
        folders: [],
        folderTombstones: null,
      },
    });
    expect(disk.folders.has("Team")).toBe(true);
    expect(ipc.deleteFolderIfEmpty).not.toHaveBeenCalled();
  });
});

/**
 * Vault Settings → Access → Entire vault → Private, seen from the plain
 * member's device.
 *
 * The per-ITEM Private already worked: one folder's notes are a small enough
 * slice of the vault to fit under the revocation cap. The whole vault never can
 * — it is 100% of the mapped set against a 50% ceiling — so the setting that
 * promises "removed from their devices, including the local copies on disk"
 * removed nothing, on any vault with more than 20 notes.
 */
describe("whole-vault Private reaches the member's disk", () => {
  const N = 40;

  function memberVault(nested = false, count = N): { disk: FakeDisk; state: ServerState } {
    const disk = new FakeDisk();
    disk.folders.add("Docs");
    if (nested) disk.folders.add("Docs/Guides");
    const notes: Array<{ id: string; rel_path: string }> = [];
    for (let i = 0; i < count; i++) {
      const path = nested && i % 2 === 1 ? `Docs/Guides/n${i}.md` : `Docs/n${i}.md`;
      disk.notes.set(path, `d${i}`);
      // Real content, and confirmed upstream below: the trash executor refuses
      // any doc whose bytes this device never sent, so an empty-file vault
      // would pass for the wrong reason.
      disk.bodies.set(path, `note ${i}`);
      notes.push({ id: `d${i}`, rel_path: path });
    }
    const folders = [{ id: "f1", path: "Docs" }];
    if (nested) folders.push({ id: "f2", path: "Docs/Guides" });
    return { disk, state: { notes, folders } };
  }

  /** Reconcile once (the shared state), carry the config, then reconcile against
   *  a server that now shows the member nothing. */
  async function afterPrivate(
    authority: boolean,
    opts: {
      /** The resolver's second opinion (see `ServerState.accessCheck`). */
      accessCheck?: "confirm" | "grant" | "fail";
      /** Docs to mark confirmed-upstream. Default: all of them. */
      pushed?: number;
      /** Run a SECOND pull after the first, the way a launch does: the reconcile
       *  is not authoritative, the channel's pull that follows is. */
      thenAuthoritative?: boolean;
      /** Half the notes in a nested `Docs/Guides` subfolder. */
      nested?: boolean;
      /** Per-call answers of the resolver, consumed in order. */
      accessCheckSeq?: Array<"confirm" | "grant" | "busy">;
      /** Access changes again once this many files have left the disk. */
      signalAfterDeletes?: number;
      /** Notes in the vault (default {@link N}); past 64 a removal runs in chunks. */
      count?: number;
      /** Answer this many access-check calls, then throw. */
      accessCheckFailAfter?: number;
    } = {},
  ) {
    const count = opts.count ?? N;
    const { disk, state } = memberVault(opts.nested, count);
    install(disk);
    const reg1 = new VaultRegistry(fakeApi(state));
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);

    // The owner set the vault to Private: the member's ACL-filtered listings are
    // empty, and both tombstone questions are ANSWERED (nothing was deleted).
    const serverNow: ServerState = {
      notes: [],
      tombstones: [],
      folders: [],
      folderTombstones: [],
      accessCheck: opts.accessCheck,
      accessCheckSeq: opts.accessCheckSeq,
      accessCheckFailAfter: opts.accessCheckFailAfter,
    };
    const api = fakeApi(serverNow);
    if (opts.nested) {
      // A member with No access may not create anything, so the server refuses
      // to re-register a leftover folder rather than handing it a fresh id.
      const { ApiError } = await import("../../api");
      vi.mocked(api.createFolder).mockImplementation(async () => {
        throw new ApiError(403, "no write access", { code: "no_write_access" });
      });
    }
    let live = authority;
    const reg = new VaultRegistry(api);
    const host = recordingHost(false);
    // The authority is read at plan time, so a two-pass run can change it
    // between passes exactly the way a launch does.
    (host.host as { revocationAuthority?: () => boolean }).revocationAuthority = () => live;
    if (opts.signalAfterDeletes !== undefined) {
      const after = opts.signalAfterDeletes;
      const at = Date.now() + 60_000;
      (host.host as InboundHost).accessSignalAt = () => (disk.deleted.length >= after ? at : 0);
    }
    reg.setInboundHost(host.host);
    const pushed = opts.pushed ?? count;
    for (let i = 0; i < pushed; i++) reg.markPushed(`d${i}`);
    // "Never confirmed upstream" is now modelled as what it always stood for:
    // work on this device the server has not seen.
    for (let i = pushed; i < count; i++) disk.unseen.add(`d${i}`);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    if (opts.thenAuthoritative !== undefined) {
      live = opts.thenAuthoritative;
      await reg.pull();
    }
    return { disk, reg, api, serverNow, shared: state, ...host };
  }

  it("a listing that started before the server named the removal does not cancel it", async () => {
    // Access given, then taken away while its download was still landing: a
    // pull's listing was fetched just before the change (so it still lists the
    // notes) and read just after the server named them. Taken as "readable
    // again", it un-named every one, and the next pass met the plain safety
    // limit and kept all of them on the member's disk.
    const { disk, state } = memberVault(false, N);
    install(disk);
    const reg1 = new VaultRegistry(fakeApi(state));
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);

    const serverNow: ServerState = { notes: state.notes, tombstones: [], folders: state.folders, folderTombstones: [] };
    const api = fakeApi(serverNow);
    // The session's named set, with the time each id was named (as docSession).
    // Something else was named earlier this session, as on a real device
    // (an empty set would read as an older server's wholesale lift).
    const named = new Set<string>(["elsewhere"]);
    const namedAt = new Map<string, number>();
    const listedAts: Array<number | undefined> = [];
    let live = false;
    const host = recordingHost(false);
    Object.assign(host.host, {
      revocationAuthority: () => live,
      authoritativeRevoked: () => (named.size === 0 ? null : named),
      revocationRefused: (ids: string[], listedAt?: number) => {
        listedAts.push(listedAt);
        for (const id of ids) {
          if (listedAt !== undefined && (namedAt.get(id) ?? 0) > listedAt) continue;
          named.delete(id);
        }
      },
    });
    const stale = state.notes;
    vi.mocked(api.listNoteRegistryPaged).mockImplementationOnce(async () => {
      // The answer was computed before the change; the naming lands meanwhile.
      await new Promise((r) => setTimeout(r, 5));
      for (const n of stale) {
        named.add(n.id);
        namedAt.set(n.id, Date.now());
      }
      return { notes: stale, tombstones: [] } as never;
    });
    const reg = new VaultRegistry(api);
    reg.setInboundHost(host.host);
    for (let i = 0; i < N; i++) reg.markPushed(`d${i}`);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(disk.notes.size).toBe(N);
    expect(listedAts.length).toBeGreaterThan(0);
    expect(listedAts.every((t) => t !== undefined)).toBe(true);
    expect(named.size).toBe(N + 1);

    // The pull the change asked for: nothing listed, the session live.
    serverNow.notes = [];
    serverNow.folders = [];
    live = true;
    await reg.pull();
    expect(disk.notes.size).toBe(0);
    expect(disk.deleted).toHaveLength(N);
    expect(vi.mocked(api.createNote)).not.toHaveBeenCalled();
  });

  it("removes every note and the folder on the pull the ACL frame asked for", async () => {
    const r = await afterPrivate(true);

    expect(r.disk.notes.size).toBe(0);
    expect(r.disk.deleted).toHaveLength(N);
    // Removed outright, never trashed: a copy under `.context/trash` would leave
    // the ex-reader exactly the readable `.md` the revocation takes away.
    expect(r.disk.trashed).toEqual([]);
    expect(r.removed.every((x) => x.reason === "revoked" && x.trashedTo === null)).toBe(true);
    // The emptied folder goes too, rather than sitting in the sidebar as a shell.
    expect(r.disk.folders.size).toBe(0);
    // And nothing is re-registered on the way out.
    expect(vi.mocked(r.api.createNote)).not.toHaveBeenCalled();
    expect(vi.mocked(r.api.createFolder)).not.toHaveBeenCalled();
    expect(r.reg.hasFailures()).toBe(false);
  });

  it("still removes on the authoritative pull that FOLLOWS a refused reconcile", async () => {
    // The real cold-launch sequence, which one pass cannot model: the launch
    // reconcile runs before the vault channel is `synced`, so it is refused; the
    // pull the channel then asks for is the authoritative one. This only works
    // because the baseline accumulates rather than being rebuilt per pass — a
    // refused pass must not forget which docs it had agreed were server-owned.
    const r = await afterPrivate(false, { thenAuthoritative: true });

    expect(r.disk.notes.size).toBe(0);
    expect(r.disk.deleted).toHaveLength(N);
    expect(vi.mocked(r.api.createNote)).not.toHaveBeenCalled();
  });

  it("remembers the pending folders across a relaunch", async () => {
    // The refused pass leaves the notes and so the folders; a relaunch reads the
    // config back, and the authoritative pull there must still remove them.
    const r = await afterPrivate(false, { nested: true });
    expect(r.disk.folders.size).toBe(2);
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    const saved = writes[writes.length - 1]?.[0] as unknown as string;
    const cfg = JSON.parse(saved) as { revokedFolders?: Record<string, string> };
    expect(cfg.revokedFolders).toEqual({ Docs: "f1", "Docs/Guides": "f2" });

    vi.mocked(ipc.getVaultConfig).mockResolvedValue(saved as never);
    const reg2 = new VaultRegistry(r.api);
    const host2 = recordingHost(true);
    reg2.setInboundHost(host2.host);
    for (let i = 0; i < N; i++) reg2.markPushed(`d${i}`);
    await reg2.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(r.disk.notes.size).toBe(0);
    expect(r.disk.folders.size).toBe(0);
  });

  it("removes the emptied folder subtree on the pass that FOLLOWS a refused one", async () => {
    // The refused pass tries the folders while their notes are still on disk,
    // so the empty-only removal keeps them. The authoritative pass that removes
    // the notes must still remove the folders, children before parents, rather
    // than leave empty shells in the sidebar (re-invited with No access).
    const r = await afterPrivate(false, { thenAuthoritative: true, nested: true });

    expect(r.disk.notes.size).toBe(0);
    expect(r.disk.folders.size).toBe(0);
  });

  it("refuses every removal the resolver will not confirm", async () => {
    // The listing says the member may read nothing and the channel named every
    // doc — but both are the same server function. `effectivePermission` is the
    // one that could disagree, and when it does, the files stay.
    const r = await afterPrivate(true, { accessCheck: "grant" });

    expect(r.disk.notes.size).toBe(N);
    expect(r.disk.deleted).toEqual([]);
    expect(vi.mocked(r.api.accessCheck)).toHaveBeenCalledTimes(1);
    expect(
      r.reg.failures().some((f) => f.reason.includes("the resolver still grants access")),
    ).toBe(true);
    // Not suppressed either: a doc the server says we can still read is an
    // ordinary note again, not one frozen out of every later pass.
    expect(r.reg.hasFailures()).toBe(true);
  });

  it("stops removing what the server reads again when access comes back mid-removal", async () => {
    // A 30-second flap: the removal was confirmed, then access was given back
    // while the files were still leaving. Before, the rest of the vault went on
    // leaving the disk for minutes, then every note downloaded again.
    const M = 200;
    const r = await afterPrivate(true, { accessCheckSeq: ["confirm", "grant"], signalAfterDeletes: 1, count: M });

    expect(vi.mocked(r.api.accessCheck)).toHaveBeenCalledTimes(2);
    // Asked only about what had not left yet.
    expect(vi.mocked(r.api.accessCheck).mock.calls[1][1]).toHaveLength(M - 64);
    // The first chunk had already gone; the rest stayed.
    expect(r.disk.deleted).toHaveLength(64);
    expect(r.disk.notes.size).toBe(M - 64);
    // Kept because the server answered, never a failure to show, and never
    // sent up again as new notes from the listing that left them out.
    expect(r.reg.failures()).toEqual([]);
    expect(vi.mocked(r.api.createNote)).not.toHaveBeenCalled();
    const kept = `Docs/n${M - 1}.md`;
    expect(r.disk.bodies.get(kept)).toBe(`note ${M - 1}`);

    // The pull the access change asked for lists them again: back in sight,
    // the removed ones come back, nothing is doubled.
    r.serverNow.notes = r.shared.notes;
    r.serverNow.folders = r.shared.folders;
    await r.reg.pull();
    expect(r.reg.isHiddenPath(kept)).toBe(false);
    expect(r.disk.notes.get(kept)).toBe(`d${M - 1}`);
    // (The removed ones come back through the download, which this fake has not.)
    expect(r.disk.notes.size).toBe(M - 64);
    expect(vi.mocked(r.api.createNote)).not.toHaveBeenCalled();
  });

  it("removes the kept ones when access goes again before any listing names them", async () => {
    // Removed, given back mid-removal, removed again: the kept notes must not
    // linger out of sight on a disk that may no longer read them.
    const M = 200;
    const r = await afterPrivate(true, { accessCheckSeq: ["confirm", "grant"], signalAfterDeletes: 1, count: M });
    expect(r.disk.notes.size).toBe(M - 64);
    r.serverNow.accessCheckSeq = [];
    r.serverNow.accessCheck = "confirm";
    await r.reg.pull();
    expect(r.disk.notes.size).toBe(0);
    expect(r.reg.failures()).toEqual([]);
  });

  it("removes everything when the access change heard mid-removal was the same removal", async () => {
    const r = await afterPrivate(true, { accessCheckSeq: ["confirm", "confirm"], signalAfterDeletes: 1, count: 200 });

    // Asked once for the new change, not once per chunk.
    expect(vi.mocked(r.api.accessCheck)).toHaveBeenCalledTimes(2);
    expect(r.disk.notes.size).toBe(0);
    expect(r.disk.deleted).toHaveLength(200);
  });

  it("removes as planned when the re-check mid-removal cannot be reached", async () => {
    // The removal was already confirmed; only an answer may stop it.
    const r = await afterPrivate(true, { accessCheckSeq: ["confirm"], accessCheckFailAfter: 1, signalAfterDeletes: 1, count: 200 });
    expect(vi.mocked(r.api.accessCheck)).toHaveBeenCalledTimes(2);
    expect(r.disk.notes.size).toBe(0);
  });

  it("removes nothing when the second opinion cannot be reached", async () => {
    // No answer is not a yes. A permission change is never so urgent that it
    // justifies deleting files on a round trip that did not happen.
    const r = await afterPrivate(true, { accessCheck: "fail" });

    expect(r.disk.notes.size).toBe(N);
    expect(r.disk.deleted).toEqual([]);
    expect(
      r.reg.failures().some((f) => f.reason.includes("could not confirm the access change")),
    ).toBe(true);
  });

  it("asks again when the second opinion is 'server busy', then removes", async () => {
    setAccessCheckRetryDelaysForTests([1, 1, 1]);
    try {
      const r = await afterPrivate(true, { accessCheckSeq: ["busy", "busy", "confirm"] });
      expect(vi.mocked(r.api.accessCheck)).toHaveBeenCalledTimes(3);
      expect(r.disk.notes.size).toBe(0);
      expect(r.reg.failures()).toEqual([]);
    } finally {
      setAccessCheckRetryDelaysForTests(null);
    }
  });

  it("still removes nothing when 'server busy' never ends, or the answer after it is a grant", async () => {
    setAccessCheckRetryDelaysForTests([1, 1, 1]);
    try {
      const r = await afterPrivate(true, { accessCheckSeq: ["busy", "busy", "busy", "busy"] });
      expect(vi.mocked(r.api.accessCheck)).toHaveBeenCalledTimes(4);
      expect(r.disk.notes.size).toBe(N);
      expect(r.disk.deleted).toEqual([]);
      const g = await afterPrivate(true, { accessCheckSeq: ["busy", "grant"] });
      expect(g.disk.notes.size).toBe(N);
      expect(g.disk.deleted).toEqual([]);
    } finally {
      setAccessCheckRetryDelaysForTests(null);
    }
  });

  it("removes every revoked file outright, unseen work included (D7)", async () => {
    // Access removal deletes outright (2026-11-19): nothing goes to
    // `.context/trash`, whether or not this device had unsent edits.
    reconcileReport.clear();
    const half = N / 2;
    const r = await afterPrivate(true, { pushed: half });

    expect(r.disk.notes.size).toBe(0);
    expect(r.disk.deleted).toHaveLength(N);
    expect(r.disk.copies).toHaveLength(0);
    expect(r.reg.failures().filter((f) => f.kind === "orphan")).toHaveLength(0);
    expect(reconcileReport.items().filter((i) => i.kind === "keptLocally")).toEqual([]);
  });

  it("permanently removes an author's revoked note too", async () => {
    const disk = new FakeDisk();
    disk.notes.set("mine.md", "d1");
    disk.bodies.set("mine.md", "my own words");
    disk.notes.set("theirs.md", "d2");
    disk.bodies.set("theirs.md", "someone else's");
    install(disk);

    const reg1 = new VaultRegistry(
      fakeApi({
        notes: [
          { id: "d1", rel_path: "mine.md", created_by: ME },
          { id: "d2", rel_path: "theirs.md", created_by: "user-them" },
        ],
      }),
    );
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    const carried = writes[writes.length - 1]?.[0] as string;
    // Authorship is PERSISTED, because a revoked doc is absent from the listing
    // and there is nowhere left to read its author from when it matters.
    expect(JSON.parse(carried).authored).toEqual({ userId: ME, docIds: ["d1"] });
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(carried as never);

    const reg = new VaultRegistry(fakeApi({ notes: [], tombstones: [] }));
    const host = recordingHost(true);
    reg.setInboundHost(host.host);
    reg.markPushed("d1");
    reg.markPushed("d2");
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(disk.notes.size).toBe(0);
    expect(disk.trashed).toEqual([]);
    expect(disk.deleted.sort()).toEqual(["mine.md", "theirs.md"]);
  });

  it("corroborates the named survivors even when the unnamed half is refused", async () => {
    // The executor half of R2, and the first test anywhere to drive it with a
    // non-null named set — the shape production always has once the vault
    // channel has named anything. 10 of 40 named: the other 30 blow
    // revokeCap(40) = 20 and are struck, and the 10 survivors must STILL be
    // corroborated rather than sliding under the cap the refusal just vacated.
    const { disk, state } = memberVault();
    install(disk);
    const reg1 = new VaultRegistry(fakeApi(state));
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);

    const named = new Set(Array.from({ length: 10 }, (_, i) => `d${i}`));
    const api = fakeApi({ notes: [], tombstones: [], folders: [], folderTombstones: [] });
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost(true, named).host);
    for (let i = 0; i < N; i++) reg.markPushed(`d${i}`);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(vi.mocked(api.accessCheck)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.accessCheck).mock.calls[0][1].sort()).toEqual([...named].sort());
    expect(disk.deleted.length).toBe(10);
    expect(disk.notes.size).toBe(N - 10);
  });

  it.each(["confirm", "grant", "fail"] as const)(
    "keeps occupied folders safe during a large named cleanup when access check says %s",
    async (accessCheck) => {
      const disk = new FakeDisk();
      const folders = Array.from({ length: 130 }, (_, i) => ({ id: `f${i}`, path: `F${i}` }));
      for (const folder of folders) disk.folders.add(folder.path);
      const notes = folders.map((f, i) => ({ id: `d${i}`, rel_path: `${f.path}/note.md` }));
      for (const note of notes) {
        disk.notes.set(note.rel_path, note.id);
        disk.bodies.set(note.rel_path, "confirmed content");
      }
      install(disk);
      const initial = new VaultRegistry(fakeApi({ notes, folders }));
      initial.setInboundHost(recordingHost().host);
      await initial.reconcile({ organizationId: ORG, vaultName: "v" });
      const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
      vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
      const api = fakeApi({ notes: [], folders: [], tombstones: [], folderTombstones: [], accessCheck });
      const reg = new VaultRegistry(api);
      reg.setInboundHost(recordingHost(true, new Set(notes.map((n) => n.id))).host);
      for (const note of notes) reg.markPushed(note.id);
      const phases: Array<[string, number | undefined]> = [];
      let done = 0;
      reg.setProgressSink({ phase: (phase, total) => { phases.push([phase, total]); },
        item: () => { done++; }, addTotal: () => {}, doc: () => {}, flush: () => {} });
      await reg.reconcile({ organizationId: ORG, vaultName: "v" });
      expect(api.accessCheck).toHaveBeenCalled();
      expect(disk.notes.size).toBe(accessCheck === "confirm" ? 0 : 130);
      expect(disk.folders.size).toBe(accessCheck === "confirm" ? 0 : 130);
      expect(reg.failures().some((f) => f.reason.includes("folder access removals"))).toBe(false);
      if (accessCheck === "confirm") {
        expect(ipc.deleteFilesBatch).toHaveBeenCalledTimes(3);
        expect(vi.mocked(ipc.deleteFilesBatch).mock.calls.every(([items]) => items.length <= 64)).toBe(true);
        expect(phases).toContainEqual(["removing", 260]);
        expect(done).toBeGreaterThanOrEqual(260);
      } else {
        expect(ipc.deleteFilesBatch).not.toHaveBeenCalled();
      }
    },
  );

  it("chunks the access check rather than earning a 400", async () => {
    // A vault larger than `ACCESS_CHECK_MAX` sent one oversized request, got a
    // 400, and the catch read that as "no answer" — so the revocation never
    // landed, on any vault of more than 2000 mapped notes, and repeated the
    // whole failure on every connect.
    const disk = new FakeDisk();
    const big = ACCESS_CHECK_MAX + 1000;
    const notes: Array<{ id: string; rel_path: string }> = [];
    for (let i = 0; i < big; i++) {
      const path = `n${i}.md`;
      disk.notes.set(path, `d${i}`);
      disk.bodies.set(path, "x");
      notes.push({ id: `d${i}`, rel_path: path });
    }
    install(disk);
    const reg1 = new VaultRegistry(fakeApi({ notes }));
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);

    const api = fakeApi({ notes: [], tombstones: [], folders: [], folderTombstones: [] });
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost(true).host);
    for (let i = 0; i < big; i++) reg.markPushed(`d${i}`);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    const calls = vi.mocked(api.accessCheck).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c[1].length <= ACCESS_CHECK_MAX)).toBe(true);
    expect(calls[0][1].length + calls[1][1].length).toBe(big);
    // And the removal actually completes, which is the point.
    expect(disk.notes.size).toBe(0);
  }, 30_000);

  it("fails the WHOLE group when any slice goes unanswered", async () => {
    // Acting on the half that came back would delete files on a partial second
    // opinion. `failAfter` lets the first slice answer and the second throw.
    const disk = new FakeDisk();
    const big = ACCESS_CHECK_MAX + 10;
    const notes: Array<{ id: string; rel_path: string }> = [];
    for (let i = 0; i < big; i++) {
      const path = `n${i}.md`;
      disk.notes.set(path, `d${i}`);
      disk.bodies.set(path, "x");
      notes.push({ id: `d${i}`, rel_path: path });
    }
    install(disk);
    const reg1 = new VaultRegistry(fakeApi({ notes }));
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);

    const api = fakeApi({
      notes: [],
      tombstones: [],
      folders: [],
      folderTombstones: [],
      accessCheckFailAfter: 1,
    });
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost(true).host);
    for (let i = 0; i < big; i++) reg.markPushed(`d${i}`);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(disk.deleted).toEqual([]);
    expect(disk.notes.size).toBe(big);
  }, 30_000);

  it("does not honour one account's authorship list for another account", async () => {
    // `.context/config.json` travels with the vault and a device can be signed
    // into a different account tomorrow. Inheriting A's list would mark A's
    // notes recoverable for B — and the recoverable route writes a full readable
    // `.md` into `.context/trash`, which is the exact leak the outright removal
    // exists to prevent.
    const disk = new FakeDisk();
    disk.notes.set("mine.md", "d1");
    disk.bodies.set("mine.md", "A wrote this");
    install(disk);

    const hostA = recordingHost();
    const regA = new VaultRegistry(
      fakeApi({ notes: [{ id: "d1", rel_path: "mine.md", created_by: ME }] }),
    );
    regA.setInboundHost(hostA.host);
    await regA.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    const carried = writes[writes.length - 1]?.[0] as string;
    expect(JSON.parse(carried).authored).toEqual({ userId: ME, docIds: ["d1"] });
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(carried as never);

    // B signs in on the same device. The server no longer lists the note at all.
    const regB = new VaultRegistry(fakeApi({ notes: [], tombstones: [] }));
    const hostB = recordingHost(true);
    (hostB.host as { localUserId?: () => string }).localUserId = () => "user-someone-else";
    regB.setInboundHost(hostB.host);
    regB.markPushed("d1");
    await regB.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(disk.notes.size).toBe(0);
    // Removed outright. A trash copy here would have handed B a readable copy of
    // A's note.
    expect(disk.deleted).toEqual(["mine.md"]);
    expect(disk.trashed).toEqual([]);
  });

  it("removes nothing on a pull that carries no such authority", async () => {
    // Either the session is not live yet (a launch still catching up, where an
    // empty listing means "not there yet"), or no `acl-changed` frame announced
    // this — a routine pull whose listing merely came back empty, which is what
    // a server-side regression in the readable-set filter looks like.
    const r = await afterPrivate(false);

    expect(r.disk.notes.size).toBe(N);
    expect(r.disk.deleted).toEqual([]);
    expect(r.disk.folders.has("Docs")).toBe(true);
    // The files stay, but they are NOT pushed back up: re-registering notes the
    // server just stopped listing would re-create the member's copies under new
    // ids — a revocation leaking content back in the wrong direction.
    expect(vi.mocked(r.api.createNote)).not.toHaveBeenCalled();
    // Refused loudly, not silently: the vault cannot read as fully synced.
    expect(r.reg.hasFailures()).toBe(true);
    expect(r.reg.failures().some((f) => f.reason.includes("access removals"))).toBe(true);
  });
});

describe("a revoked tree binary leaves the disk like a revoked note", () => {
  // The gap this closes: a `.pdf` set to Private stopped syncing and vanished
  // from every teammate's sidebar, but stayed on the ex-reader's disk — fully
  // readable in any viewer, forever. Notes had left since `ready.revoked`; files
  // had no route at all, because they are in none of the listings the note plan
  // reads.

  it("deletes a named, access-checked binary and forgets its files row", async () => {
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.binaries.add("Team/report.pdf");
    const r = await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "a.md" }] },
      then: { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [] },
      authority: true,
      files: { "Team/report.pdf": "file-1" },
      named: new Set(["file-1"]),
    });

    expect(disk.binaries.has("Team/report.pdf")).toBe(false);
    // Deleted, not moved aside: a copy in `.context/trash` left a revoked file
    // readable on the ex-reader's disk for good.
    expect(disk.deleted).toEqual(["Team/report.pdf"]);
    expect(disk.trashed).toEqual([]);
    // The note beside it is untouched: the binary pass reads `localFiles` only.
    expect(disk.notes.has("a.md")).toBe(true);
    expect(r.filesRemoved).toEqual([{ path: "Team/report.pdf", trashedTo: null }]);
    // The mapping goes with the file, or the next `hello` re-announces an id
    // whose file is not here and the server names it revoked on every connect.
    expect(r.reg.getFileId("Team/report.pdf")).toBeNull();
    expect(r.reg.fileDocIds()).toEqual([]);
    expect(reconcileReport.items().some((i) => i.kind === "keptLocally")).toBe(false);
  });

  it("removes a revoked binary outright even when it was edited here", async () => {
    // Access removal deletes outright (2026-11-19), local edits included.
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.binaries.add("Team/report.xlsx");
    disk.editedBinaries.set("Team/report.xlsx", "edited-offline");
    const r = await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "a.md" }] },
      then: { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [] },
      authority: true,
      files: { "Team/report.xlsx": "file-1" },
      named: new Set(["file-1"]),
    });

    expect(disk.binaries.has("Team/report.xlsx")).toBe(false);
    expect(disk.deleted).toEqual(["Team/report.xlsx"]);
    expect(disk.trashed).toEqual([]);
    expect(r.filesRemoved).toEqual([{ path: "Team/report.xlsx", trashedTo: null }]);
    expect(r.reg.getFileId("Team/report.xlsx")).toBeNull();
    expect(reconcileReport.items().filter((i) => i.kind === "keptLocally")).toEqual([]);
  });

  it("keeps a binary edited here when access is back before the removal (a quick flap)", async () => {
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.binaries.add("Team/report.xlsx");
    disk.editedBinaries.set("Team/report.xlsx", "edited-offline");
    await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "a.md" }] },
      then: { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [], accessCheckSeq: ["grant"] },
      authority: true,
      files: { "Team/report.xlsx": "file-1" },
      named: new Set(["file-1"]),
    });
    expect(disk.binaries.has("Team/report.xlsx")).toBe(true);
    expect(disk.deleted).toEqual([]);
  });

  it("removes a revoked binary outright with no agreed base or an unhashable disk", async () => {
    for (const patch of [undefined, () => { vi.mocked(ipc.listBinaries).mockRejectedValue(new Error("busy")); }]) {
      reconcileReport.clear();
      const disk = new FakeDisk();
      disk.notes.set("a.md", "d1");
      disk.binaries.add("Team/report.pdf");
      await twoPasses({
        disk,
        first: { notes: [{ id: "d1", rel_path: "a.md" }] },
        then: { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [] },
        authority: true,
        files: { "Team/report.pdf": "file-1" },
        named: new Set(["file-1"]),
        fileBases: patch ? undefined : {},
        patch,
      });
      expect(disk.deleted).toEqual(["Team/report.pdf"]);
      expect(disk.trashed).toEqual([]);
    }
  });

  it("forgets the files row even when the vault changes after the binary was deleted", async () => {
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.binaries.add("Team/report.pdf");
    let paused = false;
    const original = VaultRegistry.prototype.setInboundHost;
    const spy = vi.spyOn(VaultRegistry.prototype, "setInboundHost").mockImplementation(function (
      this: VaultRegistry,
      host,
    ) {
      return original.call(this, host ? { ...host, structurePaused: () => paused } : host);
    });
    try {
      const r = await twoPasses({
        disk,
        first: { notes: [{ id: "d1", rel_path: "a.md" }] },
        then: { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [] },
        authority: true,
        files: { "Team/report.pdf": "file-1" },
        named: new Set(["file-1"]),
        patch: () => {
          const remove = vi.mocked(ipc.deleteFile).getMockImplementation()!;
          vi.mocked(ipc.deleteFile).mockImplementation((async (...a: Parameters<typeof remove>) => {
            const out = await remove(...a);
            paused = true; // the vault changed while the delete was in flight
            return out;
          }) as never);
        },
      });
      expect(disk.binaries.has("Team/report.pdf")).toBe(false);
      expect(r.reg.getFileId("Team/report.pdf")).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("leaves the binary and its identity when it cannot be deleted", async () => {
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.binaries.add("report.pdf");
    const r = await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "a.md" }] },
      then: { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [] },
      authority: true,
      files: { "report.pdf": "file-1" },
      named: new Set(["file-1"]),
      patch: () => { vi.mocked(ipc.deleteFile).mockRejectedValue(new Error("permission denied")); },
    });
    expect(disk.binaries.has("report.pdf")).toBe(true);
    expect(disk.deleted).toEqual([]);
    expect(r.reg.getFileId("report.pdf")).toBe("file-1");
    expect(r.filesRemoved).toEqual([]);
  });

  it("claims the watcher echo first, so the delete queue never sees it", async () => {
    // Without the claim the removal reads to `binaryDeletes.ts` as "gone from
    // disk, still on the server" — a user delete — and it answers with
    // `DELETE /api/files/:id`, destroying the OWNER's copy of a file they had
    // only meant to stop sharing.
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.binaries.add("Team/report.pdf");
    const r = await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "a.md" }] },
      then: { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [] },
      authority: true,
      files: { "Team/report.pdf": "file-1" },
      named: new Set(["file-1"]),
    });
    expect(r.suppressed).toEqual(["Team/report.pdf"]);
  });

  it("always asks the resolver — a binary has no listing absence to corroborate it", async () => {
    // A small revocation of NOTES skips the round trip: the cap is already what
    // bounds the damage, and the listing is a second reading. A binary has only
    // the name, so the second opinion is not optional. One file, cap 20.
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.binaries.add("Team/report.pdf");
    const r = await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "a.md" }] },
      then: { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [] },
      authority: true,
      files: { "Team/report.pdf": "file-1" },
      named: new Set(["file-1"]),
    });
    expect(vi.mocked(r.api.accessCheck)).toHaveBeenCalledWith(VAULT, ["file-1"]);
  });

  it("leaves it alone when the resolver still grants access", async () => {
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.binaries.add("Team/report.pdf");
    const r = await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "a.md" }] },
      then: { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [], accessCheck: "grant" },
      authority: true,
      files: { "Team/report.pdf": "file-1" },
      named: new Set(["file-1"]),
    });
    expect(disk.binaries.has("Team/report.pdf")).toBe(true);
    expect(disk.deleted).toEqual([]);
    // …and the contradicted id leaves the named set, so no later pass retries it.
    expect(r.refused).toEqual(["file-1"]);
    expect(r.reg.getFileId("Team/report.pdf")).toBe("file-1");
  });

  it("leaves it alone when the access check cannot be reached", async () => {
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.binaries.add("Team/report.pdf");
    await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "a.md" }] },
      then: { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [], accessCheck: "fail" },
      authority: true,
      files: { "Team/report.pdf": "file-1" },
      named: new Set(["file-1"]),
    });
    expect(disk.binaries.has("Team/report.pdf")).toBe(true);
    expect(disk.deleted).toEqual([]);
  });

  it("removes nothing when the server named nothing — the old-server path", async () => {
    // `authoritative` alone lifts the NOTE cap wholesale, but a binary has no
    // absence to act on: no name, no removal, on any server that predates
    // `ready.revoked`.
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.binaries.add("Team/report.pdf");
    await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "a.md" }] },
      then: { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [] },
      authority: true,
      files: { "Team/report.pdf": "file-1" },
    });
    expect(disk.binaries.has("Team/report.pdf")).toBe(true);
    expect(disk.deleted).toEqual([]);
  });

  it("removes nothing without revocation authority", async () => {
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.binaries.add("Team/report.pdf");
    await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "a.md" }] },
      then: { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [] },
      files: { "Team/report.pdf": "file-1" },
      named: new Set(["file-1"]),
    });
    expect(disk.binaries.has("Team/report.pdf")).toBe(true);
  });

  it("removes the uploader's own revoked binary outright too", async () => {
    const disk = new FakeDisk();
    disk.notes.set("mine.md", "d1");
    disk.binaries.add("Team/report.pdf");
    install(disk);

    const reg1 = new VaultRegistry(
      fakeApi({ notes: [{ id: "d1", rel_path: "mine.md", created_by: ME }] }),
    );
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    const carried = JSON.parse(writes[writes.length - 1]?.[0] as string);
    // Authorship of the BINARY is carried the same way a note's is: the doc is
    // absent from every listing by the time the answer is needed.
    carried.files = { "Team/report.pdf": "file-1" };
    carried.filesConfirmed = ["file-1"];
    carried.authored = { userId: ME, docIds: ["d1", "file-1"] };
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(JSON.stringify(carried) as never);

    const reg = new VaultRegistry(fakeApi({ notes: [{ id: "d1", rel_path: "mine.md" }], tombstones: [] }));
    const host = recordingHost(true, new Set(["file-1"]));
    reg.setInboundHost(host.host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(disk.binaries.has("Team/report.pdf")).toBe(false);
    expect(disk.deleted).toEqual(["Team/report.pdf"]);
    expect(disk.trashed).toEqual([]);
    expect(host.filesRemoved).toEqual([{ path: "Team/report.pdf", trashedTo: null }]);
  });

  it("keeps a binary whose bytes this device never confirmed upstream", async () => {
    // The hole this closes. A `files` row is minted BEFORE the upload
    // (`attachments.ts ensureFileRow`), and on a Free vault — or above the blob
    // size ceiling, or behind a full quota — the bytes never follow. Reading the
    // row as "the server has it" and removing the file on a revocation destroys
    // the ONLY copy, which is exactly what `isPushed` refuses to do for a note.
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.binaries.add("Team/report.pdf");
    const r = await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "a.md" }] },
      then: { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [] },
      authority: true,
      files: { "Team/report.pdf": "file-1" },
      filesConfirmed: [],
      named: new Set(["file-1"]),
    });

    expect(disk.binaries.has("Team/report.pdf")).toBe(true);
    expect(disk.deleted).toEqual([]);
    expect(r.filesRemoved).toEqual([]);
    // The mapping SURVIVES: a later pass that does confirm these bytes may
    // remove the file properly. It just stays out of the `hello` claim
    // meanwhile, so nothing re-announces it.
    expect(r.reg.getFileId("Team/report.pdf")).toBe("file-1");
    expect(r.reg.fileDocIds()).toEqual([]);
    expect(r.reg.failures().map((f) => [f.kind, f.path, f.reason])).toEqual([
      [
        "orphan",
        "Team/report.pdf",
        "access was removed, but this device never confirmed its bytes upstream, so it was left on disk",
      ],
    ]);
  });

  it("does not announce an unconfirmed binary, so the server cannot name it", async () => {
    // Belt and braces are different rails: the guard above refuses the removal,
    // this keeps the question from being asked at all. It matters because every
    // `ready.revoked` re-stamps the ACL-authority clock, so a permanently
    // unconfirmable file would hold the wholesale-removal window open for every
    // OTHER doc on every reconnect.
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.binaries.add("Team/report.pdf");
    disk.binaries.add("Team/slides.pptx");
    const r = await twoPasses({
      disk,
      first: { notes: [{ id: "d1", rel_path: "a.md" }] },
      then: { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [] },
      files: { "Team/report.pdf": "file-1", "Team/slides.pptx": "file-2" },
      filesConfirmed: ["file-2"],
    });
    expect(r.reg.fileDocIds()).toEqual(["file-2"]);
  });
});

describe("a revoked binary that is already off disk", () => {
  it("forgets the mapping instead of failing this pass and every pass after it", async () => {
    // The user deleted the file in the same window the revocation landed in.
    // `delete_file` is idempotent for a missing source, so the mapping can be
    // forgotten instead of re-planning the removal forever.
    const disk = new FakeDisk();
    disk.notes.set("mine.md", "d1");
    install(disk);

    const reg1 = new VaultRegistry(
      fakeApi({ notes: [{ id: "d1", rel_path: "mine.md", created_by: ME }] }),
    );
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    const carried = JSON.parse(writes[writes.length - 1]?.[0] as string);
    // Mapped, authored — but never on this fake disk.
    carried.files = { "Team/gone.pdf": "file-1" };
    carried.filesConfirmed = ["file-1"];
    carried.authored = { userId: ME, docIds: ["file-1"] };
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(JSON.stringify(carried) as never);

    const reg = new VaultRegistry(fakeApi({ notes: [{ id: "d1", rel_path: "mine.md" }], tombstones: [] }));
    reg.setInboundHost(recordingHost(true, new Set(["file-1"])).host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(reg.getFileId("Team/gone.pdf")).toBeNull();
    expect(reg.hasFailures()).toBe(false);
  });
});

// ── Bulk removals run pooled ───────────────────────────────────────────────
// A folder a teammate deleted arrives here as one path per note. The loop that
// executes them used to be serial — one IPC round trip per file with the disk
// idle in between — while every decision about WHICH files go was already made
// (and capped) by `planInbound`. These pin the two halves of that change: the
// removals overlap, and one refusal is still just one file's.
describe("inbound removals are pooled", () => {
  /** 100 notes on the server so 20 deletions fit under `trashCap` (20%). */
  function hundredNotes() {
    return Array.from({ length: 100 }, (_, i) => ({ id: `d${i}`, rel_path: `n${i}.md` }));
  }

  it("runs removals concurrently, bounded", async () => {
    const disk = new FakeDisk();
    const notes = hundredNotes();
    for (const n of notes) disk.notes.set(n.rel_path, n.id);

    let inflight = 0;
    let maxInflight = 0;
    const gone = notes.slice(0, 20);
    const { removed } = await twoPasses({
      disk,
      first: { notes },
      then: { notes: notes.slice(20), tombstones: gone.map((n) => n.id) },
      patch: () => {
        const remove = vi.mocked(ipc.deleteFile).getMockImplementation()!;
        vi.mocked(ipc.deleteFile).mockImplementation((async (...args: unknown[]) => {
          inflight++;
          maxInflight = Math.max(maxInflight, inflight);
          await new Promise((r) => setTimeout(r, 1));
          inflight--;
          return (remove as (...a: unknown[]) => unknown)(...args);
        }) as never);
      },
    });

    expect(removed).toHaveLength(20);
    // Serially this was pinned at 1; the pool is bounded at 8.
    expect(maxInflight).toBeGreaterThan(1);
    expect(maxInflight).toBeLessThanOrEqual(8);
  });

  it("a refusal on one removal leaves the other nineteen done", async () => {
    const disk = new FakeDisk();
    const notes = hundredNotes();
    for (const n of notes) disk.notes.set(n.rel_path, n.id);
    const gone = notes.slice(0, 20);
    const { reg, removed } = await twoPasses({
      disk,
      first: { notes },
      then: { notes: notes.slice(20), tombstones: gone.map((n) => n.id) },
      patch: () => {
        const remove = vi.mocked(ipc.deleteFile).getMockImplementation()!;
        vi.mocked(ipc.deleteFile).mockImplementation((async (...args: unknown[]) => {
          // The one file the OS refuses (locked by another process, say).
          if (args[0] === "n7.md") throw new Error("permission denied");
          return (remove as (...a: unknown[]) => unknown)(...args);
        }) as never);
      },
    });

    expect(removed).toHaveLength(19);
    expect(removed.map((r) => r.path)).not.toContain("n7.md");
    expect(disk.notes.has("n7.md")).toBe(true); // still there, to try again
    // Recorded, not swallowed — and it is the only failure.
    expect(reg.hasFailures()).toBe(true);
    expect(reg.failures().map((f) => f.path)).toEqual(["n7.md"]);
  });
});

describe("offline reconciliation — the acknowledged state vector gate", () => {
  /** Pass 1 syncs d1; pass 2 sees it tombstoned with this device's CRDT at `localSv`
   *  and the server's acknowledgement at `acked`. */
  async function deleteWith(
    localSv: Uint8Array,
    acked: Uint8Array | null,
    opts: { body?: string; crdtText?: string } = {},
  ) {
    reconcileReport.clear();
    const disk = new FakeDisk();
    disk.notes.set("n.md", "d1");
    disk.bodies.set("n.md", opts.body ?? "text on disk");
    install(disk);
    const textCopies: Array<{ path: string; content: string }> = [];
    vi.mocked(ipc.writeTrashCopy).mockImplementation((async (p: string, stamp: string, content: string) => {
      textCopies.push({ path: p, content });
      return `.context/trash/${stamp}/${p}`;
    }) as never);
    const reg1 = new VaultRegistry(fakeApi({ notes: [{ id: "d1", rel_path: "n.md" }] }));
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const carry = () => {
      const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
      vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    };
    carry();
    const then = { notes: [], tombstones: ["d1"] };
    const api = fakeApi(then);
    const reg = new VaultRegistry(api);
    const host = recordingHost();
    (host.host as InboundHost).localStateVector = async () => localSv;
    reg.setInboundHost(host.host);
    (host.host as InboundHost).localText = async () => opts.crdtText ?? null;
    if (acked) reg.recordAck("d1", acked);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    return { disk, reg, api, carry, then, textCopies };
  }

  it("closed-app offline edit, then a teammate's delete: removed outright, no copy", async () => {
    const doc = new Y.Doc();
    doc.getText("content").insert(0, "synced text");
    const acked = Y.encodeStateVector(doc);
    doc.getText("content").insert(11, " + offline edit"); // made while the app was closed
    const { disk } = await deleteWith(Y.encodeStateVector(doc), acked);
    expect(disk.copies).toEqual([]);
    expect(disk.notes.has("n.md")).toBe(false);
    // Removed, and said so (like an access removal's unsent work, 2026-11-26).
    expect(reconcileReport.items()).toEqual([expect.objectContaining({ kind: "deletedByTeammate", path: "n.md" })]);
  });

  it("open-but-disconnected edit (never acknowledged at all): removed outright, no copy", async () => {
    const doc = new Y.Doc();
    doc.getText("content").insert(0, "typed with no network");
    const { disk } = await deleteWith(Y.encodeStateVector(doc), null);
    expect(disk.copies).toEqual([]);
    expect(disk.notes.has("n.md")).toBe(false);
  });

  it("a stale device accepts the delete outright and does not resurrect it", async () => {
    const doc = new Y.Doc();
    doc.getText("content").insert(0, "synced text");
    const sv = Y.encodeStateVector(doc);
    const { disk, carry, then } = await deleteWith(sv, sv);
    expect(disk.copies).toEqual([]);
    expect(disk.deleted).toEqual(["n.md"]);
    expect(reconcileReport.items()).toEqual([]);
    // A later pass neither re-creates the file nor re-registers the note.
    carry();
    const api = fakeApi(then);
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(disk.notes.has("n.md")).toBe(false);
    expect(vi.mocked(api.createNote)).not.toHaveBeenCalled();
    expect(vi.mocked(ipc.writeNoteIfMissing).mock.calls.map((c) => c[0])).not.toContain("n.md");
  });

  it("an empty file over unacked CRDT ops: nothing goes to the trash", async () => {
    const doc = new Y.Doc();
    doc.getText("content").insert(0, "only in the CRDT");
    const { textCopies, disk } = await deleteWith(Y.encodeStateVector(doc), null, {
      body: "",
      crdtText: "only in the CRDT",
    });
    expect(textCopies).toEqual([]);
    expect(disk.copies).toEqual([]);
    expect(disk.notes.has("n.md")).toBe(false);
  });

  it("persists the acknowledgement across a relaunch", async () => {
    const doc = new Y.Doc();
    doc.getText("content").insert(0, "x");
    const { reg } = await deleteWith(Y.encodeStateVector(doc), Y.encodeStateVector(doc));
    void reg;
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    const cfg = JSON.parse(writes[writes.length - 1]?.[0] as string);
    // d1 left the vault (tombstoned + removed), so its ack was pruned with it.
    expect(cfg.ackedSv?.d1).toBeUndefined();
  });
});

describe("a revoked note leaves the vault unless this device proves unsent edits", () => {
  /** Pass 1 syncs d1 into n.md; pass 2 no longer lists it and holds no
   *  tombstone (a revocation). The CRDT and acknowledgement are as given. */
  async function revokeWith(opts: {
    body?: string;
    localSv?: Uint8Array | null;
    acked?: Uint8Array | null;
    crdtText?: string | null;
    noDiskBase?: boolean;
    indexId?: string;
    copyFails?: boolean;
    accessCheckSeq?: Array<"confirm" | "grant" | "busy">;
    accessCheck?: "confirm" | "grant" | "fail";
    /** The file was edited on disk after the doc last agreed with it. */
    fileAhead?: boolean;
    /** Saved after the index last read it: Rust's guarded removal finds the
     *  bytes moved on from the disk base and keeps the file. */
    savedSinceIndex?: boolean;
  }) {
    reconcileReport.clear();
    const disk = new FakeDisk();
    disk.notes.set("n.md", "d1");
    if (opts.fileAhead) disk.unseen.add("d1");
    disk.bodies.set("n.md", opts.body ?? "the team's words");
    install(disk);
    if (opts.savedSinceIndex) {
      vi.mocked(ipc.deleteFilesBatch).mockImplementation(async (items) =>
        items.map((item) => ({ path: item.path, error: item.ifAtBaseOf ? CHANGED_ON_DISK : null })));
    }
    if (opts.noDiskBase) vi.mocked(ipc.getDiskBase).mockResolvedValue(null as never);
    if (opts.copyFails) {
      vi.mocked(ipc.copyToTrash).mockRejectedValue(new Error("could not copy"));
      vi.mocked(ipc.writeTrashCopy).mockRejectedValue(new Error("could not copy"));
    }
    if (opts.indexId) {
      vi.mocked(ipc.listNoteTitles).mockResolvedValue([
        { id: opts.indexId, path: "n.md", title: "n" },
      ] as never);
    }
    const reg1 = new VaultRegistry(fakeApi({ notes: [{ id: "d1", rel_path: "n.md" }] }));
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const carry = () => {
      const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
      vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    };
    carry();
    const then = { notes: [], tombstones: [], accessCheckSeq: opts.accessCheckSeq, accessCheck: opts.accessCheck };
    const reg = new VaultRegistry(fakeApi(then));
    const host = recordingHost();
    (host.host as InboundHost).localStateVector = async () => opts.localSv ?? null;
    (host.host as InboundHost).localText = async () => opts.crdtText ?? null;
    reg.setInboundHost(host.host);
    if (opts.acked) reg.recordAck("d1", opts.acked);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    return { disk, reg, host, carry, then };
  }
  const svOf = (text: string) => {
    const doc = new Y.Doc();
    doc.getText("content").insert(0, text);
    return Y.encodeStateVector(doc);
  };

  it("removes a received-only note whose disk base was cleared, instead of leaving it on disk", async () => {
    const { disk, reg } = await revokeWith({ noDiskBase: true });
    expect(disk.notes.has("n.md")).toBe(false);
    expect(disk.deleted).toEqual(["n.md"]);
    expect(disk.copies).toEqual([]);
    expect(reg.failures().map((f) => f.kind)).not.toContain("orphan");
  });

  it("still leaves alone an unrelated local file that reuses the path", async () => {
    const { disk, reg } = await revokeWith({ noDiskBase: true, indexId: "someone-else" });
    expect(disk.notes.has("n.md")).toBe(true);
    expect(disk.copies).toEqual([]);
    expect(reg.failures().map((f) => f.kind)).toContain("orphan");
  });

  it("removes a note whose CRDT was never acknowledged (every view-only note), with no recovery copy", async () => {
    // A view-only doc records no acknowledgement, so everything it RECEIVED
    // used to read as unseen work and was kept in .context/trash.
    const { disk } = await revokeWith({
      body: "the team's words",
      localSv: svOf("the team's words"),
      acked: null,
      crdtText: "the team's words",
    });
    expect(disk.notes.has("n.md")).toBe(false);
    expect(disk.copies).toEqual([]);
    expect(reconcileReport.items().map((i) => i.kind)).not.toContain("keptLocally");
  });

  it("removes a revoked note outright even when the file holds bytes the CRDT does not", async () => {
    const { disk } = await revokeWith({
      body: "the team's words + my own lines",
      localSv: svOf("the team's words"),
      acked: null,
      crdtText: "the team's words",
    });
    expect(disk.notes.has("n.md")).toBe(false);
    expect(disk.copies).toEqual([]);
  });

  it("keeps a revoked note's unsent edits when access is back before the removal (a quick flap)", async () => {
    // The flap: the revocation is confirmed while access is off; by the time
    // the pass reaches the removal the person can read it again. Removing it
    // then brought the note back from the server without what they typed.
    const { disk, reg } = await revokeWith({
      body: "the team's words + my own lines",
      localSv: svOf("the team's words"),
      acked: null,
      crdtText: "the team's words",
      // The re-check right before the removal: readable again.
      accessCheckSeq: ["grant"],
    });
    expect(disk.notes.has("n.md")).toBe(true);
    expect(disk.bodies.get("n.md")).toBe("the team's words + my own lines");
    expect(reg.isHiddenPath("n.md")).toBe(false);
    // Kept, so nothing to announce.
    expect(reconcileReport.items().filter((it) => it.kind === "unsentRemoved")).toEqual([]);
  });

  it("keeps an on-disk edit the doc has not taken in yet when access is back (a quick flap)", async () => {
    // The CRDT says nothing is unsent (the server acknowledged all of it), but
    // the file was edited on disk and not ingested yet — continuous typing in
    // another editor keeps resetting that debounce.
    const sv = svOf("the team's words");
    const { disk } = await revokeWith({
      body: "the team's words + typed in another editor",
      localSv: sv,
      acked: sv,
      crdtText: "the team's words",
      fileAhead: true,
      accessCheckSeq: ["grant"],
    });
    expect(disk.bodies.get("n.md")).toBe("the team's words + typed in another editor");
    expect(disk.notes.has("n.md")).toBe(true);
  });

  it("keeps a file saved after the index last read it: removal is guarded by the disk base", async () => {
    // Judged clean (the CRDT is acknowledged and the index says the file is at
    // its base), but the save landed a moment before the access change, before
    // the watcher re-indexed it. Removing it then lost the edit for good.
    const sv = svOf("the team's words");
    const { disk, reg } = await revokeWith({ localSv: sv, acked: sv, crdtText: "the team's words", savedSinceIndex: true });
    const calls = vi.mocked(ipc.deleteFilesBatch).mock.calls.flatMap(([items]) => items);
    expect(calls).toContainEqual(expect.objectContaining({ path: "n.md", ifAtBaseOf: "d1" }));
    expect(disk.notes.has("n.md")).toBe(true);
    expect(reg.hasFailures()).toBe(false);
    // Out of sight until the server lists it again, like any kept revocation.
    expect(reg.isHiddenPath("n.md")).toBe(true);
  });

  it("a kept 'changed on disk' note the index still calls clean is removed on the next pass, with a notice", async () => {
    // The index row is stale (a same-second swap while the app was closed):
    // judged clean every pass, refused by Rust every pass, and before
    // 2026-11-30 the file stayed for good, showing "You don't have access".
    reconcileReport.clear();
    const sv = svOf("the team's words");
    const { disk, reg } = await revokeWith({ localSv: sv, acked: sv, crdtText: "the team's words", savedSinceIndex: true });
    expect(disk.notes.has("n.md")).toBe(true);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(disk.notes.has("n.md")).toBe(false);
    expect(reconcileReport.items()).toEqual([expect.objectContaining({ kind: "unsentRemoved", path: "n.md" })]);
  });

  it("removes a revoked note with unsent work without the guard once access is confirmed off", async () => {
    reconcileReport.clear();
    const { disk } = await revokeWith({
      body: "the team's words + my own lines",
      localSv: svOf("the team's words"),
      acked: null,
      crdtText: "the team's words",
      savedSinceIndex: true,
    });
    expect(disk.notes.has("n.md")).toBe(false);
    expect(reconcileReport.items()).toEqual([expect.objectContaining({ kind: "unsentRemoved", path: "n.md" })]);
  });

  it("a clean revoked note leaves without a notice", async () => {
    reconcileReport.clear();
    const sv = svOf("the team's words");
    const { disk } = await revokeWith({ localSv: sv, acked: sv, crdtText: "the team's words" });
    expect(disk.notes.has("n.md")).toBe(false);
    expect(reconcileReport.items()).toEqual([]);
  });

  it("still finds an on-disk edit when the index query fails (per-note read)", async () => {
    vi.mocked(ipc.listDiskDrift).mockRejectedValueOnce(new Error("index busy") as never);
    const sv = svOf("the team's words");
    const { disk } = await revokeWith({
      body: "the team's words + typed in another editor",
      localSv: sv,
      acked: sv,
      crdtText: "the team's words",
      fileAhead: true,
      accessCheckSeq: ["grant"],
    });
    expect(disk.bodies.get("n.md")).toBe("the team's words + typed in another editor");
  });

  it("keeps a note whose re-check went unanswered, and removes it on a later pass if access is still off", async () => {
    const { disk, reg, carry } = await revokeWith({
      body: "the team's words + my own lines",
      localSv: svOf("the team's words"),
      acked: null,
      crdtText: "the team's words",
      accessCheck: "fail",
    });
    expect(disk.notes.has("n.md")).toBe(true); // no answer, nothing removed
    // Next pass: the server answers, and access is still off.
    carry();
    const again = new VaultRegistry(fakeApi({ notes: [], tombstones: [] }));
    const host = recordingHost();
    (host.host as InboundHost).localStateVector = async () => svOf("the team's words");
    (host.host as InboundHost).localText = async () => "the team's words";
    again.setInboundHost(host.host);
    await again.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(disk.notes.has("n.md")).toBe(false);
    void reg;
  });

  it("removes a revoked note outright even with ops beyond a real acknowledgement", async () => {
    const doc = new Y.Doc();
    doc.getText("content").insert(0, "synced");
    const acked = Y.encodeStateVector(doc);
    doc.getText("content").insert(6, " + typed offline");
    const { disk } = await revokeWith({
      body: "synced + typed offline",
      localSv: Y.encodeStateVector(doc),
      acked,
      crdtText: "synced + typed offline",
    });
    expect(disk.copies).toEqual([]);
    expect(disk.notes.has("n.md")).toBe(false);
  });

  it("removes the reported shape: a view-only note judged unseen whose recovery copy would fail", async () => {
    // What the report quoted: "held unsent edits, and they could not be
    // preserved, so it was left on disk". The edits were never there.
    const { disk, reg } = await revokeWith({
      localSv: svOf("the team's words"),
      acked: null,
      crdtText: "the team's words",
      copyFails: true,
    });
    expect(disk.notes.has("n.md")).toBe(false);
    expect(reg.failures().map((f) => f.kind)).not.toContain("orphan");
    expect(reg.isHiddenPath("n.md")).toBe(false);
  });

  it("removes a revoked note even when its trash folder is unwritable (no copy is attempted)", async () => {
    const { disk, reg } = await revokeWith({
      body: "the team's words + my own lines",
      localSv: svOf("the team's words"),
      acked: null,
      crdtText: "the team's words",
      copyFails: true,
    });
    expect(disk.notes.has("n.md")).toBe(false);
    expect(disk.copies).toEqual([]);
    expect(reg.failures().filter((f) => f.kind === "orphan")).toEqual([]);
  });

  it("removes a note an earlier version left on disk, on the next pass", async () => {
    // The earlier build answered "left on disk" for this state; the doc stays
    // mapped, so the next authoritative pass judges it again under this rule.
    const first = await revokeWith({ noDiskBase: true, indexId: "someone-else" });
    expect(first.disk.notes.has("n.md")).toBe(true);
    vi.mocked(ipc.listNoteTitles).mockResolvedValue([{ id: "d1", path: "n.md", title: "n" }] as never);
    first.carry();
    const reg = new VaultRegistry(fakeApi(first.then));
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(first.disk.notes.has("n.md")).toBe(false);
    expect(first.disk.copies).toEqual([]);
  });
});

describe("offline reconciliation — folder kept by this device's new notes (D8)", () => {
  it("keeps a teammate-deleted folder holding a note created here, and says so", async () => {
    reconcileReport.clear();
    const disk = new FakeDisk();
    disk.folders.add("Team");
    disk.notes.set("Team/old.md", "d1");
    install(disk);
    const reg1 = new VaultRegistry(
      fakeApi({ notes: [{ id: "d1", rel_path: "Team/old.md" }], folders: [{ id: "f1", path: "Team" }] }),
    );
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);

    // Offline, this device made a new note inside the folder the teammate deletes.
    disk.notes.set("Team/new.md", "local-new");
    disk.bodies.set("Team/new.md", "written offline");
    const reg = new VaultRegistry(
      fakeApi({ notes: [], tombstones: ["d1"], folders: [], folderTombstones: ["f1"] }),
    );
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });

    expect(disk.folders.has("Team")).toBe(true);
    expect(disk.notes.has("Team/new.md")).toBe(true);
    expect(disk.notes.has("Team/old.md")).toBe(false);
    expect(reconcileReport.items()).toEqual([
      expect.objectContaining({ kind: "folderKept", path: "Team" }),
    ]);
  });
});

describe("own in-app delete of a nested tree", () => {
  /** Context/beliefs/captures/a.md (d1), Context/beliefs/b.md (d2), agreed on a
   *  first pass; then an unpushed local note lands in captures and d1 holds ops
   *  the server never acknowledged. */
  async function tree() {
    reconcileReport.clear();
    const disk = new FakeDisk();
    for (const f of ["Context", "Context/beliefs", "Context/beliefs/captures"]) disk.folders.add(f);
    disk.notes.set("Context/beliefs/captures/a.md", "d1");
    disk.bodies.set("Context/beliefs/captures/a.md", "a");
    disk.notes.set("Context/beliefs/b.md", "d2");
    disk.bodies.set("Context/beliefs/b.md", "b");
    install(disk);
    // Recursive, like Rust's `delete_path`.
    vi.mocked(ipc.deletePath).mockImplementation((async (p: string) => {
      const under = (x: string) => x === p || x.startsWith(p + "/");
      for (const n of [...disk.notes.keys()]) if (under(n)) { disk.notes.delete(n); disk.bodies.delete(n); }
      for (const f of [...disk.folders]) if (under(f)) disk.folders.delete(f);
    }) as never);
    const state: ServerState = {
      notes: [
        { id: "d1", rel_path: "Context/beliefs/captures/a.md" },
        { id: "d2", rel_path: "Context/beliefs/b.md" },
      ],
      folders: [
        { id: "f1", path: "Context" },
        { id: "f2", path: "Context/beliefs" },
        { id: "f3", path: "Context/beliefs/captures" },
      ],
    };
    const api = fakeApi(state);
    const reg = new VaultRegistry(api);
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    disk.notes.set("Context/beliefs/captures/new.md", "local-new");
    disk.bodies.set("Context/beliefs/captures/new.md", "written, not pushed yet");
    disk.unseen.add("d1");
    const tombstoneAll = () => {
      state.notes = [];
      state.folders = [];
      state.tombstones = ["d1", "d2"];
      state.folderTombstones = ["f1", "f2", "f3"];
    };
    return { disk, api, reg, tombstoneAll };
  }

  it("removes everything, even with pulls racing between server and disk, and reports nothing", async () => {
    const { disk, api, reg, tombstoneAll } = await tree();
    vi.mocked(api.createFolder).mockClear();
    vi.mocked(api.createNote).mockClear();
    vi.mocked(ipc.copyToTrash).mockClear();
    const selection = ["Context/beliefs/captures", "Context/beliefs", "Context"];
    // Server first, deepest first, as the sidebar's bulk delete orders them.
    for (const p of selection) await reg.deletePath(p);
    // A pull whose listing predates the commit still names the folders…
    await reg.pull();
    // …then one that sees the tombstones, both before the disk half ran.
    tombstoneAll();
    await reg.pull();
    // The sidebar's own disk half, then a settling pull.
    for (const p of selection) await ipc.deletePath(p);
    await reg.pull();

    expect([...disk.folders]).toEqual([]);
    expect([...disk.notes.keys()]).toEqual([]);
    expect(reconcileReport.items()).toEqual([]);
    expect(ipc.copyToTrash).not.toHaveBeenCalled();
    expect(api.createFolder).not.toHaveBeenCalled();
    expect(api.createNote).not.toHaveBeenCalled();
  });

  it("a stale listing applied AFTER the disk half never re-creates the folders, even past the own-delete window", async () => {
    const { disk, api, reg, tombstoneAll } = await tree();
    vi.mocked(api.createFolder).mockClear();
    vi.mocked(api.createNote).mockClear();
    const selection = ["Context/beliefs/captures/new.md", "Context/beliefs/captures", "Context/beliefs", "Context"];
    for (const p of selection) await reg.deletePath(p);
    // The sidebar's disk half lands first this time…
    for (const p of selection) await ipc.deletePath(p);
    // …then a pull whose listing predates the server commits still names the
    // notes and the folders.
    await reg.pull();
    expect([...disk.folders]).toEqual([]);
    expect([...disk.notes.keys()]).toEqual([]);

    // Past the own-delete window nothing is left on disk to register.
    const realNow = Date.now;
    const later = realNow() + OWN_DELETE_TTL_MS + 1_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => later);
    try {
      tombstoneAll();
      await reg.pull();
    } finally {
      spy.mockRestore();
    }
    expect([...disk.folders]).toEqual([]);
    expect(api.createFolder).not.toHaveBeenCalled();
    expect(api.createNote).not.toHaveBeenCalled();
  });

  it("a teammate's delete of the same tree still keeps the folder holding this device's new note", async () => {
    const { disk, reg, tombstoneAll } = await tree();
    tombstoneAll();
    await reg.pull();

    expect(disk.folders.has("Context/beliefs/captures")).toBe(true);
    expect(disk.notes.has("Context/beliefs/captures/new.md")).toBe(true);
    expect(disk.notes.has("Context/beliefs/b.md")).toBe(false);
    expect(reconcileReport.items()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "folderKept", path: "Context/beliefs/captures" }),
      ]),
    );
  });
});

describe("offline reconciliation — same-path create (D4)", () => {
  /** Pass 1 agrees on `a.md` (a baseline exists); then this device creates
   *  `P.md` offline while a teammate's `P.md` lands on the server. */
  async function sameCreate(opts: {
    serverCreatedAt: string;
    localCreated: number | null;
    updateNote?: (id: string, input: { relPath?: string }) => Promise<unknown>;
    baseline?: boolean;
    /** This device's local CRDT text per doc id (absent ⇒ never seen). */
    localText?: Record<string, string>;
    /** What the server holds per doc id (absent ⇒ it can't be asked). */
    serverText?: Record<string, string>;
    /** Extra same-path pairs: local file + a teammate's server note at it. */
    extra?: number;
  }) {
    reconcileReport.clear();
    const disk = new FakeDisk();
    if (opts.baseline !== false) disk.notes.set("a.md", "d0");
    install(disk);
    vi.mocked(ipc.fileStat).mockImplementation((async () => ({
      size: 10, modified: opts.localCreated, created: opts.localCreated,
    })) as never);
    if (opts.baseline !== false) {
      const reg1 = new VaultRegistry(fakeApi({ notes: [{ id: "d0", rel_path: "a.md" }] }));
      reg1.setInboundHost(recordingHost().host);
      await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
      const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
      vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    }
    disk.notes.set("P.md", "local-b");
    disk.bodies.set("P.md", "B's words");
    const theirs = { id: "d9", rel_path: "P.md", createdAt: opts.serverCreatedAt };
    const extra = Array.from({ length: opts.extra ?? 0 }, (_, i) => {
      disk.notes.set(`E${i}.md`, `local-e${i}`);
      disk.bodies.set(`E${i}.md`, `words ${i}`);
      return { id: `de${i}`, rel_path: `E${i}.md`, createdAt: opts.serverCreatedAt };
    });
    const api = fakeApi({
      notes: [...(opts.baseline !== false ? [{ id: "d0", rel_path: "a.md" }] : []), theirs, ...extra],
      tombstones: [],
    });
    const updateNote = vi.fn(opts.updateNote ?? (async (_id: string, input: { relPath?: string }) => ({
      id: "d9", rel_path: input.relPath, title: null,
    })));
    (api as unknown as { updateNote: typeof updateNote }).updateNote = updateNote;
    const reg = new VaultRegistry(api);
    const { host, released, renamed } = recordingHost();
    const texts = opts.localText;
    const held = opts.serverText;
    reg.setInboundHost({
      ...host,
      ...(texts ? { localText: async (id: string) => texts[id] ?? null } : {}),
      ...(held ? { serverTexts: async () => new Map(Object.entries(held)) } : {}),
    });
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    return { disk, reg, api, updateNote, released, renamed };
  }

  it("never treats a note this device already holds as a same-path create", async () => {
    // A reset re-downloads the vault: the file at P.md IS the teammate's note,
    // written here from the server, and the local CRDT for d9 proves it.
    const { disk, reg, updateNote } = await sameCreate({
      serverCreatedAt: "2020-01-01T00:00:00Z",
      localCreated: Date.parse("2026-09-26T00:00:00Z"),
      localText: { d9: "B's words" },
    });
    expect(updateNote).not.toHaveBeenCalled();
    expect([...disk.notes.keys()].some((p) => p.includes(" (1)"))).toBe(false);
    expect(disk.notes.has("P.md")).toBe(true);
    expect(reg.getMapping("P.md")?.docId).toBe("d9");
    expect(reconcileReport.items()).toEqual([]);
  });

  it("renames nothing when one pass finds more clashes than the cap", async () => {
    const { disk, reg, updateNote } = await sameCreate({
      serverCreatedAt: "2026-09-26T12:00:00Z",
      localCreated: Date.parse("2026-09-25T00:00:00Z"),
      extra: 12,
    });
    expect(updateNote).not.toHaveBeenCalled();
    expect([...disk.notes.keys()].some((p) => p.includes(" (1)"))).toBe(false);
    expect(disk.notes.get("P.md")).toBe("local-b");
    expect(reg.getMapping("P.md")?.docId ?? null).not.toBe("d9");
    expect(reconcileReport.items()).toEqual([]);
    expect(reg.failures().some((f) => f.path === "P.md")).toBe(true);
  });

  it("marks its own conflict move so the drain cannot pair it into a server rename", async () => {
    const { disk, reg } = await sameCreate({
      serverCreatedAt: "2020-01-01T00:00:00Z",
      localCreated: Date.parse("2026-09-26T00:00:00Z"),
    });
    const moved = [...disk.notes.keys()].find((p) => p === "P (1).md")!;
    expect(reg.isOwnMove("P.md")).toBe(true);
    expect(reg.isOwnMove(moved)).toBe(true);
    expect(reg.isOwnMove("a.md")).toBe(false);
    // Only the side the file left is ours to ignore on removal.
    expect(reg.isOwnMoveSource("P.md")).toBe(true);
    expect(reg.isOwnMoveSource(moved)).toBe(false);
  });

  it("a refused rename put back leaves the old name deletable: only the new name is its own removal", async () => {
    const { disk, reg } = await sameCreate({
      serverCreatedAt: "2020-01-01T00:00:00Z",
      localCreated: Date.parse("2026-09-26T00:00:00Z"),
    });
    disk.notes.set("New.md", "renamed by the person");
    expect(await reg.revertRefusedMove("Old.md", "New.md")).toBe(true);
    expect(disk.notes.has("Old.md")).toBe(true);
    expect(disk.notes.has("New.md")).toBe(false);
    // Both stay "ours" for the watcher echo and rename pairing…
    expect(reg.isOwnMove("Old.md")).toBe(true);
    expect(reg.isOwnMove("New.md")).toBe(true);
    // …but deleting the restored old name right after is a real delete.
    expect(reg.isOwnMoveSource("New.md")).toBe(true);
    expect(reg.isOwnMoveSource("Old.md")).toBe(false);
    // Once that file has left the name the move put it on, the mark ends: a
    // note moved straight back there is the person's, and pairs as a rename.
    reg.releaseOwnMoveTarget("Old.md");
    expect(reg.isOwnMove("Old.md")).toBe(false);
    reg.releaseOwnMoveTarget("New.md");
    expect(reg.isOwnMoveSource("New.md")).toBe(true);
  });

  it("the local note is later: it is renamed and never bound to the teammate's id", async () => {
    const { disk, reg, updateNote } = await sameCreate({
      serverCreatedAt: "2020-01-01T00:00:00Z",
      localCreated: Date.parse("2026-09-26T00:00:00Z"),
    });
    expect(updateNote).not.toHaveBeenCalled();
    const moved = [...disk.notes].find(([p]) => p === "P (1).md");
    expect(moved?.[1]).toBe("local-b");
    expect(disk.bodies.get(moved![0])).toBe("B's words");
    expect(reg.getMapping(moved![0])?.docId ?? null).not.toBe("d9");
    const item = reconcileReport.items().find((i) => i.kind === "renamedConflict");
    expect(item).toMatchObject({ path: "P.md", newPath: moved![0] });
  });

  it("the same text on both sides stays one note", async () => {
    const { disk, reg } = await sameCreate({
      serverCreatedAt: "2020-01-01T00:00:00Z",
      localCreated: Date.parse("2026-09-26T00:00:00Z"),
      serverText: { d9: "B's words\r\n" },
    });
    expect([...disk.notes.keys()].filter((p) => p.includes(" (1)"))).toEqual([]);
    expect(reg.getMapping("P.md")?.docId).toBe("d9");
    expect(reconcileReport.items().map((i) => i.kind)).not.toContain("renamedConflict");
  });

  it("more than the cap are all kept when both texts could be read", async () => {
    const { disk } = await sameCreate({
      serverCreatedAt: "2020-01-01T00:00:00Z",
      localCreated: Date.parse("2026-09-26T00:00:00Z"),
      extra: 12,
      serverText: Object.fromEntries([["d9", "theirs"], ...Array.from({ length: 12 }, (_, i) => [`de${i}`, "theirs"])]),
    });
    expect([...disk.notes.keys()].filter((p) => p.endsWith(" (1).md"))).toHaveLength(13);
  });

  it("the team's note keeps the name even when ours was made first, and is never renamed from here", async () => {
    const { disk, reg, updateNote, released, renamed } = await sameCreate({
      serverCreatedAt: "2026-09-26T12:00:00Z",
      localCreated: Date.parse("2026-09-25T00:00:00Z"),
    });
    // Open here: let go of first, and its tab moves along.
    expect(released).toEqual(["local-b"]);
    expect(renamed).toEqual([{ from: "P.md", to: "P (1).md" }]);
    expect(updateNote).not.toHaveBeenCalled();
    expect(disk.notes.get("P (1).md")).toBe("local-b");
    expect(disk.bodies.get("P (1).md")).toBe("B's words");
    expect(reg.getMapping("P (1).md")?.docId ?? null).not.toBe("d9");
    expect(reconcileReport.items().map((i) => i.kind)).toContain("renamedConflict");
  });

  it("a first sync with no baseline still adopts by path (no conflict)", async () => {
    const { disk, updateNote } = await sameCreate({
      serverCreatedAt: "2020-01-01T00:00:00Z",
      localCreated: Date.parse("2026-09-26T00:00:00Z"),
      baseline: false,
    });
    expect(updateNote).not.toHaveBeenCalled();
    expect(disk.notes.has("P.md")).toBe(true);
    expect(reconcileReport.items()).toEqual([]);
  });
});

describe("offline reconciliation — closed-app rename and delete (row 4b, D5)", () => {
  async function afterClosedApp(change: (disk: FakeDisk) => void, localText: string | null) {
    reconcileReport.clear();
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.bodies.set("a.md", "hello there");
    install(disk);
    const listing = { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [] as string[] };
    const reg1 = new VaultRegistry(fakeApi(listing));
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    change(disk);
    vi.mocked(ipc.writeNoteIfMissing).mockClear();
    vi.mocked(ipc.rebindNoteId).mockClear();
    const api = fakeApi({ notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [] });
    const updateNote = vi.fn(async (_id: string, input: { relPath?: string }) => ({
      id: "d1", rel_path: input.relPath, title: null,
    }));
    (api as unknown as { updateNote: typeof updateNote }).updateNote = updateNote;
    const reg = new VaultRegistry(api);
    const host = recordingHost();
    (host.host as InboundHost).localText = async () => localText;
    reg.setInboundHost(host.host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    return { disk, reg, api, updateNote };
  }

  it("a rename made while the app was closed stays ONE note", async () => {
    const { reg, api, updateNote } = await afterClosedApp((disk) => {
      disk.notes.delete("a.md");
      disk.bodies.delete("a.md");
      disk.notes.set("b.md", "local-x");
      disk.bodies.set("b.md", "hello there");
    }, "hello there");
    expect(updateNote).toHaveBeenCalledWith("d1", expect.objectContaining({ relPath: "b.md" }));
    expect(vi.mocked(ipc.rebindNoteId)).toHaveBeenCalledWith("b.md", "d1", null);
    expect(vi.mocked(api.createNote)).not.toHaveBeenCalled();
    expect(vi.mocked(ipc.writeNoteIfMissing).mock.calls.map((c) => c[0])).not.toContain("a.md");
    expect(reg.getMapping("b.md")?.docId).toBe("d1");
    expect(reconcileReport.items()).toEqual([]);
  });

  it("different text is not a rename: the old note is restored and the new file registers", async () => {
    const { api } = await afterClosedApp((disk) => {
      disk.notes.delete("a.md");
      disk.bodies.delete("a.md");
      disk.notes.set("b.md", "local-x");
      disk.bodies.set("b.md", "something else entirely");
    }, "hello there");
    expect(vi.mocked(ipc.writeNoteIfMissing)).toHaveBeenCalledWith("a.md", "", null, expect.any(String));
    expect(vi.mocked(api.createNote)).toHaveBeenCalledWith(expect.objectContaining({ relPath: "b.md" }));
    expect(reconcileReport.items().map((i) => [i.kind, i.path])).toEqual([["restoredFromServer", "a.md"]]);
  });

  it("a note this device removed itself and the server lists again comes back without a notice", async () => {
    // Access was removed, then given back while the removal was still under
    // way: the next pass lists the notes again while they are still mapped
    // here. Nobody deleted anything on this computer, so nothing is reported.
    reconcileReport.clear();
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.bodies.set("a.md", "hello there");
    install(disk);
    const listing = { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [] as string[] };
    const reg = new VaultRegistry(fakeApi(listing));
    reg.setInboundHost(recordingHost().host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    reg.markOwnRemovals(["a.md"]);
    disk.notes.delete("a.md");
    disk.bodies.delete("a.md");
    vi.mocked(ipc.writeNoteIfMissing).mockClear();
    await reg.pull();
    expect(vi.mocked(ipc.writeNoteIfMissing)).toHaveBeenCalledWith("a.md", "", null, expect.any(String));
    expect(reconcileReport.items()).toEqual([]);
  });

  it("a delete made while the app was closed is undone, and reported (D5)", async () => {
    await afterClosedApp((disk) => {
      disk.notes.delete("a.md");
      disk.bodies.delete("a.md");
    }, "hello there");
    expect(vi.mocked(ipc.writeNoteIfMissing)).toHaveBeenCalledWith("a.md", "", null, expect.any(String));
    expect(reconcileReport.items()).toEqual([
      expect.objectContaining({ kind: "restoredFromServer", path: "a.md", docId: "d1" }),
    ]);
  });
});

describe("offline reconciliation — ready.tombstones", () => {
  async function pull(opts: { readyTombstones?: string[]; listingTombstones: string[] | null }) {
    reconcileReport.clear();
    const disk = new FakeDisk();
    disk.notes.set("n.md", "d1");
    disk.bodies.set("n.md", "edited offline");
    disk.unseen.add("d1");
    install(disk);
    const reg1 = new VaultRegistry(fakeApi({ notes: [{ id: "d1", rel_path: "n.md" }] }));
    reg1.setInboundHost(recordingHost().host);
    await reg1.reconcile({ organizationId: ORG, vaultName: "v" });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1]?.[0] as never);
    const reg = new VaultRegistry(fakeApi({ notes: [], tombstones: opts.listingTombstones }));
    reg.setInboundHost(recordingHost().host);
    if (opts.readyTombstones) reg.noteServerTombstones(opts.readyTombstones);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    return { disk, reg };
  }

  it("a doc named only by ready.tombstones goes down the DELETION path (teammate delete, no copy)", async () => {
    const { disk, reg } = await pull({ readyTombstones: ["d1"], listingTombstones: [] });
    expect(reg.isServerTombstoned("d1")).toBe(true);
    expect(disk.copies).toEqual([]);
    expect(disk.notes.has("n.md")).toBe(false);
    expect(reconcileReport.items()).toEqual([expect.objectContaining({ kind: "deletedByTeammate", docId: "d1" })]);
  });

  it("without the field the pass is unchanged: the same absence reads as a revocation", async () => {
    // Today's behaviour for an older server: a small, answered absence is a
    // revocation, which removes the file outright like a deletion now does.
    const { disk, reg } = await pull({ listingTombstones: [] });
    expect(reg.isServerTombstoned("d1")).toBe(false);
    expect(disk.copies).toEqual([]);
    // Its file had unsent edits: a revocation says what it removed.
    expect(reconcileReport.items()).toEqual([expect.objectContaining({ kind: "unsentRemoved", docId: "d1" })]);
  });

  it("a listing that cannot answer tombstones stays 'cannot answer'", async () => {
    const { disk } = await pull({ readyTombstones: ["d1"], listingTombstones: null });
    expect(disk.notes.has("n.md")).toBe(true);
  });
});

describe("access grants", () => {
  it("does not call a note created during a slow listing an access grant", async () => {
    const clock = vi.spyOn(Date, "now");
    const started = Date.parse("2026-10-01T10:00:00Z");
    clock.mockReturnValue(started);
    try {
      const disk = new FakeDisk();
      install(disk);
      const state: ServerState = { notes: [], tombstones: [] };
      const api = fakeApi(state);
      const list = api.listNoteRegistryPaged.bind(api);
      vi.mocked(api.listNoteRegistryPaged).mockImplementationOnce(async (...args) => {
        const result = await list(...args);
        clock.mockReturnValue(started + 30_000);
        return result;
      });
      const reg = new VaultRegistry(api);
      const grants: unknown[] = [];
      const host = recordingHost();
      host.host.accessGranted = (event) => grants.push(event);
      reg.setInboundHost(host.host);
      await reg.reconcile({ organizationId: ORG, vaultName: "v" });
      state.notes = [{ id: "new", rel_path: "new.md", created_at: new Date(started + 10_000).toISOString() } as ServerState["notes"][number]];
      await reg.pull();
      expect(grants).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it("the first pull fires nothing; a later pull adding two readable notes fires once with count 2", async () => {
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    install(disk);
    const old = "2020-01-01T00:00:00Z";
    const state: ServerState = { notes: [{ id: "d1", rel_path: "a.md" }], tombstones: [] };
    const reg = new VaultRegistry(fakeApi(state));
    const grants: Array<{ count: number; paths: string[] }> = [];
    const host = recordingHost();
    (host.host as InboundHost).accessGranted = (info) => grants.push(info);
    reg.setInboundHost(host.host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(grants).toEqual([]);

    // Shared with us since: two OLD notes are readable now, and a teammate's
    // brand-new note arrived too (new content, not a grant).
    state.notes = [
      ...state.notes,
      { id: "g1", rel_path: "shared/one.md", created_at: old } as ServerState["notes"][number],
      { id: "g2", rel_path: "shared/two.md", created_at: old } as ServerState["notes"][number],
      { id: "n1", rel_path: "fresh.md", created_at: new Date(Date.now() + 60_000).toISOString() } as ServerState["notes"][number],
    ];
    await reg.pull();
    expect(grants).toEqual([{ count: 2, paths: ["shared/one.md", "shared/two.md"] }]);

    // Nothing new: nothing fires.
    await reg.pull();
    expect(grants).toHaveLength(1);
  });
});

describe("empty folders the server refuses to register", () => {
  async function refusedPass(opts: { status: number; code?: string; withFile?: boolean; live?: boolean }) {
    const disk = new FakeDisk();
    disk.folders.add("A");
    disk.folders.add("A/B");
    if (opts.withFile) {
      disk.notes.set("A/B/x.md", "dx");
      disk.bodies.set("A/B/x.md", "kept");
    }
    install(disk);
    const api = fakeApi({ notes: [], tombstones: [], folders: [], folderTombstones: [] });
    const { ApiError } = await import("../../api");
    vi.mocked(api.createFolder).mockImplementation(async () => {
      throw new ApiError(opts.status, "refused", opts.code ? { code: opts.code } : {});
    });
    const reg = new VaultRegistry(api);
    const host = recordingHost();
    (host.host as { mayRemoveRefusedEmptyFolders?: () => boolean }).mayRemoveRefusedEmptyFolders = () =>
      opts.live ?? true;
    reg.setInboundHost(host.host);
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    return { disk, reg, api };
  }

  it("removes nested empty unmapped folders refused with no_write_access, bottom-up", async () => {
    const r = await refusedPass({ status: 403, code: "no_write_access" });
    expect(r.disk.folders.size).toBe(0);
    expect(r.reg.hasFailures()).toBe(false);
  });

  it("keeps them when anything is inside", async () => {
    const r = await refusedPass({ status: 403, code: "no_write_access", withFile: true });
    expect([...r.disk.folders].sort()).toEqual(["A", "A/B"]);
    expect(r.disk.notes.has("A/B/x.md")).toBe(true);
  });

  it("keeps them when the refusal is anything else (a 500)", async () => {
    const r = await refusedPass({ status: 500 });
    expect([...r.disk.folders].sort()).toEqual(["A", "A/B"]);
  });

  it("keeps them when the session is not live or the root is missing", async () => {
    const r = await refusedPass({ status: 403, code: "no_write_access", live: false });
    expect([...r.disk.folders].sort()).toEqual(["A", "A/B"]);
  });
});


describe("a teammate's folder delete never comes back empty (#409)", () => {
  function goneTree(disk: FakeDisk) {
    for (const f of ["Gone", "Gone/Sub"]) disk.folders.add(f);
    disk.notes.set("Gone/a.md", "d1");
    disk.notes.set("Gone/Sub/b.md", "d2");
    return {
      notes: [
        { id: "d1", rel_path: "Gone/a.md" },
        { id: "d2", rel_path: "Gone/Sub/b.md" },
      ],
      folders: [{ id: "f1", path: "Gone" }, { id: "f2", path: "Gone/Sub" }],
    };
  }
  // A transient failure (locked file, busy disk) keeps both notes this pass.
  const failNoteRemovalsOnce = () => {
    const real = vi.mocked(ipc.deleteFile).getMockImplementation()!;
    let left = 2;
    vi.mocked(ipc.deleteFile).mockImplementation((async (...a: Parameters<typeof real>) => {
      const [p] = a as unknown as [string];
      if (left > 0 && p.startsWith("Gone/")) { left--; throw new Error("busy"); }
      return real(...a);
    }) as never);
  };
  const asked = (api: ReturnType<typeof fakeApi>) =>
    vi.mocked(api.createFolder).mock.calls.map(([f]) => (f as { path: string }).path);

  it("does not register Gone/ and Gone/Sub/ while their deleted notes are still on disk, then removes them", async () => {
    const disk = new FakeDisk();
    const first = goneTree(disk);
    // The fresh-start pull: everything is tombstoned but this pass cannot
    // remove the notes yet, so neither folder can empty.
    const then: ServerState = { notes: [], tombstones: ["d1", "d2"], folders: [], folderTombstones: ["f1", "f2"] };
    const { api, reg } = await twoPasses({ disk, first, then, patch: failNoteRemovalsOnce });
    expect(disk.notes.has("Gone/a.md")).toBe(true);
    expect(asked(api)).toEqual([]);
    expect(api.createNote).not.toHaveBeenCalled();

    // The next pull removes the notes: everything leaves, nothing re-registers.
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect([...disk.notes.keys()]).toEqual([]);
    expect([...disk.folders]).toEqual([]);
    expect(asked(api)).toEqual([]);
  });

  it("holds the pending removal across a relaunch from the persisted config", async () => {
    const disk = new FakeDisk();
    const first = goneTree(disk);
    const then: ServerState = { notes: [], tombstones: ["d1", "d2"], folders: [], folderTombstones: ["f1", "f2"] };
    const { api } = await twoPasses({ disk, first, then, patch: failNoteRemovalsOnce });
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    const cfg = JSON.parse(writes[writes.length - 1][0] as string);
    expect(cfg.revokedFolders).toEqual({ Gone: "f1", "Gone/Sub": "f2" });
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1][0]);
    const restarted = new VaultRegistry(api);
    restarted.setInboundHost(recordingHost().host);
    await restarted.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(asked(api)).toEqual([]);
    await restarted.reconcile({ organizationId: ORG, vaultName: "v" });
    expect([...disk.folders]).toEqual([]);
    expect(asked(api)).toEqual([]);
  });

  it("still registers a folder of the same name the user creates again later", async () => {
    const disk = new FakeDisk();
    disk.folders.add("Gone");
    disk.folders.add("Gone/Sub");
    const then: ServerState = { notes: [], folders: [], folderTombstones: ["f1", "f2"] };
    const { api, reg } = await twoPasses({
      disk,
      first: { notes: [], folders: [{ id: "f1", path: "Gone" }, { id: "f2", path: "Gone/Sub" }] },
      then,
    });
    expect([...disk.folders]).toEqual([]);
    expect(asked(api)).toEqual([]);
    // Later, the user makes a folder with the same name, nested, with a note.
    disk.folders.add("Gone");
    disk.folders.add("Gone/Sub");
    disk.notes.set("Gone/Sub/fresh.md", "local-fresh");
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(asked(api)).toEqual(["Gone", "Gone/Sub"]);
    expect(api.createNote).toHaveBeenCalledWith(expect.objectContaining({ relPath: "Gone/Sub/fresh.md" }));
  });

  it("keeps a deleted folder holding a NEW file dropped here, so the file can upload", async () => {
    const disk = new FakeDisk();
    disk.folders.add("Gone");
    const { api, reg } = await twoPasses({
      disk,
      first: { notes: [], folders: [{ id: "f1", path: "Gone" }] },
      then: { notes: [], folders: [], folderTombstones: ["f1"] },
      patch: () => {
        // Dropped while the delete was in flight: no files id, no tombstone.
        disk.notes.set("Gone/photo.png", "bin-new");
      },
    });
    expect(disk.folders.has("Gone")).toBe(true);
    expect(asked(api)).toEqual(["Gone"]);
    expect(reg.isInsideDeadFolder("Gone/photo.png")).toBe(false);
  });

  it("still registers an EMPTY folder of the same name re-created later", async () => {
    const disk = new FakeDisk();
    disk.folders.add("Gone");
    const { api, reg } = await twoPasses({
      disk,
      first: { notes: [], folders: [{ id: "f1", path: "Gone" }] },
      then: { notes: [], folders: [], folderTombstones: ["f1"] },
    });
    expect(disk.folders.has("Gone")).toBe(false);
    // Reconcile re-reads config.json, so hand it the one the last pass wrote.
    const writes = vi.mocked(ipc.setVaultConfig).mock.calls;
    vi.mocked(ipc.getVaultConfig).mockResolvedValue(writes[writes.length - 1][0] as never);
    disk.folders.add("Gone");
    await reg.reconcile({ organizationId: ORG, vaultName: "v" });
    expect(asked(api)).toEqual(["Gone"]);
    expect(disk.folders.has("Gone")).toBe(true);
  });

  it("does not count a file the server deleted with the folder as new work", async () => {
    const disk = new FakeDisk();
    disk.folders.add("Gone");
    disk.notes.set("Gone/old.png", "bin-old");
    const { api, reg } = await twoPasses({
      disk,
      first: { notes: [], folders: [{ id: "f1", path: "Gone" }] },
      then: { notes: [], folders: [], folderTombstones: ["f1"] },
      files: { "Gone/old.png": "file-1" },
    });
    expect(asked(api)).toEqual([]);
    expect(reg.isInsideDeadFolder("Gone/old.png")).toBe(true);
  });
});

describe("a note listed again leaves the named-revocation set", () => {
  it("drops a re-listed id so its embeds are not read as unused", async () => {
    // Access to a folder was removed (the server named d1) and then given back.
    // While d1 stayed named, the note counted as leaving, and the images it
    // embeds were removed on the next access change elsewhere.
    const disk = new FakeDisk();
    disk.notes.set("a.md", "d1");
    disk.notes.set("b.md", "d2");
    const notes = [
      { id: "d1", rel_path: "a.md" },
      { id: "d2", rel_path: "b.md" },
    ];
    const { refused } = await twoPasses({
      disk,
      first: { notes },
      then: { notes: [notes[0]] },
      named: new Set(["d1", "d2"]),
    });
    expect(refused).toContain("d1");
    expect(refused).not.toContain("d2");
  });
});

describe("unmarkPushed and the server ack", () => {
  it("a re-check keeps what the server is known to hold; only a history reset forgets it", () => {
    const reg = new VaultRegistry(fakeApi({ notes: [] }));
    const doc = new Y.Doc();
    doc.getText("content").insert(0, "the team's text");
    const sv = Y.encodeStateVector(doc);
    reg.markPushed("d1");
    reg.recordAck("d1", sv);
    // Retry, an access change re-asking a view-only refusal, publishing Home:
    // the doc is re-queued, the server's copy is unchanged.
    reg.unmarkPushed("d1", { keepAck: true });
    expect(reg.isPushed("d1")).toBe(false);
    expect(reg.ackedSvOf("d1")).toEqual(sv);
    // A history reset empties the server's copy: the ack goes with it.
    reg.markPushed("d1");
    reg.unmarkPushed("d1");
    expect(reg.ackedSvOf("d1")).toBeNull();
  });
});
