// SPDX-License-Identifier: Apache-2.0
//
// `ready.empty` in full mode now comes from the connect backfill's own reads
// (a doc read as "no state at all") instead of a second probe over the whole
// readable set. Pinned against the probe itself (`listEmptyDocs`, the plain
// definition: a live readable note with no update and no snapshot) on
// generated vaults: notes with updates, with only a snapshot, with nothing;
// files; deleted notes; manifests that are current, stale or absent; reads
// that fail (the probe answers those).
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { VaultChannel } from "../src/sync/vault-channel.js";
import { InMemoryPubSub } from "../src/sync/pubsub.js";
import { mintVaultToken } from "../src/tokens/vault-token.js";
import { pool } from "../src/db/pool.js";
import { appendUpdate, freshStateVectors, listEmptyDocs, loadDocDiff, rankEmptyIds } from "../src/yjs/persistence.js";
import { listReadableDocsInVault } from "../src/permissions/vault-docs.js";
import { resetDb } from "./helpers/db.js";
import { seedFile, seedMember, seedNote, seedOrg, seedUser, seedVault } from "./helpers/seed.js";

class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: Array<{ text?: unknown; bytes?: Uint8Array }> = [];
  send(data: unknown, opts?: { binary?: boolean }): void {
    if (opts?.binary) this.sent.push({ bytes: data as Uint8Array });
    else this.sent.push({ text: JSON.parse(data as string) });
  }
  close(): void {
    this.readyState = 3;
    this.emit("close");
  }
  controls(): Array<Record<string, unknown>> {
    return this.sent.filter((s) => s.text).map((s) => s.text as Record<string, unknown>);
  }
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const svOf = (doc: Y.Doc) => Buffer.from(Y.encodeStateVector(doc)).toString("base64");

async function readyFrame(
  userId: string,
  vaultId: string,
  manifest: Record<string, string>,
  failing: Set<string>,
  mode?: "live-only",
): Promise<Record<string, unknown>> {
  const channel = new VaultChannel({
    pubsub: new InMemoryPubSub(),
    freshVectors: freshStateVectors,
    loadDiff: async (docId, ...rest) => {
      if (failing.has(docId)) throw new Error("read failed");
      return loadDocDiff(docId, ...rest);
    },
  });
  const ws = new FakeWs();
  channel.handleConnection(ws as never);
  const token = await mintVaultToken({ userId, vaultId });
  ws.emit("message", Buffer.from(JSON.stringify({ t: "hello", token, manifest, ...(mode ? { mode } : {}) })), false);
  const start = Date.now();
  while (!ws.controls().some((c) => c.t === "ready")) {
    if (Date.now() - start > 8000) throw new Error("no ready");
    await new Promise((r) => setTimeout(r, 15));
  }
  ws.close();
  return ws.controls().find((c) => c.t === "ready")!;
}

describe("ready.empty from the backfill agrees with the probe", () => {
  beforeEach(async () => {
    await resetDb();
  });
  afterAll(async () => {
    await pool.end();
  });

  for (const seed of [21, 22, 23, 24, 25]) {
    it(`seed ${seed}`, async () => {
      const r = rng(seed);
      const org = await seedOrg("Empty", `empty-${seed}-${randomUUID()}`);
      const owner = await seedUser(`o-${seed}-${randomUUID()}@t.dev`);
      await seedMember(org, owner, "owner");
      await pool.query(
        "INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission) VALUES ($1, $2, 'vault', $2, 'user', $3, 'edit')",
        [randomUUID(), org, owner],
      );
      const vault = await seedVault(org);
      const manifest: Record<string, string> = {};
      const failing = new Set<string>();
      const n = 10 + Math.floor(r() * 25);
      for (let i = 0; i < n; i++) {
        const id = await seedNote(vault, null, `n${i}.md`, owner);
        const kind = r();
        const doc = new Y.Doc();
        if (kind < 0.35) {
          // nothing stored
        } else {
          doc.getText("content").insert(0, `text ${i}`);
          // Compacted to a snapshot only, or left in the log.
          await appendUpdate(id, Y.encodeStateAsUpdate(doc), pool, kind < 0.6 ? 1 : 1000);
        }
        const m = r();
        if (m < 0.3) manifest[id] = svOf(doc);
        else if (m < 0.5) manifest[id] = svOf(new Y.Doc());
        if (r() < 0.15) failing.add(id);
        if (r() < 0.1) await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
        doc.destroy();
      }
      for (let i = 0; i < 3; i++) await seedFile(vault, null, `f${i}.pdf`);
      const readable = await listReadableDocsInVault(owner, vault);
      const want = (await listEmptyDocs([...readable])).empty;
      const ready = await readyFrame(owner, vault, manifest, failing);
      expect([...((ready.empty as string[] | undefined) ?? [])].sort()).toEqual([...want].sort());
      expect(ready.emptyTruncated).toBeUndefined();
      // live-only mode still asks the probe for everything.
      const live = await readyFrame(owner, vault, manifest, new Set(), "live-only");
      expect([...((live.empty as string[] | undefined) ?? [])].sort()).toEqual([...want].sort());
    });
  }

  it("the ranking past the cap is the probe's, for any cap and day", async () => {
    const org = await seedOrg("Rank", `rank-${randomUUID()}`);
    const vault = await seedVault(org);
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) ids.push(await seedNote(vault, null, `r${i}.md`));
    for (const cap of [1, 5, 17, 39, 40, 100]) {
      for (const day of ["2026-12-13", "2026-12-14", "2027-01-01"]) {
        expect(rankEmptyIds(ids, cap, day)).toEqual(await listEmptyDocs(ids, pool, cap, day));
      }
    }
  });
});
