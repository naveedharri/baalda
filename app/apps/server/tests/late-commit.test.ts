// SPDX-License-Identifier: Apache-2.0
//
// An update takes its id when its insert starts and is visible only once it
// commits, so a lower id can appear after a higher one was already read (#471).
import { randomBytes } from "node:crypto";
import type pg from "pg";
import * as Y from "yjs";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import type { DocCrypto } from "../src/crypto/doc-crypto.js";
import {
  appendFirstUpdates,
  appendUpdate,
  compact,
  countUpdates,
  freshStateVectors,
  loadDocDiff,
  loadDocState,
  type Queryable,
} from "../src/yjs/persistence.js";
import { resetDb } from "./helpers/db.js";
import { seedMember, seedNote, seedOrg, seedUser, seedVault } from "./helpers/seed.js";

/** One person's own edit, as the update their device sends. */
function editBy(text: string): Uint8Array {
  const d = new Y.Doc();
  d.getText("content").insert(0, text);
  const u = Y.encodeStateAsUpdate(d);
  d.destroy();
  return u;
}

function textOf(state: Uint8Array | null): string {
  const d = new Y.Doc();
  if (state) Y.applyUpdate(d, state);
  const t = d.getText("content").toString();
  d.destroy();
  return t;
}

/** The app's own append, held open: its id is taken, nothing is visible yet. */
async function heldAppend(docId: string, update: Uint8Array, crypto?: DocCrypto): Promise<() => Promise<void>> {
  const client = await pool.connect();
  await client.query("BEGIN");
  await appendUpdate(docId, update, { query: client.query.bind(client) } as unknown as Queryable, 1000, crypto);
  return async () => {
    await client.query("COMMIT");
    client.release();
  };
}

/** The pool, running `then` once, right before the first snapshot write. */
function poolWith(then: () => Promise<void>): Queryable {
  let ran = false;
  return {
    query: pool.query.bind(pool),
    connect: async () => {
      const client = await pool.connect();
      return {
        query: async (sql: string, args?: unknown[]) => {
          if (!ran && sql.includes("INSERT INTO doc_snapshots")) {
            ran = true;
            await then();
          }
          return client.query(sql, args);
        },
        release: () => client.release(),
      } as unknown as pg.PoolClient;
    },
  } as unknown as Queryable;
}

let vaultId = "";
let docId = "";

describe("an update that commits after a higher id was read", () => {
  beforeEach(async () => {
    await resetDb();
    const org = await seedOrg("Late", "late-commit");
    const user = await seedUser("late@commit.test");
    await seedMember(org, user, "owner");
    vaultId = await seedVault(org);
    docId = await seedNote(vaultId, null, "late.md", user);
  });
  afterAll(async () => {
    await pool.end();
  });

  async function keyed(): Promise<DocCrypto> {
    const key = randomBytes(32);
    await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, makeVkCheck(key, vaultId)]);
    return { vaultId, key, generation: 1 };
  }

  for (const kind of ["plain", "sealed", "converting"] as const) {
    it(`compaction keeps it (${kind})`, async () => {
      // "converting": the note still holds text stored before its vault had a key.
      if (kind === "converting") await appendUpdate(docId, editBy("[first]"), pool, 1000);
      const crypto = kind === "plain" ? undefined : await keyed();
      const commitLate = await heldAppend(docId, editBy("[late]"), crypto);
      await appendUpdate(docId, editBy("[early]"), pool, 1000, crypto);

      await compact(docId, poolWith(commitLate), crypto);
      const all = kind === "converting" ? ["[early]", "[first]", "[late]"] : ["[early]", "[late]"];
      for (const t of all) expect(textOf(await loadDocState(docId, pool, crypto))).toContain(t);
      // Exactly the late one is left over (beside the old text a converting note keeps).
      expect(await countUpdates(docId)).toBe(kind === "converting" ? 2 : 1);

      // Folded in with the next edit, and still there.
      await appendUpdate(docId, editBy("[next]"), pool, 1000, crypto);
      await compact(docId, pool, crypto);
      expect(await countUpdates(docId)).toBe(kind === "converting" ? 1 : 0);
      for (const t of [...all, "[next]"]) expect(textOf(await loadDocState(docId, pool, crypto))).toContain(t);
    });
  }

  it("a device that connects again is sent it", async () => {
    const commitLate = await heldAppend(docId, editBy("[late]"));
    await appendUpdate(docId, editBy("[early]"), pool, 1000);
    const device = new Y.Doc();
    Y.applyUpdate(device, (await loadDocDiff(docId, Y.encodeStateVector(device)))!.update);
    expect((await freshStateVectors([docId])).has(docId)).toBe(true);
    await commitLate();

    expect((await freshStateVectors([docId])).has(docId)).toBe(false);
    const diff = (await loadDocDiff(docId, Y.encodeStateVector(device)))!;
    expect(diff.upToDate).toBe(false);
    Y.applyUpdate(device, diff.update);
    expect(device.getText("content").toString()).toContain("[late]");
    // And the answer is remembered again.
    expect((await freshStateVectors([docId])).has(docId)).toBe(true);
    device.destroy();
  });

  describe("a new note's first text", () => {
    /** What a device holding everything the note says would name. */
    async function truth(crypto?: DocCrypto): Promise<Uint8Array> {
      return Y.encodeStateVectorFromUpdate((await loadDocState(docId, pool, crypto))!);
    }

    for (const kind of ["plain", "sealed"] as const) {
      it(`is remembered with it, and only until the next write (${kind})`, async () => {
        const crypto = kind === "sealed" ? await keyed() : undefined;
        expect(await appendFirstUpdates([{ docId, update: editBy("[first]") }], pool, crypto)).toEqual(new Set([docId]));
        const sv = (await freshStateVectors([docId])).get(docId);
        expect(sv).toEqual(await truth(crypto));
        await appendUpdate(docId, editBy("[next]"), pool, 1000, crypto);
        expect((await freshStateVectors([docId])).has(docId)).toBe(false);
        // Not a first text any more: nothing is written, nothing remembered.
        expect((await appendFirstUpdates([{ docId, update: editBy("[again]") }], pool, crypto)).size).toBe(0);
        expect((await freshStateVectors([docId])).has(docId)).toBe(false);
      });
    }

    it("is not trusted when others were compacted while it was being saved", async () => {
      const client = await pool.connect();
      await client.query("BEGIN");
      await appendFirstUpdates([{ docId, update: editBy("[mine]") }], { query: client.query.bind(client) } as unknown as Queryable);
      await appendUpdate(docId, editBy("[theirs]"), pool, 1000);
      await compact(docId, pool);
      await client.query("COMMIT");
      client.release();

      expect(await countUpdates(docId)).toBe(1);
      expect((await freshStateVectors([docId])).has(docId)).toBe(false);
      const mine = Y.encodeStateVectorFromUpdate(editBy("[mine]"));
      const diff = (await loadDocDiff(docId, mine))!;
      expect(diff.upToDate).toBe(false);
      expect(textOf(diff.update)).toContain("[theirs]");
      // The full answer is remembered from here on.
      expect((await freshStateVectors([docId])).get(docId)).toEqual(await truth());
    });
  });

  it("a remembered answer from before the count was kept is still used", async () => {
    await appendUpdate(docId, editBy("[one]"), pool, 1000);
    await loadDocDiff(docId, new Uint8Array([0]));
    await pool.query("UPDATE doc_state_vectors SET upto_count = NULL WHERE doc_id = $1", [docId]);
    expect((await freshStateVectors([docId])).has(docId)).toBe(true);
  });
});
