// SPDX-License-Identifier: Apache-2.0
//
// `vaultHasHiddenContent` answers from two counts of the vault's own rows.
// Pinned against its plain definition (some live note or file of the vault
// is not in the person's readable set) on generated vaults: random folders,
// notes (some deleted), files, shares, groups-free personal levels, several
// people, several seeds.
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { vaultHasHiddenContent } from "../src/http/routes/registry.js";
import { listReadableDocsInVault } from "../src/permissions/vault-docs.js";
import { resetDb } from "./helpers/db.js";
import { sealVault, seedFile, seedFolder, seedMember, seedNote, seedOrg, seedUser, seedVault } from "./helpers/seed.js";

async function share(org: string, type: "vault" | "folder" | "file", resource: string, user: string, permission: string) {
  await pool.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES ($1, $2, $3, $4, 'user', $5, $6)
     ON CONFLICT (resource_type, resource_id, principal_type, principal_id) DO NOTHING`,
    [randomUUID(), org, type, resource, user, permission],
  );
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function plainHidden(vaultId: string, readable: Set<string>): Promise<boolean> {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL UNION ALL SELECT id FROM files WHERE vault_id = $1",
    [vaultId],
  );
  return rows.some((r) => !readable.has(r.id));
}

describe("hidden content: two counts agree with the plain definition", () => {
  beforeEach(async () => {
    await resetDb();
  });
  afterAll(async () => {
    await pool.end();
  });

  for (const seed of [11, 12, 13, 14, 15, 16]) {
    it(`seed ${seed}`, async () => {
      const r = rng(seed);
      const org = await seedOrg("Parity", `parity-${seed}-${randomUUID()}`);
      const vault = await seedVault(org);
      const other = await seedVault(await seedOrg("Other", `other-${seed}-${randomUUID()}`));
      const people: string[] = [];
      for (let i = 0; i < 4; i++) {
        const u = await seedUser(`p${i}-${seed}-${randomUUID()}@t.dev`);
        await seedMember(org, u, i === 0 ? "owner" : r() < 0.3 ? "admin" : "member");
        people.push(u);
      }
      const folders: (string | null)[] = [null];
      const paths = new Map<string | null, string>([[null, ""]]);
      for (let i = 0; i < 4; i++) {
        const parent = folders[Math.floor(r() * folders.length)];
        const path = `${paths.get(parent)}f${i}`;
        const id = await seedFolder(vault, parent, `f${i}`, path);
        paths.set(id, `${path}/`);
        folders.push(id);
      }
      const items: string[] = [];
      const n = 3 + Math.floor(r() * 12);
      for (let i = 0; i < n; i++) {
        const folder = folders[Math.floor(r() * folders.length)];
        const by = r() < 0.7 ? people[Math.floor(r() * people.length)] : null;
        const id = await seedNote(vault, folder, `${paths.get(folder)}n${i}.md`, by);
        if (r() < 0.2) await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
        items.push(id);
      }
      for (let i = 0; i < Math.floor(r() * 4); i++) { const fo = folders[Math.floor(r() * folders.length)]; items.push(await seedFile(vault, fo, `${paths.get(fo)}b${i}.pdf`)); }
      // A note in another vault the person can read must never count here.
      const elsewhere = await seedNote(other, null, "elsewhere.md", people[1]);
      // Vault posture: sometimes sealed, sometimes per-person levels.
      if (r() < 0.5) await sealVault(org);
      for (const u of people.slice(1)) {
        const roll = r();
        if (roll < 0.2) await share(org, "vault", org, u, "denied");
        else if (roll < 0.35) await share(org, "vault", org, u, "view");
        else if (roll < 0.45) await share(org, "vault", org, u, "edit");
        for (let k = 0; k < 2; k++) {
          if (r() < 0.4) await share(org, "folder", folders[1 + Math.floor(r() * 4)]!, u, r() < 0.5 ? "view" : "edit");
          if (r() < 0.4) await share(org, "file", items[Math.floor(r() * items.length)], u, "view");
        }
      }
      void elsewhere;
      for (const u of people) {
        const readable = await listReadableDocsInVault(u, vault);
        expect(await vaultHasHiddenContent(vault, readable), `person ${people.indexOf(u)}`).toBe(await plainHidden(vault, readable));
      }
      // A set built before a readable note was deleted (a listing reuses one briefly).
      const u = people[0];
      const before = await listReadableDocsInVault(u, vault);
      const live = [...before].find((id) => items.includes(id));
      if (live) {
        await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [live]);
        expect(await vaultHasHiddenContent(vault, before)).toBe(await plainHidden(vault, before));
      }
    });
  }
});
