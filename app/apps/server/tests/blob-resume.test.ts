import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeS3 } from "./helpers/fake-s3.js";
import type { TestUser } from "./helpers/auth.js";

/**
 * A large upload picked up again: after a restart, after its links ran out,
 * after the last answer got lost, and given up. Against a bucket in this
 * process, or a real one with `S3_TEST_ENDPOINT` (see blob-s3.test.ts).
 */
const MB = 1024 * 1024;
const real = process.env.S3_TEST_ENDPOINT;
const bucket = new FakeS3();
let app: { fetch: (r: Request) => Response | Promise<Response> };
let pool: import("pg").Pool;
let h: typeof import("./helpers/seed.js") & typeof import("./helpers/auth.js") & typeof import("./helpers/db.js");
let gc: typeof import("../src/blobs/gc.js");

beforeAll(async () => {
  await bucket.start();
  Object.assign(process.env, {
    BLOB_STORAGE: "s3",
    S3_ENDPOINT: real ?? bucket.url,
    S3_BUCKET: process.env.S3_TEST_BUCKET ?? "b",
    S3_ACCESS_KEY_ID: process.env.S3_TEST_ACCESS_KEY_ID ?? "k",
    S3_SECRET_ACCESS_KEY: process.env.S3_TEST_SECRET_ACCESS_KEY ?? "s",
    S3_FORCE_PATH_STYLE: "true",
    S3_CHECKSUM_MODE: "none",
    S3_KEY_PREFIX: "test-resume",
    S3_MULTIPART_THRESHOLD_BYTES: String(10 * MB),
    S3_MULTIPART_PART_BYTES: String(5 * MB),
    MAX_VIDEO_MB: "120",
  });
  delete process.env.MAX_BLOB_BYTES_DIRECT;
  const { createApp } = await import("../src/http/app.js");
  const { testAppDeps } = await import("./helpers/app.js");
  h = { ...(await import("./helpers/seed.js")), ...(await import("./helpers/auth.js")), ...(await import("./helpers/db.js")) };
  gc = await import("../src/blobs/gc.js");
  ({ pool } = await import("../src/db/pool.js"));
  app = createApp(testAppDeps());
});
afterAll(async () => {
  await pool.end();
  await bucket.stop();
});

let owner: TestUser;
let mate: TestUser;
let outsider: TestUser;
let org: string;
let vault: string;
let folder: string;
beforeEach(async () => {
  bucket.intercept = null;
  await h.resetDb();
  owner = await h.signUp("owner@resume.com");
  mate = await h.signUp("mate@resume.com");
  outsider = await h.signUp("outsider@resume.com");
  org = await h.seedOrg("Acme", "acme-resume");
  await h.seedMember(org, owner.userId, "owner");
  await h.seedMember(org, mate.userId, "member");
  await h.seedMember(org, outsider.userId, "member");
  vault = await h.seedVault(org);
  folder = await h.seedFolder(vault, null, "Videos", "Videos");
  await h.sealVault(org);
  await h.seedUserVaultGrant(org, owner.userId, "edit");
  await h.seedShare(org, "folder", folder, mate.userId, "edit");
});

const call = async (u: TestUser, method: string, path: string, body?: unknown) => {
  const res = await app.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { authorization: `Bearer ${u.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
};
/** Made-up mp4 bytes: a header the server recognises, then noise. */
const video = (size: number): Buffer => {
  const b = randomBytes(size);
  Buffer.from("00000020667479706d703432000000006d70343269736f6d", "hex").copy(b);
  return b;
};
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const intent = (u: TestUser, bytes: Buffer, docId: string, name = "a.mp4", extra: object = { resumable: true }) =>
  call(u, "POST", `/api/vaults/${vault}/blobs/intent`, {
    sha256: sha(bytes),
    size: bytes.length,
    mime: "video/mp4",
    relPath: `Videos/${name}`,
    filename: name,
    register: { docId, relPath: `Videos/${name}`, folderId: folder },
    ...extra,
  });
interface Up {
  uploadId: string;
  partBytes: number;
  parts: { partNumber: number; url: string }[];
  uploaded?: { partNumber: number; etag: string }[];
  assembled?: boolean;
}
const send = async (up: Up, bytes: Buffer, only?: number[]) => {
  const out: { partNumber: number; etag: string }[] = [];
  for (const p of up.parts.filter((x) => !only || only.includes(x.partNumber))) {
    const at = (p.partNumber - 1) * up.partBytes;
    const res = await fetch(p.url, { method: "PUT", body: bytes.subarray(at, at + up.partBytes) });
    expect(res.status).toBe(200);
    out.push({ partNumber: p.partNumber, etag: res.headers.get("etag")! });
  }
  return out;
};
const rowOf = async (id: string) => (await pool.query("SELECT * FROM blobs WHERE id = $1", [id])).rows[0];

describe("an upload picked up again", () => {
  it("sends only what is missing, and the whole file arrives", async () => {
    const bytes = video(23 * MB + 7);
    const doc = randomUUID();
    const first = (await intent(mate, bytes, doc)).body;
    expect(first.upload.parts.map((p: { partNumber: number }) => p.partNumber)).toEqual([1, 2, 3, 4, 5]);
    const sent = await send(first.upload, bytes, [1, 3]);
    // The app was closed here. It comes back with the id it kept.
    const again = (await intent(mate, bytes, doc, "a.mp4", { resumable: true, uploadId: first.upload.uploadId })).body;
    expect(again.blobId).toBe(first.blobId);
    expect(again.upload.uploadId).toBe(first.upload.uploadId);
    expect(again.upload.uploaded.map((p: { partNumber: number }) => p.partNumber)).toEqual([1, 3]);
    expect(again.upload.uploaded.map((p: { etag: string }) => p.etag)).toEqual(sent.map((p) => p.etag));
    expect(again.upload.parts.map((p: { partNumber: number }) => p.partNumber)).toEqual([2, 4, 5]);
    const rest = await send(again.upload, bytes);
    const done = await call(mate, "POST", `/api/blobs/${first.blobId}/complete`, {
      uploadId: first.upload.uploadId, parts: [...rest, ...sent], sha256: sha(bytes),
    });
    expect(done.status).toBe(200);
    const link = (await call(mate, "GET", `/api/blobs/${first.blobId}/url`)).body;
    const got = Buffer.from(await (await fetch(link.url)).arrayBuffer());
    expect(sha(got)).toBe(sha(bytes));
    // A piece of it, which is how a large download goes.
    const piece = await fetch(link.url, { headers: { range: `bytes=${5 * MB}-${6 * MB - 1}` } });
    expect(piece.status).toBe(206);
    expect(Buffer.from(await piece.arrayBuffer()).equals(bytes.subarray(5 * MB, 6 * MB))).toBe(true);
  });

  it("renamed on the way: the same upload goes on, for the file as it is called now", async () => {
    const bytes = video(12 * MB);
    const first = (await intent(mate, bytes, randomUUID())).body;
    const sent = await send(first.upload, bytes, [1, 2]);
    const known = { resumable: true, uploadId: first.upload.uploadId, blobId: first.blobId };
    // Only its owner's, only these bytes.
    expect((await intent(owner, bytes, randomUUID(), "theirs.mp4", known)).body.blobId).not.toBe(first.blobId);
    expect((await intent(mate, video(12 * MB), randomUUID(), "other.mp4", known)).body.blobId).not.toBe(first.blobId);
    const doc = randomUUID();
    const again = (await intent(mate, bytes, doc, "new name.mp4", known)).body;
    expect(again.blobId).toBe(first.blobId);
    expect(again.upload.uploaded.length).toBe(2);
    const rest = await send(again.upload, bytes);
    const done = await call(mate, "POST", `/api/blobs/${first.blobId}/complete`, { uploadId: first.upload.uploadId, parts: [...sent, ...rest] });
    expect(done.status).toBe(200);
    expect(done.body.file).toMatchObject({ path: "Videos/new name.mp4" });
    const files = await pool.query("SELECT id, path FROM files WHERE vault_id = $1", [vault]);
    expect(files.rows).toEqual([{ id: doc, path: "Videos/new name.mp4" }]);
    // Never into a folder this person may not add to.
    const locked = await h.seedFolder(vault, null, "Closed", "Closed");
    const next = video(12 * MB);
    const mine = (await intent(mate, next, randomUUID(), "z.mp4")).body;
    const moved = await call(mate, "POST", `/api/vaults/${vault}/blobs/intent`, {
      sha256: sha(next), size: next.length, mime: "video/mp4", relPath: "Closed/z.mp4", filename: "z.mp4",
      register: { docId: randomUUID(), relPath: "Closed/z.mp4", folderId: locked },
      resumable: true, uploadId: mine.upload.uploadId, blobId: mine.blobId,
    });
    expect(moved.status).toBe(403);
    expect((await rowOf(mine.blobId)).rel_path).toBe("Videos/z.mp4");
  });

  it("starts a new one when the bucket no longer knows the old one", async () => {
    const bytes = video(12 * MB);
    const doc = randomUUID();
    const first = (await intent(mate, bytes, doc)).body;
    for (const gone of ["not-an-upload", first.upload.uploadId.slice(0, -2) + "zz"]) {
      const again = await intent(mate, bytes, doc, "a.mp4", { resumable: true, uploadId: gone });
      expect(again.status).toBe(200);
      expect(again.body.upload.uploaded).toBeUndefined();
      expect(again.body.upload.parts.length).toBe(3);
      expect(again.body.upload.uploadId).not.toBe(gone);
    }
  });

  it.skipIf(real)("starts a new one when the bucket key may not list parts", async () => {
    const bytes = video(12 * MB);
    const doc = randomUUID();
    const first = (await intent(mate, bytes, doc)).body;
    await send(first.upload, bytes, [1]);
    bucket.intercept = (req, url) => (req.method === "GET" && url.searchParams.has("uploadId") ? 403 : null);
    try {
      const again = await intent(mate, bytes, doc, "a.mp4", { resumable: true, uploadId: first.upload.uploadId });
      expect(again.status).toBe(200);
      const parts = await send(again.body.upload, bytes);
      expect(parts.length).toBe(3);
      const done = await call(mate, "POST", `/api/blobs/${again.body.blobId}/complete`, { uploadId: again.body.upload.uploadId, parts });
      expect(done.status).toBe(200);
    } finally {
      bucket.intercept = null;
    }
  });

  it("only finishes when the parts were assembled and that answer got lost", async () => {
    const bytes = video(12 * MB);
    const doc = randomUUID();
    const first = (await intent(mate, bytes, doc)).body;
    const parts = await send(first.upload, bytes);
    const { createBlobStore } = await import("../src/blobs/store.js");
    const row = await rowOf(first.blobId);
    await (await createBlobStore()).completeMultipart(row.storage_key, first.upload.uploadId, parts);
    const again = (await intent(mate, bytes, doc, "a.mp4", { resumable: true, uploadId: first.upload.uploadId })).body;
    expect(again.upload).toMatchObject({ assembled: true, uploadId: first.upload.uploadId, parts: [] });
    const done = await call(mate, "POST", `/api/blobs/${first.blobId}/complete`, { uploadId: first.upload.uploadId, parts });
    expect(done.status).toBe(200);
    expect((await rowOf(first.blobId)).status).toBe("ready");
  });

  it("gives links a few at a time to an app that resumes, all at once to an older one", async () => {
    const bytes = video(101 * MB);
    const mine = (await intent(mate, bytes, randomUUID())).body;
    expect(mine.upload.parts.length).toBe(16);
    const more = await call(mate, "POST", `/api/blobs/${mine.blobId}/parts`, { uploadId: mine.upload.uploadId, partNumbers: [17, 21] });
    expect(more.status).toBe(200);
    expect(more.body.parts.map((p: { partNumber: number }) => p.partNumber)).toEqual([17, 21]);
    for (const partNumbers of [[], [22], [0], ["1"], Array.from({ length: 17 }, (_, i) => i + 1)]) {
      const bad = await call(mate, "POST", `/api/blobs/${mine.blobId}/parts`, { uploadId: mine.upload.uploadId, partNumbers });
      expect(bad.status, JSON.stringify(partNumbers)).toBe(400);
    }
    const older = (await intent(mate, bytes, randomUUID(), "b.mp4", {})).body;
    expect(older.upload.parts.length).toBe(21);
    const byToken = await app.fetch(new Request(older.upload.partsUrl, { method: "POST", body: JSON.stringify({ partNumbers: [3] }) }));
    expect(byToken.status).toBe(200);
  });

  it("asks who may still write, every time", async () => {
    const bytes = video(12 * MB);
    const mine = (await intent(mate, bytes, randomUUID())).body;
    const ask = (u: TestUser) =>
      call(u, "POST", `/api/blobs/${mine.blobId}/parts`, { uploadId: mine.upload.uploadId, partNumbers: [1] });
    expect((await ask(mate)).status).toBe(200);
    // Not theirs: it does not exist, for the owner either.
    expect((await ask(outsider)).status).toBe(404);
    expect((await ask(owner)).status).toBe(404);
    expect((await call(outsider, "DELETE", `/api/blobs/${mine.blobId}/upload`)).status).toBe(404);
    await pool.query("DELETE FROM shares WHERE principal_id = $1", [mate.userId]);
    expect((await ask(mate)).status).toBe(403);
    expect((await intent(mate, bytes, randomUUID(), "c.mp4", { resumable: true, uploadId: mine.upload.uploadId })).status).toBe(403);
    await pool.query('DELETE FROM member WHERE "userId" = $1', [mate.userId]);
    expect((await ask(mate)).status).toBe(403);
  });

  it("is given up at once, and only while unfinished", async () => {
    const bytes = video(12 * MB);
    const doc = randomUUID();
    const mine = (await intent(mate, bytes, doc)).body;
    await send(mine.upload, bytes, [1]);
    expect((await call(mate, "DELETE", `/api/blobs/${mine.blobId}/upload`)).status).toBe(204);
    expect(await rowOf(mine.blobId)).toBeUndefined();
    if (!real) expect(bucket.uploads.has(mine.upload.uploadId)).toBe(false);
    const again = (await intent(mate, bytes, doc)).body;
    const parts = await send(again.upload, bytes);
    await call(mate, "POST", `/api/blobs/${again.blobId}/complete`, { uploadId: again.upload.uploadId, parts });
    expect((await call(mate, "DELETE", `/api/blobs/${again.blobId}/upload`)).status).toBe(409);
    expect((await rowOf(again.blobId)).status).toBe("ready");
  });

  it("is kept a day without news and a week in all; a small one as before", async () => {
    const big = (await intent(mate, video(12 * MB), randomUUID())).body.blobId as string;
    const small = (await intent(mate, video(1 * MB), randomUUID(), "s.mp4")).body.blobId as string;
    const age = (id: string, created: string, updated: string) =>
      pool.query(`UPDATE blobs SET created_at = now() - interval '${created}', updated_at = now() - interval '${updated}' WHERE id = $1`, [id]);
    await age(big, "6 days", "23 hours");
    await age(small, "50 minutes", "50 minutes");
    expect(await gc.sweepPendingOnce(pool)).toBe(0);
    await age(small, "2 hours", "61 minutes");
    expect(await gc.sweepPendingOnce(pool)).toBe(1);
    expect(await rowOf(small)).toBeUndefined();
    await age(big, "6 days", "25 hours");
    expect(await gc.sweepPendingOnce(pool)).toBe(1);
    const old = (await intent(mate, video(12 * MB), randomUUID())).body;
    await age(old.blobId, "8 days", "1 minute");
    expect(await gc.sweepPendingOnce(pool)).toBe(1);
    // Asking for links is news.
    const kept = (await intent(mate, video(12 * MB), randomUUID())).body;
    await age(kept.blobId, "2 days", "25 hours");
    await call(mate, "POST", `/api/blobs/${kept.blobId}/parts`, { uploadId: kept.upload.uploadId, partNumbers: [1] });
    expect(await gc.sweepPendingOnce(pool)).toBe(0);
  });
});

describe("the limit per video", () => {
  it("takes one exactly at the limit, refuses one byte more, and says the limit", async () => {
    const at = (size: number) =>
      call(mate, "POST", `/api/vaults/${vault}/blobs/intent`, {
        sha256: sha(randomBytes(8)), size, mime: "video/mp4", relPath: "Videos/x.mp4", filename: "x.mp4",
        register: { docId: randomUUID(), relPath: "Videos/x.mp4", folderId: folder }, resumable: true,
      });
    expect((await at(120 * MB)).status).toBe(200);
    const over = await at(120 * MB + 1);
    expect(over.status).toBe(413);
    expect(over.body.maxBytes).toBe(120 * MB);
    const health = (await call(mate, "GET", "/health")).body;
    expect(health.maxVideoBytes).toBe(120 * MB);
    expect(health.features).toContain("resumable-files");
  });
  it("is a setting: 500 MB by default, never above 5 GB, and an explicit bound still holds", async () => {
    const { maxVideoBytes } = await import("../src/blobs/config.js");
    expect(maxVideoBytes({})).toBe(500 * MB);
    expect(maxVideoBytes({ MAX_VIDEO_MB: "5120" })).toBe(5120 * MB);
    expect(maxVideoBytes({ MAX_VIDEO_MB: "99999" })).toBe(5120 * MB);
    expect(maxVideoBytes({ MAX_VIDEO_MB: "2048", MAX_BLOB_BYTES_DIRECT: String(300 * MB) })).toBe(300 * MB);
    expect(maxVideoBytes({ MAX_VIDEO_MB: "nonsense" })).toBe(500 * MB);
  });
});

describe("a teammate's large copy", () => {
  it("is read in the background, then stands in without a byte sent", async () => {
    const bytes = video(12 * MB);
    const mine = (await intent(mate, bytes, randomUUID())).body;
    const parts = await send(mine.upload, bytes);
    await call(mate, "POST", `/api/blobs/${mine.blobId}/complete`, { uploadId: mine.upload.uploadId, parts });
    // The row must be one the owner's copy may adopt: an unclaimed one.
    await pool.query("UPDATE blobs SET doc_id = NULL, rel_path = 'Videos/a.mp4' WHERE id = $1", [mine.blobId]);
    await pool.query("DELETE FROM files WHERE vault_id = $1", [vault]);
    const first = await intent(owner, bytes, randomUUID());
    expect(first.status).toBe(409);
    expect(first.body.code).toBe("copy_being_checked");
    let last = first;
    for (let i = 0; i < 50 && last.body.code === "copy_being_checked"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      last = await intent(owner, bytes, randomUUID());
    }
    expect(last.status).toBe(200);
    expect((await rowOf(mine.blobId)).sha_verified).toBe(true);
  });
});

describe("a second file with the bytes of one already here", () => {
  const copies = { resumable: true, copies: true };
  const upload = async (u: TestUser, bytes: Buffer, name: string) => {
    const doc = randomUUID();
    const up = (await intent(u, bytes, doc, name)).body;
    const parts = await send(up.upload, bytes);
    expect((await call(u, "POST", `/api/blobs/${up.blobId}/complete`, { uploadId: up.upload.uploadId, parts })).status).toBe(200);
    return { doc, blobId: up.blobId as string };
  };
  const contentOf = async (u: TestUser, blobId: string) => {
    const link = (await call(u, "GET", `/api/blobs/${blobId}/url`)).body;
    return sha(Buffer.from(await (await fetch(link.url)).arrayBuffer()));
  };

  it("is copied by the bucket, and is a file of its own", async () => {
    const bytes = video(12 * MB);
    const first = await upload(mate, bytes, "a.mp4");
    const doc = randomUUID();
    const ans = await intent(mate, bytes, doc, "a copy.mp4", copies);
    expect(ans.body).toMatchObject({ copied: true });
    expect(ans.body.upload).toBeUndefined();
    const done = await call(mate, "POST", `/api/blobs/${ans.body.blobId}/complete`, {});
    expect(done.status).toBe(200);
    expect(done.body.file).toMatchObject({ id: doc, path: "Videos/a copy.mp4" });
    expect((await call(mate, "DELETE", `/api/files/${first.doc}`)).status).toBe(204);
    await gc.drainBlobDeletionsOnce();
    expect(await contentOf(mate, ans.body.blobId)).toBe(sha(bytes));
    // An app that does not know the answer is asked for the bytes, as before.
    expect((await intent(mate, bytes, randomUUID(), "older.mp4")).body.upload.kind).toBe("multipart");
  });

  it("never from a file this person can't open, nor from bytes nobody has checked", async () => {
    const bytes = video(12 * MB);
    const secret = await upload(mate, bytes, "secret.mp4");
    // Knowing the hash is no proof of having the video.
    const own = await h.seedFolder(vault, null, "Mine", "Mine");
    await h.seedShare(org, "folder", own, outsider.userId, "edit");
    const ask = (u: TestUser, name: string) =>
      call(u, "POST", `/api/vaults/${vault}/blobs/intent`, {
        sha256: sha(bytes), size: bytes.length, mime: "video/mp4", relPath: `Mine/${name}`, filename: name,
        register: { docId: randomUUID(), relPath: `Mine/${name}`, folderId: own }, ...copies,
      });
    await pool.query("UPDATE blobs SET sha_verified = true WHERE id = $1", [secret.blobId]);
    const refused = (await ask(outsider, "x.mp4")).body;
    expect(refused.copied).toBeUndefined();
    expect(refused.upload.kind).toBe("multipart");
    // The owner can open it: only once the server has read it itself.
    await pool.query("UPDATE blobs SET sha_verified = false WHERE id = $1", [secret.blobId]);
    expect((await ask(owner, "y.mp4")).body.copied).toBeUndefined();
    await pool.query("UPDATE blobs SET sha_verified = true WHERE id = $1", [secret.blobId]);
    expect((await ask(owner, "z.mp4")).body.copied).toBe(true);
  });

  it("two files finished under one name at the same moment: the first stays, the other is told", async () => {
    for (let round = 0; round < 6; round++) {
      const name = `same ${round}.mp4`;
      const both = await Promise.all([owner, mate].map(async (u) => {
        const bytes = video(11 * MB);
        const up = (await intent(u, bytes, randomUUID(), name)).body;
        return { u, up, parts: await send(up.upload, bytes) };
      }));
      const done = await Promise.all(both.map(({ u, up, parts }) =>
        call(u, "POST", `/api/blobs/${up.blobId}/complete`, { uploadId: up.upload.uploadId, parts })));
      expect(done.map((d) => d.status).sort()).toEqual([200, 409]);
      const [kept, told] = done[0]!.status === 200 ? done : [done[1]!, done[0]!];
      expect(told!.body).toMatchObject({ code: "stale_base", current: { sha256: kept!.body.sha256 } });
      const { rows } = await pool.query(
        "SELECT b.sha256, b.status FROM blobs b JOIN files f ON f.id = b.doc_id WHERE f.vault_id = $1 AND f.path = $2",
        [vault, `Videos/${name}`],
      );
      expect(rows).toEqual([{ sha256: kept!.body.sha256, status: "ready" }]);
      // Asked a second time, before this app has seen the other one.
      const late = await intent(mate, video(11 * MB), randomUUID(), name);
      expect(late.status).toBe(409);
      expect(late.body.code).toBe("stale_base");
    }
  });
});
