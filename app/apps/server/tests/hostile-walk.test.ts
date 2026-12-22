// Every route, called by people who should get nothing: someone not signed in, a
// stranger with an account, and a member nothing was shared with. Each call
// carries the REAL ids of a vault's hidden note, folder, file, picture, group,
// invitation, agent and link, and asks for the most it can. None may answer with
// a hidden name or text, or change anything of the vault's. A fourth caller may
// view the folder: they may read it, and change nothing either.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import * as Y from "yjs";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { sealVault, seedShare, seedBlob, seedBlobText, seedFile, seedFolder, seedMember, seedNote, seedOrg, seedUser, seedVault } from "./helpers/seed.js";
import { signUp } from "./helpers/auth.js";
import { createMcpToken } from "../src/mcp/tokens.js";

const app = createApp(recordingAppDeps().deps);
const SECRET = "Zebracorn";
const ids: Record<string, string> = {};
let org = "", vault = "";
const actors: Array<{ who: string; id: string; headers: Record<string, string> }> = [];

/** Tables with a column naming the vault, and which column. */
let scoped: Array<{ table: string; column: string }> = [];
// Written for the CALLER, or bookkeeping no person reads.
const OWN_ROWS = new Set(["session", "access_audit", "index_pending", "mcp_oauth_vault", "bootstrap_sessions"]);

async function snapshot(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  await Promise.all(
    scoped.map(async ({ table, column }) => {
      const { rows } = await pool.query(
        `SELECT md5(coalesce(string_agg((to_jsonb(t) - 'last_seen_at')::text, '|' ORDER BY (to_jsonb(t) - 'last_seen_at')::text), '')) AS h, count(*)::int AS n FROM "${table}" t WHERE "${column}" = ANY($1)`,
        [[org, vault]],
      );
      out.set(`${table}.${column}`, `${rows[0].n}:${rows[0].h}`);
    }),
  );
  return out;
}

beforeAll(async () => {
  await resetDb();
  const owner = await seedUser("owner@walk.test");
  org = await seedOrg("Walk", `walk-${Date.now()}`);
  await seedMember(org, owner, "owner");
  vault = await seedVault(org);
  ids.folder = await seedFolder(vault, null, `${SECRET} folder`, `${SECRET} folder`, owner);
  ids.note = await seedNote(vault, ids.folder, `${SECRET} folder/${SECRET} note.md`, owner);
  ids.file = await seedFile(vault, ids.folder, `${SECRET} folder/${SECRET} pic.png`);
  ids.blob = await seedBlob(vault, org, `${SECRET} folder/${SECRET} pic.png`, { docId: ids.file });
  await seedBlobText(ids.blob, vault, `${SECRET} text in a file`).catch(() => undefined);
  const d = new Y.Doc();
  d.getText("content").insert(0, `${SECRET} body`);
  await appendUpdate(ids.note, vault, Y.encodeStateAsUpdate(d)).catch(() => undefined);
  await sealVault(org);
  ids.owner = owner;
  const token = await createMcpToken({ userId: owner, organizationId: org }, `${SECRET} token`);
  ids.token = (token as unknown as { id?: string }).id ?? randomUUID();
  ids.org = org;
  ids.vault = vault;
  const member = await signUp(`member-${Date.now()}@walk.test`);
  await seedMember(org, member.userId, "member");
  // Can view the folder (and all in it), nothing more.
  const viewer = await signUp(`viewer-${Date.now()}@walk.test`);
  await seedMember(org, viewer.userId, "member");
  await seedShare(org, "folder", ids.folder, viewer.userId, "view");
  const stranger = await signUp(`stranger-${Date.now()}@walk.test`);
  actors.push(
    { who: "nobody", id: randomUUID(), headers: {} },
    { who: "stranger", id: stranger.userId, headers: { authorization: `Bearer ${stranger.token}` } },
    { who: "member", id: member.userId, headers: { authorization: `Bearer ${member.token}` } },
    { who: "viewer", id: viewer.userId, headers: { authorization: `Bearer ${viewer.token}` } },
  );
  const { rows } = await pool.query(
    `SELECT c.table_name, c.column_name FROM information_schema.columns c
       JOIN information_schema.tables t USING (table_schema, table_name)
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
        AND c.column_name IN ('vault_id', 'org_id', 'organization_id', 'organizationId')`,
  );
  scoped = rows
    .filter((r) => !OWN_ROWS.has(r.table_name))
    .map((r) => ({ table: r.table_name as string, column: r.column_name as string }));
  scoped.push({ table: "organization", column: "id" }, { table: "vaults", column: "id" });
});
afterAll(async () => {
  await pool.end();
});

function paramValues(name: string): string[] {
  const n = name.toLowerCase();
  if (n.includes("vault")) return [ids.vault];
  if (n.includes("org")) return [ids.org];
  if (n.includes("doc") || n.includes("note")) return [ids.note];
  if (n.includes("folder")) return [ids.folder];
  if (n.includes("blob")) return [ids.blob];
  if (n.includes("user") || n.includes("member")) return [ids.owner];
  return [ids.note, ids.folder, ids.file, ids.blob, ids.vault, ids.org, ids.token];
}

function greedyBody(actorId: string): Record<string, unknown> {
  const item = { docId: ids.note, id: ids.note, fileId: ids.file, folderId: ids.folder, relPath: `${SECRET} folder/new.md`, path: `${SECRET} folder/new`, name: "new", resourceType: "folder", resourceId: ids.folder, permission: "edit", level: "edit" };
  return {
    ...item,
    vaultId: ids.vault, organizationId: ids.org, orgId: ids.org, orgIds: [ids.org], vaultIds: [ids.vault],
    userId: actorId, userIds: [actorId], memberId: actorId, principalType: "user", principalId: actorId, targets: [{ type: "user", id: actorId }],
    role: "admin", mode: "edit", access: "edit", everyone: "edit", newMembers: "edit", email: "x@walk.test", emails: ["x@walk.test"],
    items: [item], docIds: [ids.note], ids: [ids.note], resources: [item], changes: [item], only: [ids.note], files: [{ relPath: "a", sha256: "a".repeat(64) }],
    a: ids.folder, b: ids.folder, cycle: [ids.folder, ids.folder], title: "taken", color: "red", parentId: null, sha256: "a".repeat(64), size: 3, mime: "image/png",
    text: "taken", content: "taken", patterns: "*", version: 2, baseRevision: 0, seats: 3, plan: "team", interval: "month", url: "http://127.0.0.1/", query: SECRET, manifest: {},
  };
}

describe("every route, for people who should get nothing", () => {
  it("answers no hidden name or text, never fails, and changes nothing", async () => {
    const routes = [...new Set(app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`))].filter(
      // Better Auth's own handler and the messages of the operator are walked elsewhere.
      (k) => !k.includes("/api/auth/") && !k.includes("*"),
    );
    expect(routes.length).toBeGreaterThan(120);
    const wrong: string[] = [];
    let calls = 0;
    let before = await snapshot();
    for (const key of routes) {
      const [method, pattern] = key.split(" ") as [string, string];
      const names = [...pattern.matchAll(/:([A-Za-z]+)/g)].map((m) => m[1]);
      let paths = [pattern];
      for (const n of names) {
        paths = paths.flatMap((pp) => paramValues(n).map((v) => pp.replace(new RegExp(`:${n}(\\{[^}]*\\})?`), encodeURIComponent(v))));
      }
      for (const path of paths) {
        for (const actor of actors) {
          // Leaving the vault or deleting their OWN account is theirs to do (and
          // would end the walk as that person).
          if (actor.who !== "nobody" && /\/me\/delete-account|\/me\/computers|sign-out|\/leave$/.test(pattern) && method !== "GET") continue;
          const q = `vaultId=${ids.vault}&organizationId=${ids.org}&orgId=${ids.org}&docId=${ids.note}&folderId=${ids.folder}&userId=${ids.owner}&q=${SECRET}&query=${SECRET}&force=1&path=${encodeURIComponent(`${SECRET} folder/${SECRET} note.md`)}&clientVersion=9.9.9`;
          const res = await app.fetch(
            new Request(`http://local${path}?${q}`, {
              method,
              headers: { ...actor.headers, ...(method === "GET" || method === "HEAD" ? {} : { "content-type": "application/json" }) },
              body: method === "GET" || method === "HEAD" ? undefined : JSON.stringify(greedyBody(actor.id)),
            }),
          );
          calls++;
          const text = await res.text().catch(() => "");
          const label = `${actor.who}: ${method} ${path.replaceAll(ids.vault, "<vault>").replaceAll(ids.org, "<org>").replaceAll(ids.note, "<note>").replaceAll(ids.folder, "<folder>").replaceAll(ids.file, "<file>").replaceAll(ids.blob, "<blob>").replaceAll(ids.owner, "<owner>")} → ${res.status}`;
          if (res.status >= 500 && !text.includes("password_unlock_off")) wrong.push(`${label} ${text.slice(0, 160)}`);
          // What the caller itself sent may come back (a search box's words).
          if (actor.who !== "viewer" && new RegExp(`${SECRET} (folder|note|pic|text|body|token)`).test(text.replaceAll(`${SECRET} folder/new`, ""))) wrong.push(`${label} shows ${text.slice(Math.max(0, text.indexOf(SECRET) - 60), text.indexOf(SECRET) + 60)}`);
          const after = await snapshot();
          const changed = [...after].filter(([k, v]) => before.get(k) !== v).map(([k, v]) => `${k} ${before.get(k)?.split(":")[0]}→${v.split(":")[0]}`);
          if (changed.length) {
            // A member's own token reaches only what they do.
            if (!((actor.who === "member" || actor.who === "viewer") && key === "POST /api/mcp/tokens" && res.status === 201)) wrong.push(`${label} changed ${changed.join(", ")}`);
            before = after;
          }
        }
      }
    }
    console.log(`[walk] ${routes.length} routes, ${calls} calls`);
    expect(wrong).toEqual([]);
  }, 300_000);
});
