// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { effectivePermission } from "../src/permissions/resolver.js";
import { listReadableDocsInVault } from "../src/permissions/vault-docs.js";
import { AccessManagementError, holdMembers } from "../src/permissions/access-management.js";
import { parseState, seedRegistered } from "../src/registry/seed-on-register.js";
import { kickMark, kickedDoc, kickedSince, kickedUser } from "../src/sync/recent-kicks.js";
import { syncPermission, trashedNotePermission } from "../src/trash/access.js";
import { countUpdates } from "../src/yjs/persistence.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import { seedFolder, seedMember, seedNote, seedVault } from "./helpers/seed.js";

/** Access is judged by who is in the vault now, wherever and whenever it is asked. */

const rec = recordingAppDeps();
const app = createApp(rec.deps);
afterAll(async () => {
  await pool.end();
});

const call = (user: TestUser, method: string, path: string, body?: unknown) =>
  app.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: authHeaders(user),
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

let owner: TestUser;
let admin: TestUser;
let ana: TestUser;
let org: string;
let vault: string;
let folder: string;
let note: string;

async function share(type: string, id: string, principal: "user" | "group", who: string, permission: string) {
  await pool.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [randomUUID(), org, type, id, principal, who, permission],
  );
}

beforeEach(async () => {
  await resetDb();
  owner = await signUp("owner@moments.test");
  admin = await signUp("admin@moments.test");
  ana = await signUp("ana@moments.test");
  org = (await createOrg(owner, "Moments", "moments")).id;
  await seedMember(org, admin.userId, "admin");
  await seedMember(org, ana.userId, "member");
  vault = await seedVault(org);
  folder = await seedFolder(vault, null, "Plans", "Plans", owner.userId);
  note = await seedNote(vault, folder, "Plans/a.md", owner.userId);
});

describe("access follows who is in the vault", () => {
  it("a sharing row left behind gives nothing to somebody who is not in the vault", async () => {
    await share("file", note, "user", ana.userId, "edit");
    await share("vault", org, "user", ana.userId, "edit");
    expect(await effectivePermission(ana.userId, note)).toBe("edit");
    await pool.query('DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2', [org, ana.userId]);
    await share("folder", folder, "user", ana.userId, "edit");
    expect(await effectivePermission(ana.userId, note)).toBe("none");
    expect((await listReadableDocsInVault(ana.userId, vault)).size).toBe(0);
  });

  it("writing a level waits for a removal in progress, then is refused", async () => {
    const removing = await pool.connect();
    const writing = await pool.connect();
    try {
      await removing.query("BEGIN");
      await removing.query('DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2', [org, ana.userId]);
      await writing.query("BEGIN");
      const held = holdMembers(writing, org, [ana.userId]).then(() => "held", (e: unknown) => e);
      await removing.query("COMMIT");
      const answer = await held;
      expect(answer).toBeInstanceOf(AccessManagementError);
      expect((answer as AccessManagementError).code).toBe("member_not_found");
    } finally {
      await removing.query("ROLLBACK");
      await writing.query("ROLLBACK");
      removing.release();
      writing.release();
    }
  });

  it("a group set to Can view under a folder it may edit closes the open notes", async () => {
    const made = await call(owner, "POST", `/api/orgs/${org}/groups`, { name: "Writers", memberIds: [ana.userId] });
    const group = ((await made.json()) as { id: string }).id;
    await share("vault", org, "group", group, "edit");
    rec.disconnected.length = 0;
    const res = await call(owner, "POST", `/api/orgs/${org}/access/bulk`, {
      resources: [{ resourceType: "folder", resourceId: folder }],
      audience: { type: "group", groupId: group },
      mode: "readonly",
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await effectivePermission(ana.userId, note)).toBe("view");
    expect(JSON.stringify(rec.disconnected)).toContain(note);
  });

  it("a state is applied only to a note of the vault it was sent to", async () => {
    const other = (await createOrg(owner, "Second", "second")).id;
    const otherVault = await seedVault(other);
    const elsewhere = await seedNote(otherVault, null, "b.md", owner.userId);
    const doc = new Y.Doc();
    doc.getText("content").insert(0, "hello");
    const parsed = parseState(Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"), undefined);
    if (!parsed.ok) throw new Error("state");
    const out = await seedRegistered(vault, owner.userId, [{ key: 0, docId: elsewhere, state: parsed.state, created: false }]);
    expect(out.get(0)).toMatchObject({ seeded: false, content: "refused" });
    expect(await countUpdates(elsewhere)).toBe(0);
  });

  it("an item that adopts another of the same call gets that one's real answer", async () => {
    const other = (await createOrg(owner, "Second", "second")).id;
    const elsewhere = await seedNote(await seedVault(other), null, "b.md", owner.userId);
    const res = await call(owner, "POST", `/api/vaults/${vault}/notes/batch`, {
      items: [
        { docId: elsewhere, relPath: "x.md", title: "x" },
        { docId: randomUUID(), relPath: "x.md", title: "x" },
      ],
    });
    const { results } = (await res.json()) as { results: Array<{ status: string }> };
    expect(results.map((r) => r.status)).toEqual(["conflict", "conflict"]);
  });

  it("a note deleted with its folder keeps the folder's No access, and is the deleter's to read", async () => {
    await share("vault", org, "user", ana.userId, "edit");
    await share("folder", folder, "user", ana.userId, "denied");
    expect(await effectivePermission(ana.userId, note)).toBe("none");
    const res = await call(owner, "DELETE", `/api/folders/${folder}`);
    expect(res.status).toBe(200);
    await pool.query("UPDATE notes SET purge_after = now() + interval '1 day' WHERE id = $1", [note]);
    expect(await syncPermission(ana.userId, note)).toBe("none");
    expect(await trashedNotePermission(ana.userId, note)).toBe("none");
    expect(await trashedNotePermission(admin.userId, note)).toBe("none");
    expect(await trashedNotePermission(owner.userId, note)).not.toBe("none");
  });

  it.each(["removed", "made a member"])("invitations sent by an admin who is %s are withdrawn", async (how) => {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId")
       VALUES ($1, $2, 'friend@moments.test', 'admin', 'pending', now() + interval '1 day', $3)`,
      [id, org, admin.userId],
    );
    const path = `/api/orgs/${org}/members/${admin.userId}`;
    const res = how === "removed" ? await call(owner, "DELETE", path) : await call(owner, "PATCH", path, { role: "member" });
    expect(res.status).toBe(200);
    const { rows } = await pool.query("SELECT status FROM invitation WHERE id = $1", [id]);
    expect(rows[0].status).toBe("canceled");
  });
});

describe("a socket still being let in when it is kicked", () => {
  it("knows of a kick of its note or its person since it began", () => {
    const mark = kickMark();
    expect(kickedSince(mark, "vault:v/note:a", "u1")).toBe(false);
    kickedDoc("vault:v/note:b");
    expect(kickedSince(mark, "vault:v/note:a", "u1")).toBe(false);
    expect(kickedSince(mark, "vault:v/note:b", "u1")).toBe(true);
    kickedUser("u1");
    expect(kickedSince(mark, "vault:v/note:a", "u1")).toBe(true);
    expect(kickedSince(kickMark(), "vault:v/note:a", "u1")).toBe(false);
  });
});
