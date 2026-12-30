// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { listReadableDocsInVault, opensWholeVault, readsWholeVault, vaultAccess } from "../src/permissions/vault-docs.js";
import { effectivePermission } from "../src/permissions/resolver.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import {
  sealVault, seedDeny, seedFile, seedFolder, seedItemPrivate, seedMember, seedNote, seedOrg, seedShare, seedUser, seedUserVaultGrant, seedVault, seedVaultGrant,
} from "./helpers/seed.js";

/**
 * A folder closed to everyone must not stop someone who can open every note in
 * it from putting the whole vault back, and it must be possible to take that
 * "No access" off again.
 */
const app = createApp(testAppDeps());
const req = (u: TestUser, method: string, path: string, body?: unknown) =>
  app.fetch(new Request(`http://local/api${path}`, {
    method,
    headers: { authorization: `Bearer ${u.token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));

beforeEach(resetDb);
afterAll(async () => { await pool.end(); });

async function sealedVault() {
  const owner = await signUp("owner@reach.test");
  const member = await signUp("member@reach.test");
  const org = await seedOrg("Acme", `acme-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, member.userId, "member");
  await sealVault(org);
  await seedUserVaultGrant(org, owner.userId, "edit");
  const vault = await seedVault(org);
  const hr = await seedFolder(vault, null, "HR", "HR");
  const pay = await seedNote(vault, hr, "HR/pay.md", member.userId);
  return { owner, member, org, vault, hr, pay };
}

describe("a folder set to No access for everyone", () => {
  it("does not stop an owner who can open every note from reverting", async () => {
    const { owner, org, vault, hr } = await sealedVault();
    const made = await req(owner, "POST", `/vaults/${vault}/checkpoints`, {});
    const { id } = (await made.json()) as { id: string };
    await seedItemPrivate(org, "folder", hr);
    const res = await req(owner, "POST", `/vaults/${vault}/checkpoints/${id}/revert`);
    expect(res.status).toBe(200);
  });

  it("still stops one it hides notes from, and names the folder", async () => {
    const { owner, org, vault, hr } = await sealedVault();
    const made = await req(owner, "POST", `/vaults/${vault}/checkpoints`, {});
    const { id } = (await made.json()) as { id: string };
    await seedDeny(org, "folder", hr, owner.userId);
    const res = await req(owner, "POST", `/vaults/${vault}/checkpoints/${id}/revert`);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string; code: string; blockedBy: string[] };
    expect(body).toMatchObject({ code: "no_vault_wide_access", blockedBy: ["HR"] });
    expect(body.error).toContain('"HR"');
  });

  it("can be taken off again, and only that", async () => {
    const { owner, member, org, vault, hr, pay } = await sealedVault();
    const inner = await seedFolder(vault, hr, "Inner", "HR/Inner");
    const innerNote = await seedNote(vault, inner, "HR/Inner/x.md");
    await pool.query("DELETE FROM shares WHERE resource_type = 'vault' AND principal_type = 'org'");
    await seedVaultGrant(org, "edit");
    await seedItemPrivate(org, "folder", hr);
    await seedItemPrivate(org, "folder", inner);
    expect(await effectivePermission(member.userId, innerNote)).toBe("none");
    const clear = (u: TestUser, resourceId: string, more: object = {}) =>
      req(u, "POST", `/orgs/${org}/access/bulk`, {
        mode: "inherit", audience: { type: "org" }, resources: [{ resourceType: "folder", resourceId }], ...more,
      });
    // Not a member's to do, not for one person, not for the whole vault.
    expect((await clear(member, hr)).status).toBe(403);
    expect((await clear(owner, hr, { audience: { type: "users", userIds: [member.userId] } })).status).toBe(400);
    expect((await clear(owner, hr, { resources: [{ resourceType: "vault", resourceId: org }] })).status).toBe(409);

    expect(await (await clear(owner, hr)).json()).toMatchObject({ mode: "inherit", resourcesChanged: 1 });
    expect(await effectivePermission(member.userId, pay)).toBe("edit");
    // The folder inside keeps its own setting.
    expect(await effectivePermission(member.userId, innerNote)).toBe("none");
    expect(await (await clear(owner, inner)).json()).toMatchObject({ resourcesChanged: 1 });
    expect(await effectivePermission(member.userId, innerNote)).toBe("edit");
    // Nothing left to take off is not an error.
    expect(await (await clear(owner, inner)).json()).toMatchObject({ resourcesChanged: 0 });
  });
});

/** Whoever "reads the whole vault" really reads every note and file, whatever
 *  mix of settings there is. */
describe("opens the whole vault", () => {
  const SEEDS = Number(process.env.PARITY_ROUNDS ?? 40);
  it(`agrees with the readable set on ${SEEDS} random vaults`, async () => {
    let s = Number(process.env.PARITY_SEED ?? 7);
    const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)]!;
    let whole = 0;
    let withClosedFolder = 0;
    for (let round = 0; round < SEEDS; round++) {
      const org = await seedOrg("R", `r-${randomUUID()}`);
      const vault = await seedVault(org);
      if (rnd() < 0.5) await sealVault(org);
      else if (rnd() < 0.7) await seedVaultGrant(org, pick(["view", "edit"]));
      const people: string[] = [];
      for (const role of ["owner", "admin", "member", "member"] as const) {
        const u = await seedUser(`${randomUUID()}@r.test`);
        await seedMember(org, u, role);
        if (rnd() < 0.6) await seedUserVaultGrant(org, u, pick(["view", "edit"]));
        people.push(u);
      }
      const folders: Array<{ id: string; path: string }> = [];
      const docs: string[] = [];
      for (let i = 0; i < 5; i++) {
        const parent = folders.length && rnd() < 0.6 ? pick(folders) : null;
        const path = parent ? `${parent.path}/f${i}` : `f${i}`;
        folders.push({ id: await seedFolder(vault, parent?.id ?? null, `f${i}`, path), path });
        docs.push(await seedNote(vault, folders[i]!.id, `${path}/n.md`, rnd() < 0.5 ? pick(people) : null));
        if (rnd() < 0.5) docs.push(await seedFile(vault, folders[i]!.id, `${path}/a.pdf`));
      }
      let closed = false;
      for (const f of folders) {
        if (rnd() < 0.25) { await seedItemPrivate(org, "folder", f.id); closed = true; }
        if (rnd() < 0.1) await seedDeny(org, "folder", f.id, pick(people));
        else if (rnd() < 0.15) await seedShare(org, "folder", f.id, pick(people), pick(["view", "edit"]));
      }
      if (rnd() < 0.2) { await seedItemPrivate(org, "file", pick(docs)); closed = true; }
      for (const u of people) {
        const opens = await opensWholeVault(pool, u, vault, await vaultAccess(pool, u, vault));
        // The stricter question, which decides about loose files, says no whenever this one does.
        if (await readsWholeVault(pool, u, vault)) expect(opens && !closed).toBe(true);
        if (!opens) continue;
        whole++;
        if (closed) withClosedFolder++;
        expect((await listReadableDocsInVault(u, vault)).size).toBe(docs.length);
        for (const d of docs) expect(await effectivePermission(u, d)).not.toBe("none");
      }
    }
    // The test means nothing unless both cases came up often.
    expect(whole).toBeGreaterThan(SEEDS / 2);
    expect(withClosedFolder).toBeGreaterThan(SEEDS / 8);
  }, 120_000);
});
