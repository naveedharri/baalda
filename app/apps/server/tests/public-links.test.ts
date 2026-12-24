import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { testAppDeps, memoryDocWriter } from "./helpers/app.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedDeny, seedFolder, seedMember, seedNote, seedUserVaultGrant, seedVault, seedVaultGrant } from "./helpers/seed.js";
import { bucketImageOrigins, noteTitle } from "../src/http/routes/public-links.js";
import type { S3Config } from "../src/blobs/config.js";

/**
 * Public note links: /api/notes/:docId/public-link (mint/inspect/revoke, gated
 * like share management) and /p/:token (the read-only page, no auth — the
 * token IS the capability). The suite pins the two safety properties the
 * design leans on: repeated copies return the SAME url, and every miss
 * (malformed, unknown, revoked, deleted note) is one byte-identical page.
 */

const docWriter = memoryDocWriter();
const app = createApp(testAppDeps({ docWriter }));

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{32}$/;

async function seedUserVaultGrantRaw(orgId: string, userId: string, permission: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES ($1, $2, 'vault', $2, 'user', $3, $4)`,
    [id, orgId, userId, permission],
  );
  return id;
}

async function mint(user: TestUser, docId: string) {
  return app.fetch(
    new Request(`http://local/api/notes/${docId}/public-link`, {
      method: "POST",
      headers: authHeaders(user),
    }),
  );
}

// On S3/R2 an embedded image is a 302 to the bucket, and the page's img-src is
// applied to that redirect: the bucket's origin has to be on it, or every image
// on a shared page is a broken placeholder.
describe("bucketImageOrigins", () => {
  const base = {
    bucket: "baalda",
    region: "auto",
    forcePathStyle: false,
    proxyDownloads: false,
  } as S3Config;

  it("allows the R2 bucket host the presigned redirect points at", () => {
    const origins = bucketImageOrigins({ ...base, endpoint: "https://acct.r2.cloudflarestorage.com" });
    expect(origins).toContain("https://baalda.acct.r2.cloudflarestorage.com");
  });

  it("allows the endpoint itself for path-style gateways, and AWS hosts without an endpoint", () => {
    expect(
      bucketImageOrigins({ ...base, endpoint: "http://minio:9000", forcePathStyle: true }),
    ).toEqual(["http://minio:9000"]);
    expect(bucketImageOrigins({ ...base, region: "eu-west-2" })).toContain(
      "https://baalda.s3.eu-west-2.amazonaws.com",
    );
  });

  it("adds nothing when bytes never leave this server", () => {
    expect(bucketImageOrigins(null)).toEqual([]);
    expect(bucketImageOrigins({ ...base, endpoint: "https://x.example", proxyDownloads: true })).toEqual([]);
  });
});

describe("public note links", () => {
  let owner: TestUser;
  let orgId: string;
  let vault: string;
  let docId: string;

  beforeEach(async () => {
    await resetDb();
    docWriter.store.clear();
    docWriter.writes.length = 0;
    owner = await signUp(`owner-${randomUUID().slice(0, 8)}@pl.test`);
    orgId = (await createOrg(owner, "PL Co", `pl-co-${randomUUID().slice(0, 8)}`)).id;
    vault = await seedVault(orgId);
    // Shared. Minting a public link now needs read access as well as the
    // management gate — you cannot publish what you cannot open.
    await seedVaultGrant(orgId, "edit");
    docId = await seedNote(vault, null, "shared.md");
    docWriter.store.set(docId, "# Hello\n\nSome **shared** text.");
  });
  afterAll(async () => {
    await pool.end();
  });

  it("owner mints a link; repeated mints return the SAME url", async () => {
    const first = await mint(owner, docId);
    expect(first.status).toBe(201);
    const a = (await first.json()) as { token: string; url: string; existing: boolean };
    expect(a.token).toMatch(TOKEN_SHAPE);
    expect(a.url).toContain(`/p/${a.token}`);
    expect(a.existing).toBe(false);

    const second = await mint(owner, docId);
    expect(second.status).toBe(200);
    const b = (await second.json()) as { token: string; url: string; existing: boolean };
    expect(b.token).toBe(a.token);
    expect(b.url).toBe(a.url);
    expect(b.existing).toBe(true);
  });

  it("refuses to mint for a note the minter cannot read", async () => {
    // The management gate is role-based and the read gate is not, so in a
    // Private vault an owner can hold one without the other. Publishing to the
    // open web from that seat would put contents they are not allowed to open
    // on a public URL.
    await pool.query("DELETE FROM shares WHERE resource_type = 'vault' AND resource_id = $1", [
      orgId,
    ]);
    const member = await signUp("member@publinks.test");
    await seedMember(orgId, member.userId, "member");
    const theirs = await seedNote(vault, null, "Theirs.md", member.userId);

    const res = await mint(owner, theirs);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("No access to this note");
  });

  it("gate: creator-member can mint, other member 403, anon 401, unknown/deleted 404", async () => {
    const creator = await signUp(`creator-${randomUUID().slice(0, 8)}@pl.test`);
    await seedMember(orgId, creator.userId, "member");
    const other = await signUp(`other-${randomUUID().slice(0, 8)}@pl.test`);
    await seedMember(orgId, other.userId, "member");
    const ownDoc = await seedNote(vault, null, "mine.md", creator.userId);

    expect((await mint(creator, ownDoc)).status).toBe(201);
    expect((await mint(other, ownDoc)).status).toBe(403);
    expect((await mint(creator, docId)).status).toBe(403); // not their note, not admin

    const anon = await app.request(`/api/notes/${docId}/public-link`, { method: "POST" });
    expect(anon.status).toBe(401);

    expect((await mint(owner, randomUUID())).status).toBe(404);
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [ownDoc]);
    expect((await mint(creator, ownDoc)).status).toBe(404);
  });

  it("a creator held to Can view on their own note cannot publish it", async () => {
    const creator = await signUp(`viewer-${randomUUID().slice(0, 8)}@pl.test`);
    await seedMember(orgId, creator.userId, "member");
    const ownDoc = await seedNote(vault, null, "held.md", creator.userId);
    expect((await mint(creator, ownDoc)).status).toBe(201);
    await app.fetch(new Request(`http://local/api/notes/${ownDoc}/public-link`, { method: "DELETE", headers: authHeaders(creator) }));
    // The owner holds this person to Can view everything.
    await seedUserVaultGrant(orgId, creator.userId, "view");
    expect((await mint(creator, ownDoc)).status).toBe(403);
    // An owner still may.
    expect((await mint(owner, ownDoc)).status).toBe(201);
    // …and the creator may still take the link down: that only narrows.
    const down = await app.fetch(
      new Request(`http://local/api/notes/${ownDoc}/public-link`, { method: "DELETE", headers: authHeaders(creator) }),
    );
    expect(down.status).toBe(200);
    expect((await pool.query("SELECT 1 FROM public_links WHERE doc_id = $1", [ownDoc])).rowCount).toBe(0);
  });

  it("a link stops when the person who made it can no longer read the note", async () => {
    const creator = await signUp(`leaver-${randomUUID().slice(0, 8)}@pl.test`);
    await seedMember(orgId, creator.userId, "member");
    const ownDoc = await seedNote(vault, null, "leaving.md", creator.userId);
    const res = await mint(creator, ownDoc);
    expect(res.status).toBe(201);
    const { token } = (await res.json()) as { token: string };
    const path = `/p/${token}`;
    const view = () => app.fetch(new Request(`http://local${path}`));
    expect((await view()).status).toBe(200);
    // Set to No access on the whole vault.
    const denied = await seedUserVaultGrantRaw(orgId, creator.userId, "denied");
    expect((await view()).status).toBe(404);
    expect((await app.fetch(new Request(`http://local${path}/a/x.png`))).status).toBe(404);
    // Access back: the link answers again.
    await pool.query("DELETE FROM shares WHERE id = $1", [denied]);
    expect((await view()).status).toBe(200);
    // Removed from the vault.
    await pool.query('DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2', [orgId, creator.userId]);
    expect((await view()).status).toBe(404);
  });

  it("GET /p/:token renders the note read-only for anyone, with the safety headers", async () => {
    const { token } = (await (await mint(owner, docId)).json()) as { token: string };
    const res = await app.request(`/p/${token}`); // no auth header at all
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    const html = await res.text();
    expect(html).toContain("<strong>shared</strong>");
    expect(html).toContain("<h1>Hello</h1>");
    // The private-link flow rides along: an Open in Baalda button through the
    // same /open/note landing (ids carry identity, never access).
    expect(html).toContain(`/open/note/${orgId}/${docId}`);
  });

  it("hostile note content is never reflected as markup", async () => {
    docWriter.store.set(docId, `<script>alert(1)</script><img src=x onerror=1>`);
    const { token } = (await (await mint(owner, docId)).json()) as { token: string };
    const html = await (await app.request(`/p/${token}`)).text();
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
  });

  it("revoked, deleted-note, and unknown tokens serve one byte-identical 404", async () => {
    const { token } = (await (await mint(owner, docId)).json()) as { token: string };

    const del = await app.fetch(
      new Request(`http://local/api/notes/${docId}/public-link`, {
        method: "DELETE",
        headers: authHeaders(owner),
      }),
    );
    expect(del.status).toBe(200);

    const revoked = await app.request(`/p/${token}`);
    const unknown = await app.request(`/p/${"A".repeat(32)}`);
    const malformed = await app.request(`/p/not-a-token`);
    expect(revoked.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(malformed.status).toBe(404);
    const bodies = await Promise.all([revoked.text(), unknown.text(), malformed.text()]);
    expect(bodies[0]).toBe(bodies[1]);
    expect(bodies[1]).toBe(bodies[2]);

    // Soft-deleting the note kills a still-active link the same way.
    const { token: token2 } = (await (await mint(owner, docId)).json()) as { token: string };
    expect(token2).not.toBe(token); // re-create after revoke = NEW token
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [docId]);
    const deleted = await app.request(`/p/${token2}`);
    expect(deleted.status).toBe(404);
    expect(await deleted.text()).toBe(bodies[0]);
  });

  it("GET /api/notes/:docId/public-link reports { link | null }", async () => {
    const before = await app.fetch(
      new Request(`http://local/api/notes/${docId}/public-link`, {
        headers: authHeaders(owner),
      }),
    );
    expect(((await before.json()) as { link: unknown }).link).toBeNull();

    const { token } = (await (await mint(owner, docId)).json()) as { token: string };
    const after = await app.fetch(
      new Request(`http://local/api/notes/${docId}/public-link`, {
        headers: authHeaders(owner),
      }),
    );
    const body = (await after.json()) as { link: { token: string; url: string } };
    expect(body.link.token).toBe(token);
  });

  it("serves only images the note actually references, and only image mimes", async () => {
    docWriter.store.set(docId, "![pic](/attachments/ok.png)\n");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    for (const [rel, mime] of [
      ["attachments/ok.png", "image/png"],
      ["attachments/secret.png", "image/png"], // exists but unreferenced
      ["attachments/page.html", "text/html"], // referenced check n/a — wrong mime
    ] as const) {
      await pool.query(
        `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [randomUUID(), vault, orgId, randomUUID(), png.length, mime, png, rel, rel.split("/")[1]],
      );
    }
    const { token } = (await (await mint(owner, docId)).json()) as { token: string };

    const ok = await app.request(`/p/${token}/a/attachments/ok.png`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");

    expect((await app.request(`/p/${token}/a/attachments/secret.png`)).status).toBe(404);
    expect((await app.request(`/p/${token}/a/attachments/page.html`)).status).toBe(404);
    expect((await app.request(`/p/${token}/a/../etc/passwd`)).status).toBe(404);
  });

  it("serves each attachment type the way it is safe to serve it", async () => {
    // Every one of these is referenced by the note, so the containment check
    // passes and the MIME is the only thing deciding the answer.
    const cases = [
      { rel: "attachments/a.png", mime: "image/png", expect: "inline" },
      { rel: "attachments/a.pdf", mime: "application/pdf", expect: "inline" },
      { rel: "attachments/a.mp4", mime: "video/mp4", expect: "inline" },
      { rel: "attachments/a.mp3", mime: "audio/mpeg", expect: "inline" },
      // Allow-listed, but not safe to RENDER: downloads as opaque bytes.
      {
        rel: "attachments/a.docx",
        mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        expect: "attachment",
      },
      { rel: "attachments/a.zip", mime: "application/zip", expect: "attachment" },
      { rel: "attachments/a.csv", mime: "text/csv", expect: "attachment" },
      // Active documents — never served at all, inline or otherwise.
      { rel: "attachments/a.svg", mime: "image/svg+xml", expect: "miss" },
      { rel: "attachments/a.html", mime: "text/html", expect: "miss" },
      // Not on the allow-list.
      { rel: "attachments/a.exe", mime: "application/x-msdownload", expect: "miss" },
    ] as const;

    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
    docWriter.store.set(docId, cases.map((x) => `![f](/${x.rel})`).join("\n"));
    for (const x of cases) {
      await pool.query(
        `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          randomUUID(),
          vault,
          orgId,
          randomUUID(),
          bytes.length,
          x.mime,
          bytes,
          x.rel,
          x.rel.split("/")[1],
        ],
      );
    }
    const { token } = (await (await mint(owner, docId)).json()) as { token: string };

    for (const x of cases) {
      const res = await app.request(`/p/${token}/a/${x.rel}`);
      const label = `${x.rel} → ${res.status}`;
      if (x.expect === "miss") {
        expect(label).toBe(`${x.rel} → 404`);
        continue;
      }
      expect(label).toBe(`${x.rel} → 200`);
      expect([x.rel, res.headers.get("content-disposition")]).toEqual([x.rel, x.expect]);
      expect([x.rel, res.headers.get("content-type")]).toEqual([
        x.rel,
        x.expect === "inline" ? x.mime : "application/octet-stream",
      ]);
      // Every asset response, whatever its type: no origin, no scripts, no
      // sniffing, and (on Postgres) an honest "I cannot do ranges".
      expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("accept-ranges")).toBe("none");
    }
  });

  it("the page renders the embedded image through the token-scoped route", async () => {
    docWriter.store.set(docId, "![pic](/attachments/ok.png)");
    const { token } = (await (await mint(owner, docId)).json()) as { token: string };
    const html = await (await app.request(`/p/${token}`)).text();
    expect(html).toContain(`src="/p/${token}/a/attachments/ok.png"`);
  });

  async function seedBlob(rel: string, mime: string, docId: string | null = null): Promise<void> {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]);
    await pool.query(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename, doc_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [randomUUID(), vault, orgId, randomUUID(), bytes.length, mime, bytes, rel, rel.split("/").pop(), docId],
    );
  }

  // #434: a shared page drew every video, audio and PDF as a broken image, and
  // missed files beside the note, files moved after upload and names with spaces.
  it("plays the note's video and audio, and every file it shows is served", async () => {
    docWriter.store.set(
      docId,
      [
        "![clip](/attachments/c.mp4)",
        "![song](/attachments/s.mp3)",
        "![paper](/attachments/p.pdf)",
        "[report.docx](/attachments/r.docx)",
        "![space](</attachments/a b.png>)",
        "![enc](/attachments/a%20b.png)",
      ].join("\n\n"),
    );
    await seedBlob("attachments/c.mp4", "video/mp4");
    await seedBlob("attachments/s.mp3", "audio/mpeg");
    await seedBlob("attachments/p.pdf", "application/pdf");
    await seedBlob("attachments/r.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    await seedBlob("attachments/a b.png", "image/png");
    const { token } = (await (await mint(owner, docId)).json()) as { token: string };
    const page = await app.request(`/p/${token}`);
    const html = await page.text();
    expect(html).toContain(`<video class="media" src="/p/${token}/a/attachments/c.mp4"`);
    expect(html).toContain(`<audio class="media" src="/p/${token}/a/attachments/s.mp3"`);
    expect(html).toContain(`href="/p/${token}/a/attachments/p.pdf"`);
    expect(html).toContain(`href="/p/${token}/a/attachments/r.docx"`);
    // The players fetch through the same route (and its bucket redirect).
    expect(page.headers.get("content-security-policy")).toContain("media-src 'self'");
    for (const rel of ["c.mp4", "s.mp3", "p.pdf", "r.docx", "a%20b.png"]) {
      expect([rel, (await app.request(`/p/${token}/a/attachments/${rel}`)).status]).toEqual([rel, 200]);
    }
  });

  it("finds a file beside the note, and a tree file at the path it has NOW", async () => {
    const folder = await seedFolder(vault, null, "Trips", "Trips");
    const note = await seedNote(vault, folder, "Trips/Day one.md");
    docWriter.store.set(note, "![here](map.png)\n\n![moved](Photos/beach.png)");
    await seedBlob("Trips/map.png", "image/png");
    // Uploaded as Trips/old.png, then renamed and moved: only the files row moves.
    const fileId = randomUUID();
    await pool.query("INSERT INTO files (id, vault_id, folder_id, path) VALUES ($1, $2, NULL, $3)", [
      fileId,
      vault,
      "Trips/Photos/beach.png",
    ]);
    await seedBlob("Trips/old.png", "image/png", fileId);
    const { token } = (await (await mint(owner, note)).json()) as { token: string };
    const html = await (await app.request(`/p/${token}`)).text();
    expect(html).toContain(`src="/p/${token}/a/Trips/map.png"`);
    expect(html).toContain(`src="/p/${token}/a/Trips/Photos/beach.png"`);
    expect((await app.request(`/p/${token}/a/Trips/map.png`)).status).toBe(200);
    const moved = await app.request(`/p/${token}/a/Trips/Photos/beach.png`);
    expect(moved.status).toBe(200);
    // The old upload path is not a second way in.
    expect((await app.request(`/p/${token}/a/Trips/old.png`)).status).toBe(404);
  });

  it("a file added later shows only when everyone who can edit the note may read it, or the link is copied again", async () => {
    const member = await signUp(`ed-${randomUUID().slice(0, 8)}@pl.test`);
    await seedMember(orgId, member.userId, "member");
    const hidden = await seedFolder(vault, null, "Private", "Private");
    await seedDeny(orgId, "folder", hidden, member.userId);
    const file = async (path: string, folder: string | null) => {
      const id = randomUUID();
      await pool.query("INSERT INTO files (id, vault_id, folder_id, path) VALUES ($1, $2, $3, $4)", [id, vault, folder, path]);
      await seedBlob(path, "application/pdf", id);
    };
    await file("Private/first.pdf", hidden);
    await file("Private/plan.pdf", hidden);
    await file("open.pdf", null);
    docWriter.store.set(docId, "[a](/Private/first.pdf)");
    const { token } = (await (await mint(owner, docId)).json()) as { token: string };
    const get = async (p: string) => (await app.request(`/p/${token}/a/${p}`)).status;

    docWriter.store.set(docId, "[a](/Private/first.pdf) [b](/Private/plan.pdf) [c](/open.pdf)");
    expect(await get("Private/first.pdf")).toBe(200); // there when it was published
    expect(await get("open.pdf")).toBe(200);
    expect(await get("Private/plan.pdf")).toBe(404);
    // Copying the link approves only what the person copying it may read.
    await pool.query("UPDATE notes SET created_by = $2 WHERE id = $1", [docId, member.userId]);
    expect((await mint(member, docId)).status).toBe(200);
    expect(await get("Private/plan.pdf")).toBe(404);
    expect((await mint(owner, docId)).status).toBe(200);
    expect(await get("Private/plan.pdf")).toBe(200);

    // A link from before this: what it links the first time is settled then.
    await pool.query("UPDATE public_links SET approved_files = NULL WHERE doc_id = $1", [docId]);
    docWriter.store.set(docId, "[a](/Private/first.pdf)");
    expect((await app.request(`/p/${token}`)).status).toBe(200);
    docWriter.store.set(docId, "[a](/Private/first.pdf) [b](/Private/plan.pdf)");
    expect([await get("Private/first.pdf"), await get("Private/plan.pdf")]).toEqual([200, 404]);
  });

  it("a very long note is cut, and asking for it again and again draws it once", async () => {
    const line = "word **bold** [x](y) `code` ".repeat(4) + "\n";
    docWriter.store.set(docId, line.repeat(40_000) + "THE END");
    const { token } = (await (await mint(owner, docId)).json()) as { token: string };
    const html = await (await app.request(`/p/${token}`)).text();
    expect(html).toContain("too long to show in full");
    expect(html).not.toContain("THE END");
    const at = performance.now();
    await Promise.all(Array.from({ length: 30 }, () => app.request(`/p/${token}/a/none.png`)));
    console.log("30 again:", Math.round(performance.now() - at), "ms");
    // Its access is still checked every time.
    await pool.query("DELETE FROM public_links WHERE doc_id = $1", [docId]);
    expect((await app.request(`/p/${token}`)).status).toBe(404);
  });

  it("serves only what the page shows, not every path the text happens to contain", async () => {
    docWriter.store.set(docId, "![pic](/attachments/ok.png)\n\n`attachments/code.png` and attachments/prose.png");
    await seedBlob("attachments/ok.png", "image/png");
    await seedBlob("attachments/code.png", "image/png");
    await seedBlob("attachments/prose.png", "image/png");
    const { token } = (await (await mint(owner, docId)).json()) as { token: string };
    expect((await app.request(`/p/${token}/a/attachments/ok.png`)).status).toBe(200);
    expect((await app.request(`/p/${token}/a/attachments/code.png`)).status).toBe(404);
    expect((await app.request(`/p/${token}/a/attachments/prose.png`)).status).toBe(404);
  });

  it("the heading is the note's file name, as the app shows it, after a rename too", async () => {
    // Created as "Untitled", renamed in the app: the stored title stays.
    await pool.query("UPDATE notes SET rel_path = 'Trip photos.md', title = 'Untitled' WHERE id = $1", [docId]);
    const { token } = (await (await mint(owner, docId)).json()) as { token: string };
    const html = await (await app.request(`/p/${token}`)).text();
    expect(html).toContain('<h1 class="doc-title">Trip photos</h1>');
    expect(html).toContain("<title>Trip photos · ");
    expect(noteTitle({ rel_path: "A/b.c/Plan.v2.md", title: null })).toBe("Plan.v2");
    expect(noteTitle({ rel_path: "A/.md", title: "Kept" })).toBe(".md");
  });
});
