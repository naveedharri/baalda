// Every route, called by the vault's owner with input no app would send: wrong
// types, invisible characters, broken text, huge numbers. Each must be answered
// as a bad request (or ignored), never as a server error: a person would read
// the database's own words, and one odd file name would fail a whole sync pass.
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { seedBlob, seedFile, seedFolder, seedMember, seedNote, seedOrg, seedVault } from "./helpers/seed.js";
import { signUp } from "./helpers/auth.js";
import { createMcpToken } from "../src/mcp/tokens.js";

const app = createApp(recordingAppDeps().deps);
let headers: Record<string, string> = {};
let ids: Record<string, string> = {};
let owner = "";

async function seed(): Promise<void> {
  const org = await seedOrg("Walk", `walk-${randomUUID()}`);
  await seedMember(org, owner, "owner");
  const vault = await seedVault(org);
  const folder = await seedFolder(vault, null, "F", "F", owner);
  const note = await seedNote(vault, folder, "F/n.md", owner);
  const file = await seedFile(vault, folder, "F/p.png");
  const blob = await seedBlob(vault, org, "F/p.png", { docId: file });
  ids = { org, vault, folder, note, file, blob };
}

beforeAll(async () => {
  await resetDb();
  const o = await signUp(`owner-${Date.now()}@walk.test`);
  owner = o.userId;
  headers = { authorization: `Bearer ${o.token}` };
  await seed();
});
afterAll(async () => {
  await pool.end();
});

const BAD: Array<[string, unknown]> = [
  ["null", null], ["number", 7], ["minus", -1], ["huge", 1e308], ["fraction", 0.5], ["over int", 2 ** 31], ["over bigint", 2 ** 64],
  ["empty", ""], ["blank", "   "], ["NUL", "a\u0000b"], ["half pair", "a\ud800b"], ["long", "x".repeat(6000)], ["path up", "../../x"], ["slashes", "//"],
  ["list", []], ["list of null", [null]], ["list of number", [1]], ["list of NUL", ["\u0000"]], ["object", {}], ["list of object", [{}]], ["true", true], ["date", "9999999-99-99"],
];

function good(): Record<string, unknown> {
  const item = { docId: randomUUID(), id: ids.note, relPath: "F/new.md", path: "F/new", folderPath: "F", folderId: ids.folder, title: "new", name: "new", resourceType: "folder", resourceId: ids.folder, permission: "view", level: "view" };
  return {
    ...item, vaultId: ids.vault, organizationId: ids.org, orgId: ids.org, userId: owner, principalType: "user", principalId: owner, role: "member", mode: "readonly", email: "x@walk.test",
    items: [item], docIds: [ids.note], ids: [ids.note], only: [ids.note], docs: [{ docId: ids.note, update: "AAA=" }], a: ids.folder, b: ids.folder, parentId: null, sha256: "a".repeat(64), size: 3, mime: "image/png",
    text: "t", patterns: "*", version: 2, baseRevision: 0, seats: 3, plan: "team", interval: "month", query: "x", color: "red", groupIds: [], targets: [], resources: [item], state: "AAA=", textSha256: "a".repeat(64),
  };
}

const pathFor = (n: string): string => {
  const k = n.toLowerCase();
  if (k.includes("vault")) return ids.vault;
  if (k.includes("org")) return ids.org;
  if (k.includes("doc") || k.includes("note")) return ids.note;
  if (k.includes("folder")) return ids.folder;
  if (k.includes("blob")) return ids.blob;
  if (k.includes("user") || k.includes("member")) return owner;
  return ids.note;
};

/** The fields a route really reads, learnt from one ordinary call. */
async function fieldsRead(method: string, url: string): Promise<string[]> {
  const seen = new Set<string>();
  let raw = false;
  const req = new Request(url, { method, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(good()) });
  const json = req.json.bind(req);
  Object.defineProperty(req, "json", {
    value: async () => new Proxy((await json()) as object, { get: (t, k) => (typeof k === "string" && seen.add(k), Reflect.get(t, k)) }),
  });
  for (const m of ["text", "arrayBuffer"] as const) {
    const real = req[m].bind(req) as () => Promise<unknown>;
    Object.defineProperty(req, m, { value: () => ((raw = true), real()) });
  }
  await (await app.fetch(req)).text().catch(() => "");
  const all = Object.keys(good());
  return raw && seen.size === 0 ? all : all.filter((k) => seen.has(k)).concat([...seen].filter((k) => !all.includes(k) && k !== "then" && k !== "toJSON"));
}

it("the MCP methods answer broken input as a bad request", async () => {
  const { token } = await createMcpToken({ userId: owner, organizationId: ids.org }, "walk");
  for (const method of ["initialize", "server/discover", "tools/list", "resources/list", "skills/list", "skills/get", "resources/read"]) {
    for (const [name, bad] of BAD) {
      for (const params of [bad, { uri: bad }, { _meta: bad }, { protocolVersion: bad, cursor: bad }]) {
        const res = await app.fetch(new Request("http://local/api/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));
        const text = await res.text();
        expect(res.status, `${method} ${name}`).toBeLessThan(500);
        expect(text, `${method} ${name}`).not.toMatch(/-32603|internal error/i);
      }
    }
  }
});

it("no route answers broken input with a server error", async () => {
  const routes = [...new Set(app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`))].filter(
    (k) => !k.includes("/api/auth/") && !k.includes("*") && !/delete-account|sign-out|\/me\/computers/.test(k),
  );
  const wrong = new Map<string, string>();
  let calls = 0;
  const send = async (key: string, method: string, url: string, body: string | undefined, label: string) => {
    calls++;
    const res = await app.fetch(new Request(url, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body }));
    const text = await res.text().catch(() => "");
    if (res.status >= 500 && !/password_unlock_off|not_configured|billing|_off"/.test(text)) {
      const k = `${key} ${text.slice(0, 120)}`;
      if (!wrong.has(k)) {
        wrong.set(k, label);
        if (process.env.WALK_LOG) appendFileSync(process.env.WALK_LOG, `${k}  ← ${label}\n`);
      }
    }
  };
  for (const key of routes) {
    const [method, pattern] = key.split(" ") as [string, string];
    const url = () => "http://local" + pattern.replace(/:([A-Za-z]+)(\{[^}]*\})?/g, (_, n: string) => encodeURIComponent(pathFor(n)));
    const q = () => `vaultId=${ids.vault}&organizationId=${ids.org}&orgId=${ids.org}`;
    const alive = async () => {
      const { rows } = await pool.query(`SELECT (SELECT count(*) FROM vaults WHERE id = $1)::int + (SELECT count(*) FROM folders WHERE id = $2)::int + (SELECT count(*) FROM notes WHERE id = $3 AND deleted_at IS NULL)::int + (SELECT count(*) FROM member WHERE "userId" = $4 AND "organizationId" = $5 AND role = 'owner')::int AS n`, [ids.vault, ids.folder, ids.note, owner, ids.org]);
      if (rows[0].n !== 4) await seed();
    };
    // Bad ids in the path itself.
    for (const n of [...pattern.matchAll(/:([A-Za-z]+)/g)].map((m) => m[1])) {
      for (const v of ["%00", "x".repeat(3000), "..%2f..", "%ff"]) {
        const u = "http://local" + pattern.replace(/:([A-Za-z]+)(\{[^}]*\})?/g, (_, m: string) => (m === n ? v : encodeURIComponent(pathFor(m))));
        await send(key, method, `${u}?${q()}`, method === "GET" || method === "HEAD" ? undefined : JSON.stringify(good()), `path ${n}=${v.slice(0, 10)}`);
      }
    }
    await alive();
    if (method === "GET" || method === "HEAD") {
      for (const f of ["limit", "offset", "cursor", "after", "before", "q", "query", "since", "page", "userId", "docId", "folderId", "folder", "k", "path", "ids", "days", "clientVersion", "vaultId", "orgId"]) {
        for (const v of ["-1", "1e99", "%00", "abc", "", "99999999999999999999", "%ff"]) await send(key, method, `${url()}?${q()}${f === "q" ? "" : "&q=x"}&${f}=${v}`, undefined, `?${f}=${v}`);
      }
      continue;
    }
    for (const raw of ["", "{", "null", "[]", "7", '"x"']) await send(key, method, `${url()}?${q()}`, raw, `body ${raw}`);
    const fields = await fieldsRead(method, `${url()}?${q()}`);
    await alive();
    for (const f of fields) {
      for (const [n, v] of BAD) await send(key, method, `${url()}?${q()}`, JSON.stringify({ ...good(), [f]: v }), `${f}: ${n}`);
      await alive();
    }
    const lists = fields.some((f) => f === "items" || f === "resources");
    for (const f of lists ? Object.keys((good().items as Array<Record<string, unknown>>)[0]) : []) {
      for (const [n, v] of BAD) {
        const g = good();
        const bad = [{ ...(g.items as Array<Record<string, unknown>>)[0], [f]: v }];
        await send(key, method, `${url()}?${q()}`, JSON.stringify({ ...g, items: bad, resources: bad }), `items[].${f}: ${n}`);
      }
    }
    await alive();
  }
  console.log(`[broken] ${routes.length} routes, ${calls} calls`);
  expect([...wrong].map(([k, v]) => `${k}  ← ${v}`)).toEqual([]);
}, 900_000);
