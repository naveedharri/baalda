import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { MCP_RATE_LIMITED } from "../src/http/routes/mcp.js";
import { pool } from "../src/db/pool.js";
import { mcpSkillBuckets, resetMcpRateLimit } from "../src/mcp/rate-limit.js";
import { LOAD_LIMITS, exactText, forgetSkillVersions, readSkillHeader, skillUri } from "../src/mcp/skills-extension.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { setSkillAccess } from "../src/skills/access.js";
import { createSkill, patchSkill, publishSkill, skillFileOfPerson, skillsManifest, softDeleteSkill, writeDraft } from "../src/skills/store.js";
import { decodeSkillFiles } from "../src/skills/validate.js";
import { signUp } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import { testAppDeps } from "./helpers/app.js";
import { seedMember, seedOrg, seedUser } from "./helpers/seed.js";

/** Team skills as real skills in Claude: `skills/list`, `skills/get`, `resources/read` (docs/SKILLS.md §3.5). */
const V = "2026-07-28";
const META = "io.modelcontextprotocol/";
const app = createApp(testAppDeps());

type Entry = { uri: string; frontmatter: Record<string, unknown>; resources: Array<{ uri: string; digest: string; size: number }> };
type Answer = { status: number; result?: any; error?: { code: number; message: string; data?: unknown } };
async function ask(token: string, method: string, uri?: string): Promise<Answer> {
  const params = { ...(uri === undefined ? {} : { uri }), _meta: { [`${META}protocolVersion`]: V, [`${META}clientCapabilities`]: {} } };
  const name = uri === undefined ? {} : { "mcp-name": `=?base64?${Buffer.from(uri).toString("base64")}?=` };
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "mcp-protocol-version": V, "mcp-method": method, ...name },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  return { status: res.status, ...((await res.json()) as object) };
}
const list = async (token: string): Promise<Entry[]> => (await ask(token, "skills/list")).result.skills;
const names = async (token: string) => (await list(token)).map((e) => e.frontmatter.name);
/** The bytes an app ends up with. */
async function read(token: string, uri: string): Promise<Buffer | null> {
  const c = (await ask(token, "resources/read", uri)).result?.contents[0];
  return c === undefined ? null : "blob" in c ? Buffer.from(c.blob, "base64") : Buffer.from(c.text, "utf8");
}
const sha = (b: Buffer) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

type File = [string, string | Buffer];
const md = (name: string, description = "What it does.", extra = "") => `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n# ${name}\n`;
const files = (l: File[]) => decodeSkillFiles(l.map(([path, c]) => ({ path, contentBase64: Buffer.from(c).toString("base64") })));

let org = "";
let owner = "";
const tokenOf = async (userId: string, inOrg = org) => (await createMcpToken({ userId, organizationId: inOrg }, "t")).token;
async function skill(name: string, versions: File[][] = [[["SKILL.md", md(name)]]], inOrg = org): Promise<string> {
  const s = await createSkill(inOrg, owner, name, undefined);
  let rev = s.draftRevision;
  for (const v of versions) {
    rev = (await writeDraft(inOrg, s.id, owner, rev, { kind: "replace", files: files(v) })).revision;
    await publishSkill(inOrg, s.id, owner, rev, "");
  }
  return s.id;
}

beforeEach(async () => {
  await resetDb();
  forgetSkillVersions();
  resetMcpRateLimit();
  org = await seedOrg("S", `s-${randomUUID().slice(0, 8)}`);
  owner = await seedUser(`o-${randomUUID()}@skills-over-mcp.test`);
  await seedMember(org, owner, "owner");
});
afterAll(async () => {
  await pool.end();
});

describe("what Claude gets", () => {
  it("every file, byte for byte, matches the checksum and size in the list", async () => {
    const wanted: File[] = [
      ["SKILL.md", `\uFEFF${md("every-byte", "Bytes - ünï, 漢字 and 🦉.")}`],
      ["a/plain.txt", "plain\r\nwith\rodd\nendings"],
      ["a/bom.md", "\uFEFF# keeps its mark"],
      ["a/empty.txt", ""],
      ["b/not text.bin", Buffer.from([0xff, 0xfe, 0, 1, 0x80])],
      ["b/zero.txt", "a\u0000b"],
      ["c/ünï (1) [x] #1& 100%41.md", "odd name"],
    ];
    await skill("every-byte", [wanted]);
    const token = await tokenOf(owner);
    const [entry] = await list(token);
    expect(entry.uri).toBe("skill://every-byte/SKILL.md");
    expect(entry.frontmatter).toEqual({ name: "every-byte", description: "Bytes - ünï, 漢字 and 🦉." });
    expect(entry.resources).toHaveLength(wanted.length);
    for (const [path, content] of wanted) {
      const bytes = Buffer.from(content);
      const uri = skillUri("every-byte", path);
      expect(entry.resources, path).toContainEqual({ uri, digest: sha(bytes), size: bytes.length });
      expect((await read(token, uri))?.equals(bytes), path).toBe(true);
    }
    expect((await ask(token, "skills/get", entry.uri)).result).toMatchObject({ skill: entry, ttlMs: 0, cacheScope: "private" });
  });

  it("the version the team is on, and Required before Optional", async () => {
    await skill("a-optional");
    const pinned = await skill("m-pinned", [[["SKILL.md", md("m-pinned", "One.")]], [["SKILL.md", md("m-pinned", "Two.")]]]);
    await patchSkill(org, await skill("z-required"), { delivery: "required" });
    const token = await tokenOf(owner);
    expect(await names(token)).toEqual(["z-required", "a-optional", "m-pinned"]);
    const said = async () => (await list(token)).find((e) => e.frontmatter.name === "m-pinned")!.frontmatter.description;
    expect(await said()).toBe("Two.");
    await patchSkill(org, pinned, { pinnedVersion: 1 });
    expect(await said()).toBe("One.");
    expect(String(await read(token, "skill://m-pinned/SKILL.md"))).toContain("One.");
  });

  it("says the same for a skill that is hidden, a draft, deleted, in another vault or not there", async () => {
    const other = await seedOrg("Other", `x-${randomUUID().slice(0, 8)}`);
    await seedMember(other, owner, "owner");
    await skill("elsewhere", undefined, other);
    await setSkillAccess(org, await skill("hidden"), owner, { everyone: "none" });
    await createSkill(org, owner, "only-draft", undefined);
    await softDeleteSkill(org, await skill("deleted"), owner);
    // An owner manages every skill, but gets only the ones at a level of their own.
    const token = await tokenOf(owner);
    expect(await list(token)).toEqual([]);
    for (const name of ["hidden", "only-draft", "deleted", "elsewhere", "never-was"]) {
      const uri = `skill://${name}/SKILL.md`;
      for (const method of ["skills/get", "resources/read"]) {
        const r = await ask(token, method, uri);
        expect([r.status, r.error], `${method} ${name}`).toEqual([200, { code: -32602, message: "Nothing here at that address", data: { uri } }]);
      }
    }
  });

  it("answers only the exact addresses it handed out", async () => {
    await skill("one", [[["SKILL.md", md("one")], ["a b/c.md", "x"]]]);
    await setSkillAccess(org, await skill("two"), owner, { everyone: "none" });
    const token = await tokenOf(owner);
    expect(String(await read(token, "skill://one/a%20b/c.md"))).toBe("x");
    for (const uri of [
      "skill://one/a b/c.md", "skill://one/a%20b%2Fc.md", "skill://one/%53KILL.md", "skill://one/skill.md", "skill://one//SKILL.md", "skill://one/./SKILL.md",
      "skill://one/../two/SKILL.md", "skill://two/../one/SKILL.md", "skill://one/SKILL.md?x", "skill://one/SKILL.md#x", "skill://one/SKILL.md/", "skill://one/", "skill://one",
      "SKILL://one/SKILL.md", "skill://ONE/SKILL.md", "file:///etc/passwd", "https://one/SKILL.md", "", "skill://", "skill://one\u0000/SKILL.md", `skill://${"a".repeat(100_000)}/SKILL.md`,
    ]) {
      for (const method of ["skills/get", "resources/read"]) expect((await ask(token, method, uri)).error?.code, uri.slice(0, 60)).toBe(-32602);
    }
    // A file has an address of its own but is not a skill.
    expect((await ask(token, "skills/get", "skill://one/a%20b/c.md")).error?.code).toBe(-32602);
  });

  it("stops at the next file once access is taken away or the vault is left", async () => {
    const member = await seedUser(`m-${randomUUID()}@skills-over-mcp.test`);
    await seedMember(org, member, "member");
    const id = await skill("loading", [[["SKILL.md", md("loading")], ["one.md", "1"], ["two.md", "2"]]]);
    const token = await tokenOf(member);
    expect(String(await read(token, "skill://loading/one.md"))).toBe("1");
    await setSkillAccess(org, id, owner, { people: [{ userId: member, level: "none" }] });
    expect(await read(token, "skill://loading/two.md")).toBeNull();
    expect(await list(token)).toEqual([]);
    await setSkillAccess(org, id, owner, { people: [{ userId: member, level: null }] });
    expect(String(await read(token, "skill://loading/two.md"))).toBe("2");
    await pool.query('DELETE FROM member WHERE "userId" = $1', [member]);
    expect((await ask(token, "resources/read", "skill://loading/two.md")).status).toBe(401);
  });
});

describe("every way in", () => {
  /** An AI app that signed in itself, the way the Claude and ChatGPT connectors do. */
  async function connector(userId: string, vault?: string): Promise<string> {
    const id = randomUUID();
    await pool.query(`INSERT INTO "oauthApplication" (id, name, "clientId", "redirectUrls", type) VALUES ($1, 'App', $1, 'https://x', 'public')`, [id]);
    await pool.query(
      `INSERT INTO "oauthAccessToken" (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "clientId", "userId", scopes)
       VALUES ($1, $2, $3, now() + interval '1 hour', now() + interval '7 days', $1, $4, 'openid')`,
      [id, `a-${id}`, `r-${id}`, userId],
    );
    if (vault) await pool.query("INSERT INTO mcp_oauth_vault (client_id, user_id, organization_id) VALUES ($1, $2, $3)", [id, userId, vault]);
    return `a-${id}`;
  }

  it("a signed-in connector gets the skills of the vault it was given, and only those", async () => {
    await skill("here");
    const sole = await connector(owner);
    expect(await names(sole)).toEqual(["here"]);
    const other = await seedOrg("Other", `x-${randomUUID().slice(0, 8)}`);
    await seedMember(other, owner, "owner");
    await skill("there", undefined, other);
    const bound = await connector(owner, other);
    const [entry] = await list(bound);
    expect(entry.uri).toBe("skill://there/SKILL.md");
    expect((await ask(bound, "skills/get", entry.uri)).result.skill).toEqual(entry);
    expect(sha((await read(bound, entry.uri))!)).toBe(entry.resources[0].digest);
    expect(await read(bound, "skill://here/SKILL.md")).toBeNull();
    // Two vaults and none chosen: no guess.
    expect((await ask(sole, "skills/list")).status).toBe(401);
  });

  it("an agent account gets skills like any member", async () => {
    const me = await signUp(`me-${randomUUID()}@skills-over-mcp.test`);
    await seedMember(org, me.userId, "admin");
    const post = async (path: string, body: unknown) => {
      const res = await app.fetch(new Request(`http://local/api/orgs/${org}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${me.token}` }, body: JSON.stringify(body) }));
      expect(res.status, path).toBeLessThan(300);
      return (await res.json()) as any;
    };
    const made = await post("/agents", { name: "Helper", level: "view" });
    const id = made.agentId ?? made.id ?? made.agent?.userId ?? made.agent?.id ?? made.userId;
    const key = await post(`/agents/${id}/keys`, { name: "k" });
    await skill("shared");
    const hidden = await skill("kept-back");
    await setSkillAccess(org, hidden, owner, { people: [{ userId: id, level: "none" }] });
    expect(await names(key.token)).toEqual(["shared"]);
    expect(await read(key.token, "skill://kept-back/SKILL.md")).toBeNull();
  });

  it("a file is refused in the same question that reads it, so nothing slips in between", async () => {
    const id = await skill("racing");
    const { rows } = await pool.query<{ id: string }>("SELECT id FROM skill_versions WHERE skill_id = $1", [id]);
    expect(await skillFileOfPerson(org, owner, rows[0].id, "SKILL.md")).not.toBeNull();
    await setSkillAccess(org, id, owner, { everyone: "none" });
    expect(await skillFileOfPerson(org, owner, rows[0].id, "SKILL.md")).toBeNull();
  });
});

// ---- who gets what, against the rule written out by hand ----

function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Level = "required" | "optional" | "none";

it.each([1, 2, 3, 4])("each person gets exactly what the rule says (vault %i)", async (seed) => {
  const r = random(seed);
  const pick = <T,>(l: readonly T[]): T => l[Math.floor(r() * l.length)];
  const people: string[] = [owner];
  for (const role of ["admin", "member", "member", "member"] as const) {
    const id = await seedUser(`p-${randomUUID()}@skills-over-mcp.test`);
    await seedMember(org, id, role);
    people.push(id);
  }
  const groups: Array<{ id: string; people: Set<string> }> = [];
  for (let g = 0; g < 3; g++) {
    const id = randomUUID();
    await pool.query("INSERT INTO access_groups (id, organization_id, name) VALUES ($1, $2, $3)", [id, org, `g${g}`]);
    const inIt = new Set(people.filter(() => r() < 0.4));
    for (const u of inIt) await pool.query("INSERT INTO access_group_members (group_id, organization_id, user_id) VALUES ($1, $2, $3)", [id, org, u]);
    groups.push({ id, people: inIt });
  }
  const skills: Array<{ name: string; live: boolean; description: string; everyone: Level; own: Map<string, Level>; groups: Map<string, Level> }> = [];
  for (let i = 0; i < 14; i++) {
    const name = `s${i}-${pick(["alpha", "beta", "gamma"])}`;
    const made = r() < 0.12 ? 0 : 1 + Math.floor(r() * 3);
    const id = await skill(name, Array.from({ length: made }, (_, v) => [["SKILL.md", md(name, `v${v + 1}`)] as File]));
    const pin = made > 1 && r() < 0.4 ? 1 + Math.floor(r() * made) : null;
    if (pin) await patchSkill(org, id, { pinnedVersion: pin });
    const everyone = pick<Level>(["required", "optional", "optional", "none"]);
    const own = new Map(people.filter(() => r() < 0.3).map((u) => [u, pick<Level>(["required", "optional", "none"])]));
    const ofGroups = new Map(groups.filter(() => r() < 0.4).map((g) => [g.id, pick<Level>(["required", "optional"])]));
    await setSkillAccess(org, id, owner, {
      everyone,
      people: [...own].map(([userId, level]) => ({ userId, level })),
      groups: [...ofGroups].map(([groupId, level]) => ({ groupId, level: level as "required" | "optional" })),
    });
    const deleted = r() < 0.12;
    if (deleted) await softDeleteSkill(org, id, owner);
    skills.push({ name, live: made > 0 && !deleted, description: `v${pin ?? made}`, everyone, own, groups: ofGroups });
  }
  const rank = { none: 0, optional: 1, required: 2 } as const;
  for (const person of people) {
    const levelOf = (s: (typeof skills)[number]): Level =>
      s.own.get(person) ??
      groups.filter((g) => g.people.has(person)).reduce<Level>((best, g) => {
        const l = s.groups.get(g.id);
        return l && rank[l] > rank[best] ? l : best;
      }, s.everyone);
    const wanted = skills
      .filter((s) => s.live && levelOf(s) !== "none")
      .sort((a, b) => rank[levelOf(b)] - rank[levelOf(a)] || (a.name < b.name ? -1 : 1))
      .map((s) => [s.name, s.description]);
    const token = await tokenOf(person);
    const got = await list(token);
    expect(got.map((e) => [e.frontmatter.name, e.frontmatter.description])).toEqual(wanted);
    // And the same skills and files the desktop app installs.
    const installs = (await skillsManifest(person)).orgs.find((o) => o.orgId === org)!.skills;
    expect(got.map((e) => [e.frontmatter.name, e.resources.map((f) => f.digest).sort()]).sort()).toEqual(
      installs.map((s) => [s.name, s.files.map((f) => `sha256:${f.sha256}`).sort()]).sort(),
    );
    for (const s of skills) {
      const seen = wanted.some(([n]) => n === s.name);
      expect((await read(token, `skill://${s.name}/SKILL.md`)) !== null, s.name).toBe(seen);
    }
  }
});

// ---- what Claude can't take ----

describe("Claude's limits", () => {
  const problemOf = async (session: string, id: string) => {
    const res = await app.fetch(new Request(`http://local/api/orgs/${org}/skills/${id}`, { headers: { authorization: `Bearer ${session}` } }));
    return ((await res.json()) as { loadProblem?: unknown }).loadProblem;
  };

  it("leaves out what Claude refuses, and the skill's page says why", async () => {
    const me = await signUp(`me-${randomUUID()}@skills-over-mcp.test`);
    await seedMember(org, me.userId, "admin");
    const many: File[] = Array.from({ length: 512 }, (_, i) => [`f/${i}.md`, "x"]);
    const big = Buffer.alloc(4 * 1024 * 1024, 7);
    const ids: Record<string, string> = {
      fine: await skill("fine"),
      many: await skill("many", [[["SKILL.md", md("many")], ...many]]),
      big: await skill("big", [[["SKILL.md", md("big")], ["1", big], ["2", big], ["3", big], ["4", big]]]),
      long: await skill("long", [[["SKILL.md", md("long") + "x".repeat(1_000_000)]]]),
      unclear: await skill("unclear", [[["SKILL.md", md("unclear", "Fine.", "enabled: yes\n")]]]),
      reserved: await skill("anthropic-skills"),
      spaces: await skill("spaces", [[["SKILL.md", md("spaces")], ["my notes.md", "x"]]]),
      zip: await skill("zip", [[["SKILL.md", md("zip")], ["pack.zip", "x"]]]),
      numbers: await skill("numbers", [[["SKILL.md", md("numbers", "Fine.", "metadata:\n  version: 1\n")]]]),
      words: await skill("words", [[["SKILL.md", md("words", "Fine.", 'metadata:\n  version: "1"\n')]]]),
    };
    ids.draft = (await createSkill(org, owner, "drafted", undefined)).id;
    expect(await names(await tokenOf(me.userId))).toEqual(["fine", "numbers", "spaces", "words", "zip"]);
    const said = Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([k, id]) => [k, await problemOf(me.token, id)])));
    expect(said).toEqual({
      fine: null, many: "too_many_files", big: "too_large", long: "skill_md_too_large", unclear: "unclear_header", reserved: "reserved_name",
      spaces: "file_names", zip: "file_types", numbers: "header_values", words: null, draft: null,
    });
    // Left out of the list means not there at all.
    expect(await read(await tokenOf(me.userId), "skill://many/SKILL.md")).toBeNull();
  });

  it("offers 100 skills at most, Required first", async () => {
    const me = await signUp(`me-${randomUUID()}@skills-over-mcp.test`);
    await seedMember(org, me.userId, "admin");
    let last = "";
    for (let i = 0; i < 101; i++) last = await skill(`s-${String(i).padStart(3, "0")}`);
    const token = await tokenOf(me.userId);
    let got = await names(token);
    expect([got.length, got[0], got.at(-1)]).toEqual([100, "s-000", "s-099"]);
    expect(await problemOf(me.token, last)).toBe("list_full");
    await patchSkill(org, last, { delivery: "required" });
    got = await names(token);
    expect([got.length, got[0], got.at(-1)]).toEqual([100, "s-100", "s-098"]);
    expect(await problemOf(me.token, last)).toBeNull();
  });

  it("keeps the whole list within its size, and a small skill still fits after a big one doesn't", async () => {
    const wide = (n: string): File[] => [["SKILL.md", md(n)], ...Array.from({ length: 511 }, (_, i): File => [`${"d".repeat(60)}/${"e".repeat(60)}/${"f".repeat(40)}/${i}.md`, "x"])];
    for (const n of ["a", "b", "c"]) await skill(`wide-${n}`, [wide(`wide-${n}`)]);
    await skill("wide-d", [wide("wide-d")]);
    await skill("zz-small");
    const token = await tokenOf(owner);
    const got = await list(token);
    expect(Buffer.byteLength(JSON.stringify(got))).toBeLessThanOrEqual(LOAD_LIMITS.listBytes);
    expect(got.length).toBeLessThan(5);
    expect(got.at(-1)!.frontmatter.name).toBe("zz-small");
  });

  it("has a budget of its own, so loading skills never uses up the notes", async () => {
    await skill("one");
    const token = await tokenOf(owner);
    mcpSkillBuckets.configure({ perMinute: 60, burst: 3 });
    try {
      for (let i = 0; i < 3; i++) expect((await ask(token, "resources/read", "skill://one/SKILL.md")).status).toBe(200);
      const refused = await ask(token, "resources/read", "skill://one/SKILL.md");
      expect([refused.status, refused.error?.code, refused.error?.data]).toEqual([429, MCP_RATE_LIMITED, { retryAfterSeconds: 1 }]);
      expect((await ask(token, "tools/list")).status).toBe(200);
      const tool = await app.fetch(
        new Request("http://local/api/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
        }),
      );
      expect(tool.status).toBe(200);
    } finally {
      resetMcpRateLimit();
    }
  });

  it("loads the largest skill in one go", async () => {
    const part = Buffer.alloc(32 * 1024, 65);
    await skill("largest", [[["SKILL.md", md("largest")], ...Array.from({ length: 511 }, (_, i): File => [`f/${i}.txt`, part])]]);
    const token = await tokenOf(owner);
    const [entry] = await list(token);
    expect(entry.resources).toHaveLength(512);
    const got = await Promise.all(entry.resources.map(async (f) => sha((await read(token, f.uri))!) === f.digest));
    expect(got.every(Boolean)).toBe(true);
  }, 55_000);
});

// ---- the top part of SKILL.md ----

describe("the header of SKILL.md", () => {
  const read = (yaml: string) => readSkillHeader(`---\n${yaml}\n---\n\nbody`);

  it("is sent as both YAML versions read it", () => {
    expect(read("name: a\ndescription: >-\n  Two\n  lines.\nmetadata:\n  version: 1.5\n  tags: [a, b]\n  on_call: true")).toEqual({
      name: "a", description: "Two lines.", metadata: { version: 1.5, tags: ["a", "b"], on_call: true },
    });
    expect(read('name: a\ndescription: "R&D, a & b: 100% \\u00e9"')).toEqual({ name: "a", description: "R&D, a & b: 100% é" });
    expect(readSkillHeader("\uFEFF---\r\nname: a\r\ndescription: b\r\n---\r\n")).toEqual({ name: "a", description: "b" });
  });

  it.each([
    ["a word only one version takes for true", "x: yes"],
    ["a word only one version takes for false", "x: off"],
    ["a number only one version reads as octal", "x: 0755"],
    ["a time only one version reads as a number", "x: 12:30:45"],
    ["a date", "x: 2026-12-29"],
    ["an anchor", "x: &a 1\ny: *a"],
    ["a merge", "x: &a {b: 1}\ny:\n  <<: *a"],
    ["a tag", "x: !!str 1"],
    ["a value that is not a number", "x: .nan"],
    ["a number JSON can't carry", "x: 12345678901234567890"],
    ["a key that is not text", "1: x"],
    ["dashes inside a value", 'x: "a --- b"'],
    ["an ampersand a simple reader takes for an anchor", "x: a &b"],
    ["the same key twice", "x: 1\nx: 2"],
    ["broken YAML", 'x: "'],
  ])("is refused for %s", (_name, yaml) => {
    expect(read(`name: a\ndescription: b\n${yaml}`)).toBeNull();
  });

  it("is refused when there is none, or it never ends", () => {
    for (const text of ["", "# no header", "---\nname: a\n", " ---\nname: a\n---\n", "---\n- a\n---\n", "---\n---\n"]) expect(readSkillHeader(text)).toBeNull();
  });
});

it("an address is written the way every reader writes it back", () => {
  const r = random(9);
  const chars = [..."abcXYZ019 -_.~!$&'()*+,;=:@[]|#?%<>\"{}^`éß漢🦉\u0301"];
  for (let i = 0; i < 3000; i++) {
    const step = () => Array.from({ length: 1 + Math.floor(r() * 8) }, () => chars[Math.floor(r() * chars.length)]).join("");
    const path = [step(), step()].map((s) => (/^\.+$/.test(s) ? `x${s}` : s)).join("/");
    const uri = skillUri("a-skill", path);
    expect(new URL(uri).href, path).toBe(uri);
    expect(uri.slice("skill://a-skill/".length).split("/").map(decodeURIComponent).join("/")).toBe(path);
  }
});

it("text keeps its byte order mark, and bytes that are not text are never guessed at", () => {
  expect(exactText(Buffer.from("\uFEFFa"))).toBe("\uFEFFa");
  expect(exactText(Buffer.from([0xff]))).toBeNull();
});
