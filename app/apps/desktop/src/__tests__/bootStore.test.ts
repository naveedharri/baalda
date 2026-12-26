// The boot contract, at the store level: what may run detached, what must not
// land late, and what a click during the window is allowed to do.
//
// The launch used to be one serial chain with the whole UI behind it. Now the
// tree paints first and `initAuth` runs detached, which creates two hazards this
// suite pins:
//
//   1. a session restore that finishes AFTER the user signed out (or in as
//      someone else) must drop its state instead of re-landing it;
//   2. a note clicked before sync has primed must WAIT for the prime rather than
//      opening a mapped note with no provider (which seeds it from disk — the
//      split-brain reversal `decideSeed` forbids).
//
// `authManager`, `docSession` and the Tauri IPC are faked, as in
// `versionStore.test.ts`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  getBaseUrl: () => "http://localhost:3010",
  listOrganizations: vi.fn(async () => [] as unknown[]),
  setActiveOrganization: vi.fn(async () => {}),
  listMembers: vi.fn(async () => [] as unknown[]),
  listInvitations: vi.fn(async () => [] as unknown[]),
  listUserInvitations: vi.fn(async () => [] as unknown[]),
  getBillingConfig: vi.fn(async () => ({ enabled: false })),
  getOrgBilling: vi.fn(async () => null),
  getMyBilling: vi.fn(async () => ({ vaults: [] })),
  listVaults: vi.fn(async () => [] as unknown[]),
  listVaultLocks: vi.fn(async () => [] as unknown[]),
  getAuthMethods: vi.fn(async () => ({ passwordReset: false })),
  getOnboardingSeen: vi.fn(async () => false as boolean | null),
  markOnboardingSeen: vi.fn(async () => {}),
  previewInvitation: vi.fn(async (id: string) => ({
    id,
    email: "ann@example.com",
    role: "member",
    status: "pending",
    organizationId: "org-b",
    organizationName: "Team",
    inviterName: "Bo",
  })),
  acceptInvitation: vi.fn(async () => {}),
}));

const authManager = vi.hoisted(() => ({
  api: {} as Record<string, unknown>,
  init: vi.fn(async () => null as unknown),
  currentSession: vi.fn(async () => null as unknown),
  signUp: vi.fn(async () => {}),
  signOut: vi.fn(async () => {}),
  getServerUrl: () => "http://localhost:3010",
  waitingForServer: false,
  checkingSavedLogin: false,
}));

const attachmentEntitlement = vi.hoisted(() => ({
  listener: undefined as ((blocked: boolean) => void) | undefined,
}));

vi.mock("../lib/auth/authManager", () => {
  authManager.api = api as unknown as Record<string, unknown>;
  return { authManager, api };
});

const sync = vi.hoisted(() => ({
  registry: {
    vaultId: null as string | null,
    getMapping: () => null,
    registerNote: vi.fn(async () => null),
  },
  /** What `openNoteByPath`'s gate consults. */
  syncable: false,
  isSyncable: vi.fn(() => sync.syncable),
  enable: vi.fn(
    async (
      _session: unknown,
      _vault: unknown,
      hooks?: { onPrimed?: () => void },
    ): Promise<{ ok: boolean }> => {
      hooks?.onPrimed?.();
      return { ok: true };
    },
  ),
  disable: vi.fn(),
  setViewing: vi.fn(),
  setPresenceStatus: vi.fn(),
  handleRegistryChanged: vi.fn(),
  setStatusListener: vi.fn(),
  setSyncPauseListener: vi.fn(),
  setVaultStatusListener: vi.fn(),
  setSessionRejectedListener: vi.fn(),
  setActivityListeners: vi.fn(),
  setRegistryListener: vi.fn(),
  setAclListener: vi.fn(),
  setDeletedForTeamListener: vi.fn(),
  setInboundListeners: vi.fn(),
  setMemberJoinedListener: vi.fn(),
  setMemberRemovedListener: vi.fn(),
  setOrgChangedListener: vi.fn(),
  setAppearanceChangedListener: vi.fn(),
  setVaultPresenceListener: vi.fn(),
  setVoiceListener: vi.fn(),
  setSyncProgressListener: vi.fn(),
  setDocStateListener: vi.fn(),
  setFileStateListener: vi.fn(),
  setSyncRulesListeners: vi.fn(),
  setAttachmentEntitlementListener: vi.fn((listener: (blocked: boolean) => void) => {
    attachmentEntitlement.listener = listener;
  }),
  setRegistryMapListener: vi.fn(),
  setNoteMetaListener: vi.fn(),
  setColorListener: vi.fn(),
  setFailureListener: vi.fn(),
  recheckAttachmentEntitlement: vi.fn(),
  checkAttachmentEntitlement: vi.fn(),
  announcePresence: vi.fn(),
}));

vi.mock("../lib/sync/docSession", () => ({ syncManager: sync }));

vi.mock("../lib/bridge", () => ({
  bridgeManager: { currentBridge: () => null },
}));

vi.mock("../lib/ipc", () => ({
  isVaultMismatch: () => false,
  peekVaultStamp: vi.fn(async () => null),
  getNoteMeta: vi.fn(async (path: string) => ({ path, id: `local-${path}`, title: path })),
  getBacklinks: vi.fn(async () => []),
  listChildren: vi.fn(async () => []),
  listTree: vi.fn(async () => ({
    id: "root",
    name: "vault",
    path: "",
    isDir: true,
    children: [],
    childrenLoaded: true,
  })),
  listTags: vi.fn(async () => []),
  listNoteTitles: vi.fn(async () => []),
  clearLastVault: vi.fn(async () => {}),
  getVaultEpoch: vi.fn(async () => 1),
  getRecentVaults: vi.fn(async () => [] as { path: string }[]),
}));

import type { VaultInfo } from "../lib/ipc";
import { ApiError } from "../lib/api";
import { knownMemberships } from "../lib/vault/membershipLost";
import * as ipcMod from "../lib/ipc";
import { REGISTRY_REFRESH_GAP_MS, REGISTRY_SERVER_QUIET_MS, REGISTRY_SERVER_MAX_WAIT_MS, offerStartChoice, ONBOARDING_SEEN_KEY, rememberOnboardingSeen, requestJoinWithCode, useStore } from "../store";

const ORG = "org-a";

function session(orgId: string | null = ORG) {
  return {
    user: { id: "u1", name: "Ann", email: "ann@example.com" },
    activeOrganizationId: orgId,
  } as never;
}

function vault(): VaultInfo {
  return { path: "/vaults/a", name: "a", epoch: 1 } as VaultInfo;
}

/** A deferred promise, to park an async step mid-flight. */
function gate() {
  let open!: () => void;
  const waited = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { waited, open };
}

const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.clearAllMocks();
  sync.registry.vaultId = null;
  sync.syncable = false;
  sync.isSyncable.mockImplementation(() => sync.syncable);
  sync.enable.mockImplementation(async (_s, _v, hooks) => {
    hooks?.onPrimed?.();
    return { ok: true };
  });
  authManager.init.mockResolvedValue(null);
  api.listOrganizations.mockResolvedValue([]);
  api.getBillingConfig.mockResolvedValue({ enabled: false });
  useStore.setState({
    vault: null,
    session: null,
    authStatus: "unknown",
    authError: null,
    syncEnabled: false,
    organizations: [],
    openNote: null,
    openingNotePath: null,
    openFolderIsSynced: null,
    authOffline: false,
    tree: null,
  });
  authManager.waitingForServer = false;
  authManager.checkingSavedLogin = false;
});

describe("remembering memberships", () => {
  it("records the vault list as this account's memberships when it loads", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    try {
      useStore.setState({ session: session(), serverUrl: "http://localhost:3010" } as never);
      api.listOrganizations.mockResolvedValueOnce([{ id: ORG, name: "A" }, { id: "org-b", name: "B" }]);
      await useStore.getState().refreshVault();
      // The launch check asks only about vaults remembered here, so a vault
      // deleted or left while the app was closed is caught next time it opens.
      expect(knownMemberships("http://localhost:3010", "u1").sort()).toEqual([ORG, "org-b"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("a new synced vault does not wait for what only the panels need", () => {
  it("starts sync as soon as the vault exists, not after the session is read again", async () => {
    const held = gate();
    api.setActiveOrganization.mockImplementationOnce(async () => {
      await held.waited;
    });
    (api as Record<string, unknown>).createOrganization = vi.fn(async () => ({ id: "org-new", name: "a" }));
    useStore.setState({ session: session(null), vault: vault() });
    const on = useStore.getState().turnOnSyncForCurrentVault("a");
    await vi.waitFor(() => expect(sync.enable).toHaveBeenCalledTimes(1));
    expect((sync.enable.mock.calls[0]![0] as { activeOrganizationId: string }).activeOrganizationId).toBe("org-new");
    expect(useStore.getState().syncEnabled).toBe(true);
    authManager.currentSession.mockResolvedValueOnce(session("org-new"));
    held.open();
    await on;
    expect(useStore.getState().session?.activeOrganizationId).toBe("org-new");
  });

  it("a refused 'this is my open vault' neither stops sync nor points the session elsewhere", async () => {
    api.setActiveOrganization.mockRejectedValueOnce(new Error("busy"));
    (api as Record<string, unknown>).createOrganization = vi.fn(async () => ({ id: "org-new", name: "a" }));
    useStore.setState({ session: session(null), vault: vault() });
    await useStore.getState().turnOnSyncForCurrentVault("a");
    expect(useStore.getState().syncEnabled).toBe(true);
    expect(useStore.getState().session?.activeOrganizationId).toBe("org-new");
  });

  it("opens a vault with no folder here while people and plan are still loading", async () => {
    const held = gate();
    api.listMembers.mockImplementationOnce(async () => {
      await held.waited;
      return [];
    });
    const apply = vi.fn(async () => {});
    const original = useStore.getState().applyVaultFolder;
    useStore.setState({
      session: session("org-b"),
      organizations: [{ id: ORG, name: "A" }] as never,
      applyVaultFolder: apply as never,
    });
    try {
      void useStore.getState().setActiveOrganization(ORG).catch(() => {});
      await vi.waitFor(() =>
        expect(apply.mock.calls.length + (useStore.getState().pendingVaultFolder ? 1 : 0)).toBeGreaterThan(0),
      );
      expect(useStore.getState().session?.activeOrganizationId).toBe(ORG);
    } finally {
      held.open();
      useStore.setState({ applyVaultFolder: original, pendingVaultFolder: null });
    }
  });
});

describe("access overlay refresh ordering", () => {
  it("does not let an older read-only response replace a newer Shared response", async () => {
    sync.registry.vaultId = "v1";
    useStore.setState({ vault: vault(), syncEnabled: true, locks: [], denies: [], lifts: [] });
    const held = gate();
    api.listVaultLocks.mockImplementationOnce(async () => {
      await held.waited;
      return [{ id: "old-lock", permission: "locked", resourceId: "n1" }];
    });
    const old = useStore.getState().refreshLocks();
    api.listVaultLocks.mockResolvedValueOnce([]);
    await useStore.getState().refreshLocks();
    held.open();
    await old;
    expect(useStore.getState().locks).toEqual([]);
  });

  it("retains known restrictions when a refresh fails", async () => {
    sync.registry.vaultId = "v1";
    useStore.setState({ vault: vault(), syncEnabled: true });
    api.listVaultLocks.mockResolvedValueOnce([{ id: "lock", permission: "locked", resourceId: "n1" }]);
    await useStore.getState().refreshLocks();
    const known = useStore.getState().locks;
    api.listVaultLocks.mockRejectedValueOnce(new Error("temporarily offline"));
    await useStore.getState().refreshLocks();
    expect(useStore.getState().locks).toEqual(known);
  });
});

describe("initAuth — detached, so it must never land late", () => {
  it("drops its restore when the user has signed out meanwhile", async () => {
    // The launch fires `initAuth` without awaiting it. A user who hits Sign out
    // during the restore owns the resulting state; the restore landing on top
    // would silently sign them back in.
    const held = gate();
    authManager.init.mockImplementation(async () => {
      await held.waited;
      return session();
    });
    api.listOrganizations.mockResolvedValue([{ id: ORG, name: "A" }]);

    const restoring = useStore.getState().initAuth();
    await flush();

    await useStore.getState().signOut();
    expect(useStore.getState().authStatus).toBe("signed-out");

    held.open();
    await restoring;
    await flush();

    expect(useStore.getState().session).toBeNull();
    expect(useStore.getState().authStatus).toBe("signed-out");
    expect(useStore.getState().organizations).toEqual([]);
  });
});

describe("signed out by another computer (the server refuses the session)", () => {
  it("lands like a sign-out: synced vaults leave the list and the open synced vault closes", async () => {
    useStore.setState({
      session: session(),
      authStatus: "signed-in",
      organizations: [{ id: ORG, name: "H5" }] as never,
      vault: vault(),
      openFolderIsSynced: true,
    });
    useStore.getState().handleSessionExpired();
    expect(useStore.getState().authStatus).toBe("signed-out");
    await flush();
    const s = useStore.getState();
    expect(s.session).toBeNull();
    expect(s.organizations).toEqual([]);
    expect(s.vault).toBeNull();
    expect(s.syncEnabled).toBe(false);
  });

  it("keeps an open local vault open, with no synced vaults listed", async () => {
    useStore.setState({
      session: session(),
      authStatus: "signed-in",
      organizations: [{ id: ORG, name: "H5" }] as never,
      vault: vault(),
      openFolderIsSynced: false,
    });
    useStore.getState().handleSessionExpired();
    await flush();
    const s = useStore.getState();
    expect(s.organizations).toEqual([]);
    expect(s.vault?.path).toBe("/vaults/a");
  });

  it("a sign-in that starts before the landing keeps its own state", async () => {
    useStore.setState({
      session: session(),
      authStatus: "signed-in",
      organizations: [{ id: ORG, name: "H5" }] as never,
      vault: vault(),
      openFolderIsSynced: true,
    });
    authManager.init.mockResolvedValue(session());
    api.listOrganizations.mockResolvedValue([{ id: ORG, name: "H5" }]);
    useStore.getState().handleSessionExpired();
    const restoring = useStore.getState().initAuth();
    await restoring;
    await flush();
    expect(useStore.getState().authStatus).toBe("signed-in");
    expect(useStore.getState().organizations).toEqual([{ id: ORG, name: "H5" }]);
  });
});

describe("initAuth — a session read started beside the update gate", () => {
  it("uses the session already in flight instead of reading it again", async () => {
    // Launch starts `authManager.init()` before the update gate and hands the
    // promise in; nothing lands in the store until initAuth itself runs.
    authManager.init.mockClear();
    api.listOrganizations.mockResolvedValue([{ id: ORG, name: "A" }]);
    const held = gate();
    const sessionRead = held.waited.then(() => session());

    const restoring = useStore.getState().initAuth({ session: sessionRead as never });
    await flush();
    expect(useStore.getState().authStatus).not.toBe("signed-in");

    held.open();
    await restoring;
    await flush();
    expect(authManager.init).not.toHaveBeenCalled();
    expect(useStore.getState().authStatus).toBe("signed-in");
  });
});

describe("enableSyncForVault — background returns at the prime", () => {
  it("resolves as soon as sync primes, with syncEnabled on", async () => {
    // This is what un-gates the landing: `enable` runs the reconcile (minutes on
    // a large vault) but the caller only needs the prime to consider the vault
    // usable.
    const held = gate();
    sync.enable.mockImplementation(async (_s, _v, hooks) => {
      hooks?.onPrimed?.();
      await held.waited;
      return { ok: true };
    });
    useStore.setState({ session: session(), vault: vault() });

    await useStore.getState().enableSyncForVault({ background: true });

    // Returned while `enable` is still parked in the reconcile.
    expect(useStore.getState().syncEnabled).toBe(true);
    held.open();
    await flush();
  });

  it("waits for the whole enable when NOT in background (turn-on-sync)", async () => {
    // `turnOnSyncForCurrentVault` reads `syncEnabled` the moment this resolves,
    // and a brand-new vault has no config to prime from — so the foreground
    // contract has to stay "resolves when the enable settles".
    const held = gate();
    let settled = false;
    sync.enable.mockImplementation(async (_s, _v, hooks) => {
      hooks?.onPrimed?.();
      await held.waited;
      settled = true;
      return { ok: true };
    });
    useStore.setState({ session: session(), vault: vault() });

    let returned = false;
    const enabling = useStore
      .getState()
      .enableSyncForVault()
      .then(() => {
        returned = true;
      });
    await flush();
    expect(returned).toBe(false);

    held.open();
    await enabling;
    expect(settled).toBe(true);
    expect(useStore.getState().syncEnabled).toBe(true);
  });
});

describe("enableSyncForVault — a first sync that fails for a passing reason runs again", () => {
  it("tries again by itself after a 'server busy' answer and ends with sync on", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      sync.enable.mockImplementation(async () => {
        calls++;
        return calls === 1 ? { ok: false, reason: "The server is busy. Try again in a moment.", retryable: true } : { ok: true };
      });
      useStore.setState({ session: session(), vault: vault() });
      await useStore.getState().enableSyncForVault({ background: true });
      await flush();
      expect(useStore.getState().syncEnabled).toBe(false);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(6_500);
      await flush();
      expect(calls).toBe(2);
      expect(useStore.getState().syncEnabled).toBe(true);
      // Nothing else is scheduled once it worked.
      await vi.advanceTimersByTimeAsync(600_000);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off while the failures go on, and never seeds on a retry", async () => {
    vi.useFakeTimers();
    try {
      const seen: unknown[] = [];
      vi.spyOn(Math, "random").mockReturnValue(1); // the longest wait of each step
      sync.enable.mockImplementation(async (_s, v) => {
        seen.push((v as { seedIfEmpty?: boolean }).seedIfEmpty);
        return { ok: false, reason: "HTTP 502", retryable: true };
      });
      useStore.setState({ session: session(), vault: vault() });
      await useStore.getState().enableSyncForVault({ seedIfEmpty: true });
      await flush();
      // 5, 10, 20, 40 s and then a minute at most.
      await vi.advanceTimersByTimeAsync(6_100);
      expect(seen.length).toBe(2);
      await vi.advanceTimersByTimeAsync(12_100);
      expect(seen.length).toBe(3);
      await vi.advanceTimersByTimeAsync(24_100 + 48_100 + 72_100);
      expect(seen.length).toBe(6);
      expect(seen[0]).toBe(true);
      expect(seen.slice(1).every((s) => s !== true)).toBe(true);
    } finally {
      vi.mocked(Math.random).mockRestore();
      vi.useRealTimers();
    }
  });

  it("a replaced attempt's late failure neither turns sync off nor runs it again", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      let failFirst: (r: unknown) => void = () => {};
      sync.enable.mockImplementation(async () => {
        calls++;
        if (calls === 1) return new Promise<{ ok: boolean }>((r) => (failFirst = r as (v: unknown) => void));
        return { ok: true };
      });
      useStore.setState({ session: session(), vault: vault() });
      const first = useStore.getState().enableSyncForVault();
      await flush();
      // The same vault is enabled again (its key arrived, a re-hydrate) and works.
      await useStore.getState().enableSyncForVault();
      await flush();
      expect(calls).toBe(2);
      expect(useStore.getState().syncEnabled).toBe(true);
      // Only now does the first attempt's listing come back "server busy".
      failFirst({ ok: false, reason: "The server is busy. Try again in a moment.", retryable: false, superseded: true });
      await first;
      await flush();
      expect(useStore.getState().syncEnabled).toBe(true);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("signing out cancels a waiting retry (sync turned off on purpose stays off)", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      sync.enable.mockImplementation(async () => {
        calls++;
        return { ok: false, reason: "busy", retryable: true };
      });
      useStore.setState({ session: session(), vault: vault() });
      await useStore.getState().enableSyncForVault();
      expect(calls).toBe(1);
      await useStore.getState().signOut();
      // Same vault and org signed back in before the timer: still nothing.
      useStore.setState({ session: session(), vault: vault() });
      await vi.advanceTimersByTimeAsync(600_000);
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry a refusal, and drops the retry when the vault changes", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      sync.enable.mockImplementation(async () => {
        calls++;
        return { ok: false, reason: "You do not have access", retryable: false };
      });
      useStore.setState({ session: session(), vault: vault() });
      await useStore.getState().enableSyncForVault();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(calls).toBe(1);

      sync.enable.mockImplementation(async () => {
        calls++;
        return { ok: false, reason: "busy", retryable: true };
      });
      await useStore.getState().enableSyncForVault();
      expect(calls).toBe(2);
      // The user opens another vault before the retry is due.
      useStore.setState({ vault: { ...vault(), path: "/vaults/b", epoch: 2 } as VaultInfo });
      await vi.advanceTimersByTimeAsync(600_000);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the vault's look is fetched once per connect", () => {
  it("asks once when the channel becomes synced, and again only after a reconnect", async () => {
    await useStore.getState().initAuth({} as never);
    const onStatus = sync.setVaultStatusListener.mock.calls.slice(-1)[0]?.[0] as (s: string) => void;
    expect(onStatus).toBeTypeOf("function");
    const load = vi.fn(async () => {});
    useStore.setState({ vault: vault(), session: session(), syncEnabled: true, vaultSyncStatus: "connecting", loadVaultAppearance: load } as never);
    load.mockClear();
    onStatus("synced");
    await flush();
    expect(load).toHaveBeenCalledTimes(1); // it was two
    expect(load).toHaveBeenCalledWith(ORG);
    onStatus("error");
    onStatus("synced");
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe("a burst of registry changes refreshes the sidebar twice, not once per note", () => {
  it("runs the first at once, then one more for everything in the gap, and again for a later one", async () => {
    vi.useFakeTimers();
    try {
      await useStore.getState().initAuth({} as never);
      const onChanged = sync.setRegistryListener.mock.calls.slice(-1)[0]?.[0] as () => void;
      const tree = vi.fn(async () => {});
      const titles = vi.fn(async () => {});
      const settings = vi.fn(async () => {});
      const look = vi.fn(async () => {});
      useStore.setState({ vault: vault(), session: session(), syncEnabled: true, refreshTree: tree, refreshTitles: titles, refreshVaultSettings: settings, loadVaultAppearance: look } as never);
      look.mockClear();
      onChanged();
      expect(tree).toHaveBeenCalledTimes(1); // at once
      for (let i = 0; i < 19; i++) onChanged();
      expect(tree).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(REGISTRY_REFRESH_GAP_MS);
      expect([tree, titles].map((f) => f.mock.calls.length)).toEqual([2, 2]); // it was 20 each
      // The server reads: the first at once, the next once the changes go quiet.
      expect([settings, look].map((f) => f.mock.calls.length)).toEqual([1, 1]);
      await vi.advanceTimersByTimeAsync(REGISTRY_SERVER_QUIET_MS);
      expect([settings, look].map((f) => f.mock.calls.length)).toEqual([2, 2]);
      // Nothing more is owed: the gap passes quietly.
      await vi.advanceTimersByTimeAsync(REGISTRY_REFRESH_GAP_MS * 3);
      expect(tree).toHaveBeenCalledTimes(2);
      // A later change is again at once (the server reads too, once they are quiet).
      await vi.advanceTimersByTimeAsync(REGISTRY_SERVER_QUIET_MS);
      onChanged();
      expect(tree).toHaveBeenCalledTimes(3);
      expect(settings).toHaveBeenCalledTimes(3);
      // One arriving during a trailing run's own gap is not lost.
      onChanged();
      await vi.advanceTimersByTimeAsync(REGISTRY_REFRESH_GAP_MS);
      onChanged();
      await vi.advanceTimersByTimeAsync(REGISTRY_REFRESH_GAP_MS);
      expect(tree).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(REGISTRY_REFRESH_GAP_MS * 3);
      expect(tree).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a teammate's burst spread over seconds asks the server twice, not once per refresh", () => {
  it("keeps the sidebar live but sends the vault's settings and look only at the start, after the quiet, and every 5 s at most", async () => {
    vi.useFakeTimers();
    try {
      await useStore.getState().initAuth({} as never);
      const onChanged = sync.setRegistryListener.mock.calls.slice(-1)[0]?.[0] as () => void;
      const tree = vi.fn(async () => {});
      const titles = vi.fn(async () => {});
      const settings = vi.fn(async () => {});
      const look = vi.fn(async () => {});
      useStore.setState({ vault: vault(), session: session(), syncEnabled: true, refreshTree: tree, refreshTitles: titles, refreshVaultSettings: settings, loadVaultAppearance: look } as never);
      look.mockClear();
      // 20 notes landing one every 300 ms (6 s).
      for (let i = 0; i < 20; i++) {
        onChanged();
        await vi.advanceTimersByTimeAsync(300);
      }
      expect(tree.mock.calls.length).toBeGreaterThanOrEqual(15); // the sidebar followed every note
      // At once, then once at the 5 s cap.
      expect(settings).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(REGISTRY_SERVER_QUIET_MS + REGISTRY_REFRESH_GAP_MS);
      // And once after the quiet: never more than three for the whole burst.
      expect(settings).toHaveBeenCalledTimes(3);
      expect(look).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(REGISTRY_SERVER_MAX_WAIT_MS * 2);
      expect(settings).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("attachment entitlement — vault-scoped server verdict", () => {
  it("publishes the explicit verdict and clears it when the vault closes", () => {
    const listener = attachmentEntitlement.listener;
    expect(listener).toBeTypeOf("function");

    listener?.(true);
    expect(useStore.getState().attachmentSyncBlocked).toBe(true);

    useStore.getState().closeLocalVault();
    expect(useStore.getState().attachmentSyncBlocked).toBe(false);
  });

  it("retries attachments exactly when billing confirms a Free-to-Team upgrade", async () => {
    useStore.setState({
      session: session(),
      billingConfig: { enabled: true } as never,
      myBilling: { vaults: [{ orgId: ORG, plan: "free" }] } as never,
      attachmentSyncBlocked: true,
    });
    api.getMyBilling.mockResolvedValue({
      vaults: [{ orgId: ORG, plan: "pro" }],
    } as never);

    await useStore.getState().refreshMyBilling();
    expect(sync.recheckAttachmentEntitlement).toHaveBeenCalledOnce();

    await useStore.getState().refreshMyBilling();
    expect(sync.recheckAttachmentEntitlement).toHaveBeenCalledOnce();
    expect(sync.checkAttachmentEntitlement).toHaveBeenCalledOnce();
  });

  it("probes again when a still-Free account may have a stale server-policy verdict", async () => {
    useStore.setState({
      session: session(),
      billingConfig: { enabled: true } as never,
      myBilling: { vaults: [{ orgId: ORG, plan: "free" }] } as never,
      attachmentSyncBlocked: false,
    });
    api.getMyBilling.mockResolvedValue({
      vaults: [{ orgId: ORG, plan: "free" }],
    } as never);

    await useStore.getState().refreshMyBilling();

    expect(sync.recheckAttachmentEntitlement).not.toHaveBeenCalled();
    expect(sync.checkAttachmentEntitlement).toHaveBeenCalledOnce();
  });
});

describe("openNoteByPath — the gate that keeps a first click safe", () => {
  it("waits for the prime on a folder known to be synced", async () => {
    // The hazard: no provider + `seedFromFile: true` on a note the server has.
    // The click is acknowledged immediately (the row highlights), but the open
    // itself holds until sync can map the note.
    useStore.setState({ session: session(), authStatus: "signed-in" });
    // Through `setVault`, because that is what ARMS the gate — opening a folder
    // is the moment we stop knowing anything about its sync.
    useStore.getState().setVault(vault());
    useStore.setState({ openFolderIsSynced: true });

    const opening = useStore.getState().openNoteByPath("a.md");
    await flush();

    // Acknowledged, not yet open.
    expect(useStore.getState().openingNotePath).toBe("a.md");
    expect(useStore.getState().openNote).toBeNull();

    // The prime lands (this is what `onPrimed` does in `enableSyncForVault`).
    sync.syncable = true;
    await useStore.getState().enableSyncForVault({ background: true });
    await opening;

    expect(useStore.getState().openNote?.path).toBe("a.md");
    expect(useStore.getState().openingNotePath).toBeNull();
  });

  it("opens immediately in a folder that is not synced", async () => {
    useStore.setState({
      session: null,
      vault: vault(),
      authStatus: "signed-out",
      openFolderIsSynced: false,
    });

    await useStore.getState().openNoteByPath("a.md");

    expect(useStore.getState().openNote?.path).toBe("a.md");
  });

  it("opens at once while the launch is still waiting for the server", async () => {
    // A bad connection: the saved login is unanswered, for a minute if need be.
    useStore.getState().setVault(vault());
    useStore.setState({ openFolderIsSynced: true });
    authManager.checkingSavedLogin = true;
    const opening = useStore.getState().openNoteByPath("a.md");
    await flush();
    expect(useStore.getState().openNote).toBeNull();

    useStore.getState().noteLaunchOffline();
    await opening;
    expect(useStore.getState().openNote?.path).toBe("a.md");
    // Only shown as offline: who is signed in is still for the server to say.
    expect(useStore.getState()).toMatchObject({ authOffline: true, authStatus: "unknown", session: null });

    // Every later click too, not one wait each.
    await useStore.getState().openNoteByPath("b.md");
    expect(useStore.getState().openNote?.path).toBe("b.md");
  });

  it("a launch with no saved login, or one already answered, is not called offline", () => {
    useStore.getState().noteLaunchOffline();
    expect(useStore.getState().authOffline).toBe(false);
    authManager.checkingSavedLogin = true;
    useStore.setState({ session: session(), authStatus: "signed-in" });
    useStore.getState().noteLaunchOffline();
    expect(useStore.getState().authOffline).toBe(false);
  });

  it("a slow answer that says signed in ends the offline state", async () => {
    authManager.checkingSavedLogin = true;
    useStore.getState().noteLaunchOffline();
    expect(useStore.getState().authOffline).toBe(true);
    await useStore.getState().initAuth({ session: Promise.resolve(session()) as never });
    expect(useStore.getState()).toMatchObject({ authOffline: false, authStatus: "signed-in" });
  });

  it("asks again only once the launch check has ended", async () => {
    authManager.waitingForServer = true;
    useStore.getState().noteLaunchOffline();
    authManager.init.mockClear();
    useStore.getState().retryAuth();
    expect(authManager.init).not.toHaveBeenCalled();
    useStore.setState({ authStatus: "signed-out" });
    useStore.getState().retryAuth();
    expect(authManager.init).toHaveBeenCalledTimes(1);
    await useStore.getState().signOut().catch(() => {});
  });
});

describe("an invitation link", () => {
  const LINK = "baalda://invite/inv-1";
  beforeEach(() => {
    useStore.setState({ inviteConfirm: null, invitePrompt: null, setActiveOrganization: vi.fn(async () => {}) } as never);
    api.listOrganizations.mockResolvedValue([{ id: ORG, name: "A" }]);
  });

  it("asks someone who is signed in, and joins only on their yes", async () => {
    useStore.setState({ session: session(), authStatus: "signed-in" });
    await useStore.getState().openInviteLink(LINK);
    expect(useStore.getState().inviteConfirm?.organizationName).toBe("Team");
    expect(api.acceptInvitation).not.toHaveBeenCalled();
    await useStore.getState().answerInviteConfirm(false);
    expect(useStore.getState().inviteConfirm).toBeNull();
    expect(api.acceptInvitation).not.toHaveBeenCalled();

    await useStore.getState().openInviteLink(LINK);
    await useStore.getState().answerInviteConfirm(true);
    expect(api.acceptInvitation).toHaveBeenCalledExactlyOnceWith("inv-1");
    expect(useStore.getState().inviteConfirm).toBeNull();
  });

  it("keeps the question up, with the reason, when joining fails", async () => {
    useStore.setState({ session: session(), authStatus: "signed-in" });
    await useStore.getState().openInviteLink(LINK);
    api.acceptInvitation.mockRejectedValueOnce(new Error("Invitation not found"));
    await expect(useStore.getState().answerInviteConfirm(true)).rejects.toThrow(/expired or was already used/);
    expect(useStore.getState().inviteConfirm).not.toBeNull();
  });

  it("that launched the app asks once the saved sign-in is back", async () => {
    authManager.init.mockResolvedValue(session());
    await useStore.getState().openInviteLink(LINK);
    await useStore.getState().initAuth();
    await flush();
    expect(api.acceptInvitation).not.toHaveBeenCalled();
    expect(useStore.getState().inviteConfirm?.id).toBe("inv-1");
  });

  it("signing up on the card that names it is the yes", async () => {
    authManager.currentSession.mockResolvedValue(session(null));
    useStore.setState({ authStatus: "signed-out" });
    await useStore.getState().openInviteLink(LINK);
    expect(useStore.getState().authPrompt).toBe("invite");
    await useStore.getState().signUp("Ann", "ann@example.com", "secret-pass");
    expect(api.acceptInvitation).toHaveBeenCalledExactlyOnceWith("inv-1");
    expect(useStore.getState().inviteConfirm).toBeNull();
  });
});

describe("signUp — a brand-new account is pushed to naming its first vault", () => {
  beforeEach(() => {
    authManager.currentSession.mockResolvedValue(session(null));
    useStore.setState({ newVaultPrompt: false });
  });

  it("asks the welcome screen to open the naming step when nothing is open", async () => {
    await useStore.getState().signUp("Ann", "ann@example.com", "secret-pass");
    expect(useStore.getState().authStatus).toBe("signed-in");
    expect(useStore.getState().newVaultPrompt).toBe(true);
  });

  it("leaves a join-with-code sign-up waiting for its code", async () => {
    requestJoinWithCode(true);
    try {
      await useStore.getState().signUp("Ann", "ann@example.com", "secret-pass");
    } finally {
      requestJoinWithCode(false);
    }
    expect(useStore.getState().newVaultPrompt).toBe(false);
  });
});

// Taken before any test puts a stand-in in its place.
const originalTurnOn = useStore.getState().turnOnSyncForCurrentVault;

describe("turnOnSyncNow — one click, with feedback", () => {
  it("a click shows at once, and the first request waits for nothing but the folder's own stamp", async () => {
    const real = originalTurnOn;
    const held = gate();
    let asked = 0;
    (api as Record<string, unknown>).createOrganization = vi.fn(async () => {
      asked = performance.now();
      await held.waited;
      throw new Error("stop here");
    });
    useStore.setState({
      vault: vault(),
      organizations: [],
      turningOnSync: false,
      turnOnSyncForCurrentVault: real,
      session: { user: { id: "u-1", name: "A", email: "a@example.com" }, activeOrganizationId: null },
    } as never);
    const clicked = performance.now();
    const run = useStore.getState().turnOnSyncNow("a");
    // Same tick as the click: every "Turn on sync" button reads this.
    expect(useStore.getState().turningOnSync).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(asked).toBeGreaterThanOrEqual(clicked);
    held.open();
    expect(await run).toBe(false);
  });

  it("opens the upgrade dialog on a vault limit and settles the busy flag", async () => {
    const refused = new ApiError(402, "vault_limit_reached", { code: "vault_limit_reached", limit: 1 });
    useStore.setState({
      vault: vault(),
      upgradeDialogRequest: null,
      turnOnSyncForCurrentVault: vi.fn(async () => {
        throw refused;
      }),
    });
    expect(await useStore.getState().turnOnSyncNow()).toBe(false);
    expect(useStore.getState().upgradeDialogRequest?.reason).toMatch(/Free includes/);
    expect(useStore.getState().turningOnSync).toBe(false);
  });

  it("ignores a second click while the first is still running", async () => {
    const held = gate();
    const turnOn = vi.fn(async () => {
      await held.waited;
      useStore.setState({ syncEnabled: true });
    });
    useStore.setState({ vault: vault(), turnOnSyncForCurrentVault: turnOn });
    const first = useStore.getState().turnOnSyncNow("a");
    expect(await useStore.getState().turnOnSyncNow("a")).toBe(false);
    held.open();
    expect(await first).toBe(true);
    expect(turnOn).toHaveBeenCalledTimes(1);
  });
});

// Every vault made here asks how to start (decided 2026-12-19; it was once per
// account, once per computer signed out). Going through it is still recorded.
describe("offerStartChoice: every new vault asks how to start", () => {
  const mem = new Map<string, string>();
  beforeEach(() => {
    mem.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, v),
      removeItem: (k: string) => void mem.delete(k),
    });
    vi.mocked(ipcMod.getRecentVaults).mockResolvedValue([{ path: "/vaults/older" }] as never);
    useStore.setState({ vault: vault(), startChoice: false, organizations: [], syncEnabled: false, turningOnSync: false } as never);
  });
  afterEach(() => vi.unstubAllGlobals());
  const signedIn = (createdAt = new Date(Date.now() - 86_400_000).toISOString()) =>
    useStore.setState({
      authStatus: "signed-in",
      session: { user: { id: "u-x", name: "X", email: "x@example.com", createdAt }, activeOrganizationId: null },
    } as never);

  it("signed in, with other vaults and the pop-up gone through before, a new vault still asks", async () => {
    signedIn();
    useStore.setState({ organizations: [{ id: "org-old", name: "Old" }] } as never);
    mem.set(ONBOARDING_SEEN_KEY, "1");
    api.getOnboardingSeen.mockResolvedValue(true);
    expect(await offerStartChoice()).toBe(true);
    expect(useStore.getState().startChoice).toBe(true);
    // Nothing about the account is asked to decide it.
    expect(api.getOnboardingSeen).not.toHaveBeenCalled();
  });

  it("signed out, every new vault asks, gone through before or not", async () => {
    useStore.setState({ authStatus: "signed-out", session: null } as never);
    expect(await offerStartChoice()).toBe(true);
    rememberOnboardingSeen();
    useStore.setState({ startChoice: false } as never);
    expect(await offerStartChoice()).toBe(true);
    expect(api.markOnboardingSeen).not.toHaveBeenCalled();
  });

  it("going through it is still recorded for the account, only once it is gone through", async () => {
    signedIn(new Date().toISOString());
    expect(await offerStartChoice()).toBe(true);
    expect(api.markOnboardingSeen).not.toHaveBeenCalled();
    expect(mem.get(ONBOARDING_SEEN_KEY)).toBeUndefined();
    rememberOnboardingSeen();
    expect(api.markOnboardingSeen).toHaveBeenCalledTimes(1);
    expect(mem.get(ONBOARDING_SEEN_KEY)).toBe("1");
  });
});
