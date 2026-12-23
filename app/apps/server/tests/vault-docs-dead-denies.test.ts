// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { listDeletedReadableDocsInVault, listReadableDocsInVault } from "../src/permissions/vault-docs.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { seedFolder, seedMember, seedNote, seedOrg, seedUser, seedVault } from "./helpers/seed.js";

/**
 * After folders are hard-deleted, the deleted notes a person may hear about are
 * exactly the ones they could read just before: a No access row on a deleted
 * folder (theirs or the team's) still keeps them out, and a grant of their own
 * below it still lets them in.
 */

afterAll(async () => {
  await pool.end();
});

async function row(org: string, folder: string, pt: "user" | "org", pid: string, perm: string) {
  await pool.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES ($1, $2, 'folder', $3, $4, $5, $6)
     ON CONFLICT (resource_type, resource_id, principal_type, principal_id) DO UPDATE SET permission = EXCLUDED.permission`,
    [randomUUID(), org, folder, pt, pid, perm],
  );
}

/** A folder delete as the server does it: notes soft-deleted with no folder, the folder row gone, a tombstone kept. */
async function hardDelete(vault: string, folders: Array<{ id: string; path: string }>) {
  const ids = folders.map((f) => f.id);
  await pool.query("UPDATE notes SET deleted_at = now(), folder_id = NULL WHERE folder_id = ANY($1::text[])", [ids]);
  for (const f of folders) {
    await pool.query("INSERT INTO folder_tombstones (id, vault_id, path, deleted_at) VALUES ($1, $2, $3, now())", [f.id, vault, f.path]);
  }
  // Deepest first, so a parent never goes before its child.
  for (const f of [...folders].sort((a, b) => b.path.length - a.path.length)) {
    await pool.query("DELETE FROM folders WHERE id = $1", [f.id]);
  }
}

describe("deleted notes under a deleted No access folder", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("names exactly what each person could read before the folders went", async () => {
    const org = await seedOrg("Dead", "dead-denies");
    const owner = await seedUser("owner@dead.test");
    const sam = await seedUser("sam@dead.test"); // a grant of their own on A
    const mia = await seedUser("mia@dead.test"); // the team's grant on A only
    for (const [u, r] of [[owner, "owner"], [sam, "member"], [mia, "member"]] as const) await seedMember(org, u, r);
    const vault = await seedVault(org);
    const a = await seedFolder(vault, null, "A", "A");
    const b = await seedFolder(vault, a, "B", "A/B");
    const c = await seedFolder(vault, a, "C", "A/C");
    const d = await seedFolder(vault, a, "D", "A/D");
    const e = await seedFolder(vault, d, "E", "A/D/E");
    const f = await seedFolder(vault, a, "F", "A/F");
    const notes = {
      b: await seedNote(vault, b, "A/B/n.md", owner),
      c: await seedNote(vault, c, "A/C/n.md", owner),
      e: await seedNote(vault, e, "A/D/E/n.md", owner),
      f: await seedNote(vault, f, "A/F/n.md", owner),
    };
    await row(org, a, "user", sam, "view");
    await row(org, a, "org", org, "view");
    await row(org, b, "user", sam, "denied"); // Sam: No access on B
    await row(org, b, "user", mia, "denied"); // Mia too
    await row(org, c, "org", org, "denied"); // the team: No access on C
    await row(org, d, "user", sam, "denied");
    await row(org, e, "user", sam, "view"); // …but E, inside D, is Sam's again
    await pool.query("UPDATE notes SET created_at = now() - interval '1 hour' WHERE vault_id = $1", [vault]);

    const all = new Set(Object.values(notes));
    const before = new Map<string, Set<string>>();
    for (const u of [sam, mia]) {
      const live = await listReadableDocsInVault(u, vault);
      before.set(u, new Set([...live].filter((id) => all.has(id))));
    }
    // The live rules this pins: B hidden from both; C hidden from Mia, kept by
    // Sam's own grant; E Sam's again below D; F plain.
    expect(before.get(sam)).toEqual(new Set([notes.c, notes.e, notes.f]));
    expect(before.get(mia)).toEqual(new Set([notes.e, notes.f]));

    await hardDelete(vault, [
      { id: b, path: "A/B" },
      { id: c, path: "A/C" },
      { id: d, path: "A/D" },
      { id: e, path: "A/D/E" },
      { id: f, path: "A/F" },
    ]);
    for (const u of [sam, mia]) {
      const gone = await listDeletedReadableDocsInVault(u, vault);
      expect(new Set([...gone].filter((id) => all.has(id)))).toEqual(before.get(u));
    }
  });

  // Generated trees: random own and team rows on random folders; whatever the
  // live rules said just before, the deleted listing says after.
  for (const seed of [1, 7, 42, 2024, 31337]) {
    it(`matches the live rules on a generated tree (seed ${seed})`, async () => {
      let s = seed;
      const rand = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
      const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)];
      const org = await seedOrg("Gen", `gen-${seed}`);
      const owner = await seedUser(`owner${seed}@gen.test`);
      const people = [await seedUser(`p1-${seed}@gen.test`), await seedUser(`p2-${seed}@gen.test`), await seedUser(`p3-${seed}@gen.test`)];
      await seedMember(org, owner, "owner");
      for (const p of people) await seedMember(org, p, "member");
      const vault = await seedVault(org);
      const root = await seedFolder(vault, null, "Root", "Root");
      const folders: Array<{ id: string; path: string }> = [];
      const grow = async (parent: string, path: string, depth: number) => {
        const n = depth === 0 ? 3 : Math.floor(rand() * 3);
        for (let i = 0; i < n && depth < 3; i++) {
          const p = `${path}/F${depth}${i}`;
          const id = await seedFolder(vault, parent, `F${depth}${i}`, p);
          folders.push({ id, path: p });
          await grow(id, p, depth + 1);
        }
      };
      await grow(root, "Root", 0);
      const notes: string[] = [];
      for (const f of folders) notes.push(await seedNote(vault, f.id, `${f.path}/n.md`, owner));
      const targets = [{ id: root, path: "Root" }, ...folders];
      for (const p of people) {
        for (let k = 0; k < 4; k++) await row(org, pick(targets).id, "user", p, pick(["view", "edit", "denied", "denied"]));
      }
      for (let k = 0; k < 3; k++) await row(org, pick(targets).id, "org", org, pick(["view", "denied"]));
      await pool.query("UPDATE notes SET created_at = now() - interval '1 hour' WHERE vault_id = $1", [vault]);

      const all = new Set(notes);
      const before = new Map<string, Set<string>>();
      for (const p of people) {
        const live = await listReadableDocsInVault(p, vault);
        before.set(p, new Set([...live].filter((id) => all.has(id))));
      }
      await hardDelete(vault, folders);
      for (const p of people) {
        const gone = await listDeletedReadableDocsInVault(p, vault);
        expect(new Set([...gone].filter((id) => all.has(id)))).toEqual(before.get(p));
      }
    });
  }
});
