// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import { seedFile, seedFolder, seedMember, seedNote, seedOrg, seedVault } from "./helpers/seed.js";

/**
 * GET /vaults/:id/locks: the lifts query and groupViewLocks' first query were
 * rewritten from "IN (every id of the vault)" to a per-row EXISTS. Checked
 * against the ORIGINAL SQL text on generated vaults, three seeds.
 */

const OLD_LIFTS = `SELECT s.id FROM shares s
  WHERE s.permission = 'edit'
    AND (($4::boolean AND s.principal_type = 'org' AND s.principal_id = $2)
      OR (s.principal_type = 'user' AND s.principal_id = $3)
      OR ($4::boolean AND s.principal_type = 'group' AND s.principal_id = ANY($5::text[])))
    AND ((s.resource_type = 'folder' AND s.resource_id IN (SELECT id FROM folders WHERE vault_id = $1))
      OR (s.resource_type = 'file' AND s.resource_id IN
         (SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL UNION SELECT id FROM files WHERE vault_id = $1))
      OR ($4::boolean AND s.resource_type = 'vault' AND s.resource_id = $2
          AND s.principal_type = 'user' AND s.principal_id = $3))`;

const OLD_GROUP_VIEW = `SELECT s.resource_type, s.resource_id FROM shares s
  WHERE s.principal_type = 'group' AND s.principal_id = ANY($3::text[]) AND s.permission = 'view'
    AND ((s.resource_type = 'vault' AND s.resource_id = $2)
      OR (s.resource_type = 'folder' AND s.resource_id IN (SELECT id FROM folders WHERE vault_id = $1))
      OR (s.resource_type = 'file' AND s.resource_id IN
         (SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL UNION SELECT id FROM files WHERE vault_id = $1)))`;

// The texts now in shares.ts (kept in step by hand, like perf-acl-queries).
const NEW_LIFTS = `SELECT s.id FROM shares s
  WHERE s.permission = 'edit'
    AND (($4::boolean AND s.principal_type = 'org' AND s.principal_id = $2)
      OR (s.principal_type = 'user' AND s.principal_id = $3)
      OR ($4::boolean AND s.principal_type = 'group' AND s.principal_id = ANY($5::text[])))
    AND ((s.resource_type = 'folder' AND EXISTS (SELECT 1 FROM folders f WHERE f.id = s.resource_id AND f.vault_id = $1))
      OR (s.resource_type = 'file' AND (
         EXISTS (SELECT 1 FROM notes n WHERE n.id = s.resource_id AND n.vault_id = $1 AND n.deleted_at IS NULL)
         OR EXISTS (SELECT 1 FROM files fi WHERE fi.id = s.resource_id AND fi.vault_id = $1)))
      OR ($4::boolean AND s.resource_type = 'vault' AND s.resource_id = $2
          AND s.principal_type = 'user' AND s.principal_id = $3))`;

const NEW_GROUP_VIEW = `SELECT s.resource_type, s.resource_id FROM shares s
  WHERE s.principal_type = 'group' AND s.principal_id = ANY($3::text[]) AND s.permission = 'view'
    AND ((s.resource_type = 'vault' AND s.resource_id = $2)
      OR (s.resource_type = 'folder' AND EXISTS (SELECT 1 FROM folders f WHERE f.id = s.resource_id AND f.vault_id = $1))
      OR (s.resource_type = 'file' AND (
         EXISTS (SELECT 1 FROM notes n WHERE n.id = s.resource_id AND n.vault_id = $1 AND n.deleted_at IS NULL)
         OR EXISTS (SELECT 1 FROM files fi WHERE fi.id = s.resource_id AND fi.vault_id = $1))))`;

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const rec = recordingAppDeps();
const app = createApp(rec.deps);
const call = (user: TestUser, path: string) =>
  app.fetch(new Request(`http://local${path}`, { method: "GET", headers: authHeaders(user) }));

afterAll(async () => {
  await pool.end();
});

describe("GET /locks lifts and group views answer exactly what the old SQL did", () => {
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

  for (const seed of [3, 11, 29]) {
    it(`seed ${seed}`, async () => {
      const r = rng(seed);
      const owner = await signUp(`owner${seed}@locks-parity.test`);
      const admin = await signUp(`admin${seed}@locks-parity.test`);
      const member = await signUp(`member${seed}@locks-parity.test`);
      const groupie = await signUp(`groupie${seed}@locks-parity.test`);
      const org = (await createOrg(owner, "Parity", `parity-${seed}`)).id;
      await seedMember(org, admin.userId, "admin");
      await seedMember(org, member.userId, "member");
      await seedMember(org, groupie.userId, "member");
      const groups: string[] = [];
      for (const [name, ids] of [["G1", [groupie.userId, member.userId]], ["G2", [groupie.userId]], ["G3", [admin.userId]]] as const) {
        const made = await app.fetch(
          new Request(`http://local/api/orgs/${org}/groups`, {
            method: "POST",
            headers: authHeaders(owner),
            body: JSON.stringify({ name, memberIds: ids }),
          }),
        );
        expect(made.status).toBe(201);
        groups.push(((await made.json()) as { id: string }).id);
      }
      const vaults = [await seedVault(org, "A"), await seedVault(org, "B")];
      const items: Array<{ type: "folder" | "file"; id: string }> = [];
      for (const vault of vaults) {
        const folders: Array<{ id: string; path: string }> = [];
        for (let i = 0; i < 25; i++) {
          const parent = folders.length > 0 && r() < 0.7 ? folders[Math.floor(r() * folders.length)]! : null;
          const path = parent ? `${parent.path}/f${i}` : `f${i}`;
          const id = await seedFolder(vault, parent?.id ?? null, `f${i}`, path, owner.userId);
          folders.push({ id, path });
          items.push({ type: "folder", id });
        }
        for (let i = 0; i < 70; i++) {
          const fo = r() < 0.8 ? folders[Math.floor(r() * folders.length)]! : null;
          const isFile = r() < 0.3;
          const rel = `${fo ? fo.path + "/" : ""}item${i}${isFile ? ".png" : ".md"}`;
          const id = isFile ? await seedFile(vault, fo?.id ?? null, rel) : await seedNote(vault, fo?.id ?? null, rel, owner.userId);
          if (!isFile && r() < 0.15) await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
          items.push({ type: "file", id });
        }
      }
      const perms = ["edit", "view", "readonly", "denied", "locked"];
      const pick = () => perms[Math.floor(r() * perms.length)]!;
      const users = [owner, admin, member, groupie];
      for (const it of items) {
        // A row naming the item under the WRONG resource type must never match.
        const type = r() < 0.05 ? (it.type === "folder" ? "file" : "folder") : it.type;
        if (r() < 0.15) await share(org, type, it.id, "user", users[Math.floor(r() * users.length)]!.userId, pick());
        if (r() < 0.1) await share(org, type, it.id, "org", org, pick());
        if (r() < 0.2) await share(org, type, it.id, "group", groups[Math.floor(r() * groups.length)]!, r() < 0.5 ? "edit" : "view");
      }
      // Vault rows: a Read-only posture (every seed here is odd, so the org and group lifts count), a group whole-vault Can view, a user vault edit row.
      if (seed % 2 === 1) await share(org, "vault", org, "org", org, "view");
      if (r() < 0.9) await share(org, "vault", org, "group", groups[1]!, "view");
      await share(org, "vault", org, "user", admin.userId, "edit");
      // Another organization's vault and rows by the same people/groups must never show.
      const org2 = await seedOrg("Other", `parity2-${seed}`);
      const v2 = await seedVault(org2, "C");
      const f2 = await seedFolder(v2, null, "x", "x");
      const n2 = await seedNote(v2, f2, "x/y.md");
      for (const id of [f2, n2]) {
        const type = id === f2 ? "folder" : "file";
        await share(org2, type, id, "user", member.userId, "edit");
        await share(org2, type, id, "org", org2, "edit");
        await share(org2, type, id, "group", groups[0]!, "edit");
        await share(org2, type, id, "group", groups[1]!, "view");
      }

      const postureLocked = seed % 2 === 1;
      let sawLift = false;
      let sawView = false;
      for (const vault of [...vaults, v2]) {
        // Query level, every caller/group combination, both posture flags.
        for (const g of [[], [groups[0]!], groups]) {
          const old = (await pool.query(OLD_GROUP_VIEW, [vault, org, g])).rows.map((x) => `${x.resource_type}:${x.resource_id}`).sort();
          const now = (await pool.query(NEW_GROUP_VIEW, [vault, org, g])).rows.map((x) => `${x.resource_type}:${x.resource_id}`).sort();
          expect(now).toEqual(old);
          if (old.length > 0) sawView = true;
          for (const u of users) {
            for (const locked of [false, true]) {
              const a = (await pool.query<{ id: string }>(OLD_LIFTS, [vault, org, u.userId, locked, g])).rows.map((x) => x.id).sort();
              const b = (await pool.query<{ id: string }>(NEW_LIFTS, [vault, org, u.userId, locked, g])).rows.map((x) => x.id).sort();
              expect(b).toEqual(a);
            }
          }
        }
      }
      // Route level: every lift the route reports equals the old SQL's answer.
      for (const vault of vaults) {
        for (const u of users) {
          const res = await call(u, `/api/vaults/${vault}/locks`);
          expect(res.status).toBe(200);
          const { locks } = (await res.json()) as { locks: Array<Record<string, string>> };
          const got = locks.filter((l) => l.permission === "edit").map((l) => l.id).sort();
          const memberOf = (u === groupie ? [groups[0]!, groups[1]!] : u === member ? [groups[0]!] : u === admin ? [groups[2]!] : []);
          // The admin has a vault level of their own, so unmarked groups don't count for them.
          const g = u === admin ? [] : memberOf;
          const old = (await pool.query<{ id: string }>(OLD_LIFTS, [vault, org, u.userId, postureLocked, g])).rows.map((x) => x.id).sort();
          expect(got).toEqual(old);
          if (old.length > 0) sawLift = true;
        }
      }
      expect(sawLift).toBe(true);
      expect(sawView).toBe(true);
    });
  }
});
