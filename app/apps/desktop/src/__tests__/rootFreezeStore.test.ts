// The Freeze vault root switch in the store: a slow or failed read must never
// undo what is already known.
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  getBaseUrl: () => "http://localhost:3010",
  listVaults: vi.fn(),
  updateVaultSettings: vi.fn(),
}));
const sync = vi.hoisted(() => ({ registry: { vaultId: "v1" as string | null } }));
vi.mock("../lib/auth/authManager", () => ({ authManager: { api, getServerUrl: () => "http://localhost:3010" }, api }));
vi.mock("../lib/sync/docSession", () => ({ syncManager: sync }));

import { useStore } from "../store";

const vault = (epoch: number) => ({ path: "/v", name: "v", epoch }) as never;

describe("Freeze vault root in the store", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sync.registry.vaultId = "v1";
    useStore.setState({ vault: vault(1), syncEnabled: true, rootFrozen: true });
  });

  it("follows the server's answer", async () => {
    api.listVaults.mockResolvedValue([{ id: "v1", root_frozen: false }]);
    await useStore.getState().refreshVaultSettings();
    expect(useStore.getState().rootFrozen).toBe(false);
  });

  it("an older answer never undoes the change just made here", async () => {
    let answer!: (v: unknown) => void;
    api.listVaults.mockReturnValue(new Promise((r) => (answer = r)));
    const reading = useStore.getState().refreshVaultSettings();
    api.updateVaultSettings.mockResolvedValue({ id: "v1", name: "v", rootFrozen: false });
    await useStore.getState().setRootFrozen(false);
    answer([{ id: "v1", root_frozen: true }]);
    await reading;
    expect(useStore.getState().rootFrozen).toBe(false);
  });

  it("keeps the switch as it was when the server gives no answer", async () => {
    api.listVaults.mockRejectedValue(new Error("offline"));
    await useStore.getState().refreshVaultSettings();
    expect(useStore.getState().rootFrozen).toBe(true);
  });

  it("does not land on another vault opened meanwhile", async () => {
    api.updateVaultSettings.mockImplementation(async () => {
      sync.registry.vaultId = "v2";
      return { id: "v1", name: "v", rootFrozen: false };
    });
    await useStore.getState().setRootFrozen(false);
    expect(useStore.getState().rootFrozen).toBe(true);
  });
});
