// Sync with a token (#435): a token reaches only the sync routes, and only its own vault.
import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { seedFolder, seedMember, seedNote, seedOrg, seedUser, seedVault } from "./helpers/seed.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { TOKEN_ROUTES } from "../src/http/token-sync.js";
import { setSignedOutPublisher } from "../src/http/routes/computers.js";
import { signUp } from "./helpers/auth.js";

const app = createApp(recordingAppDeps().deps);

function req(token: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const sep = path.includes("?") ? "&" : "?";
  return app.fetch(
    new Request(`http://local${path}${sep}clientVersion=0.1.126`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

let orgA: string;
let orgB: string;
let vaultA: string;
let vaultB: string;
let person: string;
let tokenA: string;
beforeEach(async () => {
  await resetDb();
  person = await seedUser("person@token.test");
  orgA = await seedOrg("A", `a-${Date.now()}`);
  orgB = await seedOrg("B", `b-${Date.now()}`);
  // The same person owns both: a check that leans on membership alone would let
  // vault A's token into vault B.
  await seedMember(orgA, person, "owner");
  await seedMember(orgB, person, "owner");
  vaultA = await seedVault(orgA);
  vaultB = await seedVault(orgB);
  tokenA = (await createMcpToken({ userId: person, organizationId: orgA }, "cli")).token;
});
afterEach(() => {
  delete process.env.TOKEN_SYNC;
});
afterAll(async () => {
  await pool.end();
});

const apiRoutes = () =>
  app.routes
    .filter((r) => r.method !== "ALL" && r.path.startsWith("/api/") && r.path !== "/api/mcp")
    .map((r) => `${r.method} ${r.path}`)
    .filter((k, i, all) => all.indexOf(k) === i);

describe("which routes a token reaches", () => {
  it("every listed route exists", () => {
    const known = new Set(apiRoutes());
    for (const key of Object.keys(TOKEN_ROUTES)) expect(known, key).toContain(key);
  });

  it("every other route answers token_not_allowed, before it runs", async () => {
    const refused: string[] = [];
    for (const key of apiRoutes()) {
      if (TOKEN_ROUTES[key]) continue;
      const [method, pattern] = key.split(" ") as [string, string];
      const path = pattern.replace(/:[A-Za-z]+/g, "x").replace(/\*$/, "x");
      const res = await req(tokenA, method, path, method === "GET" || method === "HEAD" ? undefined : {});
      const body = method === "HEAD" ? null : ((await res.json().catch(() => null)) as { error?: string } | null);
      if (res.status !== 403 || (method !== "HEAD" && body?.error !== "token_not_allowed")) {
        refused.push(`${key} → ${res.status} ${body?.error ?? ""}`);
      }
    }
    expect(refused).toEqual([]);
  });

  it("the account, members, keys and token routes are among them", async () => {
    for (const [method, path] of [
      ["GET", "/api/auth/get-session"],
      ["GET", `/api/orgs/${orgA}/members/overview`],
      ["GET", "/api/mcp/tokens"],
      ["POST", "/api/me/delete-account"],
      ["GET", `/api/vaults/${vaultA}/keys/mine`],
    ] as const) {
      const res = await req(tokenA, method, path, method === "GET" ? undefined : {});
      expect(res.status, path).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("token_not_allowed");
    }
  });

  it("a session still reaches them (the check leaves sign-ins alone)", async () => {
    const res = await app.fetch(new Request("http://local/api/auth/get-session"));
    expect(res.status).not.toBe(403);
  });
});

describe("only the token's vault", () => {
  it("lists only its own vault, though the person is in two", async () => {
    const res = await req(tokenA, "GET", "/api/vaults");
    expect(res.status).toBe(200);
    const { vaults } = (await res.json()) as { vaults: { id: string }[] };
    expect(vaults.map((v) => v.id)).toEqual([vaultA]);
  });

  it("refuses the other vault by collection, org, note, folder and body", async () => {
    const noteB = await seedNote(vaultB, null, "b.md", person);
    const folderB = await seedFolder(vaultB, null, "F", "F", person);
    const folderA = await seedFolder(vaultA, null, "G", "G", person);
    const tries: Array<[string, string, unknown?]> = [
      ["GET", `/api/notes?vaultId=${vaultB}`],
      ["GET", `/api/folders?vaultId=${vaultB}`],
      ["POST", `/api/vaults/${vaultB}/bootstrap`, {}],
      ["GET", `/api/orgs/${orgB}/sync-rules`],
      ["POST", "/api/vault-sync-token", { vaultId: vaultB }],
      ["POST", "/api/sync-token", { docId: noteB }],
      ["PATCH", `/api/notes/${noteB}`, { title: "x" }],
      ["DELETE", `/api/folders/${folderB}`],
      ["POST", "/api/notes", { vaultId: vaultB, relPath: "n.md" }],
      ["POST", "/api/folders/swap", { a: folderA, b: folderB }],
      ["POST", "/api/orgs/membership-check", { orgIds: [orgA, orgB] }],
      ["POST", "/api/vaults", { name: "x", organizationId: orgB }],
    ];
    for (const [method, path, body] of tries) {
      const res = await req(tokenA, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(((await res.json()) as { error: string }).error, `${method} ${path}`).toBe("token_wrong_vault");
    }
  });

  it("works in its own vault, the route reading the body after the check", async () => {
    const notes = await req(tokenA, "GET", `/api/notes?vaultId=${vaultA}`);
    expect(notes.status).toBe(200);
    const mint = await req(tokenA, "POST", "/api/vault-sync-token", { vaultId: vaultA });
    expect(mint.status).toBe(200);
    expect(((await mint.json()) as { vaultId: string }).vaultId).toBe(vaultA);
    const made = await req(tokenA, "POST", "/api/notes", { vaultId: vaultA, relPath: "hello.md" });
    expect(made.status).toBe(201);
    const check = await req(tokenA, "POST", "/api/orgs/membership-check", { orgIds: [orgA] });
    expect(check.status).toBe(200);
    expect(((await check.json()) as { member: string[] }).member).toEqual([orgA]);
  });

  it("its socket tokens open while it lives and stop once it is removed", async () => {
    const note = await seedNote(vaultA, null, "s.md", person);
    const vt = (await (await req(tokenA, "POST", "/api/vault-sync-token", { vaultId: vaultA })).json()) as { token: string };
    const st = (await (await req(tokenA, "POST", "/api/sync-token", { docId: note })).json()) as { token: string };
    const { verifyVaultMember } = await import("../src/sync/vault-channel.js");
    const { verifySyncToken } = await import("../src/tokens/sync-token.js");
    const { mintedByLiveCredential } = await import("../src/tokens/credential-live.js");
    await expect(verifyVaultMember(vt.token)).resolves.toMatchObject({ userId: person, vaultId: vaultA });
    const claims = await verifySyncToken(st.token);
    expect(claims.tid).toBeTruthy();
    expect(await mintedByLiveCredential(claims)).toBe(true);
    await pool.query("DELETE FROM mcp_tokens WHERE user_id = $1", [person]);
    await expect(verifyVaultMember(vt.token)).rejects.toThrow();
    expect(await mintedByLiveCredential(claims)).toBe(false);
  });

  it("names who it speaks for", async () => {
    const res = await req(tokenA, "GET", "/api/token/session");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      user: { id: person, email: "person@token.test" },
      session: { activeOrganizationId: orgA },
      token: { organizationId: orgA, role: "owner", agent: false },
    });
  });
});

describe("file bytes through the server's own storage", () => {
  it("upload (intent, bytes, complete) and download all take the token", async () => {
    const bytes = Buffer.from("png-ish bytes for a token");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const fileId = randomUUID();
    const intent = await req(tokenA, "POST", `/api/vaults/${vaultA}/blobs/intent`, {
      sha256,
      size: bytes.length,
      mime: "image/png",
      register: { docId: fileId, relPath: "pic.png" },
    });
    expect(intent.status).toBe(200);
    const plan = (await intent.json()) as { blobId: string; upload: { url: string; method: string }; completeUrl: string };
    const put = await app.fetch(
      new Request(plan.upload.url.replace(/^https?:\/\/[^/]+/, "http://local"), {
        method: plan.upload.method,
        headers: { authorization: `Bearer ${tokenA}`, "content-type": "application/octet-stream" },
        body: bytes,
      }),
    );
    expect(put.status).toBeLessThan(300);
    const done = await app.fetch(
      new Request(plan.completeUrl.replace(/^https?:\/\/[^/]+/, "http://local"), {
        method: "POST",
        headers: { authorization: `Bearer ${tokenA}`, "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(done.status).toBeLessThan(300);
    const got = await req(tokenA, "GET", `/api/blobs/${plan.blobId}`);
    expect(got.status).toBe(200);
    expect(Buffer.from(await got.arrayBuffer()).equals(bytes)).toBe(true);
    const listed = await req(tokenA, "GET", `/api/vaults/${vaultA}/blobs`);
    expect(JSON.stringify(await listed.json())).toContain(plan.blobId);
  });
});

describe("when the token stops", () => {
  it("a person who left the vault: 401", async () => {
    await pool.query(`DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [orgA, person]);
    const res = await req(tokenA, "GET", "/api/vaults");
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe("token_rejected");
  });

  it("a deleted token: 401", async () => {
    await pool.query("DELETE FROM mcp_tokens WHERE organization_id = $1", [orgA]);
    expect((await req(tokenA, "GET", "/api/vaults")).status).toBe(401);
  });

  it("deleting the token in the app closes the live sockets of its person", async () => {
    const closed: string[] = [];
    setSignedOutPublisher((userId) => closed.push(userId));
    try {
      // Someone signed in to the app, in vault A only, with a token of their own.
      const p2 = await signUp("p2@token.test");
      await seedMember(orgA, p2.userId, "member");
      const cliToken = (await createMcpToken({ userId: p2.userId, organizationId: orgA }, "cli")).token;
      const sessionToken = p2.token;
      const list = await app.fetch(
        new Request("http://local/api/mcp/tokens", { headers: { authorization: `Bearer ${sessionToken}` } }),
      );
      const { tokens } = (await list.json()) as { tokens: { id: string }[] };
      const res = await app.fetch(
        new Request(`http://local/api/mcp/tokens/${tokens[0]!.id}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${sessionToken}` },
        }),
      );
      expect(res.status).toBe(200);
      expect(closed).toEqual([p2.userId]);
      expect((await req(cliToken, "GET", "/api/vaults")).status).toBe(401);
    } finally {
      setSignedOutPublisher(null);
    }
  });

  it("TOKEN_SYNC=off refuses every route and leaves /health quiet about it", async () => {
    process.env.TOKEN_SYNC = "off";
    const res = await req(tokenA, "GET", "/api/vaults");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("token_sync_off");
    const health = (await (await app.fetch(new Request("http://local/health"))).json()) as { features: string[] };
    expect(health.features).not.toContain("token-sync");
    delete process.env.TOKEN_SYNC;
    const on = (await (await app.fetch(new Request("http://local/health"))).json()) as { features: string[] };
    expect(on.features).toContain("token-sync");
  });
});
