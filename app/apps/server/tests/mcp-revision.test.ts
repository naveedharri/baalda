import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import { MCP_RATE_LIMITED } from "../src/http/routes/mcp.js";
import { pool } from "../src/db/pool.js";
import { readNameHeader } from "../src/mcp/revision.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { resetDb } from "./helpers/db.js";
import { testAppDeps } from "./helpers/app.js";
import { seedMember, seedOrg, seedUser, seedVault } from "./helpers/seed.js";

/**
 * The MCP version of 2026-07-28 beside the older "hello" (docs/MCP.md): one set
 * of answers for everyone, strict checks only for requests that say they speak
 * the new version.
 */
const V = "2026-07-28";
const META = "io.modelcontextprotocol/";
const meta = { [`${META}protocolVersion`]: V, [`${META}clientCapabilities`]: {}, [`${META}clientInfo`]: { name: "t", version: "1" } };
const app = createApp(testAppDeps());
let token = "";

type Answer = { status: number; body: any; headers: Headers };
async function send(body: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...headers },
      body: JSON.stringify(body),
    }),
  );
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

/** A request the way an app of the new version sends it. */
function now(method: string, params: Record<string, unknown> = {}) {
  const name = params.uri ?? params.name;
  return {
    body: { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } } as Record<string, any>,
    headers: { "mcp-protocol-version": V, "mcp-method": method, ...(typeof name === "string" ? { "mcp-name": name } : {}) } as Record<string, string>,
  };
}
const sendNow = (method: string, params?: Record<string, unknown>) => {
  const r = now(method, params);
  return send(r.body, r.headers);
};
const old = (method: string, params?: unknown) => ({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) });

beforeAll(async () => {
  await resetDb();
  const org = await seedOrg("R", `r-${randomUUID().slice(0, 8)}`);
  const owner = await seedUser(`o-${randomUUID()}@revision.test`);
  await seedMember(org, owner, "owner");
  await seedVault(org);
  token = (await createMcpToken({ userId: owner, organizationId: org }, "t")).token;
});
afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await pool.end();
});

describe("a request of the new version", () => {
  it("is answered with everything the version asks for", async () => {
    const discover = await sendNow("server/discover");
    expect(discover.status).toBe(200);
    expect(discover.body.result).toEqual({
      supportedVersions: [V],
      capabilities: { tools: { listChanged: false }, resources: {}, extensions: { "io.modelcontextprotocol/skills": {} } },
      resultType: "complete",
      ttlMs: expect.any(Number),
      cacheScope: "private",
      _meta: { [`${META}serverInfo`]: { name: "context", version: expect.any(String) } },
    });
    for (const [method, key] of [["tools/list", "tools"], ["resources/list", "resources"], ["resources/templates/list", "resourceTemplates"], ["skills/list", "skills"]]) {
      const r = await sendNow(method);
      expect(r.status, method).toBe(200);
      expect(r.body.result, method).toMatchObject({ [key]: expect.any(Array), resultType: "complete", ttlMs: expect.any(Number), cacheScope: "private" });
    }
    const call = await sendNow("tools/call", { name: "list_vaults", arguments: {} });
    expect(call.body.result).toMatchObject({ resultType: "complete", structuredContent: { results: [{ name: "Vault" }] } });
    // A tool's answer is not kept, and a tool that fails still answers 200.
    expect(call.body.result).not.toHaveProperty("ttlMs");
    const refused = await sendNow("tools/call", { name: "read_note", arguments: { docId: "missing" } });
    expect([refused.status, refused.body.result.isError]).toEqual([200, true]);
  });

  type Change = (r: ReturnType<typeof now>) => void;
  const without = (h: string): Change => (r) => void delete r.headers[h];
  const refusals: Array<[string, Change, number, number]> = [
    ["no protocol version in _meta", (r) => void delete r.body.params._meta[`${META}protocolVersion`], 400, -32602],
    ["a protocol version that is not text", (r) => void (r.body.params._meta[`${META}protocolVersion`] = 7), 400, -32602],
    ["no capabilities in _meta", (r) => void delete r.body.params._meta[`${META}clientCapabilities`], 400, -32602],
    ["no _meta at all", (r) => void delete r.body.params._meta, 400, -32602],
    ["no version header", without("mcp-protocol-version"), 400, -32020],
    ["no method header", without("mcp-method"), 400, -32020],
    ["no name header", without("mcp-name"), 400, -32020],
    ["another version in the header", (r) => void (r.headers["mcp-protocol-version"] = "2025-11-25"), 400, -32020],
    ["another method in the header", (r) => void (r.headers["mcp-method"] = "tools/list"), 400, -32020],
    ["another name in the header", (r) => void (r.headers["mcp-name"] = "whoami"), 400, -32020],
    ["unreadable base64 in the name header", (r) => void (r.headers["mcp-name"] = "=?base64?%%%?="), 400, -32020],
    ["a version we don't speak", (r) => {
      r.body.params._meta[`${META}protocolVersion`] = "2099-01-01";
      r.headers["mcp-protocol-version"] = "2099-01-01";
    }, 400, -32022],
    ["no jsonrpc", (r) => void delete r.body.jsonrpc, 400, -32600],
    ["a null id", (r) => void (r.body.id = null), 400, -32600],
  ];
  it.each(refusals)("%s is refused", async (_name, change, status, code) => {
    const r = now("tools/call", { name: "list_vaults", arguments: {} });
    r.body = structuredClone(r.body);
    change(r);
    const res = await send(r.body, r.headers);
    expect([res.status, res.body.error?.code]).toEqual([status, code]);
    if (code === -32022) expect(res.body.error.data).toEqual({ supported: [V], requested: "2099-01-01" });
  });

  it("an unknown method, the old hello and ping are 404", async () => {
    for (const method of ["nope/nope", "prompts/list", "initialize", "ping"]) {
      const r = await sendNow(method);
      expect([r.status, r.body.error?.code], method).toEqual([404, -32601]);
    }
  });

  it("a list of messages is refused as a whole", async () => {
    const r = now("tools/list");
    for (const [body, headers] of [[[r.body], {}], [[old("tools/list")], r.headers], [[old("ping"), r.body], {}]] as const) {
      const res = await send(body, headers as Record<string, string>);
      expect([res.status, res.body.error?.code]).toEqual([400, -32600]);
    }
  });

  it("a message that wants no answer gets 202 and does nothing", async () => {
    const before = await pool.query("SELECT count(*)::int AS n FROM folders");
    const r = now("tools/call", { name: "create_folder", arguments: { path: "Made by nobody" } });
    delete r.body.id;
    expect(await send(r.body, r.headers)).toMatchObject({ status: 202, body: null });
    expect(await send({ jsonrpc: "2.0", method: "notifications/cancelled", params: {} }, { "mcp-protocol-version": V })).toMatchObject({ status: 202 });
    expect((await pool.query("SELECT count(*)::int AS n FROM folders")).rows).toEqual(before.rows);
  });

  it("reads a name header sent as base64, and compares one nobody asked for", async () => {
    const uri = "skill://café/SKILL.md";
    const coded = `=?base64?${Buffer.from(uri).toString("base64")}?=`;
    expect(readNameHeader(coded)).toBe(uri);
    expect(readNameHeader("=?base64?/w==?=")).toBeNull();
    const r = now("resources/read", { uri });
    // Past the check: the address itself is what isn't there.
    expect((await send(r.body, { ...r.headers, "mcp-name": coded })).body.error).toEqual({ code: -32602, message: "Nothing here at that address", data: { uri } });
    const get = now("skills/get", { uri: "skill://a/SKILL.md" });
    delete get.headers["mcp-name"];
    expect((await send(get.body, get.headers)).status).toBe(200);
    expect((await send(get.body, { ...get.headers, "mcp-name": "skill://b/SKILL.md" })).body.error.code).toBe(-32020);
  });

  it("a cursor we never handed out is refused", async () => {
    expect((await sendNow("tools/list", { cursor: "x" })).body.error.code).toBe(-32602);
    expect((await send(old("tools/list", { cursor: "x" }))).body.result.tools.length).toBeGreaterThan(20);
  });
});

describe("the older hello", () => {
  it("confirms only versions that start with it", async () => {
    const hello = async (protocolVersion?: unknown) => (await send(old("initialize", { protocolVersion }))).body.result.protocolVersion;
    for (const v of ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]) expect(await hello(v)).toBe(v);
    for (const v of [V, "nonsense", undefined, 7]) expect(await hello(v)).toBe("2025-06-18");
    expect((await send(old("initialize"))).body.result.protocolVersion).toBe("2025-06-18");
  });

  it("still works when an app sends the new header with it", async () => {
    const r = await send(old("initialize", { protocolVersion: V }), { "mcp-protocol-version": V });
    expect([r.status, r.body.result.protocolVersion]).toEqual([200, "2025-06-18"]);
  });

  it("answers ping with nothing at all: old toolkits refuse anything in it", async () => {
    expect((await send(old("ping"))).body).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });

  it("takes batches, notifications and unknown methods as before", async () => {
    const r = await send([old("ping"), { jsonrpc: "2.0", method: "notifications/initialized" }, old("nope")]);
    expect(r.status).toBe(200);
    expect(r.body).toEqual([
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Unknown method: nope" } },
    ]);
    expect((await send({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    // Files can be large and a batch is answered whole.
    const read = old("resources/read", { uri: "skill://a/SKILL.md" });
    expect((await send([read, old("ping")])).status).toBe(200);
    expect(await send([read, read])).toMatchObject({ status: 400, body: { error: { code: -32600 } } });
  });
});

it("both versions get the same answers", async () => {
  const asked: Array<[string, Record<string, unknown>]> = [
    ["server/discover", {}], ["tools/list", {}], ["resources/list", {}], ["resources/templates/list", {}], ["skills/list", {}],
    ["skills/get", { uri: "skill://a/SKILL.md" }], ["resources/read", { uri: "skill://a/SKILL.md" }],
    ["tools/call", { name: "whoami", arguments: {} }], ["tools/call", { name: "nope", arguments: {} }], ["tools/call", { name: "read_note", arguments: {} }],
  ];
  for (const [method, params] of asked) {
    expect((await sendNow(method, params)).body, method).toEqual((await send(old(method, params))).body);
  }
  const hello = (await send(old("initialize", {}))).body.result;
  expect(hello.capabilities).toEqual((await sendNow("server/discover")).body.result.capabilities);
});

it("MCP_2026=off answers like a server from before, so apps go back to the hello", async () => {
  vi.stubEnv("MCP_2026", "off");
  for (const method of ["server/discover", "skills/list", "skills/get", "resources/list", "resources/templates/list", "resources/read"]) {
    const r = await sendNow(method, { uri: "skill://a/SKILL.md" });
    expect([r.status, r.body.error?.code], method).toEqual([200, -32601]);
  }
  expect((await send(old("initialize", { protocolVersion: "2025-11-25" }))).body.result).toEqual({
    protocolVersion: "2025-11-25",
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: "context", version: expect.any(String) },
  });
  // An app that already spoke the new version keeps its tools.
  expect(Object.keys((await sendNow("tools/list")).body.result)).toEqual(["tools"]);
  const health = async () => ((await (await app.fetch(new Request("http://local/health"))).json()) as { features: string[] }).features;
  expect(await health()).not.toContain("skills-over-mcp");
  vi.stubEnv("MCP_2026", "");
  expect(await health()).toContain("skills-over-mcp");
});

it("our own error code is outside the range JSON-RPC and MCP keep", () => {
  expect(MCP_RATE_LIMITED < -32768 || MCP_RATE_LIMITED > -32000).toBe(true);
});

it("lets an AI app that runs in a browser send the new headers", async () => {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "OPTIONS",
      headers: { origin: "http://localhost:1420", "access-control-request-method": "POST", "access-control-request-headers": "mcp-method" },
    }),
  );
  const allowed = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase();
  for (const h of ["mcp-protocol-version", "mcp-method", "mcp-name"]) expect(allowed).toContain(h);
});
