// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { appendUpdate, compact, loadDocState, resetDocCrdt } from "../src/yjs/persistence.js";
import { captureCheckpoint, readVaultStructure } from "../src/versions/checkpoints.js";
import { sha256Hex } from "../src/versions/capture.js";
import { resetDb } from "./helpers/db.js";
import { seedNote, seedOrg, seedVault } from "./helpers/seed.js";

/**
 * Incremental daily checkpoints (2026-12 load test): a note whose stored
 * history has not moved keeps the previous checkpoint's text instead of being
 * read again. The rule it must keep is the plain one: every checkpoint holds,
 * for each live note, exactly the text a full read gives at capture time (the
 * live session's text when the note is open), and no row for a note the
 * server has no content for. Checked against that definition AND against a
 * full (non-incremental) capture taken right after, over generated histories
 * of edits, compactions, resets, open sessions, new and deleted notes.
 */

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

afterAll(async () => {
  await pool.end();
});

/** A database-backed writer, like production for notes nobody has open. */
function dbWriter(live: Map<string, string>, incremental: boolean) {
  const peeks: string[] = [];
  const writer = {
    peeks,
    async peekContent(_vaultId: string, docId: string): Promise<string | null> {
      peeks.push(docId);
      if (live.has(docId)) return live.get(docId)!;
      const state = await loadDocState(docId, pool);
      if (!state) return null;
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, state);
        return doc.getText("content").toString();
      } finally {
        doc.destroy();
      }
    },
    ...(incremental ? { isLive: (_v: string, docId: string) => live.has(docId) } : {}),
  };
  return writer;
}

async function storedText(docId: string): Promise<string | null> {
  const state = await loadDocState(docId, pool);
  if (!state) return null;
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const t = doc.getText("content").toString();
  doc.destroy();
  return t;
}

async function checkpointDocs(id: string): Promise<Map<string, string>> {
  const { rows } = await pool.query<{ doc_id: string; content: string }>(
    `SELECT d.doc_id, t.content
       FROM vault_checkpoint_docs d JOIN note_texts t ON t.doc_id = d.doc_id AND t.sha256 = d.sha256
      WHERE d.checkpoint_id = $1`,
    [id],
  );
  return new Map(rows.map((r) => [r.doc_id, r.content]));
}

const words = ["alpha", "beta", "gamma", "delta", "echo", "fox", "golf", "hotel", "\n", "# ", "- [ ] "];

describe("incremental checkpoints", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it.each([3, 7, 11, 19, 42])("every checkpoint equals a full read (seed %i)", async (seed) => {
    const r = rng(seed);
    const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
    const text = () => Array.from({ length: 1 + Math.floor(r() * 6) }, () => pick(words)).join(" ");
    const org = await seedOrg("Inc", `inc-${randomUUID().slice(0, 8)}`);
    const vault = await seedVault(org);
    const docs = new Map<string, Y.Doc>();
    const live = new Map<string, string>();
    const deleted = new Set<string>();

    const edit = async (id: string) => {
      let doc = docs.get(id);
      if (!doc) {
        doc = new Y.Doc();
        const state = await loadDocState(id, pool);
        if (state) Y.applyUpdate(doc, state);
        docs.set(id, doc);
      }
      const before = Y.encodeStateVector(doc);
      const t = doc.getText("content");
      if (t.length > 0 && r() < 0.4) t.delete(Math.floor(r() * t.length), 1 + Math.floor(r() * 4));
      else t.insert(Math.floor(r() * (t.length + 1)), text());
      await appendUpdate(id, Y.encodeStateAsUpdate(doc, before), pool, 1_000_000);
    };

    const folders: (string | null)[] = [null];
    for (let i = 0; i < 6; i++) {
      const parent = pick(folders);
      const name = pick(["Á", "b", "Zeta", "ü \"q\"", "a/b", "日本"]) + i;
      const { rows } = await pool.query<{ path: string }>("SELECT path FROM folders WHERE id = $1", [parent]);
      const path = (rows[0] ? rows[0].path + "/" : "") + name;
      const fid = randomUUID();
      await pool.query(
        "INSERT INTO folders (id, vault_id, parent_id, name, path, sort) VALUES ($1, $2, $3, $4, $5, $6)",
        [fid, vault, parent, name, path, Math.floor(r() * 5)],
      );
      folders.push(fid);
    }
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) {
      const folder = pick(folders);
      const { rows } = await pool.query<{ path: string }>("SELECT path FROM folders WHERE id = $1", [folder]);
      const id = await seedNote(vault, folder, (rows[0] ? rows[0].path + "/" : "") + pick(["n", "Ñ", "z", "\\t"]) + i + ".md");
      ids.push(id);
      if (r() < 0.8) await edit(id); // the rest stay without content
    }

    for (let round = 0; round < 7; round++) {
      const quiet = round === 3; // nothing moves: only open notes may be read
      if (!quiet) {
        for (const id of ids) {
          if (deleted.has(id)) continue;
          const roll = r();
          if (roll < 0.25) await edit(id);
          else if (roll < 0.32) await compact(id, pool);
          else if (roll < 0.38) {
            // Sometimes the SAME text again: only the reset itself moved.
            const current = (await storedText(id)) ?? "";
            await resetDocCrdt(id, r() < 0.5 ? current : text(), pool);
            docs.get(id)?.destroy();
            docs.delete(id);
          } else if (roll < 0.44) live.set(id, text());
          else if (roll < 0.5) live.delete(id);
          else if (roll < 0.52) {
            await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
            deleted.add(id);
            live.delete(id);
          }
        }
        if (r() < 0.5) {
          const id = await seedNote(vault, null, `new-${round}.md`);
          ids.push(id);
          if (r() < 0.5) await edit(id);
        }
      }

      const inc = dbWriter(live, true);
      const made = await captureCheckpoint({ db: pool, docWriter: inc, vaultId: vault, kind: "manual" });
      if (quiet) expect(new Set(inc.peeks)).toEqual(new Set([...live.keys()].filter((id) => !deleted.has(id))));

      // The structure Postgres built is what `readVaultStructure` reads.
      const same = await pool.query<{ same: boolean }>(
        "SELECT structure - 'carriedPreShrink' = $2::jsonb AS same FROM vault_checkpoints WHERE id = $1",
        [made.id, JSON.stringify(await readVaultStructure(pool, vault))],
      );
      expect(same.rows[0]?.same).toBe(true);

      // The plain definition.
      const expected = new Map<string, string>();
      for (const id of ids) {
        if (deleted.has(id)) continue;
        const t = live.has(id) ? live.get(id)! : await storedText(id);
        if (t !== null) expected.set(id, t);
      }
      const got = await checkpointDocs(made.id);
      expect(got).toEqual(expected);
      expect(made.noteCount).toBe(expected.size);

      // And a full capture right after agrees.
      const full = await captureCheckpoint({ db: pool, docWriter: dbWriter(live, false), vaultId: vault, kind: "manual" });
      expect(await checkpointDocs(full.id)).toEqual(got);
      for (const t of got.values()) expect(sha256Hex(t)).toMatch(/^[0-9a-f]{64}$/);
      // Out of the way again, so the next incremental capture builds on this one.
      await pool.query("DELETE FROM vault_checkpoints WHERE id = $1", [full.id]);
    }
    for (const d of docs.values()) d.destroy();
  });

  it("an unchanged vault is not read again", async () => {
    const org = await seedOrg("Inc", `inc-${randomUUID().slice(0, 8)}`);
    const vault = await seedVault(org);
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      const id = await seedNote(vault, null, `n${i}.md`);
      const doc = new Y.Doc();
      doc.getText("content").insert(0, `note ${i}`);
      await appendUpdate(id, Y.encodeStateAsUpdate(doc), pool, 1_000_000);
      doc.destroy();
      ids.push(id);
    }
    const first = dbWriter(new Map(), true);
    await captureCheckpoint({ db: pool, docWriter: first, vaultId: vault, kind: "manual" });
    expect(first.peeks.length).toBe(20);
    const second = dbWriter(new Map(), true);
    const made = await captureCheckpoint({ db: pool, docWriter: second, vaultId: vault, kind: "manual" });
    expect(second.peeks).toEqual([]);
    expect(made.noteCount).toBe(20);
  });
});
