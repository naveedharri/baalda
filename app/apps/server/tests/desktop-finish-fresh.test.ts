import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { auth } from "../src/auth/auth.js";
import { config } from "../src/config.js";
import { pool } from "../src/db/pool.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { signUp } from "./helpers/auth.js";
import { DESKTOP_FLOW_COOKIE, flowCookieValue } from "../src/http/routes/desktop-oauth.js";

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

  it("a sign-in this browser started for the app goes straight back to it", async () => {
    const cookie = await browserCookie("fresh@finish.io");
    const flow = `${DESKTOP_FLOW_COOKIE}=${flowCookieValue(new URL(loopback).toString())}`;
    const res = await app.request(finish, { headers: { cookie: `${cookie}; ${flow}` } });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toMatch(/^http:\/\/127\.0\.0\.1:54321\/cb\?code=/);
  });

  it("a fresh session the browser did not start for this address needs the click", async () => {
    const cookie = await browserCookie("lured@finish.io");
    const plain = await app.request(finish, { headers: { cookie } });
    expect(plain.status).toBe(200);
    expect(await plain.text()).not.toContain("code=");
    const other = `${DESKTOP_FLOW_COOKIE}=${flowCookieValue("http://127.0.0.1:1111/cb")}`;
    const elsewhere = await app.request(finish, { headers: { cookie: `${cookie}; ${other}` } });
    expect(elsewhere.status).toBe(200);
    const forged = `${DESKTOP_FLOW_COOKIE}=${Date.now() + 60_000}.AAAA`;
    expect((await app.request(finish, { headers: { cookie: `${cookie}; ${forged}` } })).status).toBe(200);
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
