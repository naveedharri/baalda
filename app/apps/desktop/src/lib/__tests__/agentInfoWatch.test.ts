// whoami.md follows sign-out and sign-in in one sitting (#423).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const writes: Array<{ text: string | null; epoch: unknown }> = [];
let clears = 0;
const last = () => writes[writes.length - 1];
vi.mock("../ipc", async (orig) => ({
  ...(await orig<typeof import("../ipc")>()),
  setAgentInfo: vi.fn(async (text: string | null, epoch: unknown) => {
    writes.push({ text, epoch });
  }),
  clearAgentInfoEverywhere: vi.fn(async () => {
    clears++;
    return 0;
  }),
}));

let live = true;
vi.mock("../sync/docSession", async (orig) => {
  const real = await orig<typeof import("../sync/docSession")>();
  const sm = real.syncManager as unknown as Record<string, unknown>;
  return {
    ...real,
    syncManager: new Proxy(sm, {
      get(t, k) {
        if (k === "isLive") return () => live;
        if (k === "registry") return { vaultId: "v1", idToPathIndex: () => new Map([["n1", "a.md"]]), getFolderId: () => undefined };
        return (t as Record<string | symbol, unknown>)[k];
      },
    }),
  };
});

import { useStore } from "../../store";
import { startAgentInfoWatch } from "../agentInfo";

const vault = { path: "/v", name: "Team", epoch: 1 } as never;
const session = (id: string, name: string) =>
  ({ user: { id, name, email: id + "@example.com" }, activeOrganizationId: "o1" }) as never;
const signedIn = (id: string, name: string, role: string) =>
  useStore.setState({
    vault, session: session(id, name), authStatus: "signed-in", syncEnabled: true, openFolderIsSynced: true,
    locks: [], lifts: [], locksVaultId: "v1",
    members: [{ id: "m-" + id, userId: id, organizationId: "o1", role }] as never,
    organizations: [{ id: "o1", name: "Team" }] as never,
  } as never);

let stop: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  writes.length = 0;
  clears = 0;
  live = true;
});
afterEach(() => {
  stop?.();
  vi.useRealTimers();
});

describe("whoami.md across sign-out and sign-in", () => {
  it("writes for the person, removes at sign-out at once, writes for whoever signs in next", async () => {
    signedIn("u1", "Mia Chen", "member");
    stop = startAgentInfoWatch();
    await vi.advanceTimersByTimeAsync(1600);
    expect(last()?.text).toContain("Person: Mia Chen");

    // Sign out: the vault closes in the same step. Removed with no debounce,
    // pinned to the vault that holds the file.
    useStore.setState({ session: null, authStatus: "signed-out", syncEnabled: false, vault: null, members: [], locksVaultId: null } as never);
    expect(last()).toEqual({ text: null, epoch: 1 });
    // ...and from every other vault this computer knows.
    expect(clears).toBe(1);

    // Someone else signs in; nothing is written until the facts are known.
    live = false;
    useStore.setState({ vault, session: session("u2", "Abe Admin"), authStatus: "signed-in", syncEnabled: true, openFolderIsSynced: true, locksVaultId: null, members: [] } as never);
    await vi.advanceTimersByTimeAsync(1600);
    expect(last()).toEqual({ text: null, epoch: 1 });

    // Connected, overlay answered, member list loaded: their own file.
    live = true;
    signedIn("u2", "Abe Admin", "admin");
    await vi.advanceTimersByTimeAsync(1600);
    const text = last()?.text ?? "";
    expect(text).toContain("Person: Abe Admin");
    expect(text).toContain("Role in this vault: admin");
    expect(text).not.toContain("Mia Chen");
  });

  it("a launch that finds the session gone clears every vault; offline does not", async () => {
    useStore.setState({ vault: null, session: null, authStatus: "unknown", authOffline: false } as never);
    stop = startAgentInfoWatch();
    useStore.setState({ authStatus: "signed-out", authOffline: true } as never); // server didn't answer
    expect(clears).toBe(0);
    useStore.setState({ authStatus: "signed-out", authOffline: false } as never); // it answered: gone
    expect(clears).toBe(1);
    useStore.setState({ authError: "x" } as never); // nothing new: no second sweep
    expect(clears).toBe(1);
  });

  it("the same person signing back in gets the file back", async () => {
    signedIn("u1", "Mia Chen", "member");
    stop = startAgentInfoWatch();
    await vi.advanceTimersByTimeAsync(1600);
    useStore.setState({ session: null, authStatus: "signed-out", syncEnabled: false, vault: null } as never);
    expect(last()?.text).toBeNull();
    signedIn("u1", "Mia Chen", "member");
    await vi.advanceTimersByTimeAsync(1600);
    expect(last()?.text).toContain("Person: Mia Chen");
  });
});
