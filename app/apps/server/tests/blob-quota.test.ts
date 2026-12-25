import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { seedMember, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";
import { config } from "../src/config.js";

/**
 * Per-vault attachment storage quota.
 *
 * The accounting remains available to members, while uploads on a
 * billing-enabled server first require a Pro vault. A self-hosted server must
 * never meet a quota, and a Pro vault is unlimited.
 */
const app = createApp(testAppDeps());

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const LIMIT_BYTES = config.freeMaxStorageMb * 1024 * 1024;

let owner: TestUser;
let orgId = "";
let vaultId = "";

/** Occupy `bytes` of the vault's quota with a `ready` row. The `size` column is
 *  what the sum reads; no real bytes are needed to test an accounting rule. */
async function occupy(bytes: number, status: "ready" | "pending" = "ready"): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, rel_path, filename,
                        storage_provider, status, data)
     VALUES ($1, $2, $3, $4, $5, 'image/png', $6, 'x.png', 'postgres', $7,
             CASE WHEN $7 = 'ready' THEN decode('000102','hex') ELSE NULL END)`,
    [id, vaultId, orgId, randomUUID().replace(/-/g, "") + "f".repeat(32), bytes,
      `attachments/${id}.png`, status],
  );
  return id;
}

function intent(user: TestUser, body: Record<string, unknown>) {
  return app.fetch(
    new Request(`http://local/api/vaults/${vaultId}/blobs/intent`, {
      method: "POST",
      headers: { authorization: `Bearer ${user.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

const newUpload = () => ({
  sha256: createHash("sha256").update(randomUUID()).digest("hex"),
  size: PNG.byteLength,
  mime: "image/png",
  relPath: `attachments/${randomUUID()}.png`,
});

const storage = (user: TestUser) =>
  app.fetch(
    new Request(`http://local/api/vaults/${vaultId}/storage`, {
      headers: { authorization: `Bearer ${user.token}` },
    }),
  );

afterAll(async () => {
  await pool.end();
});

describe("storage quota", () => {
  beforeEach(async () => {
    await resetDb();
    owner = await signUp(`owner-${randomUUID().slice(0, 8)}@quota.com`);
    orgId = await seedOrg("Quota Co", `quota-${randomUUID().slice(0, 8)}`);
    await seedMember(orgId, owner.userId, "owner");
    vaultId = await seedVault(orgId);
    await seedVaultGrant(orgId, "edit");
  });

  afterEach(() => {
    delete process.env.POLAR_ACCESS_TOKEN;
  });

  it("enforces the free storage limit for embedded attachments", async () => {
    process.env.POLAR_ACCESS_TOKEN = "test-token";
    await occupy(LIMIT_BYTES);

    const res = await intent(owner, newUpload());
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: "storage_limit_reached" });
  });

  it("the direct upload route meets the same limit", async () => {
    process.env.POLAR_ACCESS_TOKEN = "test-token";
    await occupy(LIMIT_BYTES);
    const res = await app.fetch(
      new Request(`http://local/api/vaults/${vaultId}/blobs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${owner.token}`,
          "content-type": "image/png",
          "x-rel-path": `attachments/${randomUUID()}.png`,
        },
        body: PNG,
      }),
    );
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: "storage_limit_reached" });
  });

  it("uploads sent together don't each fit in the same room", async () => {
    process.env.POLAR_ACCESS_TOKEN = "test-token";
    await occupy(LIMIT_BYTES - PNG.byteLength - 2);
    const sent = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        app.fetch(
          new Request(`http://local/api/vaults/${vaultId}/blobs`, {
            method: "POST",
            headers: { authorization: `Bearer ${owner.token}`, "content-type": "image/png", "x-rel-path": `attachments/p${i}.png` },
            body: Buffer.concat([PNG, Buffer.from([i])]),
          }),
        ),
      ),
    );
    expect(sent.map((r) => r.status).sort()).toEqual([201, 402, 402, 402, 402, 402]);
  });

  it("unfinished new versions of one file stop being free after a few", async () => {
    process.env.POLAR_ACCESS_TOKEN = "test-token";
    const held = await occupy(LIMIT_BYTES);
    const relPath = `attachments/${held}.png`;
    const again = () => intent(owner, { ...newUpload(), relPath });
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) seen.push((await again()).status);
    expect(seen).toEqual([200, 200, 200, 200, 402, 402]);
  });

  it("files only a restore point keeps are free up to one more allowance", async () => {
    process.env.POLAR_ACCESS_TOKEN = "test-token";
    await pool.query("INSERT INTO vault_checkpoints (id, vault_id, kind) VALUES ('cp', $1, 'manual')", [vaultId]);
    const pin = (path: string, bytes: number) =>
      pool.query(
        `INSERT INTO vault_checkpoint_blobs (checkpoint_id, vault_id, rel_path, sha256, size, storage_provider, storage_key)
         VALUES ('cp', $1, $2, $3, $4, 's3', $2)`,
        [vaultId, path, createHash("sha256").update(path).digest("hex"), bytes],
      );
    await pin("a", LIMIT_BYTES);
    expect((await intent(owner, newUpload())).status).toBe(200);
    await pin("b", LIMIT_BYTES);
    expect((await intent(owner, newUpload())).status).toBe(402);
  });

  it("counts pending rows in reported storage", async () => {
    process.env.POLAR_ACCESS_TOKEN = "test-token";
    await occupy(LIMIT_BYTES, "pending");
    const body = (await (await storage(owner)).json()) as {
      usedBytes: number;
      pendingBytes: number;
    };
    expect(body.usedBytes).toBe(LIMIT_BYTES);
    expect(body.pendingBytes).toBe(LIMIT_BYTES);
  });

  it("never 402s with billing off, however full the vault is", async () => {
    await occupy(LIMIT_BYTES * 4);
    const res = await intent(owner, newUpload());
    expect(res.status).toBe(200);
  });

  it("never 402s for a vault with an active subscription", async () => {
    process.env.POLAR_ACCESS_TOKEN = "test-token";
    await occupy(LIMIT_BYTES * 4);
    await pool.query(
      `INSERT INTO subscriptions (organization_id, plan, status) VALUES ($1, 'pro', 'active')`,
      [orgId],
    );
    expect((await intent(owner, newUpload())).status).toBe(200);
  });

  it("allows embedded uploads in a Free vault without legacy account flags", async () => {
    process.env.POLAR_ACCESS_TOKEN = "test-token";
    expect((await intent(owner, newUpload())).status).toBe(200);
  });

  describe("GET /api/vaults/:vaultId/storage", () => {
    it("reports usage and a null limit when nothing caps the vault", async () => {
      await occupy(1000);
      await occupy(500, "pending");
      const body = (await (await storage(owner)).json()) as Record<string, unknown>;
      expect(body).toEqual({
        usedBytes: 1500,
        pendingBytes: 500,
        blobCount: 2,
        // Unlimited is `null`, not a huge number, so a client renders
        // "unlimited" rather than a meaningless bar.
        limitBytes: null,
      });
    });

    it("reports the free-tier limit when billing is on", async () => {
      process.env.POLAR_ACCESS_TOKEN = "test-token";
      const body = (await (await storage(owner)).json()) as { limitBytes: number };
      expect(body.limitBytes).toBe(LIMIT_BYTES);
    });

    it("is member-gated, not write-gated", async () => {
      const reader = await signUp(`reader-${randomUUID().slice(0, 8)}@quota.com`);
      expect((await storage(reader)).status).toBe(403);
      await seedMember(orgId, reader.userId, "member");
      expect((await storage(reader)).status).toBe(200);
    });
  });
});


describe("attachment allowance of vaults made before the Free limit", () => {
  beforeEach(async () => {
    await resetDb();
    owner = await signUp(`owner-${randomUUID().slice(0, 8)}@grace.com`);
    orgId = await seedOrg("Grace Co", `grace-${randomUUID().slice(0, 8)}`);
    await seedMember(orgId, owner.userId, "owner");
    vaultId = await seedVault(orgId);
    await seedVaultGrant(orgId, "edit");
    process.env.POLAR_ACCESS_TOKEN = "test-token";
  });

  afterEach(() => {
    delete process.env.POLAR_ACCESS_TOKEN;
  });

  const extra = config.freeStorageExistingExtraMb * 1024 * 1024;
  const setBaseline = (bytes: number | null) =>
    pool.query(`UPDATE vaults SET free_storage_baseline_bytes = $2 WHERE id = $1`, [vaultId, bytes]);

  it("a vault made after the limit meets the plain limit", async () => {
    await occupy(LIMIT_BYTES);
    const res = await intent(owner, newUpload());
    expect(res.status).toBe(402);
  });

  it("a vault already over the limit keeps adding up to its own allowance", async () => {
    const had = LIMIT_BYTES * 2;
    await occupy(had);
    await setBaseline(had);
    expect((await intent(owner, newUpload())).status).toBe(200);
    await occupy(extra - PNG.byteLength);
    const res = await intent(owner, newUpload());
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: "storage_limit_reached" });
  });

  it("a small vault gets the plain limit, not its usage plus the extra", async () => {
    await setBaseline(1024);
    await occupy(LIMIT_BYTES);
    expect((await intent(owner, newUpload())).status).toBe(402);
  });

  it("a held empty file can't be swapped for a big one past the limit", async () => {
    await occupy(LIMIT_BYTES);
    const empty = await occupy(0);
    const { rows } = await pool.query<{ rel_path: string }>(`SELECT rel_path FROM blobs WHERE id = $1`, [empty]);
    const res = await intent(owner, { ...newUpload(), size: 1024 * 1024, relPath: rows[0].rel_path });
    expect(res.status).toBe(402);
  });

  it("an empty placeholder can't be filled past the limit: only what a version grows by counts", async () => {
    await occupy(LIMIT_BYTES);
    const placeholder = await occupy(PNG.byteLength);
    const { rows } = await pool.query<{ rel_path: string }>(`SELECT rel_path FROM blobs WHERE id = $1`, [placeholder]);
    // Same size as held: fine.
    expect((await intent(owner, { ...newUpload(), relPath: rows[0].rel_path })).status).toBe(200);
    // Growing it past the limit: refused like a new file.
    const res = await intent(owner, { ...newUpload(), size: 1024 * 1024, relPath: rows[0].rel_path });
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: "storage_limit_reached" });
  });

  it("the storage figure shows an older vault's own allowance", async () => {
    const had = LIMIT_BYTES * 2;
    await occupy(had);
    await setBaseline(had);
    const body = (await (await storage(owner)).json()) as { limitBytes: number };
    expect(body.limitBytes).toBe(had + extra);
  });

  it("a new version at an attachment's path replaces the older one, so the limit stays true", async () => {
    process.env.POLAR_ACCESS_TOKEN = "test-token";
    const rel = `attachments/${randomUUID()}.png`;
    for (let i = 0; i < 3; i++) {
      const body = Buffer.concat([PNG, Buffer.from([i])]);
      const res = await app.fetch(
        new Request(`http://local/api/vaults/${vaultId}/blobs`, {
          method: "POST",
          headers: { authorization: `Bearer ${owner.token}`, "content-type": "image/png", "x-rel-path": rel },
          body,
        }),
      );
      expect(res.status).toBe(201);
    }
    const { rows } = await pool.query<{ size: string }>(
      "SELECT size FROM blobs WHERE vault_id = $1 AND rel_path = $2 AND status = 'ready'",
      [vaultId, rel],
    );
    expect(rows.map((r) => Number(r.size))).toEqual([PNG.byteLength + 1]);
  });

  it("a new version of an attachment the server holds is never held back", async () => {
    const id = await occupy(LIMIT_BYTES * 3);
    const { rows } = await pool.query<{ rel_path: string }>(`SELECT rel_path FROM blobs WHERE id = $1`, [id]);
    const res = await intent(owner, { ...newUpload(), relPath: rows[0].rel_path });
    expect(res.status).toBe(200);
    expect((await intent(owner, newUpload())).status).toBe(402);
  });
});
