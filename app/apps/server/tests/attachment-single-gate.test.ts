// SPDX-License-Identifier: Apache-2.0
import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pool } from "../src/db/pool.js";
import { replaceBlobRefs } from "../src/blobs/refs.js";
import { refreshVaultRefWindows } from "../src/blobs/ref-windows.js";
import { canReadAttachment, filterReadableBlobs } from "../src/permissions/http-gates.js";
import { listReadableDocsInVault, readsWholeVault } from "../src/permissions/vault-docs.js";
import { resetSyncMetrics, snapshot } from "../src/metrics/sync-metrics.js";
import { resetDb } from "./helpers/db.js";
import { seedFolder, seedMember, seedNote, seedOrg, seedShare, seedUser, seedVault } from "./helpers/seed.js";

/**
 * #343, the single-attachment gate. A vault with one Private folder has nobody
 * reading the whole vault, owner included, so every download of an
 * `attachments/` drop takes the reference check. That check used to be its own
 * `content LIKE '%path%'` over every readable note's full text: a path no note
 * mentions read all of it and hit the statement timeout. It is now the list's
 * rule (one implementation), asked from the attachment's side first.
 *
 * Pinned here: the single answer equals the list's and an independent
 * substring oracle for every reader, path and mode, and a download costs the
 * notes that link the blob, not the vault's text.
 */

const BIG_NOTES = 40;
const BIG_NOTE_KB = 2048;
const LONG = `attachments/${"long-".repeat(110)}end.png`;

let org: string;
let owner: string;
let member: string;
let other: string;
let vault: string;
const texts = new Map<string, string>(); // doc id -> indexed text (the oracle's input)

async function note(folderId: string | null, folderPath: string, name: string, text: string, by: string): Promise<string> {
  const id = await seedNote(vault, folderId, `${folderPath}/${name}`, by);
  await pool.query("INSERT INTO note_index (doc_id, vault_id, title, content) VALUES ($1, $2, $3, $4)", [id, vault, name, text]);
  await replaceBlobRefs(id, vault, text);
  texts.set(id, text);
  return id;
}

async function share(resourceType: "vault" | "folder", resourceId: string, principalType: "user" | "org", principalId: string, permission: string) {
  await pool.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [randomUUID(), org, resourceType, resourceId, principalType, principalId, permission],
  );
}

const PATHS = [
  "attachments/shared.png", // linked from a note the member reads
  "attachments/team.png", // linked from a note only the owner reads
  "attachments/private.png", // linked only from the Private folder
  "attachments/prose.txt", // mentioned in prose: text yes, refs no
  "attachments/Photo.png", // linked as photo.png: refs yes (lowercased), text no
  "attachments/photo.png",
  "attachments/deep.png", // linked at the very end of a 2 MB note
  "attachments/logo.png", // linked from more notes than are resolved one by one
  "attachments/deleted.png", // linked only from a deleted note
  "attachments/nobody.png", // mentioned nowhere
  "Shared/inline.pdf", // a folder path, not under attachments/
  "rootfile.txt", // no slash: no anchor, no excerpt
  LONG, // longer than the excerpt window
];

beforeAll(async () => {
  await resetDb();
  org = await seedOrg("Single Gate", `single-${randomUUID().slice(0, 6)}`);
  owner = await seedUser(`owner+${randomUUID()}@single.test`);
  member = await seedUser(`member+${randomUUID()}@single.test`);
  other = await seedUser(`other+${randomUUID()}@single.test`);
  await seedMember(org, owner, "owner");
  await seedMember(org, member, "member");
  await seedMember(org, other, "member");
  vault = await seedVault(org);
  await pool.query("DELETE FROM member_access_snapshots WHERE organization_id = $1", [org]);

  // Today's shape: the vault sealed (Only what's shared), the owner and one
  // member on Can edit everything of their own, one folder set Private with
  // a setting just for its keeper, one folder shared with a scoped member.
  await share("vault", org, "org", org, "denied");
  await share("vault", org, "user", owner, "edit");
  await share("vault", org, "user", other, "edit");
  const shared = await seedFolder(vault, null, "Shared", "Shared");
  const team = await seedFolder(vault, null, "Team", "Team");
  const priv = await seedFolder(vault, null, "Private", "Private");
  await seedShare(org, "folder", shared, member, "view");
  await share("folder", priv, "org", org, "denied");
  await share("folder", priv, "user", other, "edit");

  await note(shared, "Shared", "a.md", "![](attachments/shared.png) and [plan](Shared/inline.pdf)", owner);
  await note(shared, "Shared", "prose.md", "see attachments/prose.txt for details, and rootfile.txt", owner);
  await note(shared, "Shared", "case.md", "![](attachments/photo.png)", owner);
  await note(shared, "Shared", "long.md", `![](${LONG})`, owner);
  await note(team, "Team", "b.md", "![](attachments/team.png)", owner);
  await note(priv, "Private", "c.md", "![](attachments/private.png) ![](attachments/logo.png)", other);
  for (let i = 0; i < 20; i++) await note(team, "Team", `logo-${i}.md`, "![](attachments/logo.png)", owner);
  const gone = await note(team, "Team", "gone.md", "![](attachments/deleted.png)", owner);
  await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [gone]);
  texts.delete(gone);

  // Large HTML notes, the kind that made the full-text scan cost a gigabyte:
  // hex noise that does not compress away, readable by both scoped readers.
  for (let i = 0; i < BIG_NOTES; i++) {
    const id = await seedNote(vault, i % 2 ? shared : team, `${i % 2 ? "Shared" : "Team"}/app-${i}.html`, owner);
    await pool.query(
      `INSERT INTO note_index (doc_id, vault_id, title, content)
       SELECT $1, $2, $1, '<html><body>' || string_agg(md5($1 || g::text), ' ') ||
              CASE WHEN $3 THEN '<img src="attachments/deep.png">' ELSE '' END || '</body></html>'
         FROM generate_series(1, $4) g`,
      [id, vault, i === BIG_NOTES - 1, Math.floor((BIG_NOTE_KB * 1024) / 33)],
    );
    const { rows } = await pool.query<{ content: string }>("SELECT content FROM note_index WHERE doc_id = $1", [id]);
    await replaceBlobRefs(id, vault, rows[0].content);
    texts.set(id, rows[0].content);
  }
  for (const p of PATHS) {
    await pool.query(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, rel_path, filename, storage_provider, status, data, doc_id)
       VALUES ($1, $2, $3, md5($4) || md5($4 || 'x'), 1, 'image/png', $4, 'f', 'postgres', 'ready', '\\x01'::bytea, NULL)`,
      [randomUUID(), vault, org, p],
    );
  }
}, 180_000);

afterAll(async () => {
  // `resetDb` leaves `note_index` alone, and 80 MB of notes left behind slows
  // every later file that scans whole tables.
  await pool.query("DELETE FROM note_index WHERE vault_id = $1", [vault]);
  await pool.end();
});

const prevMode = process.env.ATTACHMENT_ACL_MODE;
afterEach(() => {
  if (prevMode === undefined) delete process.env.ATTACHMENT_ACL_MODE;
  else process.env.ATTACHMENT_ACL_MODE = prevMode;
  vi.restoreAllMocks();
});

/** Independent oracle: the text of some note the reader can read contains the path. */
async function oracle(userId: string, path: string): Promise<boolean> {
  const readable = await listReadableDocsInVault(userId, vault);
  for (const id of readable) if (texts.get(id)?.includes(path)) return true;
  return false;
}

/** The refs rule: a readable note links the (lowercased) path in `blob_refs`. */
async function refsOracle(userId: string, path: string): Promise<boolean> {
  const readable = await listReadableDocsInVault(userId, vault);
  const { rows } = await pool.query<{ doc_id: string }>(
    "SELECT doc_id FROM blob_refs WHERE vault_id = $1 AND rel_path = $2",
    [vault, path.toLowerCase()],
  );
  return rows.some((r) => readable.has(r.doc_id));
}

describe("single attachment gate (#343)", () => {
  it("has nobody reading the whole vault once one folder is Private, the owner included", async () => {
    expect(await readsWholeVault(pool, owner, vault)).toBe(false);
    expect(await readsWholeVault(pool, other, vault)).toBe(false);
    expect(await readsWholeVault(pool, member, vault)).toBe(false);
  });

  for (const phase of ["before", "after"] as const) {
    it(`answers like the list and the text oracle for every reader and path, excerpts ${phase} refresh`, async () => {
      if (phase === "after") await refreshVaultRefWindows(vault);
      for (const mode of ["text", "shadow", "refs"] as const) {
        process.env.ATTACHMENT_ACL_MODE = mode;
        for (const who of [owner, member, other]) {
          const listed = new Set(
            (await filterReadableBlobs(who, vault, PATHS.map((p) => ({ id: p, rel_path: p })))).map((b) => b.rel_path),
          );
          for (const p of PATHS) {
            const want = mode === "refs" ? await refsOracle(who, p) : await oracle(who, p);
            expect({ mode, who: who === owner ? "owner" : who === member ? "member" : "other", p, single: await canReadAttachment(who, vault, p) }).toEqual({
              mode,
              who: who === owner ? "owner" : who === member ? "member" : "other",
              p,
              single: want,
            });
            expect([mode, p, listed.has(p)]).toEqual([mode, p, want]);
          }
        }
      }
      // Sanity: the corpus exercises both outcomes for each reader.
      delete process.env.ATTACHMENT_ACL_MODE;
      expect(await canReadAttachment(member, vault, "attachments/shared.png")).toBe(true);
      expect(await canReadAttachment(member, vault, "attachments/team.png")).toBe(false);
      expect(await canReadAttachment(owner, vault, "attachments/team.png")).toBe(true);
      expect(await canReadAttachment(owner, vault, "attachments/private.png")).toBe(await oracle(owner, "attachments/private.png"));
      expect(await canReadAttachment(other, vault, "attachments/private.png")).toBe(true);
      expect(await canReadAttachment(owner, vault, "attachments/deleted.png")).toBe(false);
      expect(await canReadAttachment(member, vault, "attachments/deep.png")).toBe(true);
      expect(await canReadAttachment(member, vault, "attachments/logo.png")).toBe(false);
      expect(await canReadAttachment(owner, vault, "attachments/logo.png")).toBe(true);
      expect(await canReadAttachment(member, vault, "attachments/nobody.png")).toBe(false);
    }, 120_000);
  }

  it("costs the notes that link a download, not the vault's text", async () => {
    await refreshVaultRefWindows(vault);
    delete process.env.ATTACHMENT_ACL_MODE;
    // What the gate used to run: the full text of every readable note.
    const readable = [...(await listReadableDocsInVault(member, vault))];
    const t0 = performance.now();
    await pool.query(
      `SELECT 1 AS ok FROM note_index WHERE vault_id = $1 AND doc_id = ANY($2::text[]) AND content LIKE '%' || $3 || '%' LIMIT 1`,
      [vault, readable, "attachments/nobody.png"],
    );
    const oldMiss = performance.now() - t0;

    const time = async (p: string) => {
      const s = performance.now();
      const ok = await canReadAttachment(member, vault, p);
      return { ok, ms: performance.now() - s };
    };
    await time("attachments/shared.png"); // warm the pool and plan cache
    const hit = await time("attachments/shared.png");
    const miss = await time("attachments/nobody.png");
    const deep = await time("attachments/deep.png");
    console.info(
      `single gate, ${BIG_NOTES} x ${BIG_NOTE_KB} KB notes: old full-text miss ${Math.round(oldMiss)} ms; ` +
        `now hit ${Math.round(hit.ms)} ms, miss ${Math.round(miss.ms)} ms, link at the end of a big note ${Math.round(deep.ms)} ms`,
    );
    expect([hit.ok, miss.ok, deep.ok]).toEqual([true, false, true]);
    expect(hit.ms).toBeLessThan(250);
    expect(deep.ms).toBeLessThan(250);
    expect(miss.ms).toBeLessThan(Math.max(500, oldMiss / 4));
  }, 60_000);

  it("says a shadow disagreement once per vault per window, with the counts", async () => {
    delete process.env.ATTACHMENT_ACL_MODE;
    resetSyncMetrics();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Text grants it (prose), refs do not: a text_only disagreement each time.
    for (let i = 0; i < 3; i++) expect(await canReadAttachment(member, vault, "attachments/prose.txt")).toBe(true);
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("[attachment-acl]") && l.includes("kind=single"));
    expect(lines.length).toBeLessThanOrEqual(1);
    expect(snapshot()["attachment_acl.shadow.single.disagree.text_only"]).toBe(3);
    expect(snapshot()["attachment_acl.shadow.single.checked"]).toBe(3);
  });
});
