import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { Server } from "@hocuspocus/server";
import { createSyncServer, type SyncContext } from "../src/sync/hocuspocus.js";
import { attachSyncUpgrade } from "../src/sync/http-upgrade.js";
import { VaultChannel } from "../src/sync/vault-channel.js";
import { InMemoryPubSub } from "../src/sync/pubsub.js";
import { config } from "../src/config.js";
import { vaultChannelMaxPayload, syncWsMaxPayload } from "../src/sync/ws-limits.js";
import { pool } from "../src/db/pool.js";

// A socket must refuse one huge message before anyone has signed in, rather
// than hold it whole in memory (ws's own default is 100 MiB per message).
const HOCUSPOCUS_PORT = 3987;
const MiB = 1024 * 1024;

let sync: Server<SyncContext>;
let httpServer: ReturnType<typeof createServer>;
let port: number;
const pubsub = new InMemoryPubSub();

/** Sends one message and reports how the server closed the socket (or "open"). */
function sendOne(url: string, data: Buffer | string, waitMs = 1500): Promise<number | "open"> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let done = false;
    const finish = (v: number | "open") => {
      if (done) return;
      done = true;
      resolve(v);
      try { ws.terminate(); } catch { /* gone */ }
    };
    ws.on("open", () => {
      ws.send(data, (err) => { if (err) finish(-1); });
      setTimeout(() => finish("open"), waitMs);
    });
    ws.on("close", (code) => finish(code));
    ws.on("error", (err) => { if (!done) reject(err); });
  });
}

beforeAll(async () => {
  sync = createSyncServer(HOCUSPOCUS_PORT);
  await sync.listen();
  const channel = new VaultChannel({
    pubsub,
    verifyToken: async () => { throw new Error("bad token"); },
    listReadableDocs: async () => new Set<string>(),
    loadDiff: async () => ({ update: new Uint8Array(), serverStateVector: new Uint8Array(), upToDate: true, clientAhead: false }),
    listEmpty: async () => ({ empty: [] as string[], truncated: false }),
    backfillConcurrency: 1,
    registryCoalesceMs: 0,
  });
  httpServer = createServer((_req, res) => { res.writeHead(200); res.end("ok"); });
  attachSyncUpgrade(httpServer, sync, [config.vaultSyncPath]);
  channel.attachUpgrade(httpServer);
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
  port = (httpServer.address() as AddressInfo).port;
});

afterAll(async () => {
  httpServer.closeAllConnections?.();
  await new Promise((r) => httpServer.close(r));
  await sync.destroy();
  await pubsub.close();
  await pool.end();
});

describe("WebSocket message caps", () => {
  it("the caps leave room for real traffic", () => {
    expect(syncWsMaxPayload()).toBeGreaterThan(config.maxNoteMb * MiB);
    // ~100 bytes per note in a hello: room for six times the managed ceiling.
    expect(vaultChannelMaxPayload()).toBeGreaterThanOrEqual(6 * 100 * config.abuseMaxNotes);
  });

  it("/sync on the HTTP port refuses a message over the cap before sign-in", async () => {
    const code = await sendOne(`ws://127.0.0.1:${port}/sync`, Buffer.alloc(syncWsMaxPayload() + MiB));
    expect(code).toBe(1009);
  });

  it("the dedicated sync port refuses it too", async () => {
    const code = await sendOne(`ws://127.0.0.1:${HOCUSPOCUS_PORT}`, Buffer.alloc(syncWsMaxPayload() + MiB));
    expect(code).toBe(1009);
  });

  it("the vault channel refuses a message over its cap before hello", async () => {
    const big = Buffer.alloc(vaultChannelMaxPayload() + MiB, 0x61);
    const code = await sendOne(`ws://127.0.0.1:${port}${config.vaultSyncPath}`, big.toString("latin1"));
    expect(code).toBe(1009);
  });

  it("a whole big vault's first message is read, not refused for its size", async () => {
    // 200,000 notes (twice the managed ceiling) uploaded at once: every note in
    // the manifest and in `held`, plus 50,000 files. The fake token is then
    // refused normally.
    const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    const manifest: Record<string, string> = {};
    const held: string[] = [];
    for (let i = 0; i < 200_000; i++) {
      manifest[id(i)] = "AQKa8+yXDYLk0ZkFAA==";
      held.push(id(i));
    }
    const files = Array.from({ length: 50_000 }, (_, i) => id(1_000_000 + i));
    const hello = JSON.stringify({ t: "hello", token: "x", manifest, held, files });
    expect(hello.length).toBeGreaterThan(20 * MiB);
    const code = await sendOne(`ws://127.0.0.1:${port}${config.vaultSyncPath}`, hello);
    expect(code).not.toBe(1009);
  });
});
