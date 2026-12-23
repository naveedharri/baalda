// SPDX-License-Identifier: Apache-2.0
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { config } from "../src/config.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedVault, seedVaultGrant } from "./helpers/seed.js";
import { ensureAccountForOrg } from "../src/billing/accounts.js";
import { effectiveNoteLimit } from "../src/billing/note-quota.js";
import { createMcpToken } from "../src/mcp/tokens.js";

/**
 * The Free plan's note limit on the Team model: a vault that existed when the
 * limit arrived keeps its notes plus an allowance (its stored baseline, migration
 * 126); a vault made later gets the plain limit. Notes already there keep
 * syncing. Run against a scratch DB only.
 */

/** The plain definition, written out the long way. */
function definition(planLimit: number | null, baseline: number | null, extra: number): number | null {
  if (planLimit === null) return null;
  if (baseline === null) return planLimit;
  const grandfathered = baseline + (extra > 0 ? extra : 0);
  return grandfathered > planLimit ? grandfathered : planLimit;
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9) >>> 0) / 2 ** 32);
}

describe("effectiveNoteLimit", () => {
  for (const seed of [1, 7, 42, 2026, 99991]) {
    it(`matches its definition on a generated corpus (seed ${seed})`, () => {
      const r = rng(seed);
      for (let i = 0; i < 5000; i++) {
        const planLimit = r() < 0.1 ? null : Math.floor(r() * 5000);
        const baseline = r() < 0.3 ? null : Math.floor(r() * 50000);
        const extra = Math.floor(r() * 3000) - (r() < 0.05 ? 3000 : 0);
        expect(effectiveNoteLimit(planLimit, baseline, extra)).toBe(definition(planLimit, baseline, extra));
      }
    });
  }
});

const app = createApp(testAppDeps());
const mutable = config as unknown as { billingModel: "vault" | "team"; abuseMaxNotes: number; freeNotesExistingExtra: number };
const original = { ...mutable };
let owner: TestUser;

const post = (path: string, body: unknown) =>
  app.fetch(new Request(`http://local${path}`, { method: "POST", headers: authHeaders(owner), body: JSON.stringify(body) }));

async function vaultWith(notes: number, baseline: number | null): Promise<{ orgId: string; vaultId: string }> {
  const token = process.env.POLAR_ACCESS_TOKEN;
  process.env.POLAR_ACCESS_TOKEN = "";
  const org = await createOrg(owner, `Quota ${Math.random()}`, `quota-${Date.now()}-${Math.random()}`).finally(() => {
    process.env.POLAR_ACCESS_TOKEN = token;
  });
  await ensureAccountForOrg(pool, org.id);
  const vaultId = await seedVault(org.id);
  await seedVaultGrant(org.id, "edit");
  await pool.query(
    `INSERT INTO notes (id, vault_id, rel_path, doc_id, created_by)
     SELECT $1 || '-' || n, $1, 'note-' || n || '.md', $1 || '-' || n, $2 FROM generate_series(1, $3::int) n`,
    [vaultId, owner.userId, notes],
  );
  if (baseline !== null) await pool.query("UPDATE vaults SET free_note_baseline = $2 WHERE id = $1", [vaultId, baseline]);
  return { orgId: org.id, vaultId };
}

/** The same refusal over the AI tools: a plain, coded answer, never "Internal error". */
async function mcpRefusal(orgId: string, vaultId: string): Promise<string> {
  const { token } = await createMcpToken({ userId: owner.userId, organizationId: orgId }, "t");
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_note", arguments: { vaultId, relPath: "One more.md" } } }),
    }),
  );
  return JSON.stringify(await res.json());
}

async function addUntilRefused(vaultId: string, max: number): Promise<number> {
  let added = 0;
  for (let i = 0; i < max; i++) {
    const res = await post("/api/notes", { vaultId, relPath: `New-${i}.md` });
    if (res.status === 402) {
      expect(((await res.json()) as { code: string }).code).toBe("note_limit_reached");
      return added;
    }
    expect(res.status).toBe(201);
    added++;
  }
  return added;
}

describe("Free note limit with an existing-vault allowance (team model)", () => {
  beforeEach(async () => {
    await resetDb();
    process.env.POLAR_ACCESS_TOKEN = "test-polar-access-token";
    process.env.BAALDA_DEPLOYMENT = "cloud";
    mutable.billingModel = "team";
    mutable.abuseMaxNotes = 5;
    mutable.freeNotesExistingExtra = 3;
    owner = await signUp(`owner-${Date.now()}@baseline.test`);
  });
  afterEach(() => {
    delete process.env.POLAR_ACCESS_TOKEN;
    delete process.env.BAALDA_DEPLOYMENT;
    Object.assign(mutable, original);
  });
  afterAll(async () => {
    Object.assign(mutable, original);
    await pool.end();
  });

  it("a vault made after the limit gets the plain limit", async () => {
    const { vaultId } = await vaultWith(2, null);
    expect(await addUntilRefused(vaultId, 20)).toBe(3); // 2 + 3 = 5
  });

  it("an older vault past the limit keeps its notes and gets the allowance on top", async () => {
    const { vaultId } = await vaultWith(10, 10);
    expect(await addUntilRefused(vaultId, 20)).toBe(3); // 10 + 3 = 13
    // Its notes from before still adopt (another computer re-registering one).
    const again = await post(`/api/vaults/${vaultId}/notes/batch`, { items: [{ relPath: "note-1.md", docId: "other-computer" }] });
    expect(((await again.json()) as { results: { status: string }[] }).results[0].status).toBe("adopted");
  });

  it("an older small vault never gets less than the plain limit", async () => {
    const { vaultId } = await vaultWith(0, 0);
    expect(await addUntilRefused(vaultId, 20)).toBe(5); // max(5, 0 + 3)
  });

  it("usage reports each vault's own limit", async () => {
    const older = await vaultWith(10, 10);
    const newer = await vaultWith(1, null);
    const res = await app.fetch(new Request("http://local/api/billing/account/usage", { headers: authHeaders(owner) }));
    const body = (await res.json()) as { vaults: { orgId: string; noteLimit: number | null }[]; limits: { notesPerVault: number } };
    expect(body.limits.notesPerVault).toBe(5);
    expect(body.vaults.find((v) => v.orgId === older.orgId)?.noteLimit).toBe(13);
    expect(body.vaults.find((v) => v.orgId === newer.orgId)?.noteLimit).toBe(5);
  });

  it("the refusal names no count", async () => {
    const { vaultId } = await vaultWith(5, null);
    const res = await post("/api/notes", { vaultId, relPath: "One-more.md" });
    expect(res.status).toBe(402);
    expect(((await res.json()) as { error: string }).error).not.toMatch(/\d/);
  });

  it("an AI tool past the limit gets the same refusal", async () => {
    const { orgId, vaultId } = await vaultWith(5, null);
    const answer = await mcpRefusal(orgId, vaultId);
    expect(answer).toContain("note_limit_reached");
    expect(answer).not.toContain("Internal error");
  });
});
