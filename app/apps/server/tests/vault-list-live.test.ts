// A person's other open apps hear that their list of vaults changed.
import { randomBytes } from "node:crypto";
import type { Server } from "@hocuspocus/server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { setUserEventPublisher } from "../src/sync/user-events.js";
import { CLIENT_VERSION_HEADER, VAULT_KEYS_MIN_DESKTOP } from "../src/http/client-version.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedMember, seedVault } from "./helpers/seed.js";

const server = { hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>;
const app = createApp(testAppDeps({ docWriter: createDocWriter(server) }));

async function call(user: TestUser, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { ...authHeaders(user), [CLIENT_VERSION_HEADER]: VAULT_KEYS_MIN_DESKTOP },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

let heard: string[] = [];
let owner: TestUser;
let member: TestUser;
let org: string;

beforeEach(async () => {
  await resetDb();
  const tag = randomBytes(3).toString("hex");
  owner = await signUp(`owner-${tag}@list.test`);
  member = await signUp(`member-${tag}@list.test`);
  org = (await createOrg(owner, "Team", `team-${tag}`)).id;
  await seedVault(org);
  heard = [];
  setUserEventPublisher((userId, event) => {
    if (event.t === "vaults-changed") heard.push(userId);
  });
});
afterEach(() => setUserEventPublisher(null));
afterAll(async () => {
  await pool.end();
});

describe("vaults-changed", () => {
  it("making a vault tells its maker, and nobody else", async () => {
    await createOrg(owner, "Second", `second-${randomBytes(3).toString("hex")}`);
    expect(heard).toEqual([owner.userId]);
  });

  it("joining with a code tells the person who joined", async () => {
    const code = (await call(owner, "GET", `/orgs/${org}/join-code`)).body?.code ?? (await call(owner, "POST", `/orgs/${org}/join-code/rotate`)).body?.code;
    expect(typeof code).toBe("string");
    const joined = await call(member, "POST", "/orgs/join", { code });
    expect(joined.status).toBe(200);
    expect(heard).toEqual([member.userId]);
  });

  it("removing someone tells them; deleting tells everyone who was in it", async () => {
    await seedMember(org, member.userId, "member");
    expect((await call(owner, "DELETE", `/orgs/${org}/members/${member.userId}`)).status).toBe(200);
    expect(heard).toEqual([member.userId]);
    await seedMember(org, member.userId, "member");
    heard = [];
    expect((await call(owner, "DELETE", `/orgs/${org}`)).status).toBe(200);
    expect([...heard].sort()).toEqual([owner.userId, member.userId].sort());
  });
});
