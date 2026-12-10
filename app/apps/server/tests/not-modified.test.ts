import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedMember, seedNote, seedVault, seedVaultGrant } from "./helpers/seed.js";
import { testAppDeps } from "./helpers/app.js";
import { bumpVaultSetGeneration } from "../src/permissions/set-builds.js";

/**
 * Repeated listings answer 304 with no body when nothing changed, keep the
 * CORS headers a webview needs to accept the 304, and never answer 304 to a
 * different person or after a change.
 */
const app = createApp(testAppDeps());
const ORIGIN = "tauri://localhost";

function get(user: TestUser, path: string, etag?: string, extra: Record<string, string> = {}) {
  return app.fetch(
    new Request(`http://local${path}`, {
      headers: { ...authHeaders(user), origin: ORIGIN, ...(etag ? { "if-none-match": etag } : {}), ...extra },
    }),
  );
}

describe("not modified", () => {
  let owner: TestUser;
  let other: TestUser;
  let org: string;
  let vault: string;

  beforeEach(async () => {
    await resetDb();
    owner = await signUp("owner@nm.test");
    other = await signUp("other@nm.test");
    org = (await createOrg(owner, "NM Co", "nm-co")).id;
    vault = await seedVault(org);
    await seedVaultGrant(org, "edit");
    await seedMember(org, other.userId, "member");
    for (let i = 0; i < 4; i++) await seedNote(vault, null, `n${i}.md`, owner.userId);
  });
  afterAll(async () => {
    await pool.end();
  });

  it("answers 304 with no body and keeps CORS headers when the listing is the same", async () => {
    const first = await get(owner, `/api/notes?vaultId=${vault}`);
    expect(first.status).toBe(200);
    const tag = first.headers.get("etag");
    expect(tag).toMatch(/^W\/"/);
    expect(first.headers.get("cache-control")).toBe("private, no-cache");
    const body = await first.json();
    expect((body as { notes: unknown[] }).notes.length).toBe(4);

    const again = await get(owner, `/api/notes?vaultId=${vault}`, tag!);
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    expect(again.headers.get("etag")).toBe(tag);
    expect(again.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(again.headers.get("access-control-expose-headers")?.toLowerCase()).toContain("etag");
  });

  it("the same tag under gzip still matches, and the full answer still compresses", async () => {
    const plain = await get(owner, `/api/notes?vaultId=${vault}`);
    const tag = plain.headers.get("etag")!;
    const gz = await get(owner, `/api/notes?vaultId=${vault}`, undefined, { "accept-encoding": "gzip" });
    expect(gz.headers.get("etag")).toBe(tag);
    const gz304 = await get(owner, `/api/notes?vaultId=${vault}`, tag, { "accept-encoding": "gzip" });
    expect(gz304.status).toBe(304);
    expect(gz304.headers.get("content-encoding")).toBeNull();
  });

  it("a change gives a new answer, never a 304", async () => {
    const tag = (await get(owner, `/api/notes?vaultId=${vault}`)).headers.get("etag")!;
    await seedNote(vault, null, "new.md", owner.userId);
    bumpVaultSetGeneration(vault);
    const after = await get(owner, `/api/notes?vaultId=${vault}`, tag);
    expect(after.status).toBe(200);
    expect(after.headers.get("etag")).not.toBe(tag);
    expect(((await after.json()) as { notes: unknown[] }).notes.length).toBe(5);
  });

  it("another person's tag never matches an answer that differs for them", async () => {
    const ownerTag = (await get(owner, `/api/notes?vaultId=${vault}`)).headers.get("etag")!;
    await pool.query("UPDATE shares SET permission = 'denied' WHERE resource_type = 'vault' AND principal_type = 'org'");
    bumpVaultSetGeneration(vault);
    const res = await get(other, `/api/notes?vaultId=${vault}`, ownerTag);
    expect(res.status).not.toBe(304);
  });

  it("the skills list a desktop asks for every few minutes answers 304 when nothing changed", async () => {
    const first = await get(owner, "/api/skills/manifest");
    expect(first.status).toBe(200);
    const tag = first.headers.get("etag")!;
    await new Promise((r) => setTimeout(r, 20)); // a later moment: no clock in the answer
    const again = await get(owner, "/api/skills/manifest", tag);
    expect(again.status).toBe(304);
  });

  it("saved versions, keys and link tokens are never left in the webview's cache", async () => {
    const { rows } = await pool.query<{ id: string }>("SELECT id FROM notes WHERE vault_id = $1 LIMIT 1", [vault]);
    for (const path of [
      `/api/notes/${rows[0].id}/versions`,
      "/api/me/keys",
      "/api/me/devices/pending",
      `/api/vaults/${vault}/keys/mine`,
      `/api/notes/${rows[0].id}/public-link`,
      `/api/vaults/${vault}/search?q=a`,
      "/api/orgs/join-code",
      "/api/invitations/mine",
    ]) {
      const res = await get(owner, path, "*");
      expect(res.status, path).not.toBe(304);
      expect(res.headers.get("etag"), path).toBeNull();
      if (res.status === 200) expect(res.headers.get("cache-control"), path).toBe("no-store");
    }
    // The listings still are.
    expect((await get(owner, `/api/notes?vaultId=${vault}`)).headers.get("etag")).toMatch(/^W\/"/);
  });

  it("lets the app read Retry-After", async () => {
    const res = await get(owner, `/api/notes?vaultId=${vault}`);
    expect(res.headers.get("access-control-expose-headers")?.toLowerCase()).toContain("retry-after");
  });

  it("errors and non-JSON answers are left alone", async () => {
    const res = await get(owner, `/api/notes?vaultId=no-such-vault`, "*");
    expect(res.status).not.toBe(304);
    expect(res.headers.get("etag")).toBeNull();
  });
});
