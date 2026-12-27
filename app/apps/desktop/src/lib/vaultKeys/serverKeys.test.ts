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
  ensureCalls: [] as string[],
  holds: false,
  serviced: [] as string[],
  onKeyRead: null as null | (() => void),
  keyServer: null as string | null,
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
    holdsVaultKey: async () => fake.holds,
    ensureVaultKey: async (v: string) => {
      fake.ensureCalls.push(v);
      return fake.state;
    },
    convertVault: async () => "waiting-ready",
    serviceAllKeyRequests: async (v: string) => {
      fake.serviced.push(v);
      return { sealed: [], refused: [], keyChanged: [] };
    },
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
  getVaultKey: async (server: string, vaultId: string) => {
    fake.onKeyRead?.();
    // The keychain keeps keys per server.
    if (fake.keyServer && server !== fake.keyServer) return null;
    return fake.keys.get(vaultId) ?? null;
  },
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
    fake.ensureCalls.length = 0;
    fake.holds = false;
    fake.serviced.length = 0;
    fake.onKeyRead = null;
    fake.keyServer = null;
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

  it("a vault the server held at the last launch opens without waiting for any answer", async () => {
    const url = server(["server-keys"]);
    mem.set("context.vaultKeys.serverHeld", JSON.stringify({ [`${url}|vault-k`]: true }));
    const never = new Promise<never>(() => undefined);
    vi.spyOn(api, "getHealth").mockReturnValue(never as never);
    const deposit = vi.spyOn(api, "depositVaultKey").mockReturnValue(never as never);
    expect(await gate("u12", "vault-k")).toBe("proceed");
    expect(rt.vaultKeysEarlyChannel("vault-k")).toBe(true);
    // Refused for want of the key later: the server is asked, and what it says
    // now replaces what was remembered.
    deposit.mockResolvedValue({ keyed: true, held: false });
    rt.vaultKeysOpened({ userId: "u12", vaultId: "vault-k", orgId: "org-k" });
    await rt.vaultKeysEnsure("vault-k");
    expect(deposit).toHaveBeenCalledWith("vault-k", null);
    expect(rt.isServerHeldVault("vault-k")).toBe(false);
    expect(JSON.parse(mem.get("context.vaultKeys.serverHeld")!)).toEqual({});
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

  it("looks for people waiting for a key only while an app could still wait for one", async () => {
    fake.holds = true;
    const settled = () => new Promise((r) => setTimeout(r, 20));
    vi.spyOn(api, "depositVaultKey").mockResolvedValue({ keyed: true, held: true });
    server(["vault-keys", "server-keys"]);
    rt.vaultKeysOpened({ userId: "u11", vaultId: "vault-i", orgId: "org-i" });
    await vi.waitFor(() => expect(fake.serviced).toEqual(["vault-i"]));
    rt.vaultKeysClosed();
    await settled();
    // The server holds every key for good: nobody to look for.
    fake.serviced.length = 0;
    server(["server-keys"]);
    rt.vaultKeysOpened({ userId: "u11", vaultId: "vault-i", orgId: "org-i" });
    await vi.waitFor(() => expect(rt.isServerHeldVault("vault-i")).toBe(true));
    await settled();
    expect(fake.serviced).toEqual([]);
  });

  it("an old server (vault-keys only) is unchanged: no deposit asked", async () => {
    server(["vault-keys"]);
    const deposit = vi.spyOn(api, "depositVaultKey");
    expect(await gate("u6", "vault-e")).toBe("paused");
    expect(deposit).not.toHaveBeenCalled();
    expect(fake.gateCalls).toEqual(["vault-e"]);
  });

  it("a first answer that never came is asked again: the vault unblocks once the server holds it", async () => {
    server(["vault-keys", "server-keys"]);
    const deposit = vi.spyOn(api, "depositVaultKey").mockRejectedValueOnce(new Error("offline"));
    expect(await gate("u8", "vault-late")).toBe("paused");
    expect(rt.isVaultKeyBlocked("vault-late")).toBe(true);
    deposit.mockResolvedValue({ keyed: true, held: true });
    rt.vaultKeysNudge();
    await vi.waitFor(() => expect(rt.isVaultKeyBlocked("vault-late")).toBe(false));
    expect(rt.isServerHeldVault("vault-late")).toBe(true);
  });

  it("a key refusal on a vault the server holds asks the server again, never the old path", async () => {
    server(["vault-keys", "server-keys"]);
    const deposit = vi.spyOn(api, "depositVaultKey").mockResolvedValue({ keyed: true, held: true });
    rt.vaultKeysOpened({ userId: "u9", vaultId: "vault-h", orgId: "org-h" });
    expect(await gate("u9", "vault-h")).toBe("proceed");
    await vi.waitFor(() => expect(rt.isServerHeldVault("vault-h")).toBe(true));
    fake.ensureCalls.length = 0;
    deposit.mockClear();
    expect(await rt.vaultKeysEnsure("vault-h")).toBe(true);
    expect(deposit).toHaveBeenCalledTimes(1);
    // Unanswered: still held, and nothing that could wait for a teammate runs.
    deposit.mockRejectedValueOnce(new Error("offline"));
    expect(await rt.vaultKeysEnsure("vault-h")).toBe(false);
    expect(fake.ensureCalls).toEqual([]);
    expect(rt.isVaultKeyBlocked("vault-h")).toBe(false);
  });

  it("never hands a key to another server than the one it belongs to (a switch while the keychain is read)", async () => {
    const url = server(["vault-keys", "server-keys"]);
    fake.keys.set("vault-s", new Uint8Array(32).fill(9));
    fake.keyServer = url;
    const deposit = vi.spyOn(api, "depositVaultKey").mockResolvedValue({ keyed: true, held: true });
    let switched = false;
    vi.spyOn(api, "getBaseUrl").mockImplementation(() => (switched ? "http://another-server.test" : url));
    // The person switches servers while this computer's key is read.
    fake.onKeyRead = () => void (switched = true);
    await rt.handOverHeldKeys("u10", ["vault-s"]);
    expect(deposit).not.toHaveBeenCalled();
    // The same at the open gate.
    switched = false;
    rt.vaultKeysClosed();
    await gate("u10", "vault-s");
    expect(deposit.mock.calls.filter((c) => c[1] !== null)).toEqual([]);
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
