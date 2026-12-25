// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  state: {
    vault: { epoch: 7, name: "Vault" }, syncEnabled: false,
    session: null as { user: { id: string; name: string } } | null,
    titles: [{ id: "home", path: "Home.html", title: "Home" }, { id: "note", path: "Notes/A.md", title: "A" }],
    docSyncState: {} as Record<string, string>, docIdByPath: {} as Record<string, string>,
    openNoteByPath: vi.fn(),
  },
  invoke: vi.fn(), queryNotes: vi.fn(), listNotes: vi.fn(),
  sync: { registry: { vaultId: "server-vault" }, live: false, signalAt: 0, hearsAccessChanges() { return this.live; }, accessSignalAt() { return this.signalAt; } },
  ipc: { searchNotes: vi.fn(), getBacklinks: vi.fn(), getGraphEdges: vi.fn(), getNoteUiState: vi.fn(), setNoteUiState: vi.fn(), vaultStats: vi.fn(), openExternal: vi.fn() },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("../../../store", () => ({ useStore: { getState: () => mocks.state } }));
vi.mock("../../auth/authManager", () => ({ authManager: { api: { listNotes: mocks.listNotes } } }));
vi.mock("../../sync/docSession", () => ({ syncManager: mocks.sync }));
vi.mock("../../ipc", () => mocks.ipc);
vi.mock("../queries", () => ({ queryNotes: mocks.queryNotes }));

import { DASHBOARD_LISTING_TIMEOUT_MS, DASHBOARD_READ_METHODS, DASHBOARD_READABLE_REUSE_LIVE_MS, DASHBOARD_READABLE_REUSE_MS, dashboardHost, outsideOpener } from "../host";

const allow = async () => {};
/** Lets reads get past the page's permission check and start their work. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Past the window a listing answer is reused for, so the next read asks again. */
const later = () => vi.setSystemTime(Date.now() + DASHBOARD_READABLE_REUSE_MS);

const home = { id: "home", path: "Home.html", title: "Home", mtime: 1, frontmatter: null, tags: [] };
const note = { id: "note", path: "Notes/A.md", title: "A", mtime: 2, frontmatter: '{"status":"active"}', tags: ["project"] };
const secret = { id: "secret", path: "Private.md", title: "Private", mtime: 3, frontmatter: '{"private":"secret-value"}', tags: ["secret-tag"] };

afterEach(() => vi.useRealTimers());
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.clearAllMocks();
  mocks.state.vault.epoch = 7;
  mocks.state.syncEnabled = false;
  mocks.state.session = null;
  mocks.state.titles = [home, note];
  mocks.state.docSyncState = {};
  mocks.state.docIdByPath = {};
  mocks.sync.live = false; mocks.sync.signalAt = 0;
  mocks.invoke.mockResolvedValue("safe note");
  mocks.listNotes.mockResolvedValue([{ id: "home" }, { id: "note" }]);
  mocks.queryNotes.mockImplementation(async (query) => [home, note, secret].filter((row) => !query.docIds || query.docIds.includes(row.id)));
  mocks.ipc.searchNotes.mockResolvedValue([note, secret]);
  mocks.ipc.getGraphEdges.mockResolvedValue([{ source: "home", target: "note" }, { source: "home", target: "secret" }]);
  mocks.ipc.getNoteUiState.mockResolvedValue(null);
  mocks.ipc.setNoteUiState.mockResolvedValue(undefined);
  mocks.ipc.vaultStats.mockResolvedValue({ notes: { count: 2 } });
});
function synced() {
  mocks.state.syncEnabled = true;
  mocks.state.session = { user: { id: "user", name: "User" } };
  mocks.state.titles = [home, note, secret];
  mocks.state.docIdByPath = { "Home.html": "home", "Notes/A.md": "note", "Private.md": "secret" };
}

describe("dashboard host asks before reading notes", () => {
  it("every read of other notes waits for the page to be allowed; its own state and theme do not", async () => {
    const refuse = vi.fn(async () => { throw new Error("This page is not allowed to read your notes"); });
    const host = dashboardHost(7, "home", () => {}, refuse);
    for (const name of DASHBOARD_READ_METHODS) {
      await expect(host[name]({ q: "x", key: "status", docId: "note", path: "Notes/A.md" })).rejects.toThrow("not allowed");
    }
    expect(refuse).toHaveBeenCalledTimes(DASHBOARD_READ_METHODS.length);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.queryNotes).not.toHaveBeenCalled();
    expect(mocks.ipc.searchNotes).not.toHaveBeenCalled();
    expect(mocks.state.openNoteByPath).not.toHaveBeenCalled();
    await host["state.get"]({ key: "k" });
    expect(refuse).toHaveBeenCalledTimes(DASHBOARD_READ_METHODS.length);
  });
});

describe("dashboard host reads", () => {
  it("uses the guarded epoch reader and rejects private paths even if indexed", async () => {
    const host = dashboardHost(7, "home", () => {}, allow);
    expect(await host["notes.read"]("note")).toBe("safe note");
    expect(mocks.invoke).toHaveBeenCalledWith("dashboard_read_note", { path: "Notes/A.md", epoch: 7 });
    mocks.state.titles.push({ id: "hidden", path: ".context/secret.md", title: "Secret" });
    await expect(host["notes.read"]({ docId: "hidden" })).rejects.toThrow("Note unavailable");
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });
  it("filters stale indexed notes against a fresh server answer", async () => {
    synced();
    const host = dashboardHost(7, "home", () => {}, allow);
    expect(await host["notes.list"]({})).toEqual([home, note]);
    expect(await host["notes.search"]({ q: "project" })).toEqual([note]);
    await expect(host["notes.read"]("secret")).rejects.toThrow("Note unavailable");
    mocks.listNotes.mockResolvedValue([{ id: "home" }]);
    later();
    expect(await host["notes.list"]({})).toEqual([home]);
    await expect(host["notes.read"]("note")).rejects.toThrow("Note unavailable");
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
  it("fails closed when the server cannot confirm access and rejects mismatched mappings", async () => {
    synced();
    const host = dashboardHost(7, "home", () => {}, allow);
    mocks.state.docIdByPath["Notes/A.md"] = "another-id";
    expect(await host["notes.list"]({})).toEqual([home]);
    mocks.listNotes.mockRejectedValue(new Error("offline"));
    later();
    await expect(host["notes.list"]({})).rejects.toThrow("offline");
    mocks.listNotes.mockResolvedValue([{ id: "note" }]);
    await expect(host["notes.list"]({})).rejects.toThrow("Dashboard unavailable");
  });
  it("only aggregates readable metadata and hides Health's private census", async () => {
    synced();
    const host = dashboardHost(7, "home", () => {}, allow);
    expect(await host["tags.list"](undefined)).toEqual([{ name: "project", count: 1 }]);
    expect(await host["properties.keys"](undefined)).toEqual([{ key: "status", count: 1 }]);
    expect(await host["properties.values"]({ key: "status" })).toEqual(["active"]);
    expect(await host["graph.edges"](undefined)).toEqual([{ source: "home", target: "note" }]);
    expect(await host["vault.stats"](undefined)).toMatchObject({ notes: { count: 2 }, tags: 1, links: 1 });
    expect(mocks.ipc.vaultStats).not.toHaveBeenCalled();
    expect(mocks.queryNotes).toHaveBeenCalledWith({ docIds: ["home", "note"], limit: 200 }, 7);
  });
  it("passes the inverted registry and epoch to local stats", async () => {
    mocks.state.docIdByPath = { "Notes/A.md": "note" };
    const host = dashboardHost(7, "home", () => {}, allow);
    await host["vault.stats"](undefined);
    expect(mocks.ipc.vaultStats).toHaveBeenCalledWith({ note: "Notes/A.md" }, 7);
  });
  it("rejects untrusted shortcut modifiers before dispatch", () => {
    const host = dashboardHost(7, "home", () => {}, allow);
    expect(() => host["app.keydown"]({ key: "k", ctrlKey: "yes" })).toThrow("Unsupported shortcut");
    expect(() => host["app.keydown"]({ key: "r", ctrlKey: true })).toThrow("Unsupported shortcut");
  });
  it("shares concurrent permission reads and keeps a settled answer only briefly", async () => {
    synced();
    let finish!: (notes: { id: string }[]) => void;
    mocks.listNotes.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const host = dashboardHost(7, "home", () => {}, allow);
    const list = host["notes.list"]({}), search = host["notes.search"]({ q: "A" });
    await settle();
    expect(mocks.listNotes).toHaveBeenCalledTimes(1);
    finish([{ id: "home" }, { id: "note" }]); await Promise.all([list, search]);
    mocks.listNotes.mockResolvedValue([{ id: "home" }]);
    later();
    expect(await host["notes.list"]({})).toEqual([home]);
    expect(mocks.listNotes).toHaveBeenCalledTimes(2);
  });
  it("bounds the shared permission listing and retries after a failure", async () => {
    synced();
    mocks.listNotes.mockRejectedValueOnce(new Error("The operation was aborted."));
    const host = dashboardHost(7, "home", () => {}, allow);
    await expect(host["notes.read"]("note")).rejects.toThrow("aborted");
    expect(mocks.listNotes).toHaveBeenCalledWith("server-vault", { timeoutMs: DASHBOARD_LISTING_TIMEOUT_MS });
    expect(await host["notes.read"]("note")).toBe("safe note");
    // The failed read, then one for the next read: its re-check after reading reuses it.
    expect(mocks.listNotes).toHaveBeenCalledTimes(2);
  });
  it("reads one after another inside two seconds share one listing; a failure is never reused", async () => {
    synced();
    const host = dashboardHost(7, "home", () => {}, allow);
    for (let i = 0; i < 50; i++) expect(await host["notes.read"]("note")).toBe("safe note");
    expect(mocks.listNotes).toHaveBeenCalledTimes(1);
    // Aged from when it was ASKED: just under the window still reuses, at it asks again.
    vi.setSystemTime(Date.now() + DASHBOARD_READABLE_REUSE_MS - 1);
    await host["notes.read"]("note");
    expect(mocks.listNotes).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 1);
    mocks.listNotes.mockRejectedValueOnce(new Error("offline"));
    await expect(host["notes.read"]("note")).rejects.toThrow("offline");
    // The failure dropped the old answer too: the next read asks, it doesn't reuse.
    await host["notes.read"]("note");
    expect(mocks.listNotes).toHaveBeenCalledTimes(3);
  });
  it("with the vault channel live the answer is kept 15 s, and an access change drops it at once", async () => {
    synced();
    mocks.sync.live = true;
    const host = dashboardHost(7, "home", () => {}, allow);
    expect(await host["notes.read"]("note")).toBe("safe note");
    const askedAt = Date.now();
    vi.setSystemTime(askedAt + DASHBOARD_READABLE_REUSE_LIVE_MS - 1);
    for (let i = 0; i < 20; i++) await host["notes.read"]("note");
    expect(mocks.listNotes).toHaveBeenCalledTimes(1);
    // The server says access moved, well inside the window: the very next
    // read asks again, and the revoked note is refused.
    vi.setSystemTime(askedAt + 100);
    mocks.sync.signalAt = Date.now();
    mocks.listNotes.mockResolvedValue([{ id: "home" }]);
    await expect(host["notes.read"]("note")).rejects.toThrow("Note unavailable");
    expect(mocks.listNotes).toHaveBeenCalledTimes(2);
  });
  it("an access change heard while the listing was on its way is not covered by it", async () => {
    synced();
    mocks.sync.live = true;
    let finish!: (notes: { id: string }[]) => void;
    mocks.listNotes.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const host = dashboardHost(7, "home", () => {}, allow);
    const first = host["notes.read"]("note");
    await settle();
    vi.setSystemTime(Date.now() + 5);
    mocks.sync.signalAt = Date.now();
    // The access change took this note away; a listing asked after it says so.
    mocks.listNotes.mockResolvedValue([{ id: "home" }]);
    finish([{ id: "home" }, { id: "note" }]);
    // The read that started before the change re-checks after reading, asks
    // again, and is refused rather than answered from the older listing.
    await expect(first).rejects.toThrow("Note unavailable");
    await expect(host["notes.read"]("note")).rejects.toThrow("Note unavailable");
    expect(mocks.listNotes).toHaveBeenCalledTimes(2);
  });
  it("with the channel down the answer is kept only 2 s", async () => {
    synced();
    mocks.sync.live = true;
    const host = dashboardHost(7, "home", () => {}, allow);
    await host["notes.read"]("note");
    mocks.sync.live = false;
    later();
    await host["notes.read"]("note");
    expect(mocks.listNotes).toHaveBeenCalledTimes(2);
  });
  it("a revocation reaches the page within the window: a note gone from the listing is refused", async () => {
    synced();
    const host = dashboardHost(7, "home", () => {}, allow);
    expect(await host["notes.read"]("note")).toBe("safe note");
    mocks.listNotes.mockResolvedValue([{ id: "home" }]);
    later();
    await expect(host["notes.read"]("note")).rejects.toThrow("Note unavailable");
  });
  it("a note marked no-access on this computer is refused at once, even inside the window", async () => {
    synced();
    const host = dashboardHost(7, "home", () => {}, allow);
    expect(await host["notes.read"]("note")).toBe("safe note");
    mocks.state.docSyncState = { note: "no-access" };
    await expect(host["notes.read"]("note")).rejects.toThrow("Note unavailable");
    expect(mocks.listNotes).toHaveBeenCalledTimes(1);
  });
  it("tags, properties and stats asked together read the notes' metadata once", async () => {
    synced();
    const host = dashboardHost(7, "home", () => {}, allow);
    await Promise.all([host["tags.list"](undefined), host["properties.keys"](undefined), host["properties.values"]({ key: "status" }), host["vault.stats"](undefined)]);
    expect(mocks.queryNotes).toHaveBeenCalledTimes(1);
    await host["tags.list"](undefined);
    expect(mocks.queryNotes).toHaveBeenCalledTimes(1);
    // A new note list (the index changed) reads again.
    mocks.state.titles = [...mocks.state.titles];
    await host["tags.list"](undefined);
    expect(mocks.queryNotes).toHaveBeenCalledTimes(2);
  });
  it("reused metadata is filtered again: a note revoked meanwhile is left out", async () => {
    synced();
    const host = dashboardHost(7, "home", () => {}, allow);
    expect(await host["tags.list"](undefined)).toEqual([{ name: "project", count: 1 }]);
    mocks.listNotes.mockResolvedValue([{ id: "home" }]);
    later();
    expect(await host["tags.list"](undefined)).toEqual([]);
  });
  it("a note listed under another path than the index's is not visible", async () => {
    synced();
    mocks.state.titles = [home, { ...note, path: "Notes/B.md" }, secret];
    const host = dashboardHost(7, "home", () => {}, allow);
    await expect(host["notes.read"]("Notes/A.md")).rejects.toThrow("Note unavailable");
  });
  it("refuses an in-flight read after the vault switches", async () => {
    let done!: (value: string) => void;
    mocks.invoke.mockImplementation(() => new Promise<string>((resolve) => { done = resolve; }));
    const host = dashboardHost(7, "home", () => {}, allow);
    const work = host["notes.read"]("note");
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalled());
    mocks.state.vault.epoch = 8; done("old value");
    await expect(work).rejects.toThrow("Vault changed");
  });
});

describe("dashboard UI state", () => {
  it("saving and restoring the page's own state never asks the server for the vault's listing", async () => {
    synced();
    let saved: string | null = null;
    mocks.ipc.getNoteUiState.mockImplementation(async () => saved);
    mocks.ipc.setNoteUiState.mockImplementation(async (_id: string, value: string) => { saved = value; });
    const host = dashboardHost(7, "home", () => {}, allow);
    for (let i = 0; i < 30; i++) {
      await host["state.set"]({ key: "__scroll", value: [0, i] });
      later();
    }
    expect(await host["state.get"]({ key: "__scroll" })).toEqual([0, 29]);
    expect(mocks.listNotes).not.toHaveBeenCalled();
    // Still refused once this note is gone for this person.
    mocks.state.docSyncState = { home: "no-access" };
    await expect(host["state.get"]({ key: "__scroll" })).rejects.toThrow("Dashboard unavailable");
  });
  it("preserves editor fields and repairs only a malformed dashboard namespace", async () => {
    mocks.ipc.getNoteUiState.mockResolvedValue('{"v":1,"folds":[{"line":4}],"dashboard":"old-invalid"}');
    const host = dashboardHost(7, "home", () => {}, allow);
    await host["state.set"]({ key: "widget", value: { collapsed: true } });
    const [, serialized, epoch] = mocks.ipc.setNoteUiState.mock.calls[0];
    expect(JSON.parse(serialized)).toEqual({ v: 1, folds: [{ line: 4 }], dashboard: { widget: { collapsed: true } } });
    expect(epoch).toBe(7);
    expect(() => host["state.set"]({ key: "__proto__", value: {} })).toThrow("Invalid state key");
  });
  it("serializes reload scroll reads after accepted writes from the old host", async () => {
    let finish!: () => void, saved: string | null = null;
    mocks.ipc.getNoteUiState.mockImplementation(async () => saved);
    mocks.ipc.setNoteUiState.mockImplementation((_, value) => new Promise<void>((resolve) => { finish = () => { saved = value; resolve(); }; }));
    const old = dashboardHost(7, "home", () => {}, allow);
    const write = old["state.set"]({ key: "__scroll", value: [0, 450] });
    await vi.waitFor(() => expect(mocks.ipc.setNoteUiState).toHaveBeenCalled());
    const replacement = dashboardHost(7, "home", () => {}, allow);
    const restore = replacement["state.get"]({ key: "__scroll" });
    finish(); await write;
    expect(await restore).toEqual([0, 450]);
  });
});

describe("links a page opens in the browser", () => {
  const active = (isActive: boolean) => vi.stubGlobal("navigator", { userActivation: { isActive } });
  afterEach(() => vi.unstubAllGlobals());
  it("open for a click in the page, once, and never by themselves", async () => {
    let inPage = true;
    const open = outsideOpener(() => inPage);
    active(false);
    await expect(open("https://example.test/")).rejects.toThrow("Click");
    active(true);
    inPage = false;
    await expect(open("https://example.test/")).rejects.toThrow("Click");
    inPage = true;
    await open("https://example.test/");
    await expect(open("https://example.test/2")).rejects.toThrow("Click");
    expect(mocks.ipc.openExternal).toHaveBeenCalledTimes(1);
  });
});
