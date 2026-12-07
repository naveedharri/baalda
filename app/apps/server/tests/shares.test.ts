import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedMember, seedNote, seedVault } from "./helpers/seed.js";

/**
 * POST /api/shares must force-close live sockets for every affected doc whenever
 * a change lowers access to read-only, so open editors reconnect and re-mint a
 * read-only token immediately (realtime enforcement). Downgrades land as
 * permission 'view' (per-user edit→view, vault Open→Read-only) or 'locked'.
 * A plain 'edit' grant only widens access and must NOT kick sockets.
 */

const rec = recordingAppDeps();
const app = createApp(rec.deps);
const disconnected = rec.disconnected;

async function postShare(user: TestUser, body: Record<string, unknown>) {
  return app.fetch(
    new Request("http://local/api/shares", {
      method: "POST",
      headers: authHeaders(user),
      body: JSON.stringify(body),
    }),
  );
}

afterAll(async () => {
  await pool.end();
});

describe("POST /shares — realtime read-only enforcement", () => {
  let owner: TestUser;
  let orgId: string;
  let vault: string;
  let docId: string;
  let memberId: string;

  beforeEach(async () => {
    await resetDb();
    rec.reset();
    owner = await signUp("owner@shares.test");
    orgId = (await createOrg(owner, "Shares Co", "shares-co")).id;
    vault = await seedVault(orgId);
    docId = await seedNote(vault, null, "note.md");
    const member = await signUp("member@shares.test");
    memberId = member.userId;
    await seedMember(orgId, memberId, "member");
  });


  it("a per-user view (edit→view downgrade) kicks live sockets for the doc", async () => {
    const res = await postShare(owner, {
      resourceType: "file",
      resourceId: docId,
      principalType: "user",
      principalId: memberId,
      permission: "view",
    });
    expect(res.status).toBe(201);
    expect(disconnected).toContainEqual({ vaultId: vault, docId });
  });

  it("a per-user edit grant does NOT kick sockets (access only widens)", async () => {
    const res = await postShare(owner, {
      resourceType: "file",
      resourceId: docId,
      principalType: "user",
      principalId: memberId,
      permission: "edit",
    });
    expect(res.status).toBe(201);
    expect(disconnected).toHaveLength(0);
  });

  it("a lock still kicks live sockets", async () => {
    const res = await postShare(owner, {
      resourceType: "file",
      resourceId: docId,
      principalType: "user",
      principalId: memberId,
      permission: "locked",
    });
    expect(res.status).toBe(201);
    expect(disconnected).toContainEqual({ vaultId: vault, docId });
  });

  it("a vault-wide Everyone row is refused: default access is fixed", async () => {
    const res = await postShare(owner, {
      resourceType: "vault",
      resourceId: orgId,
      principalType: "org",
      permission: "view",
    });
    expect(res.status).toBe(409);
    expect(disconnected).not.toContainEqual({ vaultId: vault, docId });
  });

  // Issue #5: an Everyone/org lock subsumes per-user locks on the same resource.
  async function lockRows(type: "org" | "user") {
    const { rows } = await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM shares
        WHERE resource_type = 'file' AND resource_id = $1
          AND principal_type = $2 AND permission = 'locked'`,
      [docId, type],
    );
    return Number(rows[0].n);
  }

  it("a per-user lock is a no-op when an org lock already covers the resource", async () => {
    // Everyone lock first.
    expect(
      (
        await postShare(owner, {
          resourceType: "file",
          resourceId: docId,
          principalType: "org",
          permission: "locked",
        })
      ).status,
    ).toBe(201);
    // Now try to add a redundant per-user lock for the member.
    const res = await postShare(owner, {
      resourceType: "file",
      resourceId: docId,
      principalType: "user",
      principalId: memberId,
      permission: "locked",
    });
    expect(res.status).toBe(200);
    expect((await res.json()) as any).toMatchObject({ principalType: "org", subsumed: true });
    // No per-user lock row was written; the single org lock remains authoritative.
    expect(await lockRows("user")).toBe(0);
    expect(await lockRows("org")).toBe(1);
  });

  it("creating an Everyone lock removes subsumed per-user locks (single Unlock)", async () => {
    // A per-user lock exists first …
    expect(
      (
        await postShare(owner, {
          resourceType: "file",
          resourceId: docId,
          principalType: "user",
          principalId: memberId,
          permission: "locked",
        })
      ).status,
    ).toBe(201);
    expect(await lockRows("user")).toBe(1);
    // … then the whole resource is locked for everyone.
    expect(
      (
        await postShare(owner, {
          resourceType: "file",
          resourceId: docId,
          principalType: "org",
          permission: "locked",
        })
      ).status,
    ).toBe(201);
    // The redundant per-user lock is dropped, leaving one authoritative org lock.
    expect(await lockRows("user")).toBe(0);
    expect(await lockRows("org")).toBe(1);
  });
});

describe("who may change sharing", () => {
  let owner: TestUser;
  let admin: TestUser;
  let member: TestUser;
  let orgId: string;
  let docId: string;

  const del = (user: TestUser, id: string) =>
    app.fetch(new Request(`http://local/api/shares/${id}`, { method: "DELETE", headers: authHeaders(user) }));

  beforeEach(async () => {
    await resetDb();
    rec.reset();
    owner = await signUp("owner@who.test");
    orgId = (await createOrg(owner, "Who Co", "who-co")).id;
    const vault = await seedVault(orgId);
    member = await signUp("member@who.test");
    admin = await signUp("admin@who.test");
    await seedMember(orgId, member.userId, "member");
    await seedMember(orgId, admin.userId, "admin");
    // The member wrote this note.
    docId = await seedNote(vault, null, "mine.md", member.userId);
  });

  it("a note's creator cannot undo what an owner set on it", async () => {
    const held = await postShare(owner, { resourceType: "file", resourceId: docId, principalType: "user", principalId: member.userId, permission: "view" });
    expect(held.status).toBe(201);
    const heldId = ((await held.json()) as { id: string }).id;
    // Raise themselves back, open it to the team, or remove the row: all refused.
    expect((await postShare(member, { resourceType: "file", resourceId: docId, principalType: "user", principalId: member.userId, permission: "edit" })).status).toBe(403);
    expect((await postShare(member, { resourceType: "file", resourceId: docId, principalType: "org", permission: "edit" })).status).toBe(403);
    expect((await del(member, heldId)).status).toBe(403);
    const { rows } = await pool.query("SELECT permission FROM shares WHERE id = $1", [heldId]);
    expect(rows[0].permission).toBe("view");
  });

  it("a share is only for a member of the vault", async () => {
    const outsider = await signUp("outsider@who.test");
    const res = await postShare(owner, { resourceType: "file", resourceId: docId, principalType: "user", principalId: outsider.userId, permission: "edit" });
    expect(res.status).toBe(400);
    expect((await pool.query("SELECT 1 FROM shares WHERE principal_id = $1", [outsider.userId])).rowCount).toBe(0);
  });

  it("an admin cannot remove the owner's own row, and can remove a member's", async () => {
    const ownerRow = await postShare(owner, { resourceType: "file", resourceId: docId, principalType: "user", principalId: owner.userId, permission: "edit" });
    const ownerRowId = ((await ownerRow.json()) as { id: string }).id;
    expect((await del(admin, ownerRowId)).status).toBe(403);
    const memberRow = await postShare(owner, { resourceType: "file", resourceId: docId, principalType: "user", principalId: member.userId, permission: "view" });
    const memberRowId = ((await memberRow.json()) as { id: string }).id;
    expect((await del(admin, memberRowId)).status).toBe(200);
    expect((await del(owner, ownerRowId)).status).toBe(200);
  });
});
