// A server that holds the vault keys itself (`server-keys`, 2026-12-12). Per
// vault: the open gate asks the server to hold the key (handing over the one
// this computer keeps). Held ⇒ none of the client-held protocol runs for it
// (no key session work, nothing that can wait for a key, approve a computer or
// ask to save one), even while the server still lists `vault-keys` for older
// builds. Not held while `vault-keys` is listed ⇒ the old path, unchanged.
// `server-keys` alone ⇒ proceed (the server keys vaults itself).
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { VaultKeyState } from "./session";

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
};

const fake = {
  keys: new Map<string, Uint8Array>(),
  gateCalls: [] as string[],
  state: { state: "awaiting" } as unknown as VaultKeyState,
};
vi.mock("./session", () => ({
  createVaultKeySession: () => ({
    dispose: () => {},
    headerFor: () => null,
    ensureAccountKeys: async () => ({ state: "ready", isNew: false }),
    accountKeyCode: async () => "CODE",
    pendingDevices: async () => [],
    adoptFromSecret: async () => "none",
    holdsVaultKey: async () => false,
    ensureVaultKey: async () => fake.state,
    convertVault: async () => "waiting-ready",
    serviceAllKeyRequests: async () => ({ sealed: [], refused: [], keyChanged: [] }),
    openGate: async (v: string) => {
      fake.gateCalls.push(v);
      return { verdict: "paused", state: fake.state };
    },
    gateVaultOpen: async () => "paused",
  }),
}));
vi.mock("./store", () => ({
  keychainVaultKeyStore: () => ({}),
  keychainPinStore: () => ({}),
  getKeychainString: async () => null,
  setKeychainString: async () => {},
  joinSecretName: (s: string) => s,
  getVaultKey: async (_server: string, vaultId: string) => fake.keys.get(vaultId) ?? null,
}));

const rt = await import("./runtime");
const { api } = await import("../auth/authManager");

let n = 0;
function server(features: string[]) {
  const url = `http://server-keys-${++n}.test`;
  vi.spyOn(api, "getBaseUrl").mockReturnValue(url);
  vi.spyOn(api, "getHealth").mockResolvedValue({ ok: true, version: "x", features } as never);
  return url;
}
const gate = (userId: string, vaultId: string) =>
  rt.vaultKeysGate({ userId, vaultId, orgId: `org-${vaultId}`, timeoutMs: 2000 });

describe("server-held vault keys", () => {
  beforeEach(() => {
    mem.clear();
    fake.keys.clear();
    fake.gateCalls.length = 0;
    vi.restoreAllMocks();
    rt.vaultKeysClosed();
  });

  it("a vault the server holds proceeds at once, with no key steps, and is handed over once", async () => {
    const url = server(["vault-keys", "server-keys"]);
    fake.keys.set("vault-a", new Uint8Array(32).fill(7));
    const deposit = vi.spyOn(api, "depositVaultKey").mockResolvedValue({ keyed: true, held: true });
    expect(await gate("u1", "vault-a")).toBe("proceed");
    expect(fake.gateCalls).toEqual([]);
    expect(rt.isVaultKeyBlocked("vault-a")).toBe(false);
    expect(rt.isServerHeldVault("vault-a")).toBe(true);
    expect(deposit.mock.calls.some((c) => c[0] === "vault-a" && typeof c[1] === "string")).toBe(true);
    expect(JSON.parse(mem.get("context.vaultKeys.handedOver") ?? "{}")).toMatchObject({ [`${url}|vault-a`]: true });
    expect(await rt.vaultKeysEarlyChannel("vault-a")).toBe(true);
  });

  it("a vault the server holds proceeds on a computer that never had its key", async () => {
    server(["vault-keys", "server-keys"]);
    const deposit = vi.spyOn(api, "depositVaultKey").mockResolvedValue({ keyed: true, held: true });
    expect(await gate("u2", "vault-new-computer")).toBe("proceed");
    expect(deposit).toHaveBeenCalledWith("vault-new-computer", null);
    expect(fake.gateCalls).toEqual([]);
  });

  it("a vault the server does not hold yet keeps the old path while vault-keys is listed", async () => {
    server(["vault-keys", "server-keys"]);
    vi.spyOn(api, "depositVaultKey").mockResolvedValue({ keyed: true, held: false });
    expect(await gate("u3", "vault-b")).toBe("paused");
    expect(fake.gateCalls).toEqual(["vault-b"]);
    expect(rt.isServerHeldVault("vault-b")).toBe(false);
  });

  it("an unanswered question keeps the old path too", async () => {
    server(["vault-keys", "server-keys"]);
    vi.spyOn(api, "depositVaultKey").mockRejectedValue(new Error("offline"));
    expect(await gate("u4", "vault-c")).toBe("paused");
    expect(fake.gateCalls).toEqual(["vault-c"]);
  });

  it("server-keys alone: proceed (the server keys vaults itself)", async () => {
    server(["server-keys"]);
    vi.spyOn(api, "depositVaultKey").mockResolvedValue({ keyed: false, held: false });
    expect(await gate("u5", "vault-d")).toBe("proceed");
    expect(fake.gateCalls).toEqual([]);
  });

  it("an old server (vault-keys only) is unchanged: no deposit asked", async () => {
    server(["vault-keys"]);
    const deposit = vi.spyOn(api, "depositVaultKey");
    expect(await gate("u6", "vault-e")).toBe("paused");
    expect(deposit).not.toHaveBeenCalled();
    expect(fake.gateCalls).toEqual(["vault-e"]);
  });

  it("hands over other held keys once, and asks again when the server did not keep one", async () => {
    const url = server(["vault-keys", "server-keys"]);
    fake.keys.set("vault-f", new Uint8Array(32).fill(1));
    fake.keys.set("vault-g", new Uint8Array(32).fill(2));
    const deposit = vi.spyOn(api, "depositVaultKey").mockImplementation(async (v) => ({ keyed: true, held: v === "vault-f" }));
    await rt.handOverHeldKeys("u7", ["vault-f", "vault-g", "vault-none"]);
    expect(deposit.mock.calls.map((c) => c[0]).sort()).toEqual(["vault-f", "vault-g"]);
    expect(JSON.parse(mem.get("context.vaultKeys.handedOver") ?? "{}")).toEqual({ [`${url}|vault-f`]: true });
    deposit.mockClear();
    await rt.handOverHeldKeys("u7", ["vault-f", "vault-g"]);
    expect(deposit.mock.calls.map((c) => c[0])).toEqual(["vault-g"]);
  });
});
