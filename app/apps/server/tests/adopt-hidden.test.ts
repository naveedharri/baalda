// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { sealVault, seedFolder, seedMember, seedNote, seedUserVaultGrant, seedVault } from "./helpers/seed.js";
import { testAppDeps } from "./helpers/app.js";

/**
 * Registering a path a hidden note already holds must not answer with that
 * note's id or title. The adopt's shortcut treated a doc as readable unless a
 * per-user or team No access row hid it, so everything hidden WITHOUT such a
 * row was adopted: a group's No access, and every doc nobody shared in an
 * "Only what's shared" vault (found in the five-app test, 2026-11-28).
 */

const app = createApp(testAppDeps());

afterAll(async () => {
  await pool.end();
});

function post(user: TestUser, path: string, body: unknown) {
  return app.fetch(
    new Request(`http://local${path}`, {
      method: "POST",
      headers: { ...authHeaders(user), "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

async function newGroup(org: string, members: string[]): Promise<string> {
  const g = randomUUID();
  await pool.query("INSERT INTO access_groups (id, organization_id, name, auto_join) VALUES ($1, $2, $3, false)", [g, org, "G " + g.slice(0, 4)]);
  for (const m of members) {
    await pool.query("INSERT INTO access_group_members (group_id, organization_id, user_id) VALUES ($1, $2, $3)", [g, org, m]);
  }
  return g;
}

async function groupRow(org: string, group: string, type: "vault" | "folder" | "file", id: string, permission: "view" | "edit" | "denied") {
  await pool.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, access_revision)
     VALUES ($1, $2, $3, $4, 'group', $5, $6, 1)`,
    [randomUUID(), org, type, id, group, permission],
  );
}

describe("adopting a path a hidden note holds", () => {
  let owner: TestUser;
  let member: TestUser;
  let reader: TestUser;
  let org: string;
  let vault: string;
  let team: string;
  let hiddenIds: string[];
  let openId: string;

  beforeEach(async () => {
    await resetDb();
    owner = await signUp("owner@adopt-hidden.test");
    member = await signUp("member@adopt-hidden.test");
    reader = await signUp("reader@adopt-hidden.test");
    org = (await createOrg(owner, "Adopt Co", "adopt-co")).id;
    await seedMember(org, member.userId, "member");
    await seedMember(org, reader.userId, "member");
    vault = await seedVault(org);
    await sealVault(org);
    await seedUserVaultGrant(org, owner.userId, "edit");
    team = await seedFolder(vault, null, "Team", "Team", owner.userId);
    const unshared = await seedFolder(vault, null, "Board", "Board", owner.userId);
    openId = await seedNote(vault, team, "Team/open.md", owner.userId);
    const groupHidden = await seedNote(vault, team, "Team/hidden.md", owner.userId);
    const inUnshared = await seedNote(vault, unshared, "Board/plan.md", owner.userId);
    const atRoot = await seedNote(vault, null, "root.md", owner.userId);
    hiddenIds = [groupHidden, inUnshared, atRoot];
    // The member: Can edit on Team through a group, whose No access hides one note.
    const g = await newGroup(org, [member.userId]);
    await groupRow(org, g, "folder", team, "edit");
    await groupRow(org, g, "file", groupHidden, "denied");
    // The reader: Can view everything through another group.
    const r = await newGroup(org, [reader.userId]);
    await groupRow(org, r, "vault", org, "view");
  });

  it("refuses every hidden note without naming it, and still adopts a visible one", async () => {
    const res = await post(member, `/api/vaults/${vault}/notes/batch`, {
      items: ["Team/hidden.md", "Board/plan.md", "root.md", "Team/open.md"].map((relPath) => ({ id: randomUUID(), relPath })),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: Array<{ docId: string | null; status: string; code: string | null; title?: string | null }> };
    for (const hidden of body.results.slice(0, 3)) {
      expect(hidden).toMatchObject({ status: "error", code: "not_readable", docId: null });
    }
    for (const id of hiddenIds) expect(JSON.stringify(body)).not.toContain(id);
    expect(body.results[3]).toMatchObject({ status: "adopted", docId: openId });
    const { rows } = await pool.query<{ n: string }>("SELECT count(*) AS n FROM notes WHERE vault_id = $1", [vault]);
    expect(Number(rows[0].n)).toBe(4);
  });

  it("a hidden note's id at a new path is refused without its path, title or folder", async () => {
    await pool.query("UPDATE notes SET title = 'Secret plan' WHERE id = ANY($1)", [hiddenIds]);
    const d = new Y.Doc();
    d.getText("content").insert(0, "mine");
    const state = Buffer.from(Y.encodeStateAsUpdate(d)).toString("base64");
    const answers: unknown[] = [];
    for (const [i, id] of hiddenIds.entries()) {
      for (const extra of [{}, { state }]) {
        const one = await post(member, "/api/notes", { vaultId: vault, relPath: `Team/new-${i}.md`, docId: id, ...extra });
        expect(one.status).toBe(409);
        answers.push(await one.json());
      }
    }
    for (const extra of [{}, { state }]) {
      const res = await post(member, `/api/vaults/${vault}/notes/batch`, {
        items: [...hiddenIds.map((docId, i) => ({ docId, relPath: `Team/new-${i}.md`, ...extra })), { docId: openId, relPath: "Team/other.md" }],
      });
      const { results } = (await res.json()) as { results: Array<Record<string, unknown>> };
      // The note they CAN read still answers with where it lives.
      expect(results[3]).toMatchObject({ status: "adopted", docId: openId, relPath: "Team/open.md" });
      for (const r of results.slice(0, 3)) expect(r).toMatchObject({ status: "conflict", code: "doc_id_conflict" });
      answers.push(results.slice(0, 3));
    }
    const said = JSON.stringify(answers);
    for (const secret of ["hidden.md", "Board", "plan.md", "root.md", "Secret plan"]) expect(said).not.toContain(secret);
    const { rows } = await pool.query("SELECT folder_id FROM notes WHERE id = ANY($1) AND folder_id IS NOT NULL", [hiddenIds]);
    for (const r of rows) if (r.folder_id !== team) expect(said).not.toContain(r.folder_id);
    // Exactly what an id of another vault answers, so it says nothing about this one.
    const other = await seedNote(await seedVault((await createOrg(owner, "Else", "else-co")).id), null, "x.md", owner.userId);
    const elsewhere = (await (await post(member, "/api/notes", { vaultId: vault, relPath: "Team/new-9.md", docId: other })).json()) as Record<string, unknown>;
    expect({ ...elsewhere, docId: "" }).toEqual({ ...(answers[0] as Record<string, unknown>), docId: "" });
    // Nothing moved, nothing written.
    const after = await pool.query("SELECT rel_path FROM notes WHERE id = ANY($1) ORDER BY rel_path", [hiddenIds]);
    expect(after.rows.map((r) => r.rel_path).sort()).toEqual(["Board/plan.md", "Team/hidden.md", "root.md"].sort());
    expect((await pool.query("SELECT 1 FROM doc_updates WHERE doc_id = ANY($1)", [hiddenIds])).rowCount).toBe(0);
  });

  it("someone who reads the whole vault adopts every path", async () => {
    const res = await post(reader, `/api/vaults/${vault}/notes/batch`, {
      items: ["Team/hidden.md", "Board/plan.md", "root.md"].map((relPath) => ({ id: randomUUID(), relPath })),
    });
    const body = (await res.json()) as { results: Array<{ docId: string | null; status: string }> };
    expect(body.results.map((r) => r.docId)).toEqual(hiddenIds);
    expect(body.results.every((r) => r.status === "adopted")).toBe(true);
  });
});
