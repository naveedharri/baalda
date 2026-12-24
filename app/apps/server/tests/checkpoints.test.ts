import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import {
  MAX_CHECKPOINTS,
  maybeDailyCheckpoint,
  pruneCheckpoints,
  withVaultCheckpointLock,
} from "../src/versions/checkpoints.js";
import { sha256Hex } from "../src/versions/capture.js";
import { effectivePermission } from "../src/permissions/resolver.js";
import { purgeExpiredTrash } from "../src/trash/service.js";
import { recordingAppDeps, type RecordingAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import {
  seedFolder,
  seedMember,
  seedNote,
  seedOrg,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * Vault-wide checkpoints and the vault revert.
 *
 * The revert is the sharp end of the feature: it un-deletes notes (the first
 * `deleted_at = NULL` in the codebase), re-creates folders with their original
 * ids, and rewrites content FORWARD through the doc writer. It is convergent
 * rather than transactional, so "run it twice" is a test, not a hazard.
 */

let rec: RecordingAppDeps;
let app: ReturnType<typeof createApp>;

function api(user: TestUser | null, path: string, init: RequestInit = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
  return app.fetch(new Request(`http://local${path}`, { ...init, headers }));
}

async function seedCheckpoint(
  vaultId: string,
  kind: "auto" | "manual",
  createdAt: string,
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO vault_checkpoints (id, vault_id, kind, label, created_at, structure)
     VALUES ($1, $2, $3, $4, $5, '{}'::jsonb)`,
    [id, vaultId, kind, `${kind}@${createdAt}`, createdAt],
  );
  return id;
}

async function checkpointIds(vaultId: string): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM vault_checkpoints WHERE vault_id = $1 ORDER BY created_at ASC",
    [vaultId],
  );
  return rows.map((r) => r.id);
}

describe("vault checkpoints", () => {
  beforeEach(async () => {
    await resetDb();
    rec = recordingAppDeps();
    app = createApp(rec.deps);
  });
  afterAll(async () => {
    await pool.end();
  });

  // ── CRUD + gates ─────────────────────────────────────────────────────────

  it("owner creates a checkpoint of every note; members can list it", async () => {
    const owner = await signUp("cp-owner@t.com");
    const member = await signUp("cp-member@t.com");
    const org = await seedOrg("Acme", "acme-c1");
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, member.userId, "member");
    const vault = await seedVault(org);
    // Shared: a whole-vault revert needs whole-vault read, which the role alone
    // no longer confers (a Private vault scopes owners too).
    await seedVaultGrant(org, "edit");
    const a = await seedNote(vault, null, "a.md", owner.userId);
    const b = await seedNote(vault, null, "b.md", owner.userId);
    rec.docWriter.store.set(a, "alpha");
    rec.docWriter.store.set(b, "beta");

    const res = await api(owner, `/api/vaults/${vault}/checkpoints`, {
      method: "POST",
      body: JSON.stringify({ label: "Before the big refactor" }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; kind: string; noteCount: number };
    expect(created.kind).toBe("manual");
    expect(created.noteCount).toBe(2);

    // Labels and note counts are about the whole vault: not a member's to see.
    expect((await api(member, `/api/vaults/${vault}/checkpoints`)).status).toBe(403);
    const list = await api(owner, `/api/vaults/${vault}/checkpoints`);
    expect(list.status).toBe(200);
    const body = (await list.json()) as {
      checkpoints: Array<Record<string, unknown>>;
    };
    expect(body.checkpoints).toHaveLength(1);
    expect(body.checkpoints[0]).toMatchObject({
      id: created.id,
      kind: "manual",
      label: "Before the big refactor",
      createdBy: owner.userId,
      createdByName: "cp-owner",
      noteCount: 2,
    });
    // Bodies never ride a listing.
    expect(JSON.stringify(body)).not.toContain("alpha");
  });

  it("refuses a whole-vault revert in a Private vault, even for the owner", async () => {
    // The role is not vault-wide read any more, and this rewrites every note at
    // once. Reverting from a seat that can see only some of them would restore
    // the structure whole and the contents partially — worse than refusing.
    const owner = await signUp("p-owner@t.com");
    const org = await seedOrg("Acme", "acme-c-private");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org); // no grant == Private
    await seedNote(vault, null, "n.md", owner.userId);

    const created = await api(owner, `/api/vaults/${vault}/checkpoints`, {
      method: "POST",
      body: "{}",
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    const res = await api(owner, `/api/vaults/${vault}/checkpoints/${id}/revert`, {
      method: "POST",
    });
    expect(res.status).toBe(403);
    expect((await res.json()) as unknown).toMatchObject({ code: "no_vault_wide_access" });
  });

  it("gates create/delete/revert to owner+admin, and shuts members out", async () => {
    const owner = await signUp("g-owner@t.com");
    const admin = await signUp("g-admin@t.com");
    const member = await signUp("g-member@t.com");
    const outsider = await signUp("g-out@t.com");
    const org = await seedOrg("Acme", "acme-c2");
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, admin.userId, "admin");
    await seedMember(org, member.userId, "member");
    const vault = await seedVault(org);
    // Shared: a whole-vault revert needs whole-vault read, which the role alone
    // no longer confers (a Private vault scopes owners too).
    await seedVaultGrant(org, "edit");

    expect(
      (await api(member, `/api/vaults/${vault}/checkpoints`, { method: "POST", body: "{}" }))
        .status,
    ).toBe(403);
    expect((await api(outsider, `/api/vaults/${vault}/checkpoints`)).status).toBe(403);
    expect((await api(owner, "/api/vaults/no-such-vault/checkpoints")).status).toBe(404);
    expect((await api(null, `/api/vaults/${vault}/checkpoints`)).status).toBe(401);

    const created = await api(admin, `/api/vaults/${vault}/checkpoints`, {
      method: "POST",
      body: "{}",
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    // Revert is the recovery half of an action admins can already take, so it
    // matches create/delete: owner OR admin. A team whose owner is away used to
    // be able to take checkpoints and not use them.
    expect(
      (await api(member, `/api/vaults/${vault}/checkpoints/${id}/revert`, { method: "POST" }))
        .status,
    ).toBe(403);
    expect(
      (await api(outsider, `/api/vaults/${vault}/checkpoints/${id}/revert`, { method: "POST" }))
        .status,
    ).toBe(403);
    expect(
      (await api(admin, `/api/vaults/${vault}/checkpoints/${id}/revert`, { method: "POST" }))
        .status,
    ).toBe(200);
    expect(
      (await api(member, `/api/vaults/${vault}/checkpoints/${id}`, { method: "DELETE" })).status,
    ).toBe(403);
    expect(
      (await api(admin, `/api/vaults/${vault}/checkpoints/${id}`, { method: "DELETE" })).status,
    ).toBe(204);
    expect(
      (await api(admin, `/api/vaults/${vault}/checkpoints/${id}`, { method: "DELETE" })).status,
    ).toBe(404);
  });

  // ── prune ────────────────────────────────────────────────────────────────

  it("prunes the oldest automatic checkpoints first, then the oldest manual ones", async () => {
    const org = await seedOrg("Acme", "acme-c3");
    const vault = await seedVault(org);
    // Shared: a whole-vault revert needs whole-vault read, which the role alone
    // no longer confers (a Private vault scopes owners too).
    await seedVaultGrant(org, "edit");
    const oldAuto = await seedCheckpoint(vault, "auto", "2026-01-01T00:00:00Z");
    const newAuto = await seedCheckpoint(vault, "auto", "2026-01-02T00:00:00Z");
    const m1 = await seedCheckpoint(vault, "manual", "2026-01-03T00:00:00Z");
    const m2 = await seedCheckpoint(vault, "manual", "2026-01-04T00:00:00Z");
    const m3 = await seedCheckpoint(vault, "manual", "2026-01-05T00:00:00Z");
    const m4 = await seedCheckpoint(vault, "manual", "2026-01-06T00:00:00Z");

    expect(await pruneCheckpoints(pool, vault)).toEqual([oldAuto]);
    expect(await checkpointIds(vault)).toEqual([newAuto, m1, m2, m3, m4]);

    // No autos left: the oldest manual goes instead.
    const m5 = await seedCheckpoint(vault, "manual", "2026-01-07T00:00:00Z");
    await pool.query("DELETE FROM vault_checkpoints WHERE id = $1", [newAuto]);
    const m6 = await seedCheckpoint(vault, "manual", "2026-01-08T00:00:00Z");
    expect(await pruneCheckpoints(pool, vault)).toEqual([m1]);
    expect(await checkpointIds(vault)).toEqual([m2, m3, m4, m5, m6]);
  });

  it("never prunes a checkpoint that is mid-flight", async () => {
    const org = await seedOrg("Acme", "acme-c4");
    const vault = await seedVault(org);
    // Shared: a whole-vault revert needs whole-vault read, which the role alone
    // no longer confers (a Private vault scopes owners too).
    await seedVaultGrant(org, "edit");
    const target = await seedCheckpoint(vault, "auto", "2026-01-01T00:00:00Z");
    const second = await seedCheckpoint(vault, "auto", "2026-01-02T00:00:00Z");
    for (let i = 3; i <= 7; i++) {
      await seedCheckpoint(vault, "manual", `2026-01-0${i}T00:00:00Z`);
    }

    // 7 rows, 2 over the cap: the two oldest autos would go — but the revert
    // target is being restored right now, so the prune has to skip it.
    const pruned = await pruneCheckpoints(pool, vault, [target]);
    expect(pruned).toContain(second);
    expect(pruned).not.toContain(target);
    expect(await checkpointIds(vault)).toContain(target);
    expect(await checkpointIds(vault)).toHaveLength(MAX_CHECKPOINTS);
  });

  // ── lazy daily capture ───────────────────────────────────────────────────

  it("takes the daily checkpoint once, and not again within the day", async () => {
    const org = await seedOrg("Acme", "acme-c5");
    const vault = await seedVault(org);
    // Shared: a whole-vault revert needs whole-vault read, which the role alone
    // no longer confers (a Private vault scopes owners too).
    await seedVaultGrant(org, "edit");
    const docId = await seedNote(vault, null, "n.md");
    rec.docWriter.store.set(docId, "daily");

    const first = await maybeDailyCheckpoint({ vaultId: vault, docWriter: rec.docWriter });
    expect(first?.noteCount).toBe(1);
    const second = await maybeDailyCheckpoint({ vaultId: vault, docWriter: rec.docWriter });
    expect(second).toBeNull();

    // A day later it is due again.
    await pool.query(
      "UPDATE vault_checkpoints SET created_at = now() - interval '25 hours' WHERE vault_id = $1",
      [vault],
    );
    expect(await maybeDailyCheckpoint({ vaultId: vault, docWriter: rec.docWriter })).not.toBeNull();
    expect(await checkpointIds(vault)).toHaveLength(2);
  });

  it("two simultaneous daily checks produce ONE checkpoint (advisory lock)", async () => {
    const org = await seedOrg("Acme", "acme-c6");
    const vault = await seedVault(org);
    // Shared: a whole-vault revert needs whole-vault read, which the role alone
    // no longer confers (a Private vault scopes owners too).
    await seedVaultGrant(org, "edit");
    const docId = await seedNote(vault, null, "n.md");
    rec.docWriter.store.set(docId, "stampede");

    const [a, b] = await Promise.all([
      maybeDailyCheckpoint({ vaultId: vault, docWriter: rec.docWriter }),
      maybeDailyCheckpoint({ vaultId: vault, docWriter: rec.docWriter }),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(await checkpointIds(vault)).toHaveLength(1);
  });

  it("409s a manual create while the vault's lock is held", async () => {
    const owner = await signUp("busy@t.com");
    const org = await seedOrg("Acme", "acme-c7");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    // Shared: a whole-vault revert needs whole-vault read, which the role alone
    // no longer confers (a Private vault scopes owners too).
    await seedVaultGrant(org, "edit");

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding = withVaultCheckpointLock(vault, async () => {
      await held;
    });
    // Give the lock holder a moment to actually take it.
    await new Promise((r) => setTimeout(r, 50));

    const res = await api(owner, `/api/vaults/${vault}/checkpoints`, {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(409);

    release();
    await holding;
    expect((await api(owner, `/api/vaults/${vault}/checkpoints`, { method: "POST", body: "{}" }))
      .status).toBe(201);
  });

  // ── vault revert ─────────────────────────────────────────────────────────

  it("restores content, un-deletes notes, re-creates folders and tombstones new ones", async () => {
    const owner = await signUp("rv-owner@t.com");
    const org = await seedOrg("Acme", "acme-c8");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    // Shared: a whole-vault revert needs whole-vault read, which the role alone
    // no longer confers (a Private vault scopes owners too).
    await seedVaultGrant(org, "edit");
    const folder = await seedFolder(vault, null, "Docs", "Docs");
    const kept = await seedNote(vault, folder, "Docs/kept.md", owner.userId);
    const removed = await seedNote(vault, null, "gone.md", owner.userId);
    rec.docWriter.store.set(kept, "original body");
    rec.docWriter.store.set(removed, "will be deleted");

    const create = await api(owner, `/api/vaults/${vault}/checkpoints`, {
      method: "POST",
      body: JSON.stringify({ label: "good state" }),
    });
    const checkpoint = (await create.json()) as { id: string };

    // …then the vault drifts: a rewrite, a delete, a folder removal, a new note.
    rec.docWriter.store.set(kept, "a bad rewrite");
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [removed]);
    await pool.query("DELETE FROM folders WHERE id = $1", [folder]); // notes.folder_id → NULL
    const fresh = await seedNote(vault, null, "fresh.md", owner.userId);
    rec.registryBroadcasts.length = 0;

    const res = await api(owner, `/api/vaults/${vault}/checkpoints/${checkpoint.id}/revert`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    const result = (await res.json()) as {
      ok: boolean;
      docsChanged: number;
      docsRestored: number;
      docsDeleted: number;
      foldersCreated: number;
      preRevertCheckpointId: string;
    };
    expect(result).toMatchObject({
      ok: true,
      docsChanged: 1,
      docsRestored: 1,
      docsDeleted: 1,
      foldersCreated: 1,
    });
    expect(result.preRevertCheckpointId).toBeTypeOf("string");

    // Content came back as a FORWARD write, attributed to the reverter.
    expect(rec.docWriter.store.get(kept)).toBe("original body");
    expect(rec.docWriter.writes.at(-1)).toMatchObject({
      docId: kept,
      actor: { userId: owner.userId },
    });

    const { rows } = await pool.query<{
      id: string;
      folder_id: string | null;
      rel_path: string;
      deleted_at: Date | null;
      last_edited_by: string | null;
    }>("SELECT id, folder_id, rel_path, deleted_at, last_edited_by FROM notes WHERE vault_id = $1", [
      vault,
    ]);
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(kept)!.deleted_at).toBeNull();
    expect(byId.get(kept)!.folder_id).toBe(folder); // folder re-created with its ORIGINAL id
    expect(byId.get(kept)!.last_edited_by).toBe(owner.userId);
    expect(byId.get(removed)!.deleted_at).toBeNull(); // un-deleted
    expect(byId.get(fresh)!.deleted_at).not.toBeNull(); // created after the checkpoint
    expect(rec.registryBroadcasts).toContainEqual({ vaultId: vault, originId: null });

    // The undo of the revert itself.
    const { rows: pre } = await pool.query<{ kind: string; created_by: string }>(
      "SELECT kind, created_by FROM vault_checkpoints WHERE id = $1",
      [result.preRevertCheckpointId],
    );
    expect(pre[0]).toMatchObject({ kind: "auto", created_by: owner.userId });

    // Convergent: running it again changes nothing.
    const again = await api(owner, `/api/vaults/${vault}/checkpoints/${checkpoint.id}/revert`, {
      method: "POST",
    });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({
      docsChanged: 0,
      docsRestored: 0,
      docsDeleted: 0,
      foldersCreated: 0,
    });
    expect(rec.docWriter.store.get(kept)).toBe("original body");
  });

  it("skips a note whose id a file now uses, and still reverts the rest", async () => {
    const owner = await signUp("rv-shared@t.com");
    const org = await seedOrg("Acme", "acme-shared-id");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    await seedVaultGrant(org, "edit");
    const kept = await seedNote(vault, null, "kept.md", owner.userId);
    const gone = await seedNote(vault, null, "gone.md", owner.userId);
    rec.docWriter.store.set(kept, "original body");
    rec.docWriter.store.set(gone, "old text");
    const create = await api(owner, `/api/vaults/${vault}/checkpoints`, {
      method: "POST",
      body: JSON.stringify({ label: "before" }),
    });
    const checkpoint = (await create.json()) as { id: string };

    // The note row is gone entirely, and a file now has its id.
    rec.docWriter.store.set(kept, "a bad rewrite");
    await pool.query("DELETE FROM notes WHERE id = $1", [gone]);
    await pool.query("INSERT INTO files (id, vault_id, path, created_by) VALUES ($1, $2, 'report.pdf', $3)", [
      gone,
      vault,
      owner.userId,
    ]);

    const res = await api(owner, `/api/vaults/${vault}/checkpoints/${checkpoint.id}/revert`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    expect(rec.docWriter.store.get(kept)).toBe("original body");
    expect((await pool.query("SELECT 1 FROM notes WHERE id = $1", [gone])).rows).toHaveLength(0);
    expect((await pool.query("SELECT path FROM files WHERE id = $1", [gone])).rows[0]?.path).toBe("report.pdf");
  });

  it("brings back a note that was deleted and purged (checkpoint text outlives the purge)", async () => {
    const owner = await signUp("rv-purged@t.com");
    const org = await seedOrg("Acme", "acme-purged");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    await seedVaultGrant(org, "edit");
    const doc = await seedNote(vault, null, "gone.md", owner.userId);
    rec.docWriter.store.set(doc, "words worth keeping");
    // One teammate is kept out of this note.
    const denied = await signUp("rv-denied@t.com");
    await seedMember(org, denied.userId, "member");
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES (gen_random_uuid()::text, $1, 'file', $2, 'user', $3, 'denied')`,
      [org, doc, denied.userId],
    );
    const create = await api(owner, `/api/vaults/${vault}/checkpoints`, {
      method: "POST",
      body: JSON.stringify({ label: "before the delete" }),
    });
    const checkpoint = (await create.json()) as { id: string };

    // Deleted, then purged at once: its CRDT is gone.
    const del = await api(owner, `/api/notes/${doc}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(await purgeExpiredTrash(undefined, pool, [doc])).toEqual([doc]);
    rec.docWriter.store.delete(doc);
    const { rows: texts } = await pool.query("SELECT 1 FROM note_texts WHERE doc_id = $1", [doc]);
    expect(texts.length).toBe(1);

    const res = await api(owner, `/api/vaults/${vault}/checkpoints/${checkpoint.id}/revert`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, docsRestored: 1 });
    // It comes back under a NEW id: a device offline through the delete may
    // still hold the old id's ops, which must never merge into the restore.
    const { rows: live } = await pool.query<{ id: string; created_by: string | null }>(
      "SELECT id, created_by FROM notes WHERE vault_id = $1 AND rel_path = 'gone.md' AND deleted_at IS NULL",
      [vault],
    );
    expect(live).toHaveLength(1);
    expect(live[0].id).not.toBe(doc);
    expect(live[0].created_by).toBe(owner.userId);
    expect(rec.docWriter.store.get(live[0].id)).toBe("words worth keeping");
    expect(rec.docWriter.store.has(doc)).toBe(false);
    const { rows: old } = await pool.query(
      "SELECT deleted_at IS NOT NULL AS deleted, purged_at IS NOT NULL AS purged FROM notes WHERE id = $1",
      [doc],
    );
    expect(old[0]).toEqual({ deleted: true, purged: true });
    // Its per-note access rows came with it.
    const { rows: shares } = await pool.query(
      "SELECT principal_id, permission FROM shares WHERE resource_type = 'file' AND resource_id = $1",
      [live[0].id],
    );
    expect(shares).toEqual([{ principal_id: denied.userId, permission: "denied" }]);
    // Running it again changes nothing: the restored note is already there.
    const again = await api(owner, `/api/vaults/${vault}/checkpoints/${checkpoint.id}/revert`, {
      method: "POST",
    });
    expect(again.status).toBe(200);
    const { rows: liveAgain } = await pool.query(
      "SELECT id FROM notes WHERE vault_id = $1 AND rel_path = 'gone.md' AND deleted_at IS NULL",
      [vault],
    );
    expect(liveAgain.map((r) => r.id)).toEqual([live[0].id]);
  });

  /** A shared vault with its owner, one member, and a way to checkpoint and restore it. */
  async function revertSetup(slug: string) {
    const owner = await signUp(`${slug}-owner@t.com`);
    const member = await signUp(`${slug}-member@t.com`);
    const org = await seedOrg("Acme", slug);
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, member.userId, "member");
    const vault = await seedVault(org);
    await seedVaultGrant(org, "edit");
    const share = (type: string, id: string, permission: string) =>
      pool.query(
        `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
         VALUES (gen_random_uuid()::text, $1, $2, $3, 'user', $4, $5)`,
        [org, type, id, member.userId, permission],
      );
    const checkpoint = async () => {
      const res = await api(owner, `/api/vaults/${vault}/checkpoints`, { method: "POST", body: "{}" });
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };
    const revert = (id: string) => api(owner, `/api/vaults/${vault}/checkpoints/${id}/revert`, { method: "POST" });
    const folders = async () =>
      (await pool.query<{ id: string; path: string }>("SELECT id, path FROM folders WHERE vault_id = $1 ORDER BY path", [vault])).rows;
    const notes = async () =>
      (
        await pool.query<{ id: string; rel_path: string; folder_id: string | null }>(
          "SELECT id, rel_path, folder_id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL ORDER BY rel_path",
          [vault],
        )
      ).rows;
    return { owner, member, org, vault, share, checkpoint, revert, folders, notes };
  }

  it("a restored note never takes the place of a note someone else made at its path since", async () => {
    const s = await revertSetup("rv-place");
    const doc = await seedNote(s.vault, null, "plan.md", s.owner.userId);
    rec.docWriter.store.set(doc, "for the owner only");
    await s.share("file", doc, "denied");
    const cp = await s.checkpoint();
    expect((await api(s.owner, `/api/notes/${doc}`, { method: "DELETE" })).status).toBe(200);
    await purgeExpiredTrash(undefined, pool, [doc]);
    rec.docWriter.store.delete(doc);
    const theirs = await seedNote(s.vault, null, "Plan.md", s.member.userId);
    rec.docWriter.store.set(theirs, "the member's own");

    rec.disconnected.length = 0;
    expect((await s.revert(cp)).status).toBe(200);
    expect(rec.docWriter.store.get(theirs)).toBe("the member's own");
    const live = await s.notes();
    expect(live).toHaveLength(1);
    expect(live[0].id).not.toBe(theirs);
    expect(rec.docWriter.store.get(live[0].id)).toBe("for the owner only");
    expect(await effectivePermission(s.member.userId, live[0].id)).toBe("none");
  });

  it("a private folder deleted and made again comes back private, beside the new one", async () => {
    const s = await revertSetup("rv-folder");
    const old = await seedFolder(s.vault, null, "Pay", "Pay");
    const doc = await seedNote(s.vault, old, "Pay/salaries.md", s.owner.userId);
    rec.docWriter.store.set(doc, "numbers");
    await s.share("folder", old, "denied");
    const cp = await s.checkpoint();
    await pool.query("DELETE FROM folders WHERE id = $1", [old]);
    const made = await seedFolder(s.vault, null, "pay", "pay");
    const inside = await seedFolder(s.vault, made, "Sub", "pay/Sub");
    await pool.query("INSERT INTO files (id, vault_id, folder_id, path) VALUES ('f-new', $1, $2, 'pay/Sub/new.pdf')", [s.vault, inside]);
    expect(await effectivePermission(s.member.userId, doc)).toBe("edit");

    expect((await s.revert(cp)).status).toBe(200);
    expect(await s.folders()).toEqual([
      { id: old, path: "Pay" },
      { id: made, path: "pay (2)" },
      { id: inside, path: "pay (2)/Sub" },
    ].sort((a, b) => (a.path < b.path ? -1 : 1)));
    expect((await pool.query("SELECT path FROM files WHERE id = 'f-new'")).rows[0].path).toBe("pay (2)/Sub/new.pdf");
    expect((await s.notes())[0]).toMatchObject({ id: doc, folder_id: old });
    expect(await effectivePermission(s.member.userId, doc)).toBe("none");
  });

  it("with no sharing on either, a folder made again stands in for the deleted one", async () => {
    const s = await revertSetup("rv-standin");
    const old = await seedFolder(s.vault, null, "Docs", "Docs");
    const doc = await seedNote(s.vault, old, "Docs/a.md", s.owner.userId);
    rec.docWriter.store.set(doc, "a");
    const cp = await s.checkpoint();
    await pool.query("DELETE FROM folders WHERE id = $1", [old]);
    const made = await seedFolder(s.vault, null, "docs", "docs");
    expect((await s.revert(cp)).status).toBe(200);
    expect((await s.folders()).map((f) => f.id)).toEqual([made]);
    expect((await s.notes())[0]).toMatchObject({ id: doc, folder_id: made });
  });

  it("notes and folders that traded names, or whose names were taken since, all go back", async () => {
    const s = await revertSetup("rv-trade");
    const a = await seedFolder(s.vault, null, "A", "A");
    const b = await seedFolder(s.vault, null, "B", "B");
    const one = await seedNote(s.vault, a, "A/one.md", s.owner.userId);
    const two = await seedNote(s.vault, b, "B/two.md", s.owner.userId);
    const third = await seedNote(s.vault, null, "third.md", s.owner.userId);
    for (const id of [one, two, third]) rec.docWriter.store.set(id, id);
    const cp = await s.checkpoint();

    await pool.query("UPDATE folders SET path = 'tmp', name = 'tmp' WHERE id = $1", [a]);
    await pool.query("UPDATE folders SET path = 'A', name = 'A' WHERE id = $1", [b]);
    await pool.query("UPDATE folders SET path = 'B', name = 'B' WHERE id = $1", [a]);
    await pool.query("UPDATE notes SET rel_path = 'x' WHERE id = $1", [one]);
    await pool.query("UPDATE notes SET rel_path = 'A/one.md', folder_id = $2 WHERE id = $1", [two, b]);
    await pool.query("UPDATE notes SET rel_path = 'B/two.md', folder_id = $2 WHERE id = $1", [one, a]);
    await pool.query("UPDATE notes SET rel_path = 'moved.md' WHERE id = $1", [third]);
    const taker = await seedNote(s.vault, null, "Third.md", s.member.userId);
    await pool.query("INSERT INTO files (id, vault_id, folder_id, path) VALUES ('f-a', $1, $2, 'B/pic.png')", [s.vault, a]);

    rec.disconnected.length = 0;
    rec.evicted.length = 0;
    const res = await s.revert(cp);
    expect(res.status).toBe(200);
    expect(await s.folders()).toEqual([{ id: a, path: "A" }, { id: b, path: "B" }]);
    expect(await s.notes()).toEqual([
      { id: one, rel_path: "A/one.md", folder_id: a },
      { id: two, rel_path: "B/two.md", folder_id: b },
      { id: third, rel_path: "third.md", folder_id: null },
    ]);
    expect((await pool.query("SELECT path FROM files WHERE id = 'f-a'")).rows[0].path).toBe("A/pic.png");
    // Open sockets: the deleted note's are ended, the moved notes' ask again.
    expect(rec.evicted.map((e) => e.docId)).toEqual([taker]);
    expect(new Set(rec.disconnected.map((k) => k.docId))).toEqual(new Set([one, two, third]));
  });

  it("reads the checkpoint's texts one at a time", async () => {
    const s = await revertSetup("rv-batch");
    const docs: string[] = [];
    for (let i = 0; i < 6; i++) {
      const id = await seedNote(s.vault, null, `n${i}.md`, s.owner.userId);
      rec.docWriter.store.set(id, `text ${i}`);
      docs.push(id);
    }
    const cp = await s.checkpoint();
    for (const id of docs) rec.docWriter.store.set(id, "changed");
    const most: number[] = [];
    const real = pool.query.bind(pool);
    const spy = vi.spyOn(pool, "query").mockImplementation((async (...args: unknown[]) => {
      const out = await (real as (...a: unknown[]) => Promise<{ rows?: Array<Record<string, unknown>> }>)(...args);
      if (out?.rows?.[0] && "content" in out.rows[0]) most.push(out.rows.length);
      return out;
    }) as never);
    try {
      expect((await s.revert(cp)).status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect(docs.map((id) => rec.docWriter.store.get(id))).toEqual(docs.map((_, i) => `text ${i}`));
    expect(most).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it("captures structure-only for notes whose content never reached the server", async () => {
    // The freshly-synced-vault data-loss regression: registry rows exist the
    // moment sync turns on, but content uploads lag. A checkpoint captured in
    // that window must NOT record "" for the lagging notes — reverting to it
    // later would bulldoze the real text.
    const owner = await signUp("rv-lag@t.com");
    const org = await seedOrg("Lag", "lag-c8");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    // Shared: a whole-vault revert needs whole-vault read, which the role alone
    // no longer confers (a Private vault scopes owners too).
    await seedVaultGrant(org, "edit");
    const uploaded = await seedNote(vault, null, "uploaded.md", owner.userId);
    const lagging = await seedNote(vault, null, "lagging.md", owner.userId);
    rec.docWriter.store.set(uploaded, "made it up");
    // `lagging` deliberately has NO server content: peekContent → null.

    const create = await api(owner, `/api/vaults/${vault}/checkpoints`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(create.status).toBe(201);
    const checkpoint = (await create.json()) as { id: string; noteCount: number };
    expect(checkpoint.noteCount).toBe(1); // uploaded only
    const { rows: docRows } = await pool.query(
      "SELECT doc_id FROM vault_checkpoint_docs WHERE checkpoint_id = $1",
      [checkpoint.id],
    );
    expect(docRows.map((r) => r.doc_id)).toEqual([uploaded]);

    // The upload finishes AFTER the checkpoint; a revert must leave it alone.
    rec.docWriter.store.set(lagging, "arrived after the checkpoint");
    const res = await api(owner, `/api/vaults/${vault}/checkpoints/${checkpoint.id}/revert`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    expect(rec.docWriter.store.get(lagging)).toBe("arrived after the checkpoint");
    expect(rec.docWriter.store.get(uploaded)).toBe("made it up");
  });

  it("never bulldozes a note that has text with an empty snapshot row", async () => {
    // Belt for pre-fix checkpoints that already stored "" (and any future bug
    // that reintroduces one): the revert keeps the live text and reports it.
    const owner = await signUp("rv-guard@t.com");
    const org = await seedOrg("Guard", "guard-c8");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    // Shared: a whole-vault revert needs whole-vault read, which the role alone
    // no longer confers (a Private vault scopes owners too).
    await seedVaultGrant(org, "edit");
    const doc = await seedNote(vault, null, "precious.md", owner.userId);
    rec.docWriter.store.set(doc, "precious words");

    const create = await api(owner, `/api/vaults/${vault}/checkpoints`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    const checkpoint = (await create.json()) as { id: string };
    // Simulate a legacy bad checkpoint: an empty content row for a real note.
    await pool.query(
      "UPDATE vault_checkpoint_docs SET content = '', sha256 = $2 WHERE checkpoint_id = $1",
      [checkpoint.id, sha256Hex("")],
    );

    const res = await api(owner, `/api/vaults/${vault}/checkpoints/${checkpoint.id}/revert`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    const result = (await res.json()) as { docsChanged: number; docsKeptOverEmpty: number };
    expect(result.docsKeptOverEmpty).toBe(1);
    expect(result.docsChanged).toBe(0);
    expect(rec.docWriter.store.get(doc)).toBe("precious words");
  });

  it("refuses a revert that would delete more notes than the cap allows", async () => {
    const owner = await signUp("rv-cap@t.com");
    const org = await seedOrg("Acme", "acme-cap");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    await seedVaultGrant(org, "edit");

    // A checkpoint of an EMPTY vault. Everything created afterwards counts as
    // "created after the checkpoint" and is soft-deleted on revert — so an empty
    // (or truncated, or never-captured) `structure.notes` means the whole vault.
    const create = await api(owner, `/api/vaults/${vault}/checkpoints`, {
      method: "POST",
      body: JSON.stringify({ label: "empty" }),
    });
    const checkpoint = (await create.json()) as { id: string };

    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push(await seedNote(vault, null, `n${i}.md`, owner.userId));

    const res = await api(owner, `/api/vaults/${vault}/checkpoints/${checkpoint.id}/revert`, {
      method: "POST",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "revert_too_destructive",
      wouldDelete: 12,
      cap: 5,
    });

    // AND it did nothing: the refusal rolls the whole transaction back, so no
    // note is half-deleted and no structure moved.
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM notes WHERE vault_id = $1 AND deleted_at IS NULL",
      [vault],
    );
    expect(rows[0]!.n).toBe(12);
  });

  it("leaves the structure committed when a content write fails", async () => {
    const owner = await signUp("rv-partial@t.com");
    const org = await seedOrg("Acme", "acme-part");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    await seedVaultGrant(org, "edit");
    const a = await seedNote(vault, null, "a.md", owner.userId);
    const b = await seedNote(vault, null, "b.md", owner.userId);
    rec.docWriter.store.set(a, "A original");
    rec.docWriter.store.set(b, "B original");

    const create = await api(owner, `/api/vaults/${vault}/checkpoints`, {
      method: "POST",
      body: JSON.stringify({ label: "good" }),
    });
    const checkpoint = (await create.json()) as { id: string };
    rec.docWriter.store.set(a, "A drifted");
    rec.docWriter.store.set(b, "B drifted");
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [b]);

    // One doc's content write blows up. Run INSIDE the lock's transaction, this
    // rolled the structure back while leaving the other note's body already
    // rewritten — reverted content with no record of it. Run after COMMIT, the
    // failure costs exactly itself.
    const realSetContent = rec.docWriter.setContent.bind(rec.docWriter);
    rec.docWriter.setContent = async (
      vaultId: string,
      docId: string,
      content: string,
      actor?: { userId?: string | null },
    ) => {
      if (docId === a) throw new Error("doc writer exploded");
      return realSetContent(vaultId, docId, content, actor);
    };
    try {
      const res = await api(owner, `/api/vaults/${vault}/checkpoints/${checkpoint.id}/revert`, {
        method: "POST",
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ docsChanged: 1, docsRestored: 1 });
    } finally {
      rec.docWriter.setContent = realSetContent;
    }

    // The structure change committed…
    const { rows } = await pool.query<{ deleted_at: Date | null }>(
      "SELECT deleted_at FROM notes WHERE id = $1",
      [b],
    );
    expect(rows[0]!.deleted_at).toBeNull();
    // …the write that worked landed, and the one that threw simply did not.
    expect(rec.docWriter.store.get(b)).toBe("B original");
    expect(rec.docWriter.store.get(a)).toBe("A drifted");
  });

  it("404s a checkpoint from another vault", async () => {
    const owner = await signUp("rv-cross@t.com");
    const org = await seedOrg("Acme", "acme-c9");
    await seedMember(org, owner.userId, "owner");
    const vaultA = await seedVault(org, "A");
    await seedVaultGrant(org, "edit");
    const vaultB = await seedVault(org, "B");
    const created = await api(owner, `/api/vaults/${vaultA}/checkpoints`, {
      method: "POST",
      body: "{}",
    });
    const { id } = (await created.json()) as { id: string };

    expect(
      (await api(owner, `/api/vaults/${vaultB}/checkpoints/${id}/revert`, { method: "POST" }))
        .status,
    ).toBe(404);
    expect(
      (await api(owner, `/api/vaults/${vaultB}/checkpoints/${id}`, { method: "DELETE" })).status,
    ).toBe(404);
  });
});
