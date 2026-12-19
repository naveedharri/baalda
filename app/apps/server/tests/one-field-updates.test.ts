import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Profile and vault saves send one field at a time. Account Settings → Profile saves one field at a time through Better Auth's
// update-user: picking a character sends only `{ image }`, renaming only
// `{ name }`. Better Auth hands the update hook every field it knows, the ones
// not sent as undefined, so a check on a field must look at its value, not at
// whether the key is there (#462: every character pick was refused invalid_name).

type AuthModule = typeof import("../src/auth/auth.js");
let authMod: AuthModule;

beforeAll(async () => {
  vi.stubEnv("DISABLE_PASSWORD_SIGNUP", "");
  vi.stubEnv("SIGNUP_EMAIL_DOMAINS", "");
  vi.resetModules();
  authMod = await import("../src/auth/auth.js");
});

afterAll(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const base = process.env.BETTER_AUTH_URL ?? "http://localhost:3010";

function post(path: string, body: unknown, token?: string): Request {
  return new Request(`${base}/api/auth${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: base,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function signUp(): Promise<{ token: string; userId: string }> {
  const email = `profile-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const res = await authMod.auth.handler(post("/sign-up/email", { email, password: "longenough123", name: "Ada" }));
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string; user: { id: string } };
  return { token: body.token, userId: body.user.id };
}

async function stored(userId: string): Promise<{ name: string; image: string | null }> {
  const { pool } = await import("../src/db/pool.js");
  const { rows } = await pool.query<{ name: string; image: string | null }>('SELECT name, image FROM "user" WHERE id = $1', [userId]);
  return rows[0]!;
}

describe("update-user: one field at a time", () => {
  it("a picture alone is saved and the name left as it was", async () => {
    const { token, userId } = await signUp();
    const res = await authMod.auth.handler(post("/update-user", { image: "character:fox-7" }, token));
    expect(res.status).toBe(200);
    expect(await stored(userId)).toEqual({ name: "Ada", image: "character:fox-7" });
  });

  it("a picture sent with the current name (as the app sends it) is saved", async () => {
    const { token, userId } = await signUp();
    const res = await authMod.auth.handler(post("/update-user", { name: "Ada", image: "character:cat-1" }, token));
    expect(res.status).toBe(200);
    expect(await stored(userId)).toEqual({ name: "Ada", image: "character:cat-1" });
  });

  it("a name alone is saved and the picture left as it was", async () => {
    const { token, userId } = await signUp();
    await authMod.auth.handler(post("/update-user", { image: "character:owl-2" }, token));
    const res = await authMod.auth.handler(post("/update-user", { name: "Ada L" }, token));
    expect(res.status).toBe(200);
    expect(await stored(userId)).toEqual({ name: "Ada L", image: "character:owl-2" });
  });

  it("a bad name or picture that IS sent is still refused", async () => {
    const { token, userId } = await signUp();
    const badName = await authMod.auth.handler(post("/update-user", { name: "x".repeat(500) }, token));
    expect(badName.status).toBe(400);
    expect(((await badName.json()) as { message?: string }).message).toBe("invalid_name");
    const badImage = await authMod.auth.handler(post("/update-user", { image: "javascript:alert(1)" }, token));
    expect(badImage.status).toBe(400);
    expect(await stored(userId)).toEqual({ name: "Ada", image: null });
  });
});

describe("update-organization: the vault icon alone", () => {
  it("an icon alone is saved and the vault's name left as it was", async () => {
    const { token } = await signUp();
    const slug = `icon-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const made = await authMod.auth.handler(post("/organization/create", { name: "Team notes", slug }, token));
    expect(made.status).toBe(200);
    const org = (await made.json()) as { id: string };
    const res = await authMod.auth.handler(post("/organization/update", { organizationId: org.id, data: { logo: "preset:star:blue" } }, token));
    expect(res.status).toBe(200);
    const { pool } = await import("../src/db/pool.js");
    const { rows } = await pool.query<{ name: string; logo: string | null }>('SELECT name, logo FROM organization WHERE id = $1', [org.id]);
    expect(rows[0]).toEqual({ name: "Team notes", logo: "preset:star:blue" });
  });

  it("a bad vault name that IS sent is still refused", async () => {
    const { token } = await signUp();
    const slug = `name-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const org = (await (await authMod.auth.handler(post("/organization/create", { name: "Team", slug }, token))).json()) as { id: string };
    const res = await authMod.auth.handler(post("/organization/update", { organizationId: org.id, data: { name: "x".repeat(500) } }, token));
    expect(res.status).toBe(400);
  });
});
