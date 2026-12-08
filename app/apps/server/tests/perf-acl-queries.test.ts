// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { listPrivateHiddenDocsInVault } from "../src/permissions/vault-docs.js";
import { resetDb } from "./helpers/db.js";
import { seedFile, seedFolder, seedNote, seedOrg, seedUser, seedVault } from "./helpers/seed.js";

/**
 * 2026-12 efficiency pass: queries rewritten to touch only what they need are
 * checked against the ORIGINAL query text on generated vaults, several seeds.
 */

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** The per-user deny fold exactly as it was before (a full walk from the root). */
const OLD_USER_DENIED_DOCS = `WITH RECURSIVE
  user_rows AS (
     SELECT resource_type, resource_id, permission FROM shares
      WHERE principal_type = 'user' AND principal_id = $1
        AND resource_type IN ('folder', 'file')
        AND permission IN ('edit', 'view', 'readonly', 'denied')
  ),
  dec AS (
     SELECT f.id, u.permission AS perm
       FROM folders f
       LEFT JOIN user_rows u ON u.resource_type = 'folder' AND u.resource_id = f.id
      WHERE f.vault_id = $2 AND f.parent_id IS NULL
     UNION ALL
     SELECT f.id, COALESCE(u.permission, d.perm)
       FROM folders f
       JOIN dec d ON f.parent_id = d.id AND f.vault_id = $2
       LEFT JOIN user_rows u ON u.resource_type = 'folder' AND u.resource_id = f.id
  )
  SELECT n.id FROM notes n
    LEFT JOIN dec d ON d.id = n.folder_id
    LEFT JOIN user_rows u ON u.resource_type = 'file' AND u.resource_id = n.id
   WHERE n.vault_id = $2 AND COALESCE(u.permission, d.perm) = 'denied'
  UNION
  SELECT fi.id FROM files fi
    LEFT JOIN dec d ON d.id = fi.folder_id
    LEFT JOIN user_rows u ON u.resource_type = 'file' AND u.resource_id = fi.id
   WHERE fi.vault_id = $2 AND COALESCE(u.permission, d.perm) = 'denied'`;

const OLD_LOCKS = `SELECT s.id FROM shares s
  WHERE s.permission IN ('locked', 'denied', 'readonly')
    AND (s.principal_type = 'org' OR (s.principal_type = 'user' AND s.principal_id = $2)
         OR ($3::boolean AND s.principal_type = 'user' AND s.permission = 'locked'))
    AND ((s.resource_type = 'folder' AND s.resource_id IN (SELECT id FROM folders WHERE vault_id = $1))
      OR (s.resource_type = 'file' AND s.resource_id IN
         (SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL UNION SELECT id FROM files WHERE vault_id = $1)))`;

const NEW_LOCKS = `SELECT s.id FROM shares s
  WHERE s.permission IN ('locked', 'denied', 'readonly')
    AND s.org_id = $4
    AND (s.principal_type = 'org' OR (s.principal_type = 'user' AND s.principal_id = $2)
         OR ($3::boolean AND s.principal_type = 'user' AND s.permission = 'locked'))
    AND ((s.resource_type = 'folder' AND EXISTS (SELECT 1 FROM folders f WHERE f.id = s.resource_id AND f.vault_id = $1))
      OR (s.resource_type = 'file' AND (
         EXISTS (SELECT 1 FROM notes n WHERE n.id = s.resource_id AND n.vault_id = $1 AND n.deleted_at IS NULL)
         OR EXISTS (SELECT 1 FROM files fi WHERE fi.id = s.resource_id AND fi.vault_id = $1))))`;

afterAll(async () => {
  await pool.end();
});

describe("rewritten access queries answer exactly what the old ones did", () => {
  beforeEach(async () => {
    await resetDb();
  });

  async function share(org: string, type: string, id: string, ptype: string, pid: string, perm: string) {
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
      [randomUUID(), org, type, id, ptype, pid, perm],
    );
  }

  /** A random tree, items and per-user/org rows, in two vaults of one org. */
  async function world(seed: number) {
    const r = rng(seed);
    const org = await seedOrg("Acl", `acl-${seed}-${Date.now()}`);
    const user = await seedUser(`u${seed}-${Date.now()}@acl.test`);
    const other = await seedUser(`o${seed}-${Date.now()}@acl.test`);
    const vaults = [await seedVault(org, "A"), await seedVault(org, "B")];
    const items: Array<{ type: "folder" | "file"; id: string }> = [];
    for (const vault of vaults) {
      const folders: Array<{ id: string; path: string }> = [];
      for (let i = 0; i < 60; i++) {
        const parent = folders.length > 0 && r() < 0.8 ? folders[Math.floor(r() * folders.length)]! : null;
        const name = `f${i}`;
        const path = parent ? `${parent.path}/${name}` : name;
        const id = await seedFolder(vault, parent?.id ?? null, name, path);
        folders.push({ id, path });
        items.push({ type: "folder", id });
      }
      for (let i = 0; i < 150; i++) {
        const f = r() < 0.85 ? folders[Math.floor(r() * folders.length)]! : null;
        const isFile = r() < 0.25;
        const rel = `${f ? f.path + "/" : ""}item${i}${isFile ? ".png" : ".md"}`;
        const id = isFile ? await seedFile(vault, f?.id ?? null, rel) : await seedNote(vault, f?.id ?? null, rel);
        if (!isFile && r() < 0.1) await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
        items.push({ type: "file", id });
      }
    }
    const perms = ["edit", "view", "readonly", "denied", "locked"];
    for (const it of items) {
      if (r() < 0.12) await share(org, it.type, it.id, "user", user, perms[Math.floor(r() * perms.length)]!);
      if (r() < 0.05) await share(org, it.type, it.id, "user", other, perms[Math.floor(r() * perms.length)]!);
      if (r() < 0.05) await share(org, it.type, it.id, "org", org, perms[Math.floor(r() * perms.length)]!);
    }
    // Another organization's rows, by the same people, must never show here.
    const org2 = await seedOrg("Other", `acl2-${seed}-${Date.now()}`);
    const v2 = await seedVault(org2, "C");
    const f2 = await seedFolder(v2, null, "x", "x");
    await share(org2, "folder", f2, "user", user, "denied");
    await share(org2, "folder", f2, "org", org2, "locked");
    return { org, user, other, vaults };
  }

  for (const seed of [2, 5, 17, 31, 77]) {
    it(`seed ${seed}: a person's No access reaches the same notes and files`, async () => {
      const w = await world(seed);
      let sawDenied = false;
      for (const vault of w.vaults) {
        for (const who of [w.user, w.other]) {
          const old = new Set((await pool.query<{ id: string }>(OLD_USER_DENIED_DOCS, [who, vault])).rows.map((x) => x.id));
          const now = await listPrivateHiddenDocsInVault(who, "no-such-org", vault);
          expect(now).toEqual(old);
          if (old.size > 0) sawDenied = true;
        }
      }
      expect(sawDenied).toBe(true);
    });

    it(`seed ${seed}: the locks listing names the same rows`, async () => {
      const w = await world(seed);
      for (const vault of w.vaults) {
        for (const [who, manager] of [[w.user, false], [w.user, true], [w.other, false]] as const) {
          const old = (await pool.query<{ id: string }>(OLD_LOCKS, [vault, who, manager])).rows.map((x) => x.id).sort();
          const now = (await pool.query<{ id: string }>(NEW_LOCKS, [vault, who, manager, w.org])).rows.map((x) => x.id).sort();
          expect(now).toEqual(old);
        }
      }
    });
  }

  it("a deny nested under a grant under a deny, and a deny on the root folder", async () => {
    const org = await seedOrg("Nest", `nest-${Date.now()}`);
    const user = await seedUser(`n-${Date.now()}@acl.test`);
    const vault = await seedVault(org);
    const a = await seedFolder(vault, null, "a", "a");
    const b = await seedFolder(vault, a, "b", "a/b");
    const c = await seedFolder(vault, b, "c", "a/b/c");
    const d = await seedFolder(vault, c, "d", "a/b/c/d");
    const ids = {
      a: await seedNote(vault, a, "a/1.md"),
      b: await seedNote(vault, b, "a/b/1.md"),
      c: await seedNote(vault, c, "a/b/c/1.md"),
      d: await seedNote(vault, d, "a/b/c/d/1.md"),
      root: await seedNote(vault, null, "r.md"),
    };
    await share(org, "folder", a, "user", user, "denied");
    await share(org, "folder", b, "user", user, "view");
    await share(org, "folder", c, "user", user, "denied");
    await share(org, "file", ids.d, "user", user, "edit");
    const got = await listPrivateHiddenDocsInVault(user, org, vault);
    expect(got).toEqual(new Set([ids.a, ids.c]));
    const old = new Set((await pool.query<{ id: string }>(OLD_USER_DENIED_DOCS, [user, vault])).rows.map((x) => x.id));
    expect(got).toEqual(old);
  });
});
