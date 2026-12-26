// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { BLOB_BATCH_MAX } from "../src/http/routes/blob-batch.js";
import { pool } from "../src/db/pool.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import { seedMember, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/** Many small file steps in one request: each answers what its own route answers. */
const app = createApp(testAppDeps());
const shaOf = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function call(user: TestUser | null, method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
  return app.fetch(
    new Request(`http://local/api${path}`, {
      method,
      headers: {
        ...(user ? { authorization: `Bearer ${user.token}` } : {}),
        "content-type": "application/json",
        "accept-encoding": "gzip",
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}
type Result = { status: number; body: Record<string, any> };
async function batch(user: TestUser | null, vault: string, requests: unknown[], extra = {}): Promise<Result[]> {
  const res = await call(user, "POST", `/vaults/${vault}/blobs/batch`, { requests }, { ...extra, "accept-encoding": "identity" });
  expect(res.status).toBe(200);
  return ((await res.json()) as { results: Result[] }).results;
}
const intentFor = (bytes: Buffer, relPath: string) => ({
  op: "intent",
  body: {
    sha256: shaOf(bytes),
    size: bytes.length,
    mime: "text/csv",
    filename: relPath,
    register: { docId: randomUUID(), relPath, folderId: null },
  },
});

describe("file steps sent together", () => {
  let owner: TestUser;
  let org: string;
  let vault: string;
  beforeEach(async () => {
    await resetDb();
    owner = await signUp("owner@batch.com");
    org = await seedOrg("Batch", "batch");
    await seedMember(org, owner.userId, "owner");
    vault = await seedVault(org);
    await seedVaultGrant(org, "edit");
  });
  afterAll(async () => {
    await pool.end();
  });

  it("takes files up and hands their addresses back, in the order asked", async () => {
    const files = Array.from({ length: 20 }, (_, i) => ({ path: `f${i}.csv`, bytes: Buffer.from(`a,${i}\n`) }));
    const plans = await batch(owner, vault, files.map((f) => intentFor(f.bytes, f.path)));
    expect(plans.map((p) => p.status)).toEqual(files.map(() => 200));
    expect(plans.map((p) => p.body.file.path)).toEqual(files.map((f) => f.path));
    for (const [i, p] of plans.entries()) {
      const put = await app.fetch(
        new Request(p.body.upload.url.replace(/^https?:\/\/[^/]+/, "http://local"), {
          method: "PUT",
          headers: p.body.upload.headers,
          body: files[i].bytes,
        }),
      );
      expect(put.status).toBeLessThan(300);
    }
    const done = await batch(owner, vault, plans.map((p) => ({ op: "complete", id: p.body.blobId, body: {} })));
    expect(done.map((d) => d.body.file.status)).toEqual(files.map(() => "created"));
    const { rows } = await pool.query("SELECT path FROM files WHERE vault_id = $1", [vault]);
    expect(rows).toHaveLength(20);
    const urls = await batch(owner, vault, plans.map((p) => ({ op: "url", id: p.body.blobId })));
    for (const [i, u] of urls.entries()) {
      const single = await (await call(owner, "GET", `/blobs/${plans[i].body.blobId}/url`, undefined, { "accept-encoding": "identity" })).json();
      expect(u).toEqual({ status: 200, body: single });
    }
    // Known bytes answer without an upload, exactly like the single request.
    const [again] = await batch(owner, vault, [intentFor(files[0].bytes, "f0.csv")]);
    expect(again.body.deduped).toBe(true);
  });

  it("one item's refusal is its own, and matches the single request's", async () => {
    const good = intentFor(Buffer.from("ok"), "ok.csv");
    const bad = { op: "intent", body: { sha256: "nope", size: 1 } };
    const missing = { op: "url", id: randomUUID() };
    const odd = [{ op: "delete", id: "x" }, { op: "url", id: "../../notes" }, null, "x", { op: "complete" }];
    const res = await batch(owner, vault, [good, bad, missing, ...odd]);
    expect(res.map((r) => r.status)).toEqual([200, 400, 404, 400, 400, 400, 400, 400]);
    const alone = await call(owner, "POST", `/vaults/${vault}/blobs/intent`, bad.body, { "accept-encoding": "identity" });
    expect(res[1]).toEqual({ status: alone.status, body: await alone.json() });
  });

  it("gives nobody anything their single requests would not", async () => {
    const [plan] = await batch(owner, vault, [intentFor(Buffer.from("secret"), "s.csv")]);
    const id = plan.body.blobId as string;
    await pool.query("UPDATE blobs SET status = 'ready', data = $2 WHERE id = $1", [id, Buffer.from("secret")]);
    const stranger = await signUp("stranger@batch.com");
    const asks = [{ op: "url", id }, { op: "complete", id }, intentFor(Buffer.from("x"), "x.csv")];
    for (const who of [stranger, null]) {
      const res = await batch(who, vault, asks);
      for (const r of res) expect([401, 403, 404]).toContain(r.status);
      expect(JSON.stringify(res)).not.toContain("\"url\"");
    }
    const { rows } = await pool.query("SELECT 1 FROM blobs WHERE vault_id = $1", [vault]);
    expect(rows).toHaveLength(1);
  });

  it("a read-only copy may ask for addresses and nothing else", async () => {
    const [plan] = await batch(owner, vault, [intentFor(Buffer.from("ro"), "ro.csv")]);
    const res = await batch(
      owner,
      vault,
      [intentFor(Buffer.from("new"), "new.csv"), { op: "complete", id: plan.body.blobId }],
      { "x-baalda-read-only": "1" },
    );
    expect(res.map((r) => [r.status, r.body.code])).toEqual([
      [403, "no_write_access"],
      [403, "no_edit_permission"],
    ]);
  });

  it("is bounded", async () => {
    const path = `/vaults/${vault}/blobs/batch`;
    for (const requests of [undefined, [], "x", Array.from({ length: BLOB_BATCH_MAX + 1 }, () => ({}))]) {
      expect((await call(owner, "POST", path, { requests })).status).toBe(400);
    }
    const res = await batch(owner, vault, [{ op: "batch", id: "x" }]);
    expect(res[0].status).toBe(400);
  });
});
