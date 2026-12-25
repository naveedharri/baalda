// SPDX-License-Identifier: Apache-2.0
//
// What a member may do to an attachment other people's notes use: replacing,
// removing or claiming one takes edit on every note that shows it, and one they
// can't see is never named to them.
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PostgresBlobStore } from "../src/blobs/postgres-store.js";
import * as stores from "../src/blobs/store.js";
import { assetRefsFromMarkdown } from "../src/blobs/refs.js";
import { maxBytesForMime } from "../src/blobs/formats.js";
import { pool } from "../src/db/pool.js";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import { sealVault, seedFolder, seedMember, seedNote, seedOrg, seedShare, seedUserVaultGrant, seedVault } from "./helpers/seed.js";

const app = createApp(testAppDeps());
const png = (tail: string) =>
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]), Buffer.from(tail)]);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

let owner: TestUser;
let member: TestUser;
let org: string;
let vault: string;
let mine: string;
let theirs: string;

const call = (user: TestUser, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.fetch(
    new Request(`http://local/api${path}`, {
      method,
      headers: { authorization: `Bearer ${user.token}`, ...(body instanceof Buffer ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: body instanceof Buffer ? new Uint8Array(body) : JSON.stringify(body) }),
    }),
  );
const intent = (user: TestUser, bytes: Buffer, relPath: string, extra: Record<string, unknown> = {}) =>
  call(user, "POST", `/vaults/${vault}/blobs/intent`, {
    sha256: sha(bytes), size: bytes.byteLength, mime: "image/png", relPath, filename: relPath.split("/").pop(), ...extra,
  });
async function upload(user: TestUser, bytes: Buffer, relPath: string, extra: Record<string, unknown> = {}): Promise<string> {
  const opened = await intent(user, bytes, relPath, extra);
  expect(opened.status).toBe(200);
  const o = (await opened.json()) as { blobId: string; upload: { url: string; headers: Record<string, string> } };
  const put = await app.fetch(new Request(o.upload.url, { method: "PUT", headers: o.upload.headers, body: new Uint8Array(bytes) }));
  expect(put.status).toBe(204);
  const done = await call(user, "POST", `/blobs/${o.blobId}/complete`, {});
  expect(done.status).toBe(200);
  return ((await done.json()) as { id: string }).id;
}
const uses = (note: string, path: string) =>
  pool.query("INSERT INTO blob_refs (vault_id, rel_path, doc_id) VALUES ($1, $2, $3)", [vault, path.toLowerCase(), note]);
const row = async (id: string) =>
  (await pool.query("SELECT id, doc_id, rel_path, sha256, status, data IS NOT NULL AS bytes FROM blobs WHERE id = $1", [id])).rows[0];

afterAll(async () => {
  await pool.end();
});

describe("attachments other people's notes use", () => {
  let theirNote: string;
  let myNote: string;
  beforeEach(async () => {
    await resetDb();
    owner = await signUp(`o-${randomUUID().slice(0, 8)}@take.test`);
    member = await signUp(`m-${randomUUID().slice(0, 8)}@take.test`);
    org = await seedOrg("Take", `take-${randomUUID().slice(0, 8)}`);
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, member.userId, "member");
    vault = await seedVault(org);
    await sealVault(org);
    await seedUserVaultGrant(org, owner.userId, "edit");
    theirs = await seedFolder(vault, null, "Theirs", "Theirs", owner.userId);
    mine = await seedFolder(vault, null, "Mine", "Mine", owner.userId);
    await seedShare(org, "folder", theirs, member.userId, "view");
    await seedShare(org, "folder", mine, member.userId, "edit");
    theirNote = await seedNote(vault, theirs, "Theirs/a.md", owner.userId);
    myNote = await seedNote(vault, mine, "Mine/b.md", owner.userId);
    // The references are complete: nothing waits to be indexed.
    await pool.query("DELETE FROM index_pending");
  });
  it("can't be replaced, removed or claimed by someone who only views those notes", async () => {
    const path = "attachments/pic.png";
    const held = await upload(owner, png("real"), path);
    await uses(theirNote, path);

    const other = png("swapped");
    expect((await intent(member, other, path)).status).toBe(403);
    expect((await intent(member, other, "attachments/PIC.png")).status).toBe(403);
    const legacy = await call(member, "POST", `/vaults/${vault}/blobs`, other, { "content-type": "image/png", "x-rel-path": path });
    expect(legacy.status).toBe(403);
    expect((await call(member, "DELETE", `/blobs/${held}?force=1`)).status).toBe(409);

    await pool.query("INSERT INTO files (id, vault_id, folder_id, path, created_by) VALUES ('mine-f', $1, $2, 'Mine/x.png', $3)", [vault, mine, member.userId]);
    await call(member, "PUT", `/vaults/${vault}/blobs/${held}/text`, { sha256: sha(png("real")), content: "x", docId: "mine-f" });
    expect(await row(held)).toMatchObject({ id: held, doc_id: null, rel_path: path, sha256: sha(png("real")), status: "ready" });
  });

  it("can be replaced by someone who edits every note that shows it", async () => {
    const path = "attachments/pic.png";
    const held = await upload(owner, png("real"), path);
    await uses(myNote, path);
    const next = await upload(member, png("better"), path);
    // The older version stays: another computer may still hold it.
    expect((await row(held)).status).toBe("ready");
    expect(await row(next)).toMatchObject({ rel_path: path, status: "ready" });
    expect((await call(member, "DELETE", `/blobs/${next}?force=1`)).status).toBe(204);
  });

  it("the same content under a hidden name is not named, and gets its own row", async () => {
    const bytes = png("same");
    const hidden = await seedFolder(vault, null, "Hidden", "Hidden", owner.userId);
    const note = await seedNote(vault, hidden, "Hidden/h.md", owner.userId);
    const held = await upload(owner, bytes, "attachments/secret plan.png");
    await uses(note, "attachments/secret plan.png");
    const answer = await intent(member, bytes, "attachments/own.png");
    expect(await answer.clone().text()).not.toContain("secret");
    expect(((await answer.json()) as { deduped?: boolean }).deduped).toBeUndefined();
    const own = await upload(member, bytes, "attachments/own.png");
    expect(own).not.toBe(held);
    expect(await row(own)).toMatchObject({ rel_path: "attachments/own.png", status: "ready" });
    expect(await row(held)).toMatchObject({ rel_path: "attachments/secret plan.png", status: "ready" });
    // At the very same path there is nothing to learn: one row serves both.
    const again = (await (await intent(member, bytes, "attachments/own.png")).json()) as { deduped: boolean; blob: { id: string } };
    expect(again).toMatchObject({ deduped: true, blob: { id: own } });
  });

  it("an unfinished upload is never handed to someone else's file", async () => {
    const bytes = png("in flight");
    const opened = (await (await intent(owner, bytes, "attachments/flight.png")).json()) as { blobId: string };
    await pool.query("INSERT INTO files (id, vault_id, folder_id, path, created_by) VALUES ('mine-g', $1, $2, 'Mine/g.png', $3)", [vault, mine, member.userId]);
    const answer = (await (await intent(member, bytes, "Mine/g.png", { docId: "mine-g" })).json()) as { blobId: string };
    expect(answer.blobId).not.toBe(opened.blobId);
    expect(await row(opened.blobId)).toMatchObject({ doc_id: null, rel_path: "attachments/flight.png" });
    // The same person's own retry still continues their upload.
    expect(((await (await intent(owner, bytes, "attachments/flight.png")).json()) as { blobId: string }).blobId).toBe(opened.blobId);
  });

  it("two people finishing the same picture at the same path end with one row", async () => {
    const bytes = png("twice");
    const ids: string[] = [];
    for (const user of [owner, member]) {
      const o = (await (await intent(user, bytes, "attachments/t.png")).json()) as { blobId: string; upload: { url: string; headers: Record<string, string> } };
      await app.fetch(new Request(o.upload.url, { method: "PUT", headers: o.upload.headers, body: new Uint8Array(bytes) }));
      ids.push(o.blobId);
    }
    expect(ids[0]).not.toBe(ids[1]);
    const done = await Promise.all([owner, member].map((u, i) => call(u, "POST", `/blobs/${ids[i]}/complete`, {})));
    expect(done.map((d) => d.status)).toEqual([200, 200]);
    const { rows } = await pool.query("SELECT status FROM blobs WHERE vault_id = $1", [vault]);
    expect(rows).toEqual([{ status: "ready" }]);
  });

  it("a file a group keeps someone out of can't be written through its folder", async () => {
    await pool.query("INSERT INTO files (id, vault_id, folder_id, path, created_by) VALUES ('kept', $1, $2, 'Shared/k.png', $3)", [
      vault, await seedFolder(vault, null, "Shared", "Shared", owner.userId), owner.userId,
    ]);
    const { rows } = await pool.query("SELECT folder_id FROM files WHERE id = 'kept'");
    await pool.query("INSERT INTO access_groups (id, organization_id, name) VALUES ('g1', $1, 'G')", [org]);
    await pool.query("INSERT INTO access_group_members (group_id, organization_id, user_id) VALUES ('g1', $1, $2)", [org, member.userId]);
    for (const [type, id, level] of [["folder", rows[0].folder_id, "edit"], ["file", "kept", "denied"]]) {
      await pool.query(
        "INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission) VALUES (gen_random_uuid()::text, $1, $2, $3, 'group', 'g1', $4)",
        [org, type, id, level],
      );
    }
    expect((await intent(member, png("over"), "Shared/k.png", { docId: "kept" })).status).toBe(403);
    expect((await intent(owner, png("over"), "Shared/k.png", { docId: "kept" })).status).toBe(200);
  });

  it("a stored object that isn't what it says never stands in for another person's upload", async () => {
    const bytes = png("wanted");
    const id = randomUUID();
    await pool.query(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, rel_path, filename, storage_provider, storage_key, status, created_by)
       VALUES ($1, $2, $3, $4, $5, 'image/png', 'attachments/w.png', 'w.png', 's3', 'k', 'ready', $6)`,
      [id, vault, org, sha(bytes), bytes.byteLength, member.userId],
    );
    let stored = sha(png("not it"));
    let reads = 0;
    const real = stores.resolveStoreForRow;
    const spy = vi.spyOn(stores, "resolveStoreForRow").mockImplementation(async (r) =>
      r.storage_provider === "s3"
        ? ({ provider: "s3", contentSha: async () => (reads++, stored) } as unknown as stores.BlobStore)
        : real(r),
    );
    try {
      const first = (await (await intent(owner, bytes, "attachments/w.png")).json()) as { deduped?: boolean };
      expect(first.deduped).toBeUndefined();
      expect(await row(id)).toBeUndefined();
      await pool.query("DELETE FROM blobs");
      await pool.query(
        `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, rel_path, filename, storage_provider, storage_key, status, created_by)
         VALUES ($1, $2, $3, $4, $5, 'image/png', 'attachments/w.png', 'w.png', 's3', 'k', 'ready', $6)`,
        [id, vault, org, sha(bytes), bytes.byteLength, member.userId],
      );
      stored = sha(bytes);
      reads = 0;
      for (let i = 0; i < 3; i++) {
        expect(((await (await intent(owner, bytes, "attachments/w.png")).json()) as { deduped?: boolean }).deduped).toBe(true);
      }
      expect(reads).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("a finished upload is served from a key its URL can't write to", async () => {
    const bytes = png("mine");
    const objects = new Map<string, Buffer>([["up", bytes]]);
    const bucket = {
      provider: "s3",
      uploadTtlSeconds: 900,
      copy: async (a: string, b: string) => (objects.has(a) ? (objects.set(b, objects.get(a)!), true) : false),
      head: async (k: string) => (objects.has(k) ? { size: objects.get(k)!.length } : null),
      peek: async (k: string) => objects.get(k) ?? null,
      delete: async (k: string) => void objects.delete(k),
      maxBytes: () => 1e9,
    } as unknown as stores.BlobStore;
    const spy = vi.spyOn(stores, "resolveStoreForRow").mockResolvedValue(bucket);
    try {
      for (const [id, size] of [["good", bytes.length], ["bad", 5]] as const) {
        await pool.query(
          `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, rel_path, filename, storage_provider, storage_key, status, created_by)
           VALUES ($1, $2, $3, $4, $5, 'image/png', $6, 'm.png', 's3', 'up', 'pending', $7)`,
          [id, vault, org, id === "good" ? sha(bytes) : "c".repeat(64), size, `attachments/${id}.png`, owner.userId],
        );
        objects.set("up", bytes);
        expect((await call(owner, "POST", `/blobs/${id}/complete`, {})).status).toBe(id === "good" ? 200 : 400);
        if (id === "good") {
          objects.set("up", png("evil"));
          const { rows } = await pool.query("SELECT storage_key FROM blobs WHERE id = 'good'");
          expect(objects.get(rows[0].storage_key)).toEqual(bytes);
        }
        // What the URL can still write is emptied once it has run out, not before.
        const { rows: due } = await pool.query("SELECT last_attempt_at > now() + interval '10 minutes' AS later FROM blob_deletions WHERE storage_key = 'up'");
        expect(due.some((d) => d.later)).toBe(true);
        await pool.query("DELETE FROM blob_deletions");
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("late or wrong bytes never touch a finished file", async () => {
    const bytes = png("done");
    const id = await upload(owner, bytes, "attachments/d.png");
    const put = (body: Buffer) =>
      new PostgresBlobStore().put({ key: id, blobId: id, vaultId: vault, body: Readable.from(body), size: body.length, mime: "image/png", sha256: sha(bytes), filename: "d.png" });
    await expect(put(png("evil"))).rejects.toThrow();
    await expect(put(bytes)).rejects.toThrow();
    expect(await row(id)).toMatchObject({ status: "ready", bytes: true });
  });
});

describe("what a restore point holds", () => {
  it("lets each stored object go with the last point that holds it, and keeps no unfinished bytes", async () => {
    await resetDb();
    org = await seedOrg("Keep", `keep-${randomUUID().slice(0, 8)}`);
    vault = await seedVault(org);
    const h = "d".repeat(64);
    for (const [cp, key] of [["c1", "k1"], ["c2", "k2"]]) {
      await pool.query("INSERT INTO vault_checkpoints (id, vault_id, kind) VALUES ($1, $2, 'manual')", [cp, vault]);
      await pool.query(
        "INSERT INTO vault_checkpoint_blobs (checkpoint_id, vault_id, rel_path, sha256, size, storage_provider, storage_key) VALUES ($1, $2, 'a', $3, 1, 's3', $4)",
        [cp, vault, h, key],
      );
    }
    await pool.query("DELETE FROM blob_deletions");
    await pool.query("DELETE FROM vault_checkpoints WHERE id = 'c1'");
    expect((await pool.query("SELECT storage_key FROM blob_deletions")).rows).toEqual([{ storage_key: "k1" }]);
    await pool.query(
      "INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, rel_path, storage_provider, status, data) VALUES ('half', $1, $2, $3, 1, 'image/png', 'attachments/h.png', 'postgres', 'pending', '\\x00')",
      [vault, org, h],
    );
    await pool.query("DELETE FROM blobs WHERE id = 'half'");
    expect((await pool.query("SELECT 1 FROM checkpoint_blob_bytes WHERE vault_id = $1", [vault])).rowCount).toBe(0);
  });

  it("a frozen root takes no file moved out of a folder", async () => {
    owner = await signUp(`f-${randomUUID().slice(0, 8)}@take.test`);
    await seedMember(org, owner.userId, "owner");
    await seedUserVaultGrant(org, owner.userId, "edit");
    const folder = await seedFolder(vault, null, "In", "In", owner.userId);
    const put = (path: string, folderId: string | null) =>
      call(owner, "POST", "/files", { vaultId: vault, folderId, path, id: "fr" });
    expect((await put("In/a.png", folder)).status).toBeLessThan(300);
    await pool.query("UPDATE vaults SET root_frozen = true WHERE id = $1", [vault]);
    const moved = await put("a.png", null);
    expect(moved.status).toBe(403);
    expect(await moved.json()).toMatchObject({ code: "root_frozen" });
  });
});

describe("small inputs that used to slip through", () => {
  it("a made-up type gets the ordinary size limit", () => {
    for (const m of ["constructor", "toString", "__proto__"]) expect(maxBytesForMime(m)).toBe(maxBytesForMime("x/unknown"));
  });
  it("a link with an encoded NUL is skipped, the rest kept", () => {
    expect(assetRefsFromMarkdown("![](attachments/a%00.png) ![](attachments/b.png)")).toEqual(["attachments/a%00.png", "attachments/b.png"]);
  });
});
