// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { listVisibleFolders } from "../src/permissions/vault-docs.js";
import { resetSetBuilds } from "../src/permissions/set-builds.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import {
  sealVault,
  seedDeny,
  seedFile,
  seedFolder,
  seedItemPrivate,
  seedMember,
  seedNote,
  seedShare,
  seedVault,
  seedVaultGrant,
  seedUserVaultGrant,
} from "./helpers/seed.js";
import { testAppDeps } from "./helpers/app.js";
import { listVisibleFoldersBefore } from "./helpers/visible-folders-before.js";

/**
 * The 2026-12 folder-visibility rewrite (never reads every folder row; paged
 * `GET /api/folders` reads one page) against the rule exactly as it was, on
 * generated vaults covering every way a folder is shown or hidden.
 */

const app = createApp(testAppDeps());

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function row(org: string, type: string, id: string, ptype: string, pid: string, perm: string) {
  await pool.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (resource_type, resource_id, principal_type, principal_id) DO UPDATE SET permission = EXCLUDED.permission`,
    [randomUUID(), org, type, id, ptype, pid, perm],
  );
}

async function pagedIds(user: TestUser, vault: string, limit: number): Promise<string[]> {
  const ids: string[] = [];
  let after: string | null = null;
  for (let i = 0; i < 500; i++) {
    const qs = `vaultId=${vault}&limit=${limit}${after ? `&after=${encodeURIComponent(after)}` : ""}`;
    const res = await app.fetch(new Request(`http://local/api/folders?${qs}`, { headers: authHeaders(user) }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { folders: Array<{ id: string }>; nextAfter?: string | null; tombstones?: string[] };
    ids.push(...body.folders.map((f) => f.id));
    if (!body.nextAfter) {
      expect(Array.isArray(body.tombstones)).toBe(true);
      return ids.sort();
    }
    after = body.nextAfter;
  }
  throw new Error("paging did not end");
}

describe("folder visibility: the paged rewrite answers what the old rule did", () => {
  beforeEach(async () => {
    await resetDb();
    resetSetBuilds();
  });
  afterAll(async () => {
    await pool.end();
  });

  for (const seed of [1, 4, 9, 16, 25, 36, 49, 64]) {
    it(`seed ${seed}`, async () => {
      const r = rng(seed);
      const pick = <T,>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
      const owner = await signUp(`owner${seed}@fv.test`);
      const org = (await createOrg(owner, "FV", `fv-${seed}`)).id;
      const vault = await seedVault(org);
      const people: TestUser[] = [owner];
      const roles = ["admin", "member", "member", "member", "member", "member"] as const;
      for (let i = 0; i < roles.length; i++) {
        const u = await signUp(`p${i}-${seed}@fv.test`);
        await seedMember(org, u.userId, roles[i]!);
        people.push(u);
      }
      const ids = people.map((p) => p.userId);
      // Vault posture.
      const posture = r();
      if (posture < 0.25) await seedVaultGrant(org, "edit");
      else if (posture < 0.4) await seedVaultGrant(org, "view");
      else if (posture < 0.7) await sealVault(org);
      // Tree: folders with ages around a join moment, notes, files.
      const folders: Array<{ id: string; path: string }> = [];
      for (let i = 0; i < 40; i++) {
        const parent = folders.length && r() < 0.75 ? pick(folders) : null;
        const path = parent ? `${parent.path}/d${i}` : `d${i}`;
        const id = await seedFolder(vault, parent?.id ?? null, `d${i}`, path, r() < 0.8 ? pick(ids) : null);
        await pool.query(`UPDATE folders SET created_at = now() - ($2 || ' hours')::interval WHERE id = $1`, [id, String(Math.floor(r() * 48))]);
        folders.push({ id, path });
      }
      const items: string[] = [];
      for (let i = 0; i < 70; i++) {
        const f = r() < 0.85 ? pick(folders) : null;
        const rel = `${f ? f.path + "/" : ""}i${i}`;
        const id = r() < 0.2 ? await seedFile(vault, f?.id ?? null, rel + ".pdf") : await seedNote(vault, f?.id ?? null, rel + ".md", r() < 0.85 ? pick(ids) : null);
        await pool.query(`UPDATE notes SET created_at = now() - ($2 || ' hours')::interval WHERE id = $1`, [id, String(Math.floor(r() * 48))]);
        if (r() < 0.06) await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
        items.push(id);
      }
      // Groups.
      const groups: string[] = [];
      for (let g = 0; g < 2; g++) {
        const gid = randomUUID();
        await pool.query("INSERT INTO access_groups (id, organization_id, name) VALUES ($1, $2, $3)", [gid, org, `g${g}`]);
        for (const u of ids.slice(1)) if (r() < 0.4) await pool.query("INSERT INTO access_group_members (group_id, organization_id, user_id) VALUES ($1, $2, $3)", [gid, org, u]);
        groups.push(gid);
        if (r() < 0.2) await row(org, "vault", org, "group", gid, pick(["view", "edit"]));
      }
      // Rows on folders and files.
      for (const f of folders) {
        const x = r();
        if (x < 0.08) await seedItemPrivate(org, "folder", f.id);
        else if (x < 0.16) await row(org, "folder", f.id, "org", org, pick(["view", "edit", "readonly"]));
        for (const u of ids.slice(1)) {
          const y = r();
          if (y < 0.07) await seedShare(org, "folder", f.id, u, pick(["view", "edit"]));
          else if (y < 0.12) await seedDeny(org, "folder", f.id, u);
        }
        if (r() < 0.1) await row(org, "folder", f.id, "group", pick(groups), pick(["view", "edit", "denied"]));
      }
      for (const id of items) {
        if (r() < 0.06) await seedItemPrivate(org, "file", id);
        for (const u of ids.slice(1)) {
          const y = r();
          if (y < 0.04) await seedShare(org, "file", id, u, pick(["view", "edit"]));
          else if (y < 0.07) await seedDeny(org, "file", id, u);
        }
      }
      // A person's own vault level for some.
      for (const u of ids.slice(1)) {
        const z = r();
        if (z < 0.12) await seedUserVaultGrant(org, u, "edit");
        else if (z < 0.22) await seedUserVaultGrant(org, u, "view");
        else if (z < 0.3) await row(org, "vault", org, "user", u, "denied");
      }
      // Joined after some content existed (Only what's shared at the join).
      for (const u of ids.slice(1)) {
        if (r() < 0.35) {
          await pool.query(
            `INSERT INTO member_access_snapshots (organization_id, user_id, mode, access_revision, snapshot_at)
             VALUES ($1, $2, $3, 0, now() - ($4 || ' hours')::interval)
             ON CONFLICT (organization_id, user_id) DO UPDATE SET mode = EXCLUDED.mode, snapshot_at = EXCLUDED.snapshot_at`,
            [org, u, r() < 0.8 ? "private" : "open", String(Math.floor(r() * 48))],
          );
        }
      }

      let differentSets = new Set<string>();
      for (const p of people) {
        const before = (await listVisibleFoldersBefore(p.userId, vault)).map((f) => f.id);
        const now = (await listVisibleFolders(p.userId, vault)).map((f) => f.id);
        expect(now).toEqual(before);
        differentSets.add(before.length + ":" + before.slice(0, 3).join(","));
        const sorted = [...before].sort();
        for (const limit of [1, 5, 100]) expect(await pagedIds(p, vault, limit)).toEqual(sorted);
      }
      // The generated vault must actually tell people apart.
      expect(differentSets.size).toBeGreaterThan(1);
    });
  }
});
