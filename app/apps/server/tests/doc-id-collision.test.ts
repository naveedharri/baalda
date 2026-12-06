import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedVault } from "./helpers/seed.js";
import { recordingAppDeps } from "./helpers/app.js";
import { effectivePermission } from "../src/permissions/resolver.js";

// One id is one thing. A note made with the id of a file in another vault (or
// a file with the id of another vault's note) made the permission check judge
// that file by the wrong row: its creator got edit on a file they could not
// see, and the file's own team lost access to it.
const rec = recordingAppDeps();
const app = createApp(rec.deps);

function req(user: TestUser, method: string, path: string, body?: unknown) {
  return app.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: authHeaders(user),
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

afterAll(async () => {
  await pool.end();
});

describe("a doc id belongs to one note or one file", () => {
  let owner: TestUser;
  let attacker: TestUser;
  let vaultA: string;
  let vaultB: string;
  let fileId: string;
  let noteId: string;

  beforeEach(async () => {
    await resetDb();
    rec.reset();
    const tag = randomUUID().slice(0, 8);
    owner = await signUp(`owner+${tag}@ids.test`);
    attacker = await signUp(`other+${tag}@ids.test`);
    vaultA = await seedVault((await createOrg(owner, "A", `ids-a-${tag}`)).id);
    vaultB = await seedVault((await createOrg(attacker, "B", `ids-b-${tag}`)).id);
    fileId = randomUUID();
    noteId = randomUUID();
    expect((await req(owner, "POST", "/api/files", { vaultId: vaultA, docId: fileId, path: "secret.pdf" })).status).toBe(201);
    expect((await req(owner, "POST", "/api/notes", { vaultId: vaultA, docId: noteId, relPath: "plan.md" })).status).toBe(201);
  });

  async function rows(id: string) {
    const n = await pool.query("SELECT vault_id FROM notes WHERE id = $1", [id]);
    const f = await pool.query("SELECT vault_id FROM files WHERE id = $1", [id]);
    return { notes: n.rows.map((r) => r.vault_id), files: f.rows.map((r) => r.vault_id) };
  }

  it("refuses a note with another vault's file id (single and batch)", async () => {
    const one = await req(attacker, "POST", "/api/notes", { vaultId: vaultB, docId: fileId, relPath: "x.md" });
    expect(one.status).toBe(409);
    const batch = await req(attacker, "POST", `/api/vaults/${vaultB}/notes/batch`, {
      items: [{ docId: fileId, relPath: "y.md" }],
    });
    const body = (await batch.json()) as { results: Array<{ status: string; code?: string }> };
    expect(body.results[0]).toMatchObject({ status: "conflict", code: "doc_id_conflict" });
    expect(await rows(fileId)).toEqual({ notes: [], files: [vaultA] });
    expect(await effectivePermission(owner.userId, fileId)).toBe("edit");
    expect(await effectivePermission(attacker.userId, fileId)).toBe("none");
  });

  it("refuses a note with a file id of its own vault", async () => {
    const res = await req(owner, "POST", `/api/vaults/${vaultA}/notes/batch`, {
      items: [{ docId: fileId, relPath: "z.md" }],
    });
    const body = (await res.json()) as { results: Array<{ status: string; code?: string }> };
    expect(body.results[0]).toMatchObject({ status: "conflict", code: "doc_id_conflict" });
    expect((await rows(fileId)).notes).toEqual([]);
  });

  it("refuses a file with another vault's note or file id", async () => {
    const onNote = await req(attacker, "POST", "/api/files", { vaultId: vaultB, docId: noteId, path: "y.png" });
    expect(onNote.status).toBe(409);
    const onFile = await req(attacker, "POST", "/api/files", { vaultId: vaultB, docId: fileId, path: "z.png" });
    expect(onFile.status).toBe(409);
    expect(await rows(noteId)).toEqual({ notes: [vaultA], files: [] });
    expect(await rows(fileId)).toEqual({ notes: [], files: [vaultA] });
    expect(await effectivePermission(attacker.userId, noteId)).toBe("none");
  });

  it("the database refuses one too, whatever path writes it", async () => {
    await expect(
      pool.query(
        "INSERT INTO notes (id, vault_id, rel_path, doc_id, created_by) VALUES ($1, $2, 'w.md', $1, $3)",
        [fileId, vaultB, attacker.userId],
      ),
    ).rejects.toThrow(/doc_id_conflict/);
    await expect(
      pool.query("INSERT INTO files (id, vault_id, path, created_by) VALUES ($1, $2, 'w.png', $3)", [
        noteId,
        vaultB,
        attacker.userId,
      ]),
    ).rejects.toThrow(/doc_id_conflict/);
  });

  it("ordinary new notes and files are untouched", async () => {
    expect((await req(attacker, "POST", "/api/notes", { vaultId: vaultB, docId: randomUUID(), relPath: "ok.md" })).status).toBe(201);
    expect((await req(attacker, "POST", "/api/files", { vaultId: vaultB, docId: randomUUID(), path: "ok.png" })).status).toBe(201);
    // A repeat of the owner's own registration is still adopted.
    expect((await req(owner, "POST", "/api/files", { vaultId: vaultA, docId: fileId, path: "secret.pdf" })).status).toBe(200);
  });
});
