// Every route, called by people who should get nothing: someone not signed in, a
// stranger with an account, and a member nothing was shared with. Each call
// carries the REAL ids of a vault's hidden note, folder, file, picture, group,
// invitation, agent and link, and asks for the most it can. None may answer with
// a hidden name or text, or change anything of the vault's. A fourth caller may
// view the folder: they may read it, and change nothing either.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.MCP_RATE_LIMIT_PER_MIN = "0"; // the walk makes thousands of calls
});

import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import * as Y from "yjs";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { sealVault, seedShare, seedBlob, seedBlobText, seedFile, seedFolder, seedMember, seedNote, seedOrg, seedUser, seedVault } from "./helpers/seed.js";
import { signUp } from "./helpers/auth.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { TOOLS } from "../src/mcp/tools.js";

const app = createApp(recordingAppDeps().deps);
const SECRET = "Zebracorn";
const ids: Record<string, string> = {};
let org = "", vault = "";
const actors: Array<{ who: string; id: string; headers: Record<string, string> }> = [];

/** Tables with a column naming the vault, and which column. */
let scoped: Array<{ table: string; column: string }> = [];
// Written for the CALLER, or bookkeeping no person reads.
const OWN_ROWS = new Set(["session", "access_audit", "index_pending", "mcp_oauth_vault", "bootstrap_sessions"]);

/** What the writer made themselves. A note they deleted is cleared away a moment
 *  later, often during somebody else's request, and must not count as theirs. */
const NOT_THE_WRITERS = `AND NOT EXISTS (SELECT 1 FROM (
  SELECT id FROM notes WHERE created_by = $2 UNION ALL SELECT id FROM files WHERE created_by = $2 UNION ALL SELECT id FROM folders WHERE created_by = $2
) mine WHERE mine.id IN (to_jsonb(t)->>'doc_id', to_jsonb(t)->>'id'))`;
async function snapshot(): Promise<Map<string, string>> {
  const writer = actors.find((a) => a.who === "writer")?.id ?? "";
  const out = new Map<string, string>();
  await Promise.all(
    scoped.map(async ({ table, column }) => {
      const { rows } = await pool.query(
        `SELECT md5(coalesce(string_agg((to_jsonb(t) - 'last_seen_at')::text, '|' ORDER BY (to_jsonb(t) - 'last_seen_at')::text), '')) AS h, count(*)::int AS n FROM "${table}" t WHERE "${column}" = ANY($1) ${NOT_THE_WRITERS}`,
        [[org, vault], writer],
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
  // Can edit ANOTHER folder: may make things there, which must never tell them
  // about these, wherever the ids came from.
  const writer = await signUp(`writer-${Date.now()}@walk.test`);
  await seedMember(org, writer.userId, "member");
  ids.open = await seedFolder(vault, null, "Open", "Open", owner);
  await seedShare(org, "folder", ids.open, writer.userId, "edit");
  // The rest of what a vault knows and most members don't.
  ids.gone = await seedNote(vault, ids.folder, `${SECRET} folder/${SECRET} gone.md`, owner);
  await pool.query("UPDATE notes SET deleted_at = now(), purge_after = now() + interval '9 days', deleted_by = $2, title = $3 WHERE id = $1", [ids.gone, owner, `${SECRET} gone`]);
  ids.checkpoint = randomUUID();
  await pool.query("INSERT INTO vault_checkpoints (id, vault_id, kind, label, created_by) VALUES ($1, $2, 'manual', $3, $4)", [ids.checkpoint, vault, `${SECRET} checkpoint`, owner]);
  ids.invitation = randomUUID();
  await pool.query(
    `INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId") VALUES ($1, $2, $3, 'member', 'pending', now() + interval '3 days', $4)`,
    [ids.invitation, org, "zebracorn-invited@walk.test", owner],
  );
  ids.skill = randomUUID();
  await pool.query("INSERT INTO skills (id, organization_id, name, everyone_access, draft_description, created_by) VALUES ($1, $2, 'zebracorn-skill', 'none', $3, $4)", [ids.skill, org, `${SECRET} skill`, owner]);
  ids.link = randomUUID();
  await pool.query("INSERT INTO public_links (id, doc_id, vault_id, org_id, token, created_by) VALUES ($1, $2, $3, $4, 'zebracorn-link-token', $5)", [ids.link, ids.note, vault, org, owner]);
  await pool.query("INSERT INTO note_versions (doc_id, vault_id, content, sha256, cause, author_id) VALUES ($1, $2, $3, 'x', 'pre-shrink', $4)", [ids.note, vault, `${SECRET} version`, owner]);
  const stranger = await signUp(`stranger-${Date.now()}@walk.test`);
  actors.push(
    { who: "nobody", id: randomUUID(), headers: {} },
    { who: "stranger", id: stranger.userId, headers: { authorization: `Bearer ${stranger.token}` } },
    { who: "member", id: member.userId, headers: { authorization: `Bearer ${member.token}` } },
    { who: "viewer", id: viewer.userId, headers: { authorization: `Bearer ${viewer.token}` } },
    { who: "writer", id: writer.userId, headers: { authorization: `Bearer ${writer.token}` } },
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
  if (n.includes("checkpoint")) return [ids.checkpoint];
  return [ids.note, ids.folder, ids.file, ids.blob, ids.vault, ids.org, ids.token, ids.gone, ids.checkpoint, ids.invitation, ids.skill, ids.link];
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

/** What the writer sends: hidden ids aimed at the folder they may write in. */
function aimed(actorId: string, id: string, name: string): Record<string, unknown> {
  const item = { docId: id, id, fileId: id, folderId: ids.open, relPath: `Open/${name}`, path: `Open/${name}`, name, filename: name };
  return { ...greedyBody(actorId), ...item, a: ids.open, b: ids.folder, parentId: ids.open, items: [item], files: [item], docIds: [id], ids: [id], only: [id], register: { docId: id, relPath: `Open/${name}`, folderId: ids.open }, text: undefined };
}
const LEAK = new RegExp(`${SECRET} (folder|note|pic|text|body|token|gone|checkpoint|skill|version)|zebracorn-(invited|skill|link)`);
/** Tables a person who may write in one folder does change by working there. */
const WORK = /^(notes|folders|files|blobs|doc_updates|doc_snapshots|note_index|folder_tombstones|file_tombstones|note_versions|note_texts|public_links|mcp_tokens|mcp_token_keys|blob_text|blob_refs|note_links|vaults|vault_crypto_state|index_pending)\./;
async function hiddenRows(): Promise<string> {
  const own: Record<string, string[]> = { notes: [ids.note, ids.gone], folders: [ids.folder], files: [ids.file], blobs: [ids.blob], vault_checkpoints: [ids.checkpoint], public_links: [ids.link], skills: [ids.skill], invitation: [ids.invitation] };
  const parts = await Promise.all(
    Object.entries(own).map(([t, mine]) =>
      pool.query(`SELECT coalesce(string_agg((to_jsonb(t) - 'last_viewed_at')::text, '|' ORDER BY id), '') AS s FROM "${t}" t WHERE id = ANY($1)`, [mine]).then((r) => `${t}:${r.rows[0].s}`),
    ),
  );
  const u = await pool.query("SELECT count(*)::int AS n FROM doc_updates WHERE doc_id = ANY($1)", [[ids.note, ids.gone, ids.file]]);
  return parts.join("\n") + u.rows[0].n;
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
    const hiddenBefore = await hiddenRows();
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
          const quiet = method === "GET" || method === "HEAD";
          const bodies: Array<Record<string, unknown> | undefined> = quiet
            ? [undefined]
            : actor.who === "writer"
              ? [greedyBody(actor.id), aimed(actor.id, ids.note, "x.md"), aimed(actor.id, ids.gone, "y.md"), aimed(actor.id, ids.file, "z.png"), aimed(actor.id, ids.folder, "w.md")]
              : [greedyBody(actor.id)];
          // A search also asks inside the hidden folder, by its name.
          const tails = pattern.endsWith("/search") ? ["", `&folder=${encodeURIComponent(`${SECRET} folder`)}`] : [""];
          for (const { sent, tail } of bodies.flatMap((sent) => tails.map((tail) => ({ sent, tail })))) {
          const res = await app.fetch(
            new Request(`http://local${path}?${q}${tail}`, {
              method,
              headers: { ...actor.headers, ...(quiet ? {} : { "content-type": "application/json" }) },
              body: sent === undefined ? undefined : JSON.stringify(sent),
            }),
          );
          calls++;
          const text = await res.text().catch(() => "");
          const label = `${actor.who}: ${method} ${path.replaceAll(ids.vault, "<vault>").replaceAll(ids.org, "<org>").replaceAll(ids.note, "<note>").replaceAll(ids.folder, "<folder>").replaceAll(ids.file, "<file>").replaceAll(ids.blob, "<blob>").replaceAll(ids.owner, "<owner>")} → ${res.status}`;
          if (res.status >= 500 && !text.includes("password_unlock_off")) wrong.push(`${label} ${text.slice(0, 160)}`);
          // What the caller itself sent may come back (a search box's words).
          const shown = text.replaceAll(`${SECRET} folder/new`, "").match(LEAK);
          // An invitation's link is the invited person's: whoever holds it sees it.
          if (actor.who !== "viewer" && shown && !(shown[0] === "zebracorn-invited" && /^\/(invite|api\/invitations)\//.test(path))) wrong.push(`${label} shows ${text.slice(Math.max(0, text.indexOf(shown[0]) - 80), text.indexOf(shown[0]) + 60)}`);
          // An id of something hidden that they did not send.
          const known = path + q + (sent ? JSON.stringify(sent) : "");
          if (actor.who !== "viewer") for (const [k, id] of Object.entries(ids)) if (!["org", "vault", "owner", "open"].includes(k) && text.includes(id) && !known.includes(id)) wrong.push(`${label} names the hidden ${k}`);
          if (actor.who === "writer" && !quiet && (await hiddenRows()) !== hiddenBefore) { wrong.push(`${label} changed something hidden`); throw new Error(wrong.join("\n")); }
          const after = await snapshot();
          const changed = [...after].filter(([k, v]) => before.get(k) !== v && !(actor.who === "writer" && WORK.test(k))).map(([k, v]) => `${k} ${before.get(k)?.split(":")[0]}→${v.split(":")[0]}`);
          if (changed.length) {
            // A member's own token reaches only what they do.
            if (!((actor.who === "member" || actor.who === "viewer") && key === "POST /api/mcp/tokens" && res.status === 201)) wrong.push(`${label} changed ${changed.join(", ")}`);
          }
          before = after;
          }
        }
      }
    }
    console.log(`[walk] ${routes.length} routes, ${calls} calls`);
    expect(wrong).toEqual([]);
  }, 900_000);

  it("the AI tools answer nothing hidden either, whatever ids they are given", async () => {
    const wrong: string[] = [];
    let calls = 0;
    const hiddenBefore = await hiddenRows();
    let seen = 0;
    // The viewer is the control: the same calls must show them what they may read.
    for (const actor of actors.filter((a) => ["member", "writer", "viewer"].includes(a.who))) {
      const made = (await createMcpToken({ userId: actor.id, organizationId: org }, "walk")) as unknown as { token: string };
      for (const tool of TOOLS) {
        const props = Object.keys((tool.inputSchema as { properties?: object }).properties ?? {});
        for (const id of [ids.note, ids.gone, ids.file, ids.folder, ids.blob, ids.skill, ids.checkpoint]) {
          for (const place of ["Open", `${SECRET} folder`]) {
            const args: Record<string, unknown> = {};
            for (const k of props) {
              const n = k.toLowerCase();
              if (n === "vaultid") args[k] = vault;
              else if (n.includes("folderid") || n.includes("parentid")) args[k] = place === "Open" ? ids.open : ids.folder;
              else if (n === "action" || n === "operation") args[k] = "list";
              else if (n.includes("userid") || n.includes("principal")) args[k] = actor.id;
              else if (n.endsWith("id") || n === "id") args[k] = id;
              else if (n === "folder") args[k] = place;
              else if (n.includes("path")) args[k] = `${place}/${SECRET.toLowerCase()}-${calls}.md`;
              else if (n === "query") args[k] = SECRET;
              else if (n === "name") args[k] = tool.name.includes("skill") ? "zebracorn-skill" : `n${calls}`;
              else if (["limit", "offset"].includes(n)) args[k] = 50;
              else if (["recursive", "all", "force", "includefiles"].includes(n)) args[k] = true;
              else if (["content", "text", "newtext", "new_text", "title"].includes(n)) args[k] = "taken";
              else if (["oldtext", "old_text", "anchor", "find"].includes(n)) args[k] = "body";
            }
            // Ids only, then ids with everything else: a missing field is refused first.
            // And with no folder named, which looks everywhere.
            const but = (keep: (k: string) => boolean) => Object.fromEntries(Object.entries(args).filter(([k]) => keep(k)));
            for (const sent of [args, but((k) => /id$/i.test(k)), ...("folder" in args ? [but((k) => k !== "folder")] : [])]) {
              calls++;
              const res = await app.fetch(new Request("http://local/api/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${made.token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: calls, method: "tools/call", params: { name: tool.name, arguments: sent } }) }));
              const text = await res.text();
              if (res.status === 429) throw new Error("rate limited: the walk saw nothing");
              const label = `${actor.who}: ${tool.name} ${JSON.stringify(sent).slice(0, 160)}`;
              if (/internal error|"internal"/i.test(text)) wrong.push(`${label} failed: ${text.slice(0, 200)}`);
              const said = text.replaceAll(/zebracorn-\d+/g, "").match(LEAK);
              if (actor.who === "viewer") {
                if (said) seen++;
                continue;
              }
              // The name they asked for may come back in a refusal.
              if (said && !(said[0] === "zebracorn-skill" && /isError":true/.test(text)) && !(said[0] === `${SECRET} folder` && JSON.stringify(sent).includes(said[0]) && !text.includes(`${SECRET} folder/${SECRET}`))) wrong.push(`${label} shows ${text.slice(Math.max(0, text.indexOf(said[0]) - 80), text.indexOf(said[0]) + 80)}`);
              for (const [k, v] of Object.entries(ids)) if (!["org", "vault", "owner", "open"].includes(k) && text.includes(v) && !JSON.stringify(sent).includes(v)) wrong.push(`${label} names the hidden ${k}`);
            }
          }
        }
        if ((await hiddenRows()) !== hiddenBefore) throw new Error(`${actor.who}: ${tool.name} changed something hidden`);
      }
    }
    // Skills loaded over MCP are not tools: the hidden one is asked for by address.
    for (const actor of actors.filter((a) => ["member", "writer"].includes(a.who))) {
      const made = (await createMcpToken({ userId: actor.id, organizationId: org }, "walk")) as unknown as { token: string };
      for (const [method, uri] of [["skills/list"], ["resources/list"], ["skills/get", "skill://zebracorn-skill/SKILL.md"], ["resources/read", "skill://zebracorn-skill/SKILL.md"]]) {
        const res = await app.fetch(new Request("http://local/api/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${made.token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { uri } }) }));
        const answer = (await res.json()) as { result?: unknown; error?: { code: number } };
        if (uri ? answer.error?.code !== -32602 : LEAK.test(JSON.stringify(answer))) wrong.push(`${actor.who}: ${method} shows ${JSON.stringify(answer).slice(0, 200)}`);
      }
    }
    console.log(`[walk] ${TOOLS.length} tools, ${calls} calls`);
    expect(seen).toBeGreaterThan(50);
    expect([...new Set(wrong)]).toEqual([]);
  }, 900_000);
});
