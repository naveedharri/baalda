// SPDX-License-Identifier: Apache-2.0
//
// Server-held vault keys on the paths an app without keys uses: a per-doc
// socket and the vault channel connect with no key, an MCP token is minted and
// used with no app online, a public link is made and viewed, all on a keyed
// vault whose key only the server holds. Each first shows the old behaviour
// (refused without a key) before the server holds it.
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { HocuspocusProvider } from "@hocuspocus/provider";
import type { Server } from "@hocuspocus/server";
import WebSocket from "ws";
import * as Y from "yjs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import { createSyncServer, type SyncContext } from "../src/sync/hocuspocus.js";
import { formatDocName } from "../src/sync/doc-name.js";
import { VaultChannel } from "../src/sync/vault-channel.js";
import { InMemoryPubSub } from "../src/sync/pubsub.js";
import { decodeWsUpdate } from "../src/sync/vault-protocol.js";
import { mintSyncToken } from "../src/tokens/sync-token.js";
import { mintVaultToken } from "../src/tokens/vault-token.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import { vaultKeyCache } from "../src/crypto/key-cache.js";
import { pendingKeyCache } from "../src/crypto/conversion.js";
import { masterKeyFingerprint, setMasterKeyForTests } from "../src/crypto/master-key.js";
import { depositServerKey, resetServerKeysForTests } from "../src/crypto/server-keys.js";
import { CLIENT_VERSION_HEADER, VAULT_KEYS_MIN_DESKTOP } from "../src/http/client-version.js";
import { resetMcpBadTokens } from "../src/http/routes/mcp.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedNote, seedVault } from "./helpers/seed.js";

const PORT = 3996;
let sync: Server<SyncContext>;
const app = createApp(testAppDeps({ docWriter: createDocWriter({ hocuspocus: { documents: new Map() } } as never) }));

function api(user: TestUser, method: string, path: string, body?: unknown, vk?: Buffer) {
  return app.request(`/api${path}`, {
    method,
    headers: {
      ...authHeaders(user),
      "content-type": "application/json",
      [CLIENT_VERSION_HEADER]: VAULT_KEYS_MIN_DESKTOP,
      ...(vk ? { "x-baalda-vk": vk.toString("base64") } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
let rpcId = 0;
async function tool(token: string, name: string, args: Record<string, unknown>) {
  const res = await app.request("/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = (await res.json()) as { result?: { isError?: boolean; structuredContent?: any; content?: Array<{ text: string }> } };
  return { isError: body.result?.isError ?? false, data: body.result?.structuredContent, text: body.result?.content?.[0]?.text ?? "" };
}
function noApps() {
  vaultKeyCache.clear();
  pendingKeyCache.clear();
}

function connectDoc(vaultId: string, docId: string, token: string) {
  return new Promise<{ outcome: "synced" | "failed"; reason?: string; text: string; provider: HocuspocusProvider }>((resolve) => {
    const doc = new Y.Doc();
    const provider = new HocuspocusProvider({
      url: `ws://127.0.0.1:${PORT}`,
      name: formatDocName(vaultId, docId),
      token,
      document: doc,
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      onAuthenticationFailed: ({ reason }) => resolve({ outcome: "failed", reason, text: "", provider }),
      onSynced: () => resolve({ outcome: "synced", text: doc.getText("content").toString(), provider }),
    });
    setTimeout(() => resolve({ outcome: "failed", reason: "timeout", text: "", provider }), 8000);
  });
}

class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  closedWith: number | null = null;
  readonly sent: Array<{ text?: any; bytes?: Uint8Array }> = [];
  send(data: unknown, opts?: { binary?: boolean }): void {
    if (opts?.binary) this.sent.push({ bytes: data as Uint8Array });
    else this.sent.push({ text: JSON.parse(data as string) });
  }
  close(code?: number): void {
    this.closedWith = code ?? 1000;
    this.readyState = 3;
    this.emit("close");
  }
  hello(token: string): void {
    this.emit("message", Buffer.from(JSON.stringify({ t: "hello", token, manifest: {} })), false);
  }
}
async function waitFor(fn: () => boolean, ms = 4000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) return false;
    await new Promise((r) => setTimeout(r, 15));
  }
  return true;
}

async function keyedVault(text: string) {
  const owner = await signUp(`owner-${randomBytes(4).toString("hex")}@skp.test`);
  const org = await createOrg(owner, "SKP", `skp-${Date.now()}-${randomBytes(3).toString("hex")}`);
  const vaultId = await seedVault(org.id);
  const docId = await seedNote(vaultId, null, "a.md", owner.userId);
  const vk = randomBytes(32);
  await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, makeVkCheck(vk, vaultId)]);
  const d = new Y.Doc();
  d.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(d), pool, undefined, { vaultId, key: vk, generation: 1 });
  d.destroy();
  return { owner, orgId: org.id, vaultId, docId, vk };
}

describe("paths with no key of their own, on a vault the server holds the key of", () => {
  beforeAll(async () => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    sync = createSyncServer(PORT);
    await sync.listen();
  });
  beforeEach(async () => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    await resetDb();
    resetMcpBadTokens();
    resetServerKeysForTests();
    const master = randomBytes(32);
    setMasterKeyForTests(master);
    // What a boot does: record it as the current key (writes need it).
    await pool.query(
      `INSERT INTO server_secret_fingerprints (name, fingerprint) VALUES ('vault_master_key', $1)
       ON CONFLICT (name) DO UPDATE SET fingerprint = EXCLUDED.fingerprint`,
      [masterKeyFingerprint(master)],
    );
    noApps();
  });
  afterEach(() => setMasterKeyForTests(null));
  afterAll(async () => {
    await sync.destroy();
    vi.unstubAllEnvs();
    await pool.end();
  });

  it("a per-doc socket connects with no key and reads the sealed note", async () => {
    const s = await keyedVault("sealed note text");
    const jwt = await mintSyncToken({ docId: s.docId, vaultId: s.vaultId, readOnly: false, userId: s.owner.userId });
    const before = await connectDoc(s.vaultId, s.docId, jwt);
    before.provider.destroy();
    expect(before).toMatchObject({ outcome: "failed", reason: "key_required" });

    await depositServerKey(s.vaultId, s.vk, 1, pool);
    noApps();
    const after = await connectDoc(s.vaultId, s.docId, jwt);
    after.provider.destroy();
    expect(after.outcome).toBe("synced");
    expect(after.text).toBe("sealed note text");
  });

  it("the vault channel opens with no key and sends the sealed note", async () => {
    const s = await keyedVault("channel text");
    const channel = new VaultChannel({ pubsub: new InMemoryPubSub() });
    const refused = new FakeWs();
    channel.handleConnection(refused as never);
    refused.hello(await mintVaultToken({ userId: s.owner.userId, vaultId: s.vaultId }));
    await waitFor(() => refused.closedWith !== null || refused.sent.some((x) => x.text?.t === "ready"));
    expect(refused.sent.some((x) => x.text?.t === "ready")).toBe(false);

    await depositServerKey(s.vaultId, s.vk, 1, pool);
    noApps();
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello(await mintVaultToken({ userId: s.owner.userId, vaultId: s.vaultId }));
    expect(await waitFor(() => ws.sent.some((x) => x.text?.t === "ready"))).toBe(true);
    const doc = new Y.Doc();
    for (const f of ws.sent.filter((x) => x.bytes).map((x) => decodeWsUpdate(x.bytes!)!)) {
      if (f?.docId === s.docId) Y.applyUpdate(doc, f.update);
    }
    expect(doc.getText("content").toString()).toBe("channel text");
    ws.close();
  });

  it("an MCP token is made and used with no app online", async () => {
    const s = await keyedVault("start");
    const refused = await api(s.owner, "POST", "/mcp/tokens", { name: "x" });
    expect(refused.status).toBe(409);

    await depositServerKey(s.vaultId, s.vk, 1, pool);
    noApps();
    const minted = await api(s.owner, "POST", "/mcp/tokens", { name: "Claude" });
    expect(minted.status).toBe(201);
    const { token } = (await minted.json()) as { token: string };
    noApps();
    expect((await tool(token, "update_note", { docId: s.docId, content: "agent wrote this" })).isError).toBe(false);
    noApps();
    const read = await tool(token, "read_note", { docId: s.docId });
    expect(read.isError, read.text).toBe(false);
    expect(read.data.content).toBe("agent wrote this");
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM doc_updates WHERE doc_id = $1 AND update IS NOT NULL", [s.docId]);
    expect(rows[0].n).toBe(0);
  });

  it("a public link is made and viewed with no app online", async () => {
    const s = await keyedVault("shared page text");
    expect((await api(s.owner, "POST", `/notes/${s.docId}/public-link`)).status).toBe(409);
    await depositServerKey(s.vaultId, s.vk, 1, pool);
    noApps();
    const res = await api(s.owner, "POST", `/notes/${s.docId}/public-link`);
    expect(res.status).toBeLessThan(300);
    const { token } = (await res.json()) as { token: string };
    noApps();
    const page = await app.request(`/p/${token}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("shared page text");
  });
});
