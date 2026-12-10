// A pull that fails for a passing reason is asked again by itself.
import { beforeEach, describe, expect, it, vi } from "vitest";

// `vi.hoisted` because importing `../docSession` evaluates its `syncManager`
// singleton, which constructs a VaultRegistry at module-eval time — before a
// plain `const` here would be initialized.
const fakeRegistry = vi.hoisted(() => {
  const reg = {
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

import { ApiError, type SessionInfo } from "../../api";
import { SyncManager } from "../docSession";
import { api } from "../../auth/authManager";
import { vaultScopes } from "../vaultScope";

function session(): SessionInfo {
  return {
    user: { id: "u1", name: "Ann", email: "ann@example.com" },
    activeOrganizationId: "org-a",
  } as unknown as SessionInfo;
}

/** Each pull stays open until the test releases it. */

async function enabled(): Promise<SyncManager> {
  vi.useFakeTimers();
  const sm = new SyncManager();
  await sm.enable(session(), { orgId: "org-a", name: "a", path: "/vaults/a", epoch: 1 });
  return sm;
}

beforeEach(() => {
  vi.useRealTimers();
  // No server in tests: refreshSyncRules would otherwise send a real
  // GET /api/orgs/:orgId/sync-rules through fetch (to localhost:3010 when one runs).
  vi.spyOn(api, "getSyncRules").mockRejectedValue(Object.assign(new Error("no server in tests"), { status: 404 }));
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  fakeRegistry.mappedNotes.mockReturnValue([]);
  fakeRegistry.isPushed.mockReturnValue(false);
  vaultScopes.end();
});

describe("SyncManager — a failed pull is retried", () => {
  it("asks again by itself after 'server busy', backing off, and stops once a pull works", async () => {
    // The waits are somewhere between half and the whole of 5 s, 10 s, 20 s;
    // pinned to the whole here so the steps below land between them.
    const random = vi.spyOn(Math, "random").mockReturnValue(1);
    const sm = await enabled();
    let fail = true;
    fakeRegistry.pull.mockReset().mockImplementation(async () => {
      if (fail) throw new ApiError(503, "The server is busy");
      return true;
    });
    sm.handleRegistryChanged("registry-frame");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fakeRegistry.pull.mock.calls.length).toBe(1);
    // No frame, no file change: the retry alone asks (5 s, then 10 s).
    await vi.advanceTimersByTimeAsync(7_000);
    expect(fakeRegistry.pull.mock.calls.length).toBe(2);
    await vi.advanceTimersByTimeAsync(13_000);
    expect(fakeRegistry.pull.mock.calls.length).toBe(3);
    fail = false;
    await vi.advanceTimersByTimeAsync(26_000);
    expect(fakeRegistry.pull.mock.calls.length).toBe(4);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fakeRegistry.pull.mock.calls.length).toBe(4);
    sm.disable();
    vi.useRealTimers();
    random.mockRestore();
  });

  it("does not retry a refusal, and a retry never outlives the session", async () => {
    const sm = await enabled();
    fakeRegistry.pull.mockReset().mockRejectedValue(new ApiError(403, "no access"));
    sm.handleRegistryChanged("registry-frame");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fakeRegistry.pull.mock.calls.length).toBe(1);

    fakeRegistry.pull.mockReset().mockRejectedValue(new ApiError(502, "bad gateway"));
    sm.handleRegistryChanged("watcher", { fileChange: true });
    await vi.advanceTimersByTimeAsync(3_000);
    const n = fakeRegistry.pull.mock.calls.length;
    expect(n).toBe(1);
    sm.disable();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fakeRegistry.pull.mock.calls.length).toBe(n);
    vi.useRealTimers();
  });
});
