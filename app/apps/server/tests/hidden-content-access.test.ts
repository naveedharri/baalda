// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { seedBlob, seedBlobText, seedDeny, seedFolder, seedMember, seedNote, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";
import { replaceBlobRefs } from "../src/blobs/refs.js";
import { BLOB_REFS_VERSION, processAttachmentCleanup } from "../src/blobs/attachment-cleanup.js";
import { purgeExpiredTrash } from "../src/trash/service.js";
import { purgeNoteIndex, searchNoteIndex } from "../src/index/indexer.js";
import { listReadableDocsInVault, readsWholeVault } from "../src/permissions/vault-docs.js";

/**
 * Content kept from someone stays out of their reach through every side road:
 * deleting a file they cannot see, a deleted note's text and restore (owners
 * and admins included, and after its folder is gone), and the files only that
 * content used.
 */
const app = createApp(testAppDeps());

let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let orgId = "";
let vaultId = "";
let secret = "";
let pay = "";
let blobId = "";

const req = (user: TestUser, method: string, path: string) =>
  app.fetch(new Request(`http://local/api${path}`, { method, headers: { authorization: `Bearer ${user.token}` } }));

async function noteWith(folderId: string | null, path: string, markdown: string): Promise<string> {
  const id = await seedNote(vaultId, folderId, path, owner.userId);
  await pool.query("INSERT INTO note_index (doc_id, vault_id, title, content) VALUES ($1, $2, $3, $4)", [id, vaultId, path, markdown]);
  await replaceBlobRefs(id, vaultId, markdown);
  return id;
}

const blobExists = async () => (await pool.query("SELECT 1 FROM blobs WHERE id = $1", [blobId])).rows.length === 1;

async function ownerDeletes(docId: string, purgeAfter: string): Promise<void> {
  await pool.query(
    `UPDATE notes SET deleted_at = now(), deleted_by = $2, purge_after = now() + $3::interval WHERE id = $1`,
    [docId, owner.userId, purgeAfter],
  );
}

/** The folder row goes, and its sharing rows with it. */
async function dropFolder(folderId: string): Promise<void> {
  await pool.query("DELETE FROM shares WHERE resource_type = 'folder' AND resource_id = $1", [folderId]);
  await pool.query("DELETE FROM folders WHERE id = $1", [folderId]);
}

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  await resetDb();
  const tag = randomUUID().slice(0, 8);
  owner = await signUp(`owner-${tag}@hidden.test`);
  admin = await signUp(`admin-${tag}@hidden.test`);
  member = await signUp(`member-${tag}@hidden.test`);
  orgId = await seedOrg("Hidden Co", `hidden-${tag}`);
  await seedMember(orgId, owner.userId, "owner");
  await seedMember(orgId, admin.userId, "admin");
  await seedMember(orgId, member.userId, "member");
  vaultId = await seedVault(orgId);
  await pool.query("UPDATE vaults SET blob_refs_version = $2 WHERE id = $1", [vaultId, BLOB_REFS_VERSION]);
  await seedVaultGrant(orgId, "edit");
  secret = await seedFolder(vaultId, null, "Secret", "Secret", owner.userId);
  await seedDeny(orgId, "folder", secret, member.userId);
  pay = await noteWith(secret, "Secret/pay.md", "![](attachments/payroll.pdf)");
  blobId = await seedBlob(vaultId, orgId, "attachments/payroll.pdf", { mime: "application/pdf" });
  await seedBlobText(blobId, vaultId, null, "salaries for every person");
});

describe("deleting a file", () => {
  it("is not found for a member who cannot see it, force or not", async () => {
    expect((await req(member, "DELETE", `/blobs/${blobId}`)).status).toBe(404);
    expect((await req(member, "DELETE", `/blobs/${blobId}?force=1`)).status).toBe(404);
    expect(await blobExists()).toBe(true);
  });

  it("names only notes the member can read, and a hidden one keeps the file even with force", async () => {
    const open = await noteWith(null, "Open.md", "![](attachments/payroll.pdf)");
    const res = await req(member, "DELETE", `/blobs/${blobId}?force=1`);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { referencedBy: string[] };
    expect(body.referencedBy).toEqual([open]);
    expect(JSON.stringify(body)).not.toContain(pay);
    expect(await blobExists()).toBe(true);
  });

  it("its text cannot be written by someone who cannot see it", async () => {
    const res = await app.fetch(
      new Request(`http://local/api/vaults/${vaultId}/blobs/${blobId}/text`, {
        method: "PUT",
        headers: { authorization: `Bearer ${member.token}`, "content-type": "application/json" },
        body: JSON.stringify({ content: "replaced", sha256: "a".repeat(64) }),
      }),
    );
    expect(res.status).toBe(404);
  });

  it("cannot be forced by a member while the vault's file references are out of date", async () => {
    await noteWith(null, "Open.md", "![](attachments/payroll.pdf)");
    // A hidden note uses it, but the references don't know yet.
    await pool.query("DELETE FROM blob_refs WHERE doc_id = $1", [pay]);
    await pool.query("UPDATE vaults SET blob_refs_version = 0 WHERE id = $1", [vaultId]);
    expect((await req(member, "DELETE", `/blobs/${blobId}?force=1`)).status).toBe(409);
    expect(await blobExists()).toBe(true);
  });

  it("still works for someone who can see every note using it", async () => {
    expect((await req(owner, "DELETE", `/blobs/${blobId}`)).status).toBe(409);
    expect((await req(owner, "DELETE", `/blobs/${blobId}?force=1`)).status).toBe(204);
    expect(await blobExists()).toBe(false);
  });
});

describe("a deleted note", () => {
  it("stays closed to an admin set to No access on its folder", async () => {
    await seedDeny(orgId, "folder", secret, admin.userId);
    await ownerDeletes(pay, "1 hour");
    expect((await req(admin, "GET", `/notes/${pay}/trash-content`)).status).toBe(403);
    expect((await req(admin, "POST", `/notes/${pay}/restore`)).status).toBe(403);
    expect((await req(owner, "GET", `/notes/${pay}/trash-content`)).status).toBe(200);
  });

  it("whose folder was deleted through the app is the deleter's alone", async () => {
    expect((await req(owner, "DELETE", `/folders/${secret}`)).status).toBe(200);
    const { rows } = await pool.query("SELECT folder_id, deleted_by FROM notes WHERE id = $1", [pay]);
    expect(rows[0]).toEqual({ folder_id: null, deleted_by: owner.userId });
    expect((await req(member, "GET", `/notes/${pay}/trash-content`)).status).toBe(403);
    expect((await req(admin, "POST", `/notes/${pay}/restore`)).status).toBe(403);
    const list = await req(member, "GET", `/vaults/${vaultId}/trash`);
    expect(JSON.stringify(await list.json())).not.toContain(pay);
  });

  it("whose folder was deleted is the deleter's alone", async () => {
    await ownerDeletes(pay, "1 hour");
    await dropFolder(secret);
    const list = await req(member, "GET", `/vaults/${vaultId}/trash`);
    expect(JSON.stringify(await list.json())).not.toContain(pay);
    expect((await req(member, "GET", `/notes/${pay}/trash-content`)).status).toBe(403);
    expect((await req(member, "POST", `/notes/${pay}/restore`)).status).toBe(403);
    expect((await req(admin, "POST", `/notes/${pay}/restore`)).status).toBe(403);
    expect((await req(owner, "POST", `/notes/${pay}/restore`)).status).toBe(200);
  });

});

describe("a file only hidden content used", () => {
  async function deleteNoteThenFolder() {
    await ownerDeletes(pay, "0 seconds");
    await purgeNoteIndex([pay]);
    await purgeExpiredTrash(undefined, pool, [pay]);
    await dropFolder(secret);
  }

  async function memberSees(): Promise<boolean> {
    const list = await req(member, "GET", `/vaults/${vaultId}/blobs`);
    const listed = JSON.stringify(await list.json()).includes(blobId);
    const dl = await req(member, "GET", `/blobs/${blobId}`);
    // Search, asked as the app and MCP ask it.
    const hits = await searchNoteIndex({
      vaultId,
      query: "salaries",
      k: 10,
      includeFiles: true,
      readableDocIds: await listReadableDocsInVault(member.userId, vaultId),
      vaultWideReader: await readsWholeVault(pool, member.userId, vaultId),
    });
    const found = JSON.stringify(hits).includes(blobId);
    return listed || dl.status === 200 || found;
  }

  it("never reaches the member it was hidden from (the reported order)", async () => {
    expect(await memberSees()).toBe(false);
    await deleteNoteThenFolder();
    await processAttachmentCleanup();
    expect(await memberSees()).toBe(false);
  });

  it("stays hidden while the clean-up waits for the index to catch up", async () => {
    const other = await noteWith(null, "Other.md", "no files");
    await pool.query("INSERT INTO index_pending (doc_id, vault_id) VALUES ($1, $2)", [other, vaultId]);
    await deleteNoteThenFolder();
    expect(await processAttachmentCleanup()).toBe(0);
    expect(await memberSees()).toBe(false);
  });
});
