// SPDX-License-Identifier: Apache-2.0
//
// A listing for someone who reads few items asks the database for exactly those
// rows (`id = ANY`, registry.ts ID_FILTER_MAX) instead of reading the vault in
// path order and dropping hidden rows in memory. Pinned here against the plain
// definition (the ordered read, forced with the test switch): on generated
// vaults, for an owner, members on a few shared folders, a member with one
// shared file and a member with nothing, every page of notes, folders and files
// and every unpaged listing is byte-for-byte the same either way.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { setIdFilterMaxForTests } from "../src/http/routes/registry.js";
import { bumpVaultSetGeneration } from "../src/permissions/set-builds.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedFile, seedFolder, seedMember, seedNote, seedShare, seedVault } from "./helpers/seed.js";
import { testAppDeps } from "./helpers/app.js";

const app = createApp(testAppDeps());

async function get(user: TestUser, path: string): Promise<unknown> {
  const res = await app.fetch(new Request(`http://local${path}`, { headers: authHeaders(user) }));
  return { status: res.status, body: await res.json() };
}

/** Every page of one listing, in order, plus the unpaged answer. */
async function listing(user: TestUser, route: string, vault: string, limit: number) {
  const pages: unknown[] = [];
  let after: string | null = null;
  for (let i = 0; i < 200; i++) {
    const qs = `vaultId=${vault}&limit=${limit}${after ? `&after=${encodeURIComponent(after)}` : ""}`;
    const page = (await get(user, `/api/${route}?${qs}`)) as { status: number; body: { nextAfter?: string | null } };
    pages.push(page);
    after = page.body.nextAfter ?? null;
    if (!after) break;
  }
  return { pages, whole: await get(user, `/api/${route}?vaultId=${vault}`) };
}

describe("listings: asking for the readable ids gives exactly the ordered read's answer", () => {
  beforeEach(async () => {
    await resetDb();
  });
  afterEach(() => setIdFilterMaxForTests());
  afterAll(async () => {
    await pool.end();
  });

  for (const seed of [3, 11, 29]) {
    it(`seed ${seed}`, async () => {
      let s = seed;
      const rnd = (n: number) => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s % n;
      };
      const owner = await signUp(`owner${seed}@idf.test`);
      const org = (await createOrg(owner, `Idf ${seed}`, `idf-${seed}`)).id;
      const vault = await seedVault(org);
      const members: TestUser[] = [];
      for (let m = 0; m < 4; m++) {
        const u = await signUp(`m${m}-${seed}@idf.test`);
        await seedMember(org, u.userId, "member");
        members.push(u);
      }
      // Sealed, as every vault is now: members read only what is shared.
      await pool.query(
        `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
         VALUES (gen_random_uuid()::text, $1, 'vault', $1, 'org', $1, 'denied')`,
        [org],
      );
      const folders: Array<{ id: string; path: string }> = [];
      for (let f = 0; f < 12; f++) {
        const parent = folders.length && rnd(2) ? folders[rnd(folders.length)] : null;
        const name = `F${f}${rnd(3) === 0 ? " é" : ""}`;
        const path = parent ? `${parent.path}/${name}` : name;
        folders.push({ id: await seedFolder(vault, parent?.id ?? null, name, path, owner.userId), path });
      }
      const files: string[] = [];
      for (let i = 0; i < 70; i++) {
        const home = rnd(5) === 0 ? null : folders[rnd(folders.length)];
        const name = `${["a", "B", "c", "Z", "é"][rnd(5)]}${i}`;
        if (rnd(4) === 0) files.push(await seedFile(vault, home?.id ?? null, `${home ? home.path + "/" : ""}${name}.pdf`));
        else {
          const id = await seedNote(vault, home?.id ?? null, `${home ? home.path + "/" : ""}${name}.md`, owner.userId);
          if (rnd(9) === 0) await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
        }
      }
      // m0, m1: a few shared folders; m2: one file; m3: nothing.
      for (const m of [0, 1]) for (let k = 0; k < 2 + m; k++) await seedShare(org, "folder", folders[rnd(folders.length)].id, members[m].userId, "view");
      if (files.length) await seedShare(org, "file", files[rnd(files.length)], members[2].userId, "view");

      for (const user of [owner, ...members]) {
        for (const route of ["notes", "folders", "files"]) {
          for (const limit of [1, 3, 7, 5000]) {
            setIdFilterMaxForTests(0);
            bumpVaultSetGeneration(vault);
            const ordered = await listing(user, route, vault, limit);
            setIdFilterMaxForTests();
            bumpVaultSetGeneration(vault);
            const byIds = await listing(user, route, vault, limit);
            expect(byIds, `${user.email} ${route} limit ${limit}`).toEqual(ordered);
          }
        }
      }
    });
  }
});
