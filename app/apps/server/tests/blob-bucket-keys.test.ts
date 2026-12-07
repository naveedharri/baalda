import "./helpers/s3-route-env.js";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { seedMember, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";
import { MemoryBlobStore } from "../src/blobs/memory-store.js";
import { resetBlobStores, setBlobStoreOverride } from "../src/blobs/store.js";
import { objectKey } from "../src/blobs/keys.js";

// On a bucket (production), an upload is a presigned PUT that is not bound to
// the bytes it carries. Two rows with the same content used to share one
// object key, so a second upload of a file's bytes (as another file) could
// write over the first file's object, and failing its own check deleted it.
const app = createApp(testAppDeps());
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JUNK = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9, 9, 9, 9, 9]);
const SHA = createHash("sha256").update(PNG).digest("hex");
let memory: MemoryBlobStore;

function call(user: TestUser, method: string, path: string, body?: unknown) {
  return app.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { authorization: `Bearer ${user.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

async function keyOf(blobId: string): Promise<string> {
  const { rows } = await pool.query("SELECT storage_key, storage_provider FROM blobs WHERE id = $1", [blobId]);
  expect(rows[0].storage_provider).toBe("s3");
  return rows[0].storage_key as string;
}

afterAll(async () => {
  resetBlobStores();
  await pool.end();
});

describe("uploads to a bucket never share a writable object", () => {
  let owner: TestUser;
  let vault: string;
  let f1: string;
  let f2: string;
  let firstKey: string;

  beforeEach(async () => {
    await resetDb();
    resetBlobStores();
    memory = new MemoryBlobStore();
    setBlobStoreOverride("s3", memory);
    owner = await signUp(`owner+${randomUUID().slice(0, 8)}@bucket.test`);
    const org = await seedOrg("Acme", `bucket-${randomUUID().slice(0, 8)}`);
    await seedMember(org, owner.userId, "owner");
    vault = await seedVault(org);
    await seedVaultGrant(org, "edit");
    f1 = randomUUID();
    f2 = randomUUID();
    expect((await call(owner, "POST", "/api/files", { vaultId: vault, docId: f1, path: "plan.png" })).status).toBe(201);
    expect((await call(owner, "POST", "/api/files", { vaultId: vault, docId: f2, path: "copy.png" })).status).toBe(201);
    // File 1 uploaded the normal way: intent, PUT (here: straight into the store), complete.
    const plan = (await (await call(owner, "POST", `/api/vaults/${vault}/blobs/intent`, {
      sha256: SHA, size: PNG.byteLength, mime: "image/png", relPath: "plan.png", docId: f1,
    })).json()) as { blobId: string };
    firstKey = await keyOf(plan.blobId);
    memory.objects.set(firstKey, PNG);
    expect((await call(owner, "POST", `/api/blobs/${plan.blobId}/complete`, {})).status).toBe(200);
  });

  it("gives a second upload of the same bytes its own object", async () => {
    const res = await call(owner, "POST", `/api/vaults/${vault}/blobs/intent`, {
      sha256: SHA, size: PNG.byteLength, mime: "image/png", relPath: "copy.png", docId: f2,
    });
    const plan = (await res.json()) as { blobId: string; upload?: { url: string } };
    const secondKey = await keyOf(plan.blobId);
    expect(secondKey).not.toBe(firstKey);
    // Whatever arrives at the second upload's object, the first file's is untouched…
    memory.objects.set(secondKey, JUNK);
    expect(memory.objects.get(firstKey)?.equals(PNG)).toBe(true);
    // …and so it is when that upload then fails its check.
    const bad = await call(owner, "POST", `/api/blobs/${plan.blobId}/complete`, { sha256: "0".repeat(64) });
    expect(bad.status).toBe(400);
    expect(memory.objects.get(firstKey)?.equals(PNG)).toBe(true);
    expect(memory.objects.has(secondKey)).toBe(false);
  });

  it("moves an older pending upload off the shared key when it is asked for again", async () => {
    const shared = objectKey(vault, SHA);
    await pool.query("UPDATE blobs SET storage_key = $1 WHERE doc_id = $2", [shared, f1]);
    memory.objects.delete(firstKey);
    memory.objects.set(shared, PNG);
    const pendingId = randomUUID();
    await pool.query(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, rel_path, filename, storage_provider,
                          storage_key, status, created_by, doc_id)
       SELECT $1, $2, v.organization_id, $3, $4, 'image/png', 'copy.png', 'copy.png', 's3', $5, 'pending', $6, $7
         FROM vaults v WHERE v.id = $2`,
      [pendingId, vault, SHA, PNG.byteLength, shared, owner.userId, f2],
    );
    const res = await call(owner, "POST", `/api/vaults/${vault}/blobs/intent`, {
      sha256: SHA, size: PNG.byteLength, mime: "image/png", relPath: "copy.png", docId: f2,
    });
    const plan = (await res.json()) as { blobId: string; upload?: { url: string } };
    expect(plan.blobId).toBe(pendingId);
    const key = await keyOf(pendingId);
    expect(key).toBe(`${shared}.${pendingId}`);
    expect(plan.upload?.url).toContain(encodeURIComponent(pendingId).slice(0, 8));
    // Asked again: the key stays where it is.
    await call(owner, "POST", `/api/vaults/${vault}/blobs/intent`, {
      sha256: SHA, size: PNG.byteLength, mime: "image/png", relPath: "copy.png", docId: f2,
    });
    expect(await keyOf(pendingId)).toBe(key);
  });

  it("a failed upload never deletes an object another row still uses", async () => {
    // Rows from before uploads had their own keys: the first file's object on
    // the plain content key, and a pending upload sharing it.
    const shared = objectKey(vault, SHA);
    await pool.query("UPDATE blobs SET storage_key = $1 WHERE doc_id = $2", [shared, f1]);
    memory.objects.delete(firstKey);
    memory.objects.set(shared, PNG);
    const pendingId = randomUUID();
    await pool.query(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, rel_path, filename, storage_provider,
                          storage_key, status, created_by, doc_id)
       SELECT $1, $2, v.organization_id, $3, $4, 'image/png', 'copy.png', 'copy.png', 's3', $5, 'pending', $6, $7
         FROM vaults v WHERE v.id = $2`,
      [pendingId, vault, SHA, PNG.byteLength, shared, owner.userId, f2],
    );
    const bad = await call(owner, "POST", `/api/blobs/${pendingId}/complete`, { sha256: "0".repeat(64) });
    expect(bad.status).toBe(400);
    expect(memory.objects.get(shared)?.equals(PNG)).toBe(true);
    // The download still serves the first file's bytes.
    const { rows } = await pool.query("SELECT id FROM blobs WHERE doc_id = $1 AND status = 'ready'", [f1]);
    expect(rows).toHaveLength(1);
  });
});
