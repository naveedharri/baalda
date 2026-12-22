// A read-only copy (#435, `baalda sync --mode mirror`): a request saying
// X-Baalda-Read-Only changes nothing, whoever sends it.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { seedMember, seedNote, seedOrg, seedVault } from "./helpers/seed.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { READ_ONLY_POSTS } from "../src/http/read-only-copy.js";
import { verifySyncToken } from "../src/tokens/sync-token.js";

const app = createApp(recordingAppDeps().deps);
const REFUSAL = "This is a read-only copy: nothing is changed on the server.";

function req(token: string, method: string, path: string, opts: { body?: unknown; ro?: string | null } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (opts.ro !== null) headers["x-baalda-read-only"] = opts.ro ?? "1";
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const sep = path.includes("?") ? "&" : "?";
  return app.fetch(
    new Request(`http://local${path}${sep}clientVersion=0.1.126`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
  );
}

let owner: TestUser;
let org: string;
let vault: string;
let note: string;
beforeEach(async () => {
  await resetDb();
  owner = await signUp("owner@readonly.test");
  org = await seedOrg("RO", `ro-${Date.now()}`);
  await seedMember(org, owner.userId, "owner");
  vault = await seedVault(org);
  note = await seedNote(vault, null, "a.md", owner.userId);
});
afterAll(async () => {
  await pool.end();
});

const writeRoutes = () =>
  app.routes
    .filter((r) => r.method !== "ALL" && r.path.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(r.method))
    .map((r) => `${r.method} ${r.path}`)
    .filter((k, i, all) => all.indexOf(k) === i);

describe("a read-only copy", () => {
  it("every listed read route exists", () => {
    const known = new Set(app.routes.map((r) => `${r.method} ${r.path}`));
    for (const key of READ_ONLY_POSTS) expect(known, key).toContain(key);
  });

  it("every other write route is refused before it runs, with a code the app knows", async () => {
    const wrong: string[] = [];
    let creates = 0;
    for (const key of writeRoutes()) {
      if (READ_ONLY_POSTS.has(key)) continue;
      const [method, pattern] = key.split(" ") as [string, string];
      const path = pattern.replace(/:[A-Za-z]+/g, "x").replace(/\*$/, "x");
      const res = await req(owner.token, method, path, { body: {} });
      const body = (await res.json().catch(() => null)) as { error?: string; code?: string } | null;
      if (res.status !== 403 || body?.error !== REFUSAL || !["no_write_access", "no_edit_permission"].includes(body.code ?? "")) {
        wrong.push(`${key} → ${res.status} ${body?.code ?? ""}`);
      }
      if (body?.code === "no_write_access") creates++;
    }
    expect(wrong).toEqual([]);
    expect(creates).toBeGreaterThanOrEqual(8);
  });

  it("refuses the same for a token", async () => {
    const { token } = await createMcpToken({ userId: owner.userId, organizationId: org }, "cli");
    const res = await req(token, "DELETE", `/api/notes/${note}`);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("no_edit_permission");
  });

  it("changes nothing: the note, the folder list and the trash stay as they were", async () => {
    const before = await pool.query("SELECT id, rel_path, deleted_at FROM notes ORDER BY id");
    expect((await req(owner.token, "DELETE", `/api/notes/${note}`)).status).toBe(403);
    expect((await req(owner.token, "PATCH", `/api/notes/${note}`, { body: { relPath: "b.md" } })).status).toBe(403);
    expect((await req(owner.token, "POST", "/api/folders", { body: { vaultId: vault, path: "F", name: "F" } })).status).toBe(403);
    expect((await pool.query("SELECT id, rel_path, deleted_at FROM notes ORDER BY id")).rows).toEqual(before.rows);
    expect((await pool.query("SELECT count(*)::int AS n FROM folders")).rows[0].n).toBe(0);
  });

  it("reads still work, and the read-only POSTs are let through", async () => {
    expect((await req(owner.token, "GET", `/api/notes?vaultId=${vault}`)).status).toBe(200);
    const check = await req(owner.token, "POST", `/api/vaults/${vault}/access-check`, { body: { docIds: [note] } });
    expect(check.status).toBe(200);
  });

  it("its sockets are read-only, even for the owner", async () => {
    const ro = await req(owner.token, "POST", "/api/sync-token", { body: { docId: note } });
    expect(ro.status).toBe(200);
    const roBody = (await ro.json()) as { token: string; readOnly: boolean };
    expect(roBody.readOnly).toBe(true);
    expect((await verifySyncToken(roBody.token)).readOnly).toBe(true);

    const rw = await req(owner.token, "POST", "/api/sync-token", { body: { docId: note }, ro: null });
    expect(((await rw.json()) as { readOnly: boolean }).readOnly).toBe(false);
  });

  it("only takes rights away: without the header, or with 0, writes work as before", async () => {
    for (const ro of [null, "0"]) {
      const res = await req(owner.token, "POST", "/api/folders", {
        body: { vaultId: vault, path: `F${ro ?? "n"}`, name: `F${ro ?? "n"}` },
        ro,
      });
      expect(res.status, String(ro)).toBeLessThan(300);
    }
  });

  it("/health names the feature", async () => {
    const res = await app.fetch(new Request("http://local/health"));
    expect(((await res.json()) as { features: string[] }).features).toContain("read-only-copy");
  });
});
