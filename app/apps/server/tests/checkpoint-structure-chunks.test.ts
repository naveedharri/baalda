import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { captureCheckpoint, pruneCheckpoints, readVaultStructure } from "../src/versions/checkpoints.js";
import { RevertTooLargeError, revertVaultToCheckpoint, setRevertMaxEntriesForTests } from "../src/versions/revert.js";
import {
  CHUNK_MAX,
  CHUNK_TARGET,
  checkpointNoteIds,
  checkpointStructureSize,
  isBoundary,
  readCheckpointStructure,
  sweepStructureChunks,
} from "../src/versions/structure-chunks.js";
import { resetDb } from "./helpers/db.js";
import { signUp } from "./helpers/auth.js";
import { seedFolder, seedNote, seedOrg, seedVault } from "./helpers/seed.js";

/**
 * A checkpoint's structure as shared pieces (migration 113). The plain
 * definition is `readVaultStructure`: the live notes and folders at capture
 * time, in byte order. Every capture must read back exactly that, and a quiet
 * vault's next capture must store almost nothing new.
 */

const emptyWriter = { peekContent: async () => null, isLive: () => false };

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
    return (s & 0xffffff) / 0x1000000;
  };
}

const NAMES = ["Notes", "notes", "Été", "e\u0301te", "a b", "Z", "_x", "日本", "emoji 🎉", "x.y", "Ä", "zz"];

async function piecesOf(checkpointId: string): Promise<string[]> {
  const { rows } = await pool.query<{ hash: string }>(
    "SELECT hash FROM vault_checkpoint_chunks WHERE checkpoint_id = $1 ORDER BY seq",
    [checkpointId],
  );
  return rows.map((r) => r.hash);
}

/** n live notes and n/3 folders inserted in bulk (fast), ids random. */
async function bulkVault(vault: string, n: number): Promise<void> {
  await pool.query(
    `INSERT INTO folders (id, vault_id, parent_id, name, path, sort)
     SELECT gen_random_uuid()::text, $1, NULL, 'f' || g, 'f' || lpad(g::text, 6, '0'), g
       FROM generate_series(1, $2) g`,
    [vault, Math.floor(n / 3)],
  );
  await pool.query(
    `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id)
     SELECT x.id, $1, NULL, 'n' || x.g, 'note-' || lpad(x.g::text, 6, '0') || '.md', x.id
       FROM (SELECT gen_random_uuid()::text AS id, g FROM generate_series(1, $2) g) x`,
    [vault, n],
  );
}

describe("checkpoint structure pieces", () => {
  let org: string;
  let vault: string;

  beforeEach(async () => {
    await resetDb();
    org = await seedOrg("Pieces", `pieces-${randomUUID().slice(0, 8)}`);
    vault = await seedVault(org);
  });
  afterAll(async () => {
    await pool.end();
  });

  for (const seed of [1, 7, 13, 29, 101]) {
    it(`reads back exactly the live structure (seed ${seed})`, async () => {
      const r = rng(seed);
      const folders: Array<{ id: string; path: string }> = [];
      const notes: string[] = [];
      for (let round = 0; round < 4; round++) {
        for (let i = 0; i < 6; i++) {
          const parent = folders.length && r() < 0.6 ? folders[Math.floor(r() * folders.length)] : null;
          const name = NAMES[Math.floor(r() * NAMES.length)] + "-" + round + "-" + i;
          const path = parent ? parent.path + "/" + name : name;
          folders.push({ id: await seedFolder(vault, parent?.id ?? null, name, path), path });
        }
        for (let i = 0; i < 25; i++) {
          const f = folders.length && r() < 0.7 ? folders[Math.floor(r() * folders.length)] : null;
          const p = (f ? f.path + "/" : "") + NAMES[Math.floor(r() * NAMES.length)] + "-" + round + "-" + i + ".md";
          notes.push(await seedNote(vault, f?.id ?? null, p));
        }
        // Moves, renames and deletes between captures.
        for (const id of notes) {
          const x = r();
          if (x < 0.05) await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
          else if (x < 0.12) await pool.query("UPDATE notes SET rel_path = 'moved-' || $2 || '-' || rel_path, title = 'T' || $2 WHERE id = $1 AND deleted_at IS NULL", [id, String(round)]);
        }
        const made = await captureCheckpoint({ db: pool, docWriter: emptyWriter, vaultId: vault, kind: "manual" });
        const live = await readVaultStructure(pool, vault);
        const got = await readCheckpointStructure(pool, made.id);
        expect({ notes: got!.notes, folders: got!.folders }).toEqual(live);
        expect(await checkpointNoteIds(pool, made.id)).toEqual(live.notes.map((n) => n.id));
      }
    });
  }

  it("a quiet day stores almost nothing new; one rename changes one or two pieces", async () => {
    await bulkVault(vault, 6000);
    const a = await captureCheckpoint({ db: pool, docWriter: emptyWriter, vaultId: vault, kind: "manual" });
    const piecesA = await piecesOf(a.id);
    // Really split. Cuts fall at random ids (about one per CHUNK_TARGET), so
    // only the size cap gives a count that holds on every run.
    expect(piecesA.length).toBeGreaterThanOrEqual(Math.ceil(6000 / CHUNK_MAX));
    const before = Number((await pool.query("SELECT count(*) FROM vault_structure_chunks")).rows[0].count);

    const b = await captureCheckpoint({ db: pool, docWriter: emptyWriter, vaultId: vault, kind: "manual" });
    expect(await piecesOf(b.id)).toEqual(piecesA);
    expect(Number((await pool.query("SELECT count(*) FROM vault_structure_chunks")).rows[0].count)).toBe(before);

    await pool.query("UPDATE notes SET rel_path = 'note-003000-renamed.md' WHERE vault_id = $1 AND rel_path = 'note-003000.md'", [vault]);
    const c = await captureCheckpoint({ db: pool, docWriter: emptyWriter, vaultId: vault, kind: "manual" });
    const piecesC = await piecesOf(c.id);
    const fresh = piecesC.filter((h) => !piecesA.includes(h));
    expect(fresh.length).toBeGreaterThan(0);
    expect(fresh.length).toBeLessThanOrEqual(2);
    expect((await readCheckpointStructure(pool, c.id))!.notes).toEqual((await readVaultStructure(pool, vault)).notes);
    // Every earlier checkpoint still reads its own day.
    expect((await readCheckpointStructure(pool, a.id))!.notes.some((n) => n.rel_path === "note-003000.md")).toBe(true);
  });

  it("piece boundaries follow ids, not positions", () => {
    let hits = 0;
    for (let i = 0; i < 100_000; i++) if (isBoundary(randomUUID())) hits++;
    expect(hits).toBeGreaterThan(100_000 / CHUNK_TARGET / 2);
    expect(hits).toBeLessThan((100_000 / CHUNK_TARGET) * 2);
  });

  it("a checkpoint from before the change (one JSONB) still reads", async () => {
    const id = randomUUID();
    const structure = {
      notes: [{ id: "n1", rel_path: "a.md", folder_id: null, title: "a" }],
      folders: [{ id: "f1", parent_id: null, name: "F", path: "F", sort: 0 }],
      carriedPreShrink: ["n1"],
    };
    await pool.query(
      "INSERT INTO vault_checkpoints (id, vault_id, kind, structure) VALUES ($1, $2, 'manual', $3::jsonb)",
      [id, vault, JSON.stringify(structure)],
    );
    expect(await readCheckpointStructure(pool, id)).toEqual(structure);
    expect(await checkpointNoteIds(pool, id)).toEqual(["n1"]);
  });

  it("pieces no checkpoint lists are swept after the grace; shared ones stay", async () => {
    await bulkVault(vault, 3000);
    const a = await captureCheckpoint({ db: pool, docWriter: emptyWriter, vaultId: vault, kind: "manual" });
    await pool.query("UPDATE notes SET rel_path = 'zzz-moved.md' WHERE vault_id = $1 AND rel_path = 'note-000010.md'", [vault]);
    const b = await captureCheckpoint({ db: pool, docWriter: emptyWriter, vaultId: vault, kind: "manual" });
    const onlyA = await piecesOf(a.id);
    const piecesB = await piecesOf(b.id);
    await pool.query("DELETE FROM vault_checkpoints WHERE id = $1", [a.id]);
    expect(await sweepStructureChunks(pool, vault)).toBe(0); // within the grace
    const swept = await sweepStructureChunks(pool, vault, 0);
    expect(swept).toBe(onlyA.filter((h) => !piecesB.includes(h)).length);
    const left = (await pool.query<{ hash: string }>("SELECT hash FROM vault_structure_chunks WHERE vault_id = $1", [vault])).rows.map((r) => r.hash);
    expect(new Set(left)).toEqual(new Set(piecesB));
    expect((await readCheckpointStructure(pool, b.id))!.notes).toEqual((await readVaultStructure(pool, vault)).notes);
  });

  it("the prune sweeps behind it, and a vault delete removes its pieces", async () => {
    await bulkVault(vault, 600);
    for (let i = 0; i < 3; i++) {
      await pool.query("UPDATE notes SET title = title || 'x' WHERE vault_id = $1", [vault]);
      await captureCheckpoint({ db: pool, docWriter: emptyWriter, vaultId: vault, kind: "auto" });
    }
    await pool.query("UPDATE vault_structure_chunks SET touched_at = now() - interval '2 hours'");
    await pruneCheckpoints(pool, vault);
    const { rows } = await pool.query<{ orphans: number }>(
      `SELECT count(*)::int AS orphans FROM vault_structure_chunks k
        WHERE NOT EXISTS (SELECT 1 FROM vault_checkpoint_chunks r WHERE r.hash = k.hash)`,
    );
    expect(rows[0].orphans).toBe(0);
    await pool.query("DELETE FROM vaults WHERE id = $1", [vault]);
    expect(Number((await pool.query("SELECT count(*) FROM vault_structure_chunks")).rows[0].count)).toBe(0);
  });

  it("a revert past the size limit is refused before it changes anything", async () => {
    await bulkVault(vault, 900);
    const made = await captureCheckpoint({ db: pool, docWriter: emptyWriter, vaultId: vault, kind: "manual" });
    expect(await checkpointStructureSize(pool, made.id)).toBe(900 + 300);
    await pool.query("UPDATE notes SET deleted_at = now() WHERE vault_id = $1 AND rel_path = 'note-000001.md'", [vault]);
    const user = (await signUp("big@pieces.test")).userId;
    const writer = { ...emptyWriter, setContent: async () => {} } as never;
    setRevertMaxEntriesForTests(1000);
    try {
      await expect(revertVaultToCheckpoint({ vaultId: vault, checkpointId: made.id, userId: user, docWriter: writer })).rejects.toBeInstanceOf(RevertTooLargeError);
      const gone = await pool.query("SELECT deleted_at FROM notes WHERE vault_id = $1 AND rel_path = 'note-000001.md'", [vault]);
      expect(gone.rows[0].deleted_at).not.toBeNull();
    } finally {
      setRevertMaxEntriesForTests(null);
    }
  });

  it("a revert to a pieces checkpoint brings back a deleted note and folder", async () => {
    const f = await seedFolder(vault, null, "Keep", "Keep");
    const n = await seedNote(vault, f, "Keep/a.md");
    const made = await captureCheckpoint({ db: pool, docWriter: emptyWriter, vaultId: vault, kind: "manual" });
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [n]);
    await pool.query("UPDATE notes SET folder_id = NULL WHERE folder_id = $1", [f]);
    await pool.query("DELETE FROM folders WHERE id = $1", [f]);
    await revertVaultToCheckpoint({
      vaultId: vault,
      checkpointId: made.id,
      userId: (await signUp("reverter@pieces.test")).userId,
      docWriter: { ...emptyWriter, setContent: async () => {} } as never,
    });
    const live = await readVaultStructure(pool, vault);
    expect(live.notes.map((x) => x.id)).toContain(n);
    expect(live.folders.map((x) => x.id)).toContain(f);
  });
});
