// The built-in save-your-key popup: once per vault this computer keyed, after
// its first sync settles; local (no receipts), never taken down by a server
// listing; a listed vault's server popup wins.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  type Listener = (s: Record<string, unknown>, p: Record<string, unknown>) => void;
  const listeners = new Set<Listener>();
  let state: Record<string, unknown> = {};
  const store = {
    getState: () => state,
    setState: (patch: Record<string, unknown>) => {
      const prev = state;
      state = { ...state, ...patch };
      for (const l of [...listeners]) l(state, prev);
    },
    subscribe: (l: Listener) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    reset: (s: Record<string, unknown>) => {
      state = s;
    },
  };
  const keyListeners = new Set<(e: unknown) => void>();
  return {
    store,
    keyListeners,
    reveal: { on: true },
    serverKeeps: { on: false },
    api: {
      listMessages: vi.fn(async (): Promise<unknown[]> => []),
      sendMessageReceipt: vi.fn(async () => {}),
      sendMessageAnswer: vi.fn(async () => {}),
      markVaultKeySaved: vi.fn(async () => {}),
    },
  };
});

vi.mock("../auth/authManager", () => ({ api: h.api, authManager: { getServerUrl: () => "http://srv" } }));
vi.mock("../sync/docSession", () => ({ syncManager: { registry: { vaultId: "v1" } } }));
vi.mock("../vaultKeys/runtime", () => ({
  currentVaultKeySession: () => ({ revealVaultKey: () => (h.reveal.on ? "words" : null) }),
  serverHoldsVaultKeys: () => h.serverKeeps.on,
  isServerHeldVault: () => h.serverKeeps.on,
  onVaultKeyEvent: (cb: (e: unknown) => void) => {
    h.keyListeners.add(cb);
    return () => h.keyListeners.delete(cb);
  },
}));
vi.mock("../../store", () => ({ useStore: h.store }));

import { fillPlaceholders } from "./select";
import { KEY_PROMPT_ID, SETTLE_MS } from "./firstSyncKeyPrompt";
import { keyPromptOwed, oweKeyPrompt } from "../vaultKeys/keyPromptOwed";

// A fresh center per test: what it handled this "session" must not leak.
let center: typeof import("./center");
const currentMessage = () => center.currentMessage();
const resolveMessage = (...a: Parameters<typeof import("./center").resolveMessage>) => center.resolveMessage(...a);
const messageShown = (...a: Parameters<typeof import("./center").messageShown>) => center.messageShown(...a);
const startMessageCenter = () => center.startMessageCenter();

const mem = new Map<string, string>();
let dialogOpen = false;

function signedIn(extra: Record<string, unknown> = {}) {
  h.store.reset({
    authStatus: "signed-in",
    session: { activeOrganizationId: "org1", user: { name: "Ann" } },
    vault: { path: "/v", name: "Local name" },
    organizations: [{ id: "org1", name: "Team Notes" }],
    vaultSyncStatus: "connecting",
    syncProgress: { phase: "uploading", done: 1, total: 10, failed: 0 },
    ...extra,
  });
}

let stop: () => void = () => {};

beforeEach(async () => {
  vi.resetModules();
  center = await import("./center");
  vi.useFakeTimers();
  mem.clear();
  dialogOpen = false;
  h.reveal.on = true;
  h.serverKeeps.on = false;
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  });
  vi.stubGlobal("window", { setTimeout, clearTimeout, setInterval, clearInterval });
  vi.stubGlobal("document", { querySelector: () => (dialogOpen ? {} : null) });
  h.api.listMessages.mockReset().mockResolvedValue([]);
  h.api.sendMessageReceipt.mockClear();
  h.api.markVaultKeySaved.mockClear();
});

afterEach(() => {
  const m = currentMessage();
  if (m) resolveMessage(m, "close");
  stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function settle() {
  h.store.setState({ vaultSyncStatus: "synced", syncProgress: { phase: "done", done: 10, total: 10, failed: 0 } });
  await vi.advanceTimersByTimeAsync(SETTLE_MS + 100);
}

describe("built-in save-your-key popup after the first sync", () => {
  it("never shows once the server keeps vault keys: there is nothing to save", async () => {
    oweKeyPrompt("v1");
    h.serverKeeps.on = true;
    signedIn();
    stop = startMessageCenter();
    await settle();
    expect(currentMessage()).toBeNull();
    expect(keyPromptOwed("v1")).toBe(false);
  });

  it("waits for the first sync to settle, then shows once with the vault's name", async () => {
    oweKeyPrompt("v1");
    signedIn();
    stop = startMessageCenter();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(currentMessage()).toBeNull(); // still uploading
    await settle();
    const m = currentMessage();
    expect(m?.spec.id).toBe(KEY_PROMPT_ID);
    expect(fillPlaceholders(m!.spec.body, m!.bodyVars)).toContain("Team Notes");
    expect(m?.actions.map((a) => a.kind)).toEqual(["save-vault-key", "open-settings", "done"]);
    messageShown(m!);
    expect(keyPromptOwed("v1")).toBe(false);
    resolveMessage(m!, "dismiss");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(currentMessage()).toBeNull();
    // Local: the server never hears about it.
    expect(h.api.sendMessageReceipt).not.toHaveBeenCalled();
  });

  it("a vault this computer did not key never gets it", async () => {
    signedIn();
    stop = startMessageCenter();
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(currentMessage()).toBeNull();
  });

  it("survives a relaunch before it showed", async () => {
    oweKeyPrompt("v1");
    signedIn();
    stop = startMessageCenter();
    stop(); // quit mid-upload
    signedIn();
    stop = startMessageCenter();
    await settle();
    expect(currentMessage()?.spec.id).toBe(KEY_PROMPT_ID);
  });

  it("a bulk run starting again restarts the quiet time", async () => {
    oweKeyPrompt("v1");
    signedIn();
    stop = startMessageCenter();
    h.store.setState({ vaultSyncStatus: "synced", syncProgress: null });
    await vi.advanceTimersByTimeAsync(SETTLE_MS - 2_000);
    h.store.setState({ syncProgress: { phase: "registering", done: 0, total: 5, failed: 0 } });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(currentMessage()).toBeNull();
    await settle();
    expect(currentMessage()?.spec.id).toBe(KEY_PROMPT_ID);
  });

  it("waits for the key to be usable here and for other dialogs to close", async () => {
    oweKeyPrompt("v1");
    h.reveal.on = false;
    dialogOpen = true;
    signedIn();
    stop = startMessageCenter();
    await settle();
    expect(currentMessage()).toBeNull();
    h.reveal.on = true;
    for (const cb of h.keyListeners) cb({ kind: "vault" });
    await vi.advanceTimersByTimeAsync(SETTLE_MS + 100);
    expect(currentMessage()).toBeNull(); // a dialog is up
    dialogOpen = false;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(currentMessage()?.spec.id).toBe(KEY_PROMPT_ID);
  });

  it("a server listing does not take it down; \"I already saved it\" records a key save", async () => {
    oweKeyPrompt("v1");
    signedIn();
    stop = startMessageCenter();
    await settle();
    const m = currentMessage()!;
    messageShown(m);
    await vi.advanceTimersByTimeAsync(11 * 60_000); // the 10-min poll ran
    expect(h.api.listMessages).toHaveBeenCalled();
    expect(h.api.listMessages.mock.calls.every((c) => (c as unknown[])[1] === undefined)).toBe(true);
    expect(currentMessage()?.spec.id).toBe(KEY_PROMPT_ID);
    resolveMessage(m, "done", "already");
    expect(h.api.markVaultKeySaved).toHaveBeenCalledWith("v1", "confirmed");
  });

  it("a key already saved on this computer is never asked for", async () => {
    oweKeyPrompt("v1");
    mem.set("context.vaultKeySaved:http://srv|v1", "1");
    signedIn();
    stop = startMessageCenter();
    await settle();
    expect(currentMessage()).toBeNull();
    expect(keyPromptOwed("v1")).toBe(false);
  });

  it("a listed vault's server popup wins: only one shows", async () => {
    oweKeyPrompt("v1");
    h.api.listMessages.mockResolvedValue([
      {
        spec: {
          id: "save-vault-key-list",
          title: "Keep a copy",
          body: "b",
          perVault: true,
          trigger: { delaySeconds: 1 },
          actions: [{ id: "s", kind: "save-vault-key", label: "Save" }],
        },
        orgId: "org1",
        vaultId: "v1",
        vaultName: "Team Notes",
        showCount: 0,
        lastShownAt: null,
      },
    ]);
    signedIn();
    stop = startMessageCenter();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(currentMessage()?.spec.id).toBe("save-vault-key-list");
    expect(keyPromptOwed("v1")).toBe(false);
    resolveMessage(currentMessage()!, "dismiss");
    h.api.listMessages.mockResolvedValue([]);
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(currentMessage()).toBeNull();
  });
});

describe("a side card", () => {
  const listed = (id: string, kind: string) => ({
    spec: {
      id,
      title: "T",
      body: "B",
      display: { kind },
      trigger: { delaySeconds: 0 },
      ...(kind === "card" ? { ask: { choices: [{ id: "good", label: "Good" }, { id: "bad", label: "Bad" }], text: true } } : {}),
    },
    orgId: null,
    vaultId: null,
    vaultName: null,
    showCount: 0,
    lastShownAt: null,
  });
  const showCard = async () => {
    h.api.listMessages.mockResolvedValue([listed("card", "card")]);
    signedIn();
    stop = startMessageCenter();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(currentMessage()?.spec.id).toBe("card");
  };

  it("gives way to any other message, and comes back after it", async () => {
    await showCard();
    h.api.listMessages.mockResolvedValue([listed("card", "card"), listed("urgent", "popup")]);
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 100);
    expect(currentMessage()?.spec.id).toBe("urgent");
    resolveMessage(currentMessage()!, "done");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(currentMessage()?.spec.id).toBe("card");
  });

  it("gives way to the save-your-key popup", async () => {
    await showCard();
    oweKeyPrompt("v1");
    await settle();
    expect(currentMessage()?.spec.id).toBe(KEY_PROMPT_ID);
  });

  it("stays while someone is answering it", async () => {
    await showCard();
    center.messageBeingAnswered(currentMessage()!);
    h.api.listMessages.mockResolvedValue([listed("card", "card"), listed("urgent", "popup")]);
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 100);
    expect(currentMessage()?.spec.id).toBe("card");
    h.api.listMessages.mockResolvedValue([]); // ended meanwhile: the words typed stay
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 100);
    expect(currentMessage()?.spec.id).toBe("card");
  });

  it("waits for an open dialog", async () => {
    dialogOpen = true;
    h.api.listMessages.mockResolvedValue([listed("card", "card")]);
    signedIn();
    stop = startMessageCenter();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(currentMessage()).toBeNull();
    dialogOpen = false;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(currentMessage()?.spec.id).toBe("card");
  });

  it("an answer that was not kept leaves the card open", async () => {
    await showCard();
    const m = currentMessage()!;
    h.api.sendMessageAnswer.mockRejectedValueOnce(new Error("offline"));
    await expect(center.answerMessage(m, "good", " hi ")).rejects.toThrow("offline");
    expect(currentMessage()?.spec.id).toBe("card");
    await center.answerMessage(m, "good", " hi ");
    expect(h.api.sendMessageAnswer).toHaveBeenLastCalledWith("card", { orgId: null, choice: "good", text: "hi" });
    expect(currentMessage()).toBeNull();
  });
});
