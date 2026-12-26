import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { effectivePermission } from "../src/permissions/resolver.js";
import { listReadableDocsInVault } from "../src/permissions/vault-docs.js";
import { resetDb } from "./helpers/db.js";
import { seedFile, seedFolder, seedMember, seedNote, seedOrg, seedUser, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * "Everything this person may read in the vault" (one query per rule) must be
 * exactly "every item, asked on its own" (the resolver), whatever the rows:
 * random trees with random settings for people and for the team, at every depth.
 * `PARITY_SEED` repeats one run.
 */

/** Small seeded generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEEDS = process.env.PARITY_SEED ? [Number(process.env.PARITY_SEED)] : [1, 2, 3, 4, 5, 6, 7, 8];

describe("the readable set is the resolver's answer for every item", () => {
  beforeEach(resetDb);
  afterAll(async () => {
    await pool.end();
  });

  it.each(SEEDS)("seed %i", async (seed) => {
    const r = rng(seed);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(r() * list.length)];
    const org = await seedOrg("Parity", `parity-${seed}`);
    const people = [await seedUser("o@p.test"), await seedUser("a@p.test"), await seedUser("b@p.test")];
    await seedMember(org, people[0], "owner");
    await seedMember(org, people[1], "admin");
    await seedMember(org, people[2], "member");
    if (r() < 0.8) await seedVaultGrant(org, r() < 0.5 ? "edit" : "view");
    const vault = await seedVault(org);

    const folders: { id: string; path: string }[] = [];
    for (let i = 0; i < 30; i++) {
      const parent = folders.length > 0 && r() < 0.75 ? pick(folders) : null;
      const path = parent ? `${parent.path}/f${i}` : `f${i}`;
      folders.push({ id: await seedFolder(vault, parent?.id ?? null, `f${i}`, path), path });
    }
    const items: string[] = [];
    for (let i = 0; i < 90; i++) {
      const home = r() < 0.9 ? pick(folders) : null;
      const rel = `${home ? `${home.path}/` : ""}i${i}`;
      const id =
        i % 3 === 0
          ? await seedFile(vault, home?.id ?? null, `${rel}.pdf`)
          : (await seedNote(vault, home?.id ?? null, `${rel}.md`));
      items.push(id);
      if (r() < 0.2) {
        await pool.query(`UPDATE ${i % 3 === 0 ? "files" : "notes"} SET created_by = $2 WHERE id = $1`, [id, pick(people)]);
      }
    }
    const share = (type: string, id: string, who: string, principal: string, permission: string) =>
      pool.query(
        `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
        [randomUUID(), org, type, id, who, principal, permission],
      );
    for (let i = 0; i < 45; i++) {
      const onFolder = r() < 0.6;
      const id = onFolder ? pick(folders).id : pick(items);
      const type = onFolder ? "folder" : "file";
      if (r() < 0.75) await share(type, id, "user", pick(people), pick(["edit", "view", "denied", "denied"]));
      else await share(type, id, "org", org, pick(["edit", "view", "denied", "denied"]));
    }

    let denied = 0;
    for (const person of people) {
      const alone: string[] = [];
      for (const id of items) {
        if ((await effectivePermission(person, id)) === "none") denied++;
        else alone.push(id);
      }
      expect([...(await listReadableDocsInVault(person, vault))].sort()).toEqual(alone.sort());
    }
    // The run means something: some items were kept from somebody.
    expect(denied).toBeGreaterThan(0);
  });
});
