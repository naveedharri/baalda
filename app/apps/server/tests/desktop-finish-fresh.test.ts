import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { auth } from "../src/auth/auth.js";
import { config } from "../src/config.js";
import { pool } from "../src/db/pool.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { signUp } from "./helpers/auth.js";

const app = createApp(testAppDeps());
const loopback = "http://127.0.0.1:54321/cb";
const finish = `/api/desktop-auth/finish?redirect=${encodeURIComponent(loopback)}`;

async function browserCookie(email: string): Promise<string> {
  await signUp(email);
  const res = await auth.api.signInEmail({ body: { email, password: "password12345" }, asResponse: true });
  return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
}

describe("desktop sign-in hand-off", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("a sign-in made just now goes straight back to the app", async () => {
    const cookie = await browserCookie("fresh@finish.io");
    const res = await app.request(finish, { headers: { cookie } });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toMatch(/^http:\/\/127\.0\.0\.1:54321\/cb\?code=/);
  });

  it("an older browser session is handed over only after a click on this server's page", async () => {
    const cookie = await browserCookie("old@finish.io");
    await pool.query(`UPDATE session SET "createdAt" = now() - interval '2 hours'`);
    const page = await app.request(finish, { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("old@finish.io");
    expect(html).not.toContain("code=");

    const form = new URLSearchParams({ redirect: loopback }).toString();
    const headers = { cookie, "content-type": "application/x-www-form-urlencoded" };
    // Another site's page posting the form: refused.
    expect((await app.request("/api/desktop-auth/finish", { method: "POST", headers: { ...headers, origin: "https://evil.example" }, body: form })).status).toBe(403);
    expect((await app.request("/api/desktop-auth/finish", { method: "POST", headers, body: form })).status).toBe(403);
    const ok = await app.request("/api/desktop-auth/finish", {
      method: "POST",
      headers: { ...headers, origin: new URL(config.betterAuthUrl).origin },
      body: form,
    });
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toMatch(/\?code=/);
  });
});
