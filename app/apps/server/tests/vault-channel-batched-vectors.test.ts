// SPDX-License-Identifier: Apache-2.0
import { EventEmitter } from "node:events";
import * as Y from "yjs";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedNote, seedVault, seedVaultGrant } from "./helpers/seed.js";
import { appendUpdate, freshStateVectors, loadDocDiff } from "../src/yjs/persistence.js";
import { VaultChannel } from "../src/sync/vault-channel.js";
import { InMemoryPubSub } from "../src/sync/pubsub.js";
import { mintVaultToken } from "../src/tokens/vault-token.js";

/**
 * The connect backfill settles docs the client already has from ONE batched
 * read of the cached state vectors. It must answer exactly what the per-doc
 * path answers: the same `covered`, `behind` and update frames, on every
 * shape of server cache (fresh, stale, none) and client vector (empty, equal,
 * behind, ahead, diverged, missing).
 */

class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  readonly binary: string[] = [];
  send(data: unknown, opts?: { binary?: boolean }, cb?: (err?: Error) => void): void {
    if (opts?.binary) this.binary.push(Buffer.from(data as Uint8Array).toString("hex"));
    else this.sent.push(JSON.parse(data as string));
    cb?.();
  }
  close(): void {
    this.readyState = 3;
    this.emit("close");
  }
}

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

afterAll(async () => {
  await pool.end();
});

describe("vault channel — batched cached vectors equal the per-doc path", () => {
  let owner: TestUser;
  let vault: string;

  beforeEach(async () => {
    await resetDb();
    owner = await signUp("owner@batched.test");
    const org = (await createOrg(owner, "Batched Co", `batched-${Date.now()}`)).id;
    vault = await seedVault(org);
    await seedVaultGrant(org, "edit");
  });

  async function connect(manifest: Record<string, string>, batched: boolean) {
    const channel = new VaultChannel({
      pubsub: new InMemoryPubSub(),
      ...(batched ? {} : { freshVectors: null }),
    });
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    const token = await mintVaultToken({ userId: owner.userId, vaultId: vault });
    ws.emit("message", Buffer.from(JSON.stringify({ t: "hello", token, manifest })), false);
    const start = Date.now();
    while (!ws.sent.some((c) => c.t === "ready")) {
      if (Date.now() - start > 20_000) throw new Error("timeout");
      await new Promise((r) => setTimeout(r, 15));
    }
    ws.close();
    const ready = ws.sent.find((c) => c.t === "ready")!;
    return {
      covered: [...((ready.covered as string[]) ?? [])].sort(),
      behind: [...((ready.behind as string[]) ?? [])].sort(),
      frames: [...ws.binary].sort(),
    };
  }

  for (const seed of [1, 7, 42]) {
    it(`seed ${seed}: same covered, behind and frames`, async () => {
      const r = rng(seed);
      const manifest: Record<string, string> = {};
      const shapes: Record<string, number> = {};
      for (let i = 0; i < 60; i++) {
        const doc = await seedNote(vault, null, `n${i}.md`, owner.userId);
        const server = new Y.Doc();
        server.clientID = 1000 + i;
        server.getText("content").insert(0, `first ${i} `);
        const first = Y.encodeStateAsUpdate(server);
        await appendUpdate(doc, first);
        const firstSv = Y.encodeStateVector(server);
        if (r() < 0.5) {
          server.getText("content").insert(0, `second ${i} `);
          await appendUpdate(doc, Y.encodeStateAsUpdate(server, firstSv));
        }
        // Server cache: 0 none, 1 fresh, 2 stale (an append after the cache).
        const cache = Math.floor(r() * 3);
        if (cache >= 1) await loadDocDiff(doc, null);
        if (cache === 2) {
          const before = Y.encodeStateVector(server);
          server.getText("content").insert(0, `late ${i} `);
          await appendUpdate(doc, Y.encodeStateAsUpdate(server, before));
        }
        // Client: 0 empty, 1 equal, 2 behind, 3 ahead, 4 diverged, 5 none.
        const shape = Math.floor(r() * 6);
        shapes[doc] = shape * 10 + cache;
        if (shape === 5) continue;
        const client = new Y.Doc();
        client.clientID = 5000 + i;
        if (shape === 1) Y.applyUpdate(client, Y.encodeStateAsUpdate(server));
        if (shape === 2) Y.applyUpdate(client, first);
        if (shape === 3) {
          Y.applyUpdate(client, Y.encodeStateAsUpdate(server));
          client.getText("content").insert(0, "unpushed ");
        }
        if (shape === 4) client.getText("content").insert(0, "elsewhere ");
        manifest[doc] = b64(Y.encodeStateVector(client));
      }
      const perDoc = await connect(manifest, false);
      const batched = await connect(manifest, true);
      expect(batched.covered).toEqual(perDoc.covered);
      expect(batched.behind).toEqual(perDoc.behind);
      expect(batched.frames).toEqual(perDoc.frames);
      // The cases are really mixed: some settle from the cache, some do not.
      expect(perDoc.covered.length).toBeGreaterThan(5);
      expect(perDoc.frames.length).toBeGreaterThan(5);
    });
  }

  it("asks once per 1000 docs instead of once per doc", async () => {
    const manifest: Record<string, string> = {};
    for (let i = 0; i < 30; i++) {
      const doc = await seedNote(vault, null, `c${i}.md`, owner.userId);
      const d = new Y.Doc();
      d.getText("content").insert(0, `text ${i}`);
      await appendUpdate(doc, Y.encodeStateAsUpdate(d));
      await loadDocDiff(doc, null);
      manifest[doc] = b64(Y.encodeStateVector(d));
    }
    const spy = vi.spyOn(pool, "query");
    const perDocSql = (sql: unknown) => typeof sql === "string" && sql.includes("WHERE v.doc_id = $1");
    const batchSql = (sql: unknown) => typeof sql === "string" && sql.includes("v.doc_id = ANY($1::text[])");
    const res = await connect(manifest, true);
    expect(res.covered.length).toBe(30);
    expect(spy.mock.calls.filter(([sql]) => perDocSql(sql)).length).toBe(0);
    expect(spy.mock.calls.filter(([sql]) => batchSql(sql)).length).toBe(1);
    spy.mockRestore();
  });

  it("freshStateVectors equals the per-doc freshness rule", async () => {
    const ids: string[] = [];
    const expected = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const doc = await seedNote(vault, null, `f${i}.md`, owner.userId);
      ids.push(doc);
      const d = new Y.Doc();
      d.getText("content").insert(0, `x${i}`);
      await appendUpdate(doc, Y.encodeStateAsUpdate(d));
      if (i % 3 === 0) continue; // never cached
      await loadDocDiff(doc, null);
      if (i % 3 === 1) {
        expected.add(doc);
        continue;
      }
      const sv = Y.encodeStateVector(d);
      d.getText("content").insert(0, "more");
      await appendUpdate(doc, Y.encodeStateAsUpdate(d, sv)); // stale now
    }
    const got = await freshStateVectors([...ids, "missing-id"]);
    expect(new Set(got.keys())).toEqual(expected);
  });
});
