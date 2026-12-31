// A sync step that never gets an answer must end by itself: the engine sends a
// few at a time, and one left hanging stopped every file behind it until the
// app was opened again.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ApiClient, NO_ANSWER_MESSAGE, SYNC_STEP_TIMEOUT_MS, syncStepTimeoutMs } from "../api";

const silent = ((_url: RequestInfo | URL, init?: RequestInit) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  })) as unknown as typeof fetch;

describe("a sync step with no answer", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const intent = { sha256: "a", size: 1, mime: "application/pdf", relPath: "a.pdf" };
  const steps: Record<string, (api: ApiClient) => Promise<unknown>> = {
    "list the files": (api) => api.listVaultBlobs("v"),
    "list the deleted files": (api) => api.listFileTombstones("v"),
    "announce a file": (api) => api.createBlobIntent("v", intent),
    "finish a file": (api) => api.completeBlob("http://localhost:3010/api/blobs/b/complete"),
    "ask where a file is": (api) => api.blobDownloadUrl("b", "v"),
    "fetch a page of notes": (api) => api.fetchBootstrapPage("v", "s", { maxBytes: 1024 }),
    "send notes": (api) => api.batchPushDocs("v", []),
    "list the collections": (api) => api.listVaults(),
    "read the sync rules": (api) => api.getSyncRules("o"),
    "send a file whole": (api) => api.uploadBlob({ vaultId: "v", relPath: "a", bytes: new Uint8Array(1) }),
    "send a file to its link": (api) => api.uploadBytesTo({ url: "https://bucket/x", bytes: new Uint8Array(1) }),
  };
  for (const [name, step] of Object.entries(steps)) {
    it(`ends: ${name}`, async () => {
      let ended = false;
      void step(new ApiClient({ baseUrl: "http://localhost:3010", fetchImpl: silent })).catch(() => (ended = true));
      await vi.advanceTimersByTimeAsync(SYNC_STEP_TIMEOUT_MS - 1000);
      expect(ended).toBe(false);
      await vi.advanceTimersByTimeAsync(3000);
      expect(ended).toBe(true);
    });
  }

  it("ends steps that travel in one batch, all of them", async () => {
    const api = new ApiClient({ baseUrl: "http://localhost:3010", fetchImpl: silent });
    api.useBlobBatches(true);
    let ended = 0;
    for (let i = 0; i < 120; i++) void api.createBlobIntent("v", { ...intent, relPath: `${i}.pdf` }).catch(() => ended++);
    // Two batches are on their way at a time, the third goes after them.
    await vi.advanceTimersByTimeAsync(2 * SYNC_STEP_TIMEOUT_MS + 5000);
    expect(ended).toBe(120);
  });

  it("gives a large body more time, and long work on saved versions no limit", () => {
    expect(syncStepTimeoutMs("/api/vaults/v/docs/batch", 16_000_000)).toBeGreaterThan(30 * 60_000);
    expect(syncStepTimeoutMs("/api/notes/n/versions/3/revert")).toBeUndefined();
    expect(syncStepTimeoutMs("/api/vaults/v/checkpoints/c/revert")).toBeUndefined();
    expect(syncStepTimeoutMs("/api/orgs/o")).toBeUndefined();
    // A busy server may keep a request 90 s before its turn comes.
    expect(SYNC_STEP_TIMEOUT_MS).toBeGreaterThan(100_000);
    expect(syncStepTimeoutMs("/api/folders/swap")).toBeGreaterThan(SYNC_STEP_TIMEOUT_MS);
  });

  it("says in plain words what happened", async () => {
    const failed = new ApiClient({ baseUrl: "http://localhost:3010", fetchImpl: silent }).listVaultBlobs("v").catch((e) => e);
    await vi.advanceTimersByTimeAsync(SYNC_STEP_TIMEOUT_MS + 1);
    expect(await failed).toMatchObject({ name: "AbortError", message: NO_ANSWER_MESSAGE });
  });

  // Every request the sync engine makes, read from its own source: a new one
  // without a limit fails here.
  it("covers every request of the sync engine", async () => {
    const dir = join(__dirname, "../sync");
    const used = new Set<string>();
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".ts")))
      for (const m of readFileSync(join(dir, f), "utf8").matchAll(/\bapi\.([a-zA-Z]+)\(/g)) used.add(m[1]!);
    const NOT_REQUESTS = new Set(["getBaseUrl", "getClientId", "vaultKeyFor", "ensureVaultKeyFor", "useBlobBatches", "authHeaders", "supportsBlobIntent", "supportsBlobText"]);
    const LONG = new Set(["resetNoteHistory"]);
    const args: Record<string, unknown[]> = {
      completeBlob: ["http://localhost:3010/api/blobs/b/complete"],
      requestBlobParts: ["http://localhost:3010/api/blobs/b/parts", [1]],
      downloadBytesFrom: ["https://bucket/x"],
      uploadBytesTo: [{ url: "https://bucket/x", bytes: new Uint8Array(1) }],
      uploadBlob: [{ vaultId: "v", relPath: "a", bytes: new Uint8Array(1) }],
    };
    expect(used.size).toBeGreaterThan(30);
    const hanging: string[] = [];
    for (const name of used) {
      if (NOT_REQUESTS.has(name) || LONG.has(name)) continue;
      const api = new ApiClient({ baseUrl: "http://localhost:3010", fetchImpl: silent });
      const fn = (api as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name];
      if (typeof fn !== "function") continue;
      let ended = false;
      const done = () => (ended = true);
      Promise.resolve(fn.apply(api, args[name] ?? ["v", "x", {}, 0])).then(done, done);
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      if (!ended) hanging.push(name);
    }
    expect(hanging).toEqual([]);
  });
});
