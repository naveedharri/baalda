// SPDX-License-Identifier: Apache-2.0
import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it } from "vitest";
import { pool, resetDb } from "./helpers/db.js";
import { seedMember, seedOrg, seedUser, seedVault } from "./helpers/seed.js";
import { listDeletedReadableDocsInVault } from "../src/permissions/vault-docs.js";

beforeEach(resetDb);
afterAll(() => pool.end());

it("resolves a large scoped vault's deleted set without a tombstone/path cross product", async () => {
  const org = await seedOrg("Large", "large-deleted");
  const user = await seedUser("scoped@large.test");
  await seedMember(org, user, "member");
  const vault = await seedVault(org);
  await pool.query("DELETE FROM member_access_snapshots WHERE organization_id = $1", [org]);
  await pool.query(`INSERT INTO folders (id, vault_id, parent_id, name, path)
    SELECT 'f' || i, $1, NULL, 'F' || i, 'F' || i FROM generate_series(1, 4100) i`, [vault]);
  await pool.query(`INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
    SELECT 's' || i, $1, 'folder', 'f' || i, 'user', $2, 'view' FROM generate_series(1, 240) i`, [org, user]);
  await pool.query(`INSERT INTO folder_tombstones (id, vault_id, path, deleted_at)
    SELECT 'dead' || i, $1, 'F' || (1 + i % 240) || '/Gone' || i, now()
    FROM generate_series(1, 500) i`, [vault]);
  await pool.query(`INSERT INTO notes (id, doc_id, vault_id, rel_path, created_at, deleted_at)
    SELECT 'n' || i, 'n' || i, $1,
      CASE WHEN i <= 670 THEN 'F' || (1 + (1 + i % 500) % 240) || '/Gone' || (1 + i % 500) || '/n' || i || '.md'
        ELSE 'live' || i || '.md' END,
      now() - interval '1 day', CASE WHEN i <= 670 THEN now() ELSE NULL END
    FROM generate_series(1, 7000) i`, [vault]);
  const started = performance.now();
  const result = await listDeletedReadableDocsInVault(user, vault);
  const elapsed = performance.now() - started;
  console.info(`deleted-readable 4100 folders / 7000 notes / 500 tombstones: ${Math.round(elapsed)} ms`);
  expect(result.size).toBe(670);
  expect(elapsed).toBeLessThan(5000);
});

// Production's slowest shape (2026-12-09 copy): one member's 12 folder shares
// covered 6,384 of the vault's 6,582 folders, and 4,133 deleted folders sat
// ~28 levels deep under them. The single-query lookup picked a plan that
// compared every deleted folder's ancestors with every shared path one string
// at a time and timed out (15 s) on every listing that member asked for.
it("resolves deep deleted folders under wide shares without comparing paths pairwise", async () => {
  const org = await seedOrg("Deep", "deep-deleted");
  const user = await seedUser("deep@deleted.test");
  await seedMember(org, user, "member");
  const vault = await seedVault(org);
  await pool.query("DELETE FROM member_access_snapshots WHERE organization_id = $1", [org]);
  // 12 shared roots, each with 18 chains 27 folders deep (5,844 folders).
  await pool.query(`INSERT INTO folders (id, vault_id, parent_id, name, path)
    SELECT 'r' || r, $1, NULL, 'R' || r, 'R' || r FROM generate_series(1, 12) r`, [vault]);
  await pool.query(`INSERT INTO folders (id, vault_id, parent_id, name, path)
    SELECT 'c' || r || '_' || b || '_' || d, $1,
      CASE WHEN d = 1 THEN 'r' || r ELSE 'c' || r || '_' || b || '_' || (d - 1) END,
      CASE WHEN d = 1 THEN 'B' || b ELSE 'x' END,
      'R' || r || '/B' || b || repeat('/x', d - 1)
    FROM generate_series(1, 12) r, generate_series(1, 18) b, generate_series(1, 27) d`, [vault]);
  await pool.query(`INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
    SELECT 's' || r, $1, 'folder', 'r' || r, 'user', $2, 'view' FROM generate_series(1, 12) r`, [org, user]);
  await pool.query(`INSERT INTO folder_tombstones (id, vault_id, path, deleted_at)
    SELECT 'dead' || i, $1, 'R' || (1 + i % 12) || '/B' || (1 + i % 18) || repeat('/x', 26) || '/Gone' || i, now()
    FROM generate_series(1, 4000) i`, [vault]);
  // And deleted folders as deep elsewhere, under nothing shared with them:
  // each one has to be ruled out at every depth.
  await pool.query(`INSERT INTO folder_tombstones (id, vault_id, path, deleted_at)
    SELECT 'lost' || i, $1, 'U' || (i % 7) || repeat('/y', 27) || '/Lost' || i, now()
    FROM generate_series(1, 1500) i`, [vault]);
  await pool.query(`INSERT INTO notes (id, doc_id, vault_id, rel_path, created_at, deleted_at)
    SELECT 'n' || i, 'n' || i, $1,
      'R' || (1 + i % 12) || '/B' || (1 + i % 18) || repeat('/x', 26) || '/Gone' || i || '/n' || i || '.md',
      now() - interval '1 day', now()
    FROM generate_series(1, 600) i`, [vault]);
  // Planner statistics as a live server has them: their 12 folder shares among
  // ~16k rows that are mostly people's own vault levels (production), so the
  // planner guesses one shared folder and builds its plan on that.
  await pool.query(`INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
    SELECT 'o' || i, $1, 'vault', $1, 'user', 'someone' || i, 'edit' FROM generate_series(1, 16000) i`, [org]);
  // No access rows on deleted folders too, so the dead-folder deny pass runs
  // at this size: 100 of theirs on folders holding their notes, and many of
  // the team's on folders under nothing of theirs.
  await pool.query(`INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
    SELECT 'ud' || i, $1, 'folder', 'dead' || i, 'user', $2, 'denied' FROM generate_series(1, 100) i`, [org, user]);
  await pool.query(`INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
    SELECT 'od' || i, $1, 'folder', 'lost' || i, 'org', $1, 'denied' FROM generate_series(1, 1500) i`, [org]);
  await pool.query("ANALYZE folders, folder_tombstones, shares, notes");
  const started = performance.now();
  const result = await listDeletedReadableDocsInVault(user, vault);
  const elapsed = performance.now() - started;
  console.info(`deleted-readable 5856 folders / 5500 deep tombstones / 1600 dead denies: ${Math.round(elapsed)} ms`);
  expect(result.size).toBe(500);
  expect(elapsed).toBeLessThan(5000);
});

// The rule, written plainly, against generated vaults: a deleted note is theirs
// to hear about when it sits under a deleted folder that was created before... no:
// when it was created no later than a deleted folder above it was deleted, and
// that deleted folder was shared with them itself, or sits (by path, any case)
// under a live folder inside a folder shared with them (by parent links).
function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
  it(`matches the plain rule for deleted folders on generated vault ${seed}`, async () => {
    const rand = mulberry32(seed);
    const pick = <T,>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
    const recase = (s: string) => [...s].map((c) => (rand() < 0.3 ? c.toUpperCase() : c)).join("");
    const org = await seedOrg("Gen", `gen-deleted-${seed}`);
    const user = await seedUser(`gen${seed}@deleted.test`);
    await seedMember(org, user, "member");
    const vault = await seedVault(org);
    await pool.query("DELETE FROM member_access_snapshots WHERE organization_id = $1", [org]);
    // Only what's shared: nothing reaches them but their own folder shares.
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ($1, $2, 'vault', $2, 'org', $2, 'denied')`,
      [randomUUID(), org],
    );
    const names = ["a", "b", "c", "d"];
    // Odd vaults also hold folders whose path is out of step with their
    // parent link, and a parent loop: the rule follows links, not paths.
    const live: Array<{ id: string; parent: string | null; path: string }> = [];
    const taken = new Set<string>();
    for (let i = 0; live.length < 45 && i < 400; i++) {
      const parent = live.length === 0 || rand() < 0.2 ? null : pick(live);
      const path = (parent ? parent.path + "/" : "") + recase(pick(names));
      if (taken.has(path.toLowerCase())) continue;
      taken.add(path.toLowerCase());
      // Some folders link to a parent other than the one their path names.
      const linked = seed % 2 === 1 && parent && rand() < 0.2 ? pick(live).id : parent?.id ?? null;
      live.push({ id: `f${seed}_${live.length}`, parent: linked, path });
    }
    if (seed % 2 === 1 && live.length > 3) {
      // A loop: an early folder linked under a later one.
      live[1].parent = live[live.length - 1].id;
    }
    const dayMs = 86_400_000;
    const base = Date.UTC(2026, 10, 1);
    const tombs: Array<{ id: string; path: string; deletedAt: number }> = [];
    for (let i = 0; i < 40; i++) {
      const r = rand();
      const from = r < 0.55 ? pick(live).path : r < 0.8 && tombs.length ? pick(tombs).path : recase(pick(names) + pick(names));
      const path = recase(from + "/" + pick(names) + i);
      tombs.push({ id: `t${seed}_${i}`, path, deletedAt: base + Math.floor(rand() * 10) * dayMs });
    }
    const granted = new Set<string>();
    const shareRows: Array<[string, string]> = [];
    for (let i = 0; i < 4; i++) {
      const target = rand() < 0.75 ? pick(live).id : pick(tombs).id;
      const permission = pick(["view", "edit", "readonly", "denied"]);
      shareRows.push([target, permission]);
      if (permission !== "denied") granted.add(target);
    }
    const notes: Array<{ id: string; path: string; createdAt: number }> = [];
    for (let i = 0; i < 90; i++) {
      const under = rand() < 0.8 ? pick(tombs).path : pick(live).path;
      const deeper = rand() < 0.4 ? "/" + pick(names) : "";
      notes.push({ id: `n${seed}_${i}`, path: recase(under + deeper + "/n" + i + ".md"), createdAt: base + Math.floor(rand() * 10) * dayMs });
    }
    for (const f of live) {
      await pool.query("INSERT INTO folders (id, vault_id, parent_id, name, path) VALUES ($1, $2, NULL, $3, $4)", [
        f.id, vault, f.path.split("/").pop(), f.path,
      ]);
    }
    for (const f of live) if (f.parent) await pool.query("UPDATE folders SET parent_id = $2 WHERE id = $1", [f.id, f.parent]);
    for (const t of tombs) {
      await pool.query("INSERT INTO folder_tombstones (id, vault_id, path, deleted_at) VALUES ($1, $2, $3, $4)", [
        t.id, vault, t.path, new Date(t.deletedAt),
      ]);
    }
    for (const [target, permission] of shareRows) {
      await pool.query(
        `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
         VALUES ($1, $2, 'folder', $3, 'user', $4, $5)`,
        [randomUUID(), org, target, user, permission],
      );
    }
    for (const n of notes) {
      await pool.query(
        "INSERT INTO notes (id, doc_id, vault_id, rel_path, created_at, deleted_at) VALUES ($1, $1, $2, $3, $4, $5)",
        [n.id, vault, n.path, new Date(n.createdAt), new Date(base + 20 * dayMs)],
      );
    }
    // The plain rule.
    const byId = new Map(live.map((f) => [f.id, f]));
    const inShared = (f: { id: string; parent: string | null }): boolean => {
      for (let cur: { id: string; parent: string | null } | undefined = f, hops = 0; cur && hops < 100; cur = cur.parent ? byId.get(cur.parent) : undefined, hops++) {
        if (granted.has(cur.id)) return true;
      }
      return false;
    };
    const liveByLower = new Map(live.map((f) => [f.path.toLowerCase(), f]));
    const properPrefixes = (p: string) => {
      const parts = p.toLowerCase().split("/");
      return parts.slice(1).map((_, n) => parts.slice(0, n + 1).join("/"));
    };
    const reached = tombs.filter(
      (t) => granted.has(t.id) || properPrefixes(t.path).some((a) => { const f = liveByLower.get(a); return !!f && inShared(f); }),
    );
    const expected = new Set(
      notes
        .filter((n) => reached.some((t) => properPrefixes(n.path).includes(t.path.toLowerCase()) && t.deletedAt >= n.createdAt))
        .map((n) => n.id),
    );
    const got = await listDeletedReadableDocsInVault(user, vault);
    expect([...got].sort()).toEqual([...expected].sort());
  });
}

// A live folder whose path names no shared folder but whose parent links lead to
// one (paths out of step with links): the deleted folder under it is theirs.
// Its parent sits at a path no deleted folder is under, so it is read by link.
it("follows parent links, not paths, from a deleted folder's live ancestor to the share", async () => {
  const org = await seedOrg("Links", "links-deleted");
  const user = await seedUser("links@deleted.test");
  await seedMember(org, user, "member");
  const vault = await seedVault(org);
  await pool.query("DELETE FROM member_access_snapshots WHERE organization_id = $1", [org]);
  await pool.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES ($1, $2, 'vault', $2, 'org', $2, 'denied')`,
    [randomUUID(), org],
  );
  await pool.query(
    `INSERT INTO folders (id, vault_id, parent_id, name, path) VALUES
       ('g', $1, NULL, 'Shared', 'Shared'),
       ('p', $1, 'g', 'Elsewhere', 'Elsewhere'),
       ('x', $1, 'p', 'X', 'X'),
       ('y', $1, NULL, 'Y', 'Y')`,
    [vault],
  );
  await pool.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES ($1, $2, 'folder', 'g', 'user', $3, 'view')`,
    [randomUUID(), org, user],
  );
  await pool.query(
    `INSERT INTO folder_tombstones (id, vault_id, path, deleted_at) VALUES
       ('dx', $1, 'X/Gone', now()), ('dy', $1, 'Y/Gone', now())`,
    [vault],
  );
  await pool.query(
    `INSERT INTO notes (id, doc_id, vault_id, rel_path, created_at, deleted_at) VALUES
       ('nx', 'nx', $1, 'X/Gone/a.md', now() - interval '1 day', now()),
       ('ny', 'ny', $1, 'Y/Gone/b.md', now() - interval '1 day', now())`,
    [vault],
  );
  const result = await listDeletedReadableDocsInVault(user, vault);
  expect([...result].sort()).toEqual(["nx"]);
});
