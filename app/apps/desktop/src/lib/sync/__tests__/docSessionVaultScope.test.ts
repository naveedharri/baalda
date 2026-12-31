// SyncManager teardown, the other half of vault isolation (see
// `vaultScope.test.ts` for the scope primitive and the registry guards).
//
// `syncManager` is a process singleton whose `disable()` used to clear the
// provider, presence and engine but leave the debounced registry-pull timer
// armed and the registry's `serverVaultId` + path maps intact. That timer then
// fired against the vault the user had just switched to, holding the previous
// vault's server ids. These tests pin the teardown contract and prove the scope
// guard holds even when a call site swaps vaults WITHOUT tearing down first.
//
// The registry is faked here so nothing touches the network or Tauri, and so the
// vault engine stays out of the way (`vaultId === null` ⇒ no socket).

import { beforeEach, describe, expect, it, vi } from "vitest";

// `vi.hoisted` because importing `../docSession` evaluates its `syncManager`
// singleton, which constructs a VaultRegistry at module-eval time — before a
// plain `const` here would be initialized.
const fakeRegistry = vi.hoisted(() => {
  const reg = {
    // Sync rules (#401): these fixtures have none.
    isParked: () => false,
    filterBlobListing: <T,>(b: T[]) => b,
    isFrozenPath: () => false,
    isExcludedPath: () => false,
    frozenFilePaths: () => [] as string[],
    setSyncRules: () => {},
    syncRules: () => ({ source: "", types: { code: false, extra: false }, isEmpty: true, sameAs: () => true }),
    parkedCount: () => ({ notes: 0, files: 0 }),
    vaultId: null as string | null,
    // Phase A of `enable`: the local prime. False here — this suite is about the
    // reconcile-and-teardown path, and a prime that adopts nothing is exactly
    // the pre-prime behaviour these assertions were written against.
    primeLocal: vi.fn(async (_orgId: string) => false),
    reconcile: vi.fn(async () => ({ seeded: false })),
    // Resolves true ("something changed") so the tests can assert the tree
    // refresh fires — a false pull deliberately skips it to avoid flicker.
    pull: vi.fn(async () => true),
    reset: vi.fn(),
    getMapping: vi.fn(() => null),
    pathForDocId: vi.fn(() => null),
    allDocIds: vi.fn((): string[] => []),
    // Bulk-sync surface (phase 2): the manager reports progress through the
    // registry and drives the content upload off its mapped-note list.
    setProgressSink: vi.fn(),
    // Phase 3: the manager mirrors the path→docId map out to the sidebar
    // (coalesced), so the fake keeps the listener it is handed.
    mapListener: null as (() => void) | null,
    setMapListener: vi.fn((cb: (() => void) | null) => {
      reg.mapListener = cb;
    }),
    // Versioning: the manager also mirrors {docId → last-edit} out of the pull.
    setNoteMetaListener: vi.fn(),
    // …and the vault's shared item colors, from that same pull.
    setColorListener: vi.fn(),
    setFailureListener: vi.fn(),
    // Inbound reconciliation: the manager hands itself over as the host that can
    // make the editor/doc-store let go of a doc before its file moves.
    inboundHost: null as unknown,
    setInboundHost: vi.fn((host: unknown) => {
      reg.inboundHost = host;
    }),
    mappedNotes: vi.fn((): Array<{ docId: string; relPath: string }> => []),
    isPushed: vi.fn(() => false),
    markPushed: vi.fn(),
    flushCheckpoint: vi.fn(async () => {}),
    materializePendingFromBootstrap: vi.fn(async () => false),
    pendingFromBootstrapCount: vi.fn(() => 0),
    failures: vi.fn((): unknown[] => []),
    hasFailures: vi.fn(() => false),
    heldRefusals: vi.fn((): unknown[] => []),
    retryHeldRefusals: vi.fn(() => false),
    limitCode: vi.fn((): string | null => null),
  };
  return reg;
});

vi.mock("../registry", () => ({
  VaultRegistry: class {
    constructor() {
      return fakeRegistry;
    }
  },
}));

import type { SessionInfo } from "../../api";
import { SyncManager, aclSignalIsFresh, shouldReportOpenDocState } from "../docSession";
import { api } from "../../auth/authManager";
import type { SyncProgressSink } from "../progress";
import { vaultScopes, type DocSyncState, type SyncProgress, type VaultScope } from "../vaultScope";

const ORG_A = "org-a";
const ORG_B = "org-b";

/** A deferred promise, to hold an async step open across a vault switch. */
function gate() {
  let open!: () => void;
  const waited = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { waited, open };
}

function session(orgId = ORG_A): SessionInfo {
  return {
    user: { id: "u1", name: "Ann", email: "ann@example.com" },
    activeOrganizationId: orgId,
  } as unknown as SessionInfo;
}

beforeEach(() => {
  vi.useRealTimers();
  // No server in tests: refreshSyncRules would otherwise send a real
  // GET /api/orgs/:orgId/sync-rules through fetch (to localhost:3010 when one runs).
  vi.spyOn(api, "getSyncRules").mockRejectedValue(Object.assign(new Error("no server in tests"), { status: 404 }));
  fakeRegistry.reset.mockClear();
  fakeRegistry.setProgressSink.mockClear();
  fakeRegistry.pull.mockClear();
  fakeRegistry.reconcile.mockReset().mockImplementation(async () => ({ seeded: false }));
  // A vault with nothing mapped and nothing confirmed is the neutral starting
  // point; tests that care set these explicitly.
  fakeRegistry.mappedNotes.mockReturnValue([]);
  fakeRegistry.isPushed.mockReturnValue(false);
  // The scope manager is process-wide; start each test from a clean slate.
  vaultScopes.end();
});

describe("SyncManager.disable — teardown completeness", () => {
  it("leaves no live timer, a reset registry, and no current scope", async () => {
    vi.useFakeTimers();
    const sm = new SyncManager();
    await sm.enable(session(), {
      orgId: ORG_A,
      name: "a",
      path: "/vaults/a",
      epoch: 1,
    });
    expect(sm.isEnabled()).toBe(true);
    expect(sm.currentScope()?.isCurrent()).toBe(true);
    // `enable` retires the previous vault first, so it resets too. Only the
    // disable() below is under test here.
    fakeRegistry.reset.mockClear();

    // Arm the debounced registry pull, then tear down before it can fire.
    sm.handleRegistryChanged("registry-frame");
    expect(sm.hasPendingRegistryPull()).toBe(true);

    const scope = sm.currentScope()!;
    sm.disable();

    expect(sm.hasPendingRegistryPull()).toBe(false); // cleared, not orphaned
    expect(fakeRegistry.reset).toHaveBeenCalledTimes(1); // maps + serverVaultId gone
    expect(sm.isEnabled()).toBe(false);
    expect(sm.currentScope()).toBeNull();
    expect(scope.isCurrent()).toBe(false);
    expect(scope.signal.aborted).toBe(true);
    expect(vaultScopes.current()).toBeNull();

    // And nothing fires later either.
    await vi.advanceTimersByTimeAsync(5000);
    expect(fakeRegistry.pull).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("a registry signal arriving after disable() does not even arm the timer", async () => {
    vi.useFakeTimers();
    const sm = new SyncManager();
    await sm.enable(session(), {
      orgId: ORG_A,
      name: "a",
      path: "/vaults/a",
      epoch: 1,
    });
    sm.disable();

    // An in-flight frame from the vault we just left. Arming here is what created
    // the original bug, so the guard has to reject it outright.
    sm.handleRegistryChanged("registry-frame");
    expect(sm.hasPendingRegistryPull()).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fakeRegistry.pull).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("is idempotent — a second disable() is harmless", async () => {
    const sm = new SyncManager();
    await sm.enable(session(), {
      orgId: ORG_A,
      name: "a",
      path: "/vaults/a",
      epoch: 1,
    });
    sm.disable();
    sm.disable();
    expect(sm.isEnabled()).toBe(false);
    expect(sm.currentScope()).toBeNull();
    expect(vaultScopes.current()).toBeNull();
  });
});

describe("SyncManager registry-pull timer across a vault switch", () => {
  it("a timer that survives the switch is a no-op", async () => {
    vi.useFakeTimers();
    const sm = new SyncManager();
    await sm.enable(session(), {
      orgId: ORG_A,
      name: "a",
      path: "/vaults/a",
      epoch: 1,
    });
    sm.handleRegistryChanged("registry-frame");
    expect(sm.hasPendingRegistryPull()).toBe(true);

    // Deliberately NOT calling disable(): this models a call site that swaps the
    // vault without tearing sync down first — the original bug, and the mistake a
    // future call site will repeat. The scope guard alone must hold the line.
    vaultScopes.begin({ orgId: ORG_B, vaultPath: "/vaults/b", vaultEpoch: 2 });

    await vi.advanceTimersByTimeAsync(1000);
    expect(fakeRegistry.pull).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("pulls normally while the vault is unchanged (the guard blocks only stale work)", async () => {
    vi.useFakeTimers();
    const sm = new SyncManager();
    const refreshed = vi.fn();
    sm.setRegistryListener(refreshed);
    await sm.enable(session(), {
      orgId: ORG_A,
      name: "a",
      path: "/vaults/a",
      epoch: 1,
    });
    sm.handleRegistryChanged("registry-frame");
    await vi.advanceTimersByTimeAsync(300);
    expect(fakeRegistry.pull).toHaveBeenCalledTimes(1);
    expect(refreshed).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});

describe("SyncManager — a vault setting changed on another computer", () => {
  async function run(pullChanged: boolean, reason: "registry-frame" | "watcher") {
    vi.useFakeTimers();
    const sm = new SyncManager();
    const settings = vi.fn();
    const refreshed = vi.fn();
    sm.setRegistryListener(refreshed);
    sm.setVaultSettingsListener(settings);
    await sm.enable(session(), { orgId: ORG_A, name: "a", path: "/vaults/a", epoch: 1 });
    settings.mockClear();
    refreshed.mockClear();
    fakeRegistry.pull.mockResolvedValueOnce(pullChanged);
    sm.handleRegistryChanged(reason);
    await vi.advanceTimersByTimeAsync(300);
    vi.useRealTimers();
    return { settings: settings.mock.calls.length, refreshed: refreshed.mock.calls.length };
  }

  it("re-reads the settings when the announcement moved no note or folder (Freeze vault root)", async () => {
    expect(await run(false, "registry-frame")).toEqual({ settings: 1, refreshed: 0 });
  });

  it("leaves it to the registry listener when something did move", async () => {
    expect(await run(true, "registry-frame")).toEqual({ settings: 0, refreshed: 1 });
  });

  it("asks nothing for this computer's own file changes", async () => {
    expect(await run(false, "watcher")).toEqual({ settings: 0, refreshed: 0 });
  });
});

describe("SyncManager — settling after a teammate's structural change", () => {
  /** Enable, then fire a debounced registry pull and let it land. */
  async function pullOnce(sm: SyncManager) {
    sm.handleRegistryChanged("registry-frame");
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(0);
  }

  it("stamps a terminal phase when every mapped note is confirmed", async () => {
    vi.useFakeTimers();
    const sm = new SyncManager();
    const progress: Array<SyncProgress | null> = [];
    sm.setSyncProgressListener((p) => progress.push(p));
    fakeRegistry.mappedNotes.mockReturnValue([{ docId: "doc-1", relPath: "a.md" }]);
    fakeRegistry.isPushed.mockReturnValue(true);
    await sm.enable(session(), {
      orgId: ORG_A,
      name: "a",
      path: "/vaults/a",
      epoch: 1,
    });
    await sm.whenBulkSyncSettled();

    await pullOnce(sm);
    expect(fakeRegistry.pull).toHaveBeenCalledTimes(1);
    expect(progress[progress.length - 1]?.phase).toBe("done");
    fakeRegistry.mappedNotes.mockReturnValue([]);
    fakeRegistry.isPushed.mockReturnValue(false);
    vi.useRealTimers();
  });

  it("does NOT claim done while a note this device has not confirmed exists", async () => {
    // A teammate's new note arrives as a mapped row plus an EMPTY placeholder
    // file, so "done" here would claim the vault is fully synced while that note
    // has no content on this device — and the sidebar would badge its row
    // unsynced, contradicting the pill. The content pass has to run first.
    vi.useFakeTimers();
    const sm = new SyncManager();
    const progress: Array<SyncProgress | null> = [];
    sm.setSyncProgressListener((p) => progress.push(p));
    fakeRegistry.mappedNotes.mockReturnValue([{ docId: "doc-new", relPath: "Teammate.md" }]);
    fakeRegistry.isPushed.mockReturnValue(false);
    await sm.enable(session(), {
      orgId: ORG_A,
      name: "a",
      path: "/vaults/a",
      epoch: 1,
    });
    await sm.whenBulkSyncSettled();

    await pullOnce(sm);
    expect(fakeRegistry.pull).toHaveBeenCalledTimes(1);
    expect(progress.some((p) => p?.phase === "done")).toBe(false);
    fakeRegistry.mappedNotes.mockReturnValue([]);
    vi.useRealTimers();
  });
});

describe("SyncManager.enable — scope handover", () => {
  it("retires the previous vault's scope and registry before reconciling", async () => {
    const sm = new SyncManager();
    await sm.enable(session(ORG_A), {
      orgId: ORG_A,
      name: "a",
      path: "/vaults/a",
      epoch: 1,
    });
    const first = sm.currentScope()!;
    fakeRegistry.reset.mockClear();

    await sm.enable(session(ORG_B), {
      orgId: ORG_B,
      name: "b",
      path: "/vaults/b",
      epoch: 2,
    });

    expect(first.isCurrent()).toBe(false);
    expect(fakeRegistry.reset).toHaveBeenCalledTimes(1); // A's maps dropped first
    const second = sm.currentScope()!;
    expect(second.orgId).toBe(ORG_B);
    expect(second.vaultPath).toBe("/vaults/b");
    expect(second.vaultEpoch).toBe(2);
  });

  it("a reconcile that spans a switch never brings sync up for the vault it left", async () => {
    const held = gate();
    fakeRegistry.reconcile.mockImplementationOnce(async () => {
      await held.waited;
      return { seeded: false };
    });
    const sm = new SyncManager();
    const enabling = sm.enable(session(), {
      orgId: ORG_A,
      name: "a",
      path: "/vaults/a",
      epoch: 1,
    });

    // Vault switch mid-reconcile, again without the caller tearing sync down.
    vaultScopes.begin({ orgId: ORG_B, vaultPath: "/vaults/b", vaultEpoch: 2 });
    held.open();

    const result = await enabling;
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("vault changed");
    // Crucially: sync did NOT turn on for vault A while B is the current vault.
    expect(sm.isEnabled()).toBe(false);
  });

  it("mirrors bulk-sync progress to the store listeners, and nulls it on disable", async () => {
    // The exact contract phase 3 renders: `syncProgress` + a docId-keyed
    // `docSyncState` patch, both pushed through listeners (the sync layer never
    // imports the store), and both dropped when the vault goes away.
    const sm = new SyncManager();
    const progress: Array<SyncProgress | null> = [];
    const patches: Array<Record<string, DocSyncState | null>> = [];
    sm.setSyncProgressListener((p) => progress.push(p));
    sm.setDocStateListener((p) => patches.push(p));

    let sink: SyncProgressSink | null = null;
    fakeRegistry.setProgressSink.mockImplementation((s: SyncProgressSink) => {
      sink = s;
    });
    fakeRegistry.reconcile.mockImplementationOnce(async () => {
      sink!.phase("registering", 2);
      sink!.doc("doc-1", "queued");
      sink!.item("ok");
      sink!.flush();
      return { seeded: false };
    });

    await sm.enable(session(), {
      orgId: ORG_A,
      name: "a",
      path: "/vaults/a",
      epoch: 1,
    });
    await sm.whenBulkSyncSettled();

    expect(progress[0]).toEqual({ phase: "registering", done: 0, total: 2, failed: 0 });
    expect(progress[progress.length - 1]).toEqual({
      phase: "registering",
      done: 1,
      total: 2,
      failed: 0,
    });
    expect(patches).toEqual([{ "doc-1": "queued" }]);

    sm.disable();
    expect(progress[progress.length - 1]).toBeNull();
    // And a late emission from the vault we left is silenced.
    const settled = progress.length;
    sink!.item("ok");
    sink!.flush();
    expect(progress).toHaveLength(settled);
    fakeRegistry.setProgressSink.mockReset();
  });

  it("mirrors the registry's path→docId index, coalesced, and clears it on disable", async () => {
    // What the sidebar badges rows with. It has to be REACTIVE (the old code read
    // `registry.getMapping()` during render, so a row kept a stale badge), and it
    // has to be COALESCED (the registry fires once per mapped note).
    vi.useFakeTimers();
    const sm = new SyncManager();
    const maps: Array<Record<string, string>> = [];
    sm.setRegistryMapListener((m) => maps.push(m));
    // Fires immediately so a late subscriber isn't blind until the next change.
    expect(maps).toEqual([{}]);

    fakeRegistry.mappedNotes.mockReturnValue([
      { docId: "doc-1", relPath: "Work/a.md" },
      { docId: "doc-2", relPath: "b.md" },
    ]);
    await sm.enable(session(), {
      orgId: ORG_A,
      name: "a",
      path: "/vaults/a",
      epoch: 1,
    });

    // 200 per-note notifications must not become 200 store writes.
    const before = maps.length;
    for (let i = 0; i < 200; i++) fakeRegistry.mapListener?.();
    expect(maps).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(150);
    expect(maps).toHaveLength(before + 1);
    expect(maps[maps.length - 1]).toEqual({ "Work/a.md": "doc-1", "b.md": "doc-2" });

    // Leaving the vault publishes an EMPTY map rather than going silent, so the
    // sidebar can't keep badging rows against the vault we left.
    sm.disable();
    expect(maps[maps.length - 1]).toEqual({});

    // And a notification that arrives after the switch is published as empty too.
    fakeRegistry.mapListener?.();
    await vi.advanceTimersByTimeAsync(150);
    expect(maps[maps.length - 1]).toEqual({});
    fakeRegistry.mappedNotes.mockReturnValue([]);
    vi.useRealTimers();
  });

  it("does not leak the previous vault's mapping into the next one", async () => {
    vi.useFakeTimers();
    const sm = new SyncManager();
    const maps: Array<Record<string, string>> = [];
    sm.setRegistryMapListener((m) => maps.push(m));

    fakeRegistry.mappedNotes.mockReturnValue([{ docId: "doc-a", relPath: "Welcome.md" }]);
    await sm.enable(session(ORG_A), {
      orgId: ORG_A,
      name: "a",
      path: "/vaults/a",
      epoch: 1,
    });
    fakeRegistry.mapListener?.();
    await vi.advanceTimersByTimeAsync(150);
    expect(maps[maps.length - 1]).toEqual({ "Welcome.md": "doc-a" });

    // A notification armed for vault A, then a switch to B before it fires. Both
    // vaults have a `Welcome.md`, so publishing A's docId would badge B's row
    // against a doc that isn't its own.
    fakeRegistry.mapListener?.();
    vaultScopes.begin({ orgId: ORG_B, vaultPath: "/vaults/b", vaultEpoch: 2 });
    await vi.advanceTimersByTimeAsync(150);
    expect(maps[maps.length - 1]).toEqual({});
    fakeRegistry.mappedNotes.mockReturnValue([]);
    vi.useRealTimers();
  });

  it("a vault with no active organization is refused and left fully torn down", async () => {
    const sm = new SyncManager();
    const result = await sm.enable(
      { ...session(), activeOrganizationId: null } as unknown as SessionInfo,
      { orgId: "", name: "a", path: "/vaults/a", epoch: 1 },
    );
    expect(result.ok).toBe(false);
    expect(sm.isEnabled()).toBe(false);
    expect(sm.currentScope()).toBeNull();
  });
});

// ── The "green folder flashes 83% when you click into it" regression ─────────
// A folder rolls up as `synced` only when EVERY note under it is, and shows a
// PERCENTAGE the moment one isn't. Opening a note spun up its provider, which
// reports `connecting` for a few hundred milliseconds; mirroring that as
// `syncing` knocked one doc out of `synced` and dragged its whole folder from a
// settled dot to "83%" — a flash that reads as "my data isn't safe" about a
// vault that is fully synced.

describe("shouldReportOpenDocState", () => {
  it("never downgrades a note the server already has", () => {
    for (const state of ["syncing", "queued", "unsynced", "error"] as const) {
      expect(shouldReportOpenDocState(state, true)).toBe(false);
    }
  });

  it("still lets a confirmed note report that it is synced", () => {
    expect(shouldReportOpenDocState("synced", true)).toBe(true);
  });

  it("reports everything for a note the server does NOT have yet", () => {
    // Here the states are the literal truth and the percentage is earned.
    for (const state of ["syncing", "queued", "unsynced", "error", "synced"] as const) {
      expect(shouldReportOpenDocState(state, false)).toBe(true);
    }
  });
});

/**
 * The authority behind a wholesale removal.
 *
 * Inbound may drop its revocation caps — the thing that made "Entire vault →
 * Private" reach a member's disk — only when the session is live AND the server
 * itself just announced an access change. The second half is what keeps a
 * server-side regression in the readable-set filter from being destructive: a
 * routine pull whose listing merely came back empty looks exactly like a total
 * revocation, and there is one such pull on every reconnect.
 */
describe("revocation authority", () => {
  const NOW = 1_700_000_000_000;

  it("is absent until an acl-changed frame arrives", () => {
    // The live-pull-with-no-ACL-signal case: liveness alone never authorises it.
    expect(aclSignalIsFresh(0, NOW)).toBe(false);
  });

  it("holds for the pull the frame asked for, and for the coalescing after it", () => {
    // The pull is debounced and frames coalesce, so the pass that reads the new
    // listing can be several triggers downstream of the announcement.
    expect(aclSignalIsFresh(NOW, NOW)).toBe(true);
    expect(aclSignalIsFresh(NOW, NOW + 250)).toBe(true);
    expect(aclSignalIsFresh(NOW, NOW + 59_999)).toBe(true);
    expect(aclSignalIsFresh(NOW, NOW + 60_000)).toBe(true);
  });

  it("expires, so later routine pulls are back under the cap", () => {
    expect(aclSignalIsFresh(NOW, NOW + 60_001)).toBe(false);
    expect(aclSignalIsFresh(NOW, NOW + 3_600_000)).toBe(false);
  });

  it("is not granted by a clock that moved backwards", () => {
    expect(aclSignalIsFresh(NOW, NOW - 1)).toBe(false);
  });

  it("a manager that has seen no frame refuses regardless of its own state", async () => {
    const sm = new SyncManager();
    expect(sm.revocationAuthority()).toBe(false);
    await sm.enable(session(), { orgId: ORG_A, name: "a", path: "/vaults/a", epoch: 1 });
    // Enabled and reconciled, but nothing announced an access change.
    expect(sm.revocationAuthority()).toBe(false);
    sm.disable();
  });
});

/**
 * `ready.revoked` — the vault channel naming, on every connect, the docs this
 * device holds that it may no longer read.
 *
 * The live `acl-changed` -> `reauth` announcement only reaches a client that was
 * CONNECTED when the owner changed the rules, so a vault set to Private while
 * the member's app was shut left their next launch with no authority to remove
 * anything. This frame is the same statement, made on connect.
 */
describe("server-stated revocation (ready.revoked)", () => {
  /**
   * The vault channel reaching `synced` is the other half of liveness, and only
   * the real engine sets it — this suite runs the registry fake with
   * `vaultId === null`, so there is no socket and no engine. Pin it directly
   * rather than leave every assertion below gated on something unreachable.
   */
  function pinChannelSynced(sm: SyncManager): void {
    const inner = sm as unknown as { channelSynced: boolean; markLive: () => void };
    inner.channelSynced = true;
    inner.markLive();
  }

  async function liveManager(): Promise<{ sm: SyncManager; scope: VaultScope }> {
    const sm = new SyncManager();
    await sm.enable(session(), { orgId: ORG_A, name: "a", path: "/vaults/a", epoch: 1 });
    pinChannelSynced(sm);
    expect(sm.isLive()).toBe(true);
    return { sm, scope: vaultScopes.current()! };
  }

  it("grants the authority, names the docs, and asks for the pull", async () => {
    const { sm, scope } = await liveManager();
    // Live, but nothing has announced an access change yet.
    expect(sm.revocationAuthority()).toBe(false);
    expect(sm.authoritativeRevoked()).toBeNull();

    sm.handleServerRevoked(["d1", "d2"], false, scope);

    expect(sm.revocationAuthority()).toBe(true);
    expect(sm.authoritativeRevoked()).toEqual(new Set(["d1", "d2"]));
    // The channel's own `synced` pull is armed after this callback; asking again
    // is free (both fold into one debounced pass) and is what makes the removal
    // land on a cold launch rather than on some later, unrelated change.
    expect(sm.hasPendingRegistryPull()).toBe(true);
    sm.disable();
  });

  it("an empty list grants nothing and asks for nothing", async () => {
    const { sm, scope } = await liveManager();
    sm.handleServerRevoked([], false, scope);
    expect(sm.revocationAuthority()).toBe(false);
    expect(sm.authoritativeRevoked()).toBeNull();
    expect(sm.hasPendingRegistryPull()).toBe(false);
    sm.disable();
  });

  it("replays a cold-start revocation after the initial reconcile enables sync", async () => {
    vi.useFakeTimers();
    const sm = new SyncManager();
    fakeRegistry.reconcile.mockImplementationOnce(async () => {
      pinChannelSynced(sm);
      sm.handleServerRevoked(["d1", "d2"], false, vaultScopes.current()!);
      expect(sm.revocationAuthority()).toBe(false);
      expect(sm.hasPendingRegistryPull()).toBe(false);
      return { seeded: false };
    });
    await sm.enable(session(), { orgId: ORG_A, name: "a", path: "/vaults/a", epoch: 1 });
    expect(sm.revocationAuthority()).toBe(true);
    expect(sm.hasPendingRegistryPull()).toBe(true);
    await vi.advanceTimersByTimeAsync(251);
    expect(fakeRegistry.pull).toHaveBeenCalledTimes(1);
    sm.disable();
    vi.useRealTimers();
  });

  it("a truncated list still narrows, rather than lifting the cap wholesale", async () => {
    // The server is saying "there are more than I will name". Keeping the ids it
    // DID name is what stops the largest revocations — the only ones that can
    // truncate — being the only ones with no cross-check at all. The residue
    // rides the ordinary cap and the next connect names the next batch.
    const { sm, scope } = await liveManager();
    sm.handleServerRevoked(["d1", "d2"], true, scope);
    expect(sm.revocationAuthority()).toBe(true);
    expect(sm.authoritativeRevoked()).toEqual(new Set(["d1", "d2"]));
    expect(sm.hasPendingRegistryPull()).toBe(true);
    sm.disable();
  });

  it("unions successive lists instead of replacing them", async () => {
    // A later connect's list is bounded by what is still in the manifest, and a
    // doc already removed from disk has left it — so replacing would quietly
    // widen the authority back out over everything the new list omits.
    const { sm, scope } = await liveManager();
    sm.handleServerRevoked(["d1"], false, scope);
    sm.handleServerRevoked(["d2"], false, scope);
    expect(sm.authoritativeRevoked()).toEqual(new Set(["d1", "d2"]));
    sm.disable();
  });

  it("a live `drop` names its doc, so the live path is as narrow as this one", async () => {
    // `refreshAcl` sends one `drop` per lost doc immediately before the `reauth`.
    const { sm, scope } = await liveManager();
    sm.handleServerDrop("d9", scope);
    expect(sm.authoritativeRevoked()).toEqual(new Set(["d9"]));
    sm.disable();
  });

  it("forgets an id the server's resolver says is still readable", async () => {
    const { sm, scope } = await liveManager();
    sm.handleServerRevoked(["d1", "d2"], false, scope);
    sm.revocationRefused(["d1"]);
    expect(sm.authoritativeRevoked()).toEqual(new Set(["d2"]));
    sm.disable();
  });

  it("a listing that started before an id was named does not un-name it", async () => {
    const { sm, scope } = await liveManager();
    const before = Date.now() - 1000;
    sm.handleServerRevoked(["d1", "d2"], false, scope);
    sm.revocationRefused(["d1", "d2"], before);
    expect(sm.authoritativeRevoked()).toEqual(new Set(["d1", "d2"]));
    sm.revocationRefused(["d1"], Date.now() + 1);
    expect(sm.authoritativeRevoked()).toEqual(new Set(["d2"]));
    sm.revocationRefused(["d2"]);
    expect(sm.authoritativeRevoked()).toBeNull();
    sm.disable();
  });

  it("a `reauth` stamps the clock but never clears the named list", async () => {
    // The production handler. `reauth` reaches every connected client on every
    // ACL change in the vault — a lock toggled on a note this user cannot even
    // see sends one — and it names nothing. If it cleared the list, that
    // unrelated event would widen a correct three-note authority into a
    // whole-vault one for the next minute.
    const { sm, scope } = await liveManager();
    sm.handleServerRevoked(["d1"], false, scope);
    sm.handleServerReauth(scope);
    expect(sm.revocationAuthority()).toBe(true);
    expect(sm.authoritativeRevoked()).toEqual(new Set(["d1"]));
    sm.disable();
  });

  it("a `reauth` on its own grants the old wholesale authority", async () => {
    // Nothing has ever been named in this session — an older server, or a change
    // that took nothing away from us — so there is no list to narrow with.
    const { sm, scope } = await liveManager();
    sm.handleServerReauth(scope);
    expect(sm.revocationAuthority()).toBe(true);
    expect(sm.authoritativeRevoked()).toBeNull();
    expect(sm.hasPendingRegistryPull()).toBe(true);
    sm.disable();
  });

  it("grants nothing without liveness, however loudly the server names docs", async () => {
    // A launch that has not finished catching up cannot tell "not there yet"
    // from "taken away", and this frame does not change that.
    const sm = new SyncManager();
    await sm.enable(session(), { orgId: ORG_A, name: "a", path: "/vaults/a", epoch: 1 });
    expect(sm.isLive()).toBe(false); // the vault channel never reached `synced`
    const scope = vaultScopes.current()!;
    sm.handleServerRevoked(["d1", "d2"], false, scope);
    expect(sm.revocationAuthority()).toBe(false);
    sm.disable();
  });

  it("hands the named set to the planner through the inbound host", async () => {
    // The registry asks the manager this question on every inbound pass; the
    // answer is what narrows the cap lift to docs BOTH server answers agree on.
    const { sm, scope } = await liveManager();
    sm.handleServerRevoked(["d1"], false, scope);
    const host = fakeRegistry.inboundHost as {
      revocationAuthority?(): boolean;
      authoritativeRevoked?(): ReadonlySet<string> | null;
    };
    expect(host.revocationAuthority?.()).toBe(true);
    expect(host.authoritativeRevoked?.()).toEqual(new Set(["d1"]));
    sm.disable();
  });

  it("ignores a frame from the vault we just left", async () => {
    // A socket outliving a vault switch must not stamp the NEW vault's
    // authority — which is why the engine's own scope is passed in rather than
    // whichever one the manager happens to hold now.
    const { sm, scope } = await liveManager();
    sm.disable();
    sm.handleServerRevoked(["d1", "d2"], false, scope);
    expect(sm.revocationAuthority()).toBe(false);
    expect(sm.authoritativeRevoked()).toBeNull();
  });

  it("forgets the list on teardown", async () => {
    const { sm, scope } = await liveManager();
    sm.handleServerRevoked(["d1"], false, scope);
    sm.disable();
    expect(sm.authoritativeRevoked()).toBeNull();
    expect(sm.revocationAuthority()).toBe(false);
  });
});
