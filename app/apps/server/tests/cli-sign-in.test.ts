// Signing in the command line (`baalda login`, #435): a short code approved by
// the person, then an ordinary sign-in the command line collects.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { seedOrg, seedMember, seedUser } from "./helpers/seed.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import {
  CLI_CLIENT_ID,
  CODES_PER_ADDRESS,
  LOOKUPS_PER_ADDRESS,
  __resetCliSignIn,
} from "../src/auth/cli-sign-in.js";
import { dropUnprovenWaysIn } from "../src/auth/address-proof.js";
import { cleanUserCode } from "../src/http/routes/cli-sign-in.js";

const app = createApp(recordingAppDeps().deps);
const GRANT = "urn:ietf:params:oauth:grant-type:device_code";

const CLI_AGENT = "Baalda-CLI/0.1.126 (X11; Linux; x64)";
function call(method: string, path: string, opts: { token?: string; body?: unknown; ip?: string; agent?: string } = {}) {
  // `ip: ""`: a request that names no address (a server with no proxy in front).
  const headers: Record<string, string> = opts.ip === "" ? {} : { "x-real-ip": opts.ip ?? "10.0.0.1" };
  if (opts.agent) headers["user-agent"] = opts.agent;
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return app.fetch(
    new Request(`http://local${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
  );
}

interface Started {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}
async function start(ip?: string, clientId = CLI_CLIENT_ID): Promise<Response> {
  return call("POST", "/api/auth/device/code", { body: { client_id: clientId }, ip });
}
async function started(ip?: string): Promise<Started> {
  const res = await start(ip);
  expect(res.status).toBe(200);
  return (await res.json()) as Started;
}
async function collect(deviceCode: string) {
  const res = await call("POST", "/api/auth/device/token", {
    body: { grant_type: GRANT, device_code: deviceCode, client_id: CLI_CLIENT_ID },
    agent: CLI_AGENT,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
/** Collecting is limited to one try per interval: forget the last try. */
async function unthrottle(deviceCode: string) {
  await pool.query(`UPDATE "deviceCode" SET "lastPolledAt" = NULL WHERE "deviceCode" = $1`, [deviceCode]);
}
async function look(user: TestUser | null, code: string) {
  return call("GET", `/device?user_code=${encodeURIComponent(code)}`, { token: user?.token });
}
async function allow(user: TestUser, code: string) {
  return call("POST", "/api/auth/device/approve", { token: user.token, body: { userCode: code } });
}
async function sessionOf(token: string) {
  const res = await call("GET", "/api/auth/get-session", { token });
  return (await res.json()) as { user?: { id: string }; session?: { id: string } } | null;
}

let person: TestUser;
beforeEach(async () => {
  await resetDb();
  await pool.query(`DELETE FROM "deviceCode"`);
  __resetCliSignIn();
  person = await signUp("person@cli.test");
});
afterEach(() => {
  delete process.env.CLI_SIGN_IN;
});
afterAll(async () => {
  await pool.end();
});

describe("baalda login", () => {
  it("a code the person allows becomes an ordinary sign-in of theirs", async () => {
    const s = await started();
    expect(s.user_code).toMatch(/^[A-Z0-9]{8}$/);
    expect(s.verification_uri).toMatch(/\/device$/);
    expect(s.expires_in).toBeGreaterThan(500);
    expect(s.interval).toBe(5);

    const before = await collect(s.device_code);
    expect(before.body.error).toBe("authorization_pending");

    const page = await look(person, s.user_code.toLowerCase().replace(/^(....)/, "$1-"));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`${s.user_code.slice(0, 4)}-${s.user_code.slice(4)}`);
    expect(html).toContain("Only allow this if you just ran");
    expect(html).toContain("person@cli.test");

    expect((await allow(person, s.user_code)).status).toBe(200);
    await unthrottle(s.device_code);
    const got = await collect(s.device_code);
    expect(got.status).toBe(200);
    const token = got.body.access_token as string;
    expect(typeof token).toBe("string");

    const who = await sessionOf(token);
    expect(who?.user?.id).toBe(person.userId);
    const mine = await sessionOf(person.token);
    expect(who?.session?.id).not.toBe(mine?.session?.id);
    // A person's sign-in, not a token: it reaches account routes too.
    expect((await call("GET", "/api/vaults", { token })).status).toBe(200);
    const computers = await call("GET", "/api/me/computers", { token: person.token });
    expect(computers.status).toBe(200);
    const list = ((await computers.json()) as { computers: Array<{ id: string; name: string }> }).computers;
    // Named for what it is in their list, the notice and the email.
    expect(list.find((c) => c.id === who?.session?.id)?.name).toBe("the Baalda command line on a Linux computer");

    expect((await call("GET", "/api/me/computers", { token })).status).toBe(200);
    // Their other computer hears about it, like any new sign-in.
    await new Promise((r) => setTimeout(r, 100));
    const { rows } = await pool.query(
      "SELECT needs_answer FROM sign_ins WHERE session_id = $1",
      [who?.session?.id],
    );
    expect(rows[0]?.needs_answer).toBe(true);

    // Collected once: the code is gone.
    await unthrottle(s.device_code);
    expect((await collect(s.device_code)).body.error).toBe("invalid_grant");
  });

  it("collecting faster than the interval is told to slow down", async () => {
    const s = await started();
    expect((await collect(s.device_code)).body.error).toBe("authorization_pending");
    expect((await collect(s.device_code)).body.error).toBe("slow_down");
  });

  it("Don't allow ends it, and the code can't be used again", async () => {
    const s = await started();
    await look(person, s.user_code);
    const res = await call("POST", "/api/auth/device/deny", { token: person.token, body: { userCode: s.user_code } });
    expect(res.status).toBe(200);
    await unthrottle(s.device_code);
    expect((await collect(s.device_code)).body.error).toBe("access_denied");
    await unthrottle(s.device_code);
    expect((await collect(s.device_code)).body.error).toBe("invalid_grant");
    expect((await allow(person, s.user_code)).status).toBe(400);
  });

  it("only the account that opened the code can allow it", async () => {
    const s = await started();
    await look(person, s.user_code);
    const other = await signUp("other@cli.test");
    const page = await look(other, s.user_code);
    expect(page.status).toBe(200); // still pending, but claimed by person
    expect((await allow(other, s.user_code)).status).toBe(403);
    await unthrottle(s.device_code);
    expect((await collect(s.device_code)).body.error).toBe("authorization_pending");
  });

  it("allowing without opening the code first is refused", async () => {
    const s = await started();
    expect((await allow(person, s.user_code)).status).toBe(400);
  });

  it("a code that ran out is refused everywhere", async () => {
    const s = await started();
    await pool.query(`UPDATE "deviceCode" SET "expiresAt" = now() - interval '1 minute'`);
    const page = await look(person, s.user_code);
    expect(page.status).toBe(400);
    expect(await page.text()).toContain("run out");
    expect((await allow(person, s.user_code)).status).toBe(400);
    expect((await collect(s.device_code)).body.error).toBe("expired_token");
  });

  it("only the command line's own client id gets a code", async () => {
    const res = await start(undefined, "something-else");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error?: string }).error).toBe("invalid_client");
  });

  it("an unknown or malformed code says so, and claims nothing", async () => {
    const bad = await look(person, "ZZZZ-ZZZZ");
    expect(bad.status).toBe(400);
    const odd = await look(person, "<script>");
    expect(odd.status).toBe(200);
    const t = await odd.text();
    expect(t).toContain("doesn't look right");
    expect(t).not.toContain("<script>alert");
    expect(cleanUserCode("abcd efgh")).toBe("ABCDEFGH");
    expect(cleanUserCode("abc")).toBeNull();
  });

  it("not signed in in this browser: the sign-in form, coming back to the same code", async () => {
    const s = await started();
    const res = await look(null, s.user_code);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("command line");
    expect(html).toContain(`/device?user_code=${s.user_code}`);
    expect(html).toContain("sign-in/email");
  });

  it("an agent account never gets a sign-in this way", async () => {
    const org = await seedOrg("V", `v-${Date.now()}`);
    const agent = await seedUser("agent-x@agents.baalda.invalid");
    await seedMember(org, agent, "member");
    await pool.query("INSERT INTO agent_accounts (user_id, organization_id) VALUES ($1, $2)", [agent, org]);
    const s = await started();
    await pool.query(`UPDATE "deviceCode" SET status = 'approved', "userId" = $1`, [agent]);
    const got = await collect(s.device_code);
    expect(got.status).toBeGreaterThanOrEqual(400);
    expect(got.body.access_token).toBeUndefined();
    const { rows } = await pool.query('SELECT 1 FROM session WHERE "userId" = $1', [agent]);
    expect(rows).toHaveLength(0);
  });

  it("signing it out from another computer ends it", async () => {
    const s = await started();
    await look(person, s.user_code);
    await allow(person, s.user_code);
    await unthrottle(s.device_code);
    const token = (await collect(s.device_code)).body.access_token as string;
    const cliSession = (await sessionOf(token))?.session?.id as string;
    const res = await call("DELETE", `/api/me/computers/${cliSession}`, { token: person.token });
    expect(res.status).toBeLessThan(300);
    expect((await sessionOf(token))?.user).toBeUndefined();
  });

  it("a code allowed but not collected ends with the account's other sign-ins", async () => {
    const allowed = async () => {
      const s = await started();
      await look(person, s.user_code);
      expect((await allow(person, s.user_code)).status).toBe(200);
      return s.device_code;
    };
    const refused = async (code: string) => {
      const got = await collect(code);
      expect(got.status).toBeGreaterThanOrEqual(400);
      expect(got.body.access_token).toBeUndefined();
    };
    const auth = (path: string, body: unknown) => call("POST", `/api/auth/${path}`, { token: person.token, body });

    let code = await allowed();
    expect((await auth("change-password", { currentPassword: "password12345", newPassword: "another-pass-1" })).status).toBe(200);
    await refused(code);

    code = await allowed();
    expect((await auth("revoke-other-sessions", {})).status).toBe(200);
    await refused(code);

    code = await allowed();
    await pool.query(
      `INSERT INTO verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
       VALUES ('r1', 'reset-password:plainresettoken1', $1, now() + interval '1 hour', now(), now())`,
      [person.userId],
    );
    expect((await auth("reset-password", { newPassword: "another-pass-2", token: "plainresettoken1" })).status).toBe(200);
    await refused(code);
    expect((await sessionOf(person.token))?.user).toBeUndefined();

    person = await signUp("second@cli.test");
    code = await allowed();
    expect(await dropUnprovenWaysIn(pool, person.userId, "google")).toBe(true);
    await refused(code);
  });

  it("asking for codes and looking codes up are limited per internet address", async () => {
    for (let i = 0; i < CODES_PER_ADDRESS; i++) expect((await start("10.9.9.9")).status).toBe(200);
    const over = await start("10.9.9.9");
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).toBeTruthy();
    expect((await start("10.9.9.8")).status).toBe(200);

    for (let i = 0; i < LOOKUPS_PER_ADDRESS; i++) {
      await call("GET", "/api/auth/device?user_code=ABCDEFGH", { token: person.token, ip: "10.7.7.7" });
    }
    const tooMany = await call("GET", "/api/auth/device?user_code=ABCDEFGH", { token: person.token, ip: "10.7.7.7" });
    expect(tooMany.status).toBe(429);
  });

  it("requests that name no address never share one count (a server with no proxy)", async () => {
    for (let i = 0; i < CODES_PER_ADDRESS + 5; i++) expect((await start("")).status).toBe(200);
  });

  it("codes nobody collected are cleared when a new one is asked for", async () => {
    await started();
    await pool.query(`UPDATE "deviceCode" SET "expiresAt" = now() - interval '2 hours'`);
    await started();
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM "deviceCode"`);
    expect(rows[0].n).toBe(1);
  });

  it("CLI_SIGN_IN=off turns all of it off, and /health says so", async () => {
    const health = async () => ((await (await call("GET", "/health")).json()) as { features: string[] }).features;
    expect(await health()).toContain("cli-sign-in");
    process.env.CLI_SIGN_IN = "off";
    const res = await start();
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error?: string }).error).toBe("cli_sign_in_off");
    expect((await look(person, "ABCDEFGH")).status).toBe(403);
    expect(await health()).not.toContain("cli-sign-in");
  });
});
