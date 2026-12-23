import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { googleEnabled, microsoftEnabled } from "../src/auth/auth.js";
import { desktopOauthRoutes } from "../src/http/routes/desktop-oauth.js";
import {
  __clearDesktopCodes,
  MAX_DESKTOP_CODES,
  mintDesktopCode,
  redeemDesktopCode,
} from "../src/tokens/desktop-code.js";

// Mounts the handoff routes in isolation — these paths (exchange, auth-methods,
// redirect validation) don't touch the DB, so no Postgres is needed.
const app = new Hono().route("/api", desktopOauthRoutes);

describe("desktop one-time code store", () => {
  beforeEach(() => __clearDesktopCodes());

  it("mints then redeems a code exactly once", () => {
    const code = mintDesktopCode({ token: "tok", userId: "u1", email: "a@b.co" });
    expect(code).toBeTruthy();

    const first = redeemDesktopCode(code);
    expect(first).toEqual({ token: "tok", userId: "u1", email: "a@b.co" });

    // Single-use: a second redeem finds nothing.
    expect(redeemDesktopCode(code)).toBeNull();
  });

  it("holds one code per sign-in, and never more than the cap in all", () => {
    const a = mintDesktopCode({ token: "same", userId: "u1", email: "a@b.co" });
    const b = mintDesktopCode({ token: "same", userId: "u1", email: "a@b.co" });
    expect(redeemDesktopCode(a)).toBeNull();
    expect(redeemDesktopCode(b)).toMatchObject({ token: "same" });
    const codes: string[] = [];
    for (let i = 0; i < MAX_DESKTOP_CODES + 5; i++) codes.push(mintDesktopCode({ token: `t${i}`, userId: "u", email: "e@x.co" }));
    // The oldest went to make room; the newest are still good.
    expect(redeemDesktopCode(codes[0]!)).toBeNull();
    expect(redeemDesktopCode(codes[codes.length - 1]!)).toMatchObject({ token: `t${MAX_DESKTOP_CODES + 4}` });
  });

  it("rejects an unknown code", () => {
    expect(redeemDesktopCode("nope")).toBeNull();
  });

  it("expires a code after its TTL", () => {
    vi.useFakeTimers();
    try {
      const code = mintDesktopCode({ token: "t", userId: "u", email: "e" });
      vi.advanceTimersByTime(61_000); // TTL is 60s
      expect(redeemDesktopCode(code)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("desktop-oauth routes", () => {
  beforeEach(() => __clearDesktopCodes());
  afterEach(() => vi.useRealTimers());

  it("exchanges a valid code for the token + user", async () => {
    const code = mintDesktopCode({ token: "sess-tok", userId: "u9", email: "x@y.co" });
    const res = await app.request("/api/desktop-auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      token: "sess-tok",
      user: { id: "u9", email: "x@y.co" },
    });
  });

  it("rejects an invalid/expired code with 400", async () => {
    const res = await app.request("/api/desktop-auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "bogus" }),
    });
    expect(res.status).toBe(400);
  });

  it("requires a code in the body", async () => {
    const res = await app.request("/api/desktop-auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it("refuses a non-loopback redirect target (no open redirector)", async () => {
    const res = await app.request(
      "/api/desktop-auth/finish?redirect=" +
        encodeURIComponent("https://evil.example.com/steal"),
    );
    expect(res.status).toBe(400);
  });

  it("reports available auth methods (google gated on server config)", async () => {
    const res = await app.request("/api/auth-methods");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { emailPassword: boolean; google: boolean };
    expect(body.emailPassword).toBe(true);
    // google mirrors the server's config (creds present ⇒ true), not a fixed
    // value — so this holds whether or not the dev .env sets GOOGLE_CLIENT_ID.
    expect(body.google).toBe(googleEnabled);
    const more = body as unknown as { microsoft: boolean; passwordSignUp: boolean };
    expect(more.microsoft).toBe(microsoftEnabled);
    expect(more.passwordSignUp).toBe(true);
  });

  it("forwards a refused sign-in's reason to the app's loopback", async () => {
    const redirect = "http://127.0.0.1:5555/cb?state=n1";
    const res = await app.request(
      `/api/desktop-auth/finish?redirect=${encodeURIComponent(redirect)}&error=account_not_linked`,
    );
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("location")!);
    expect(to.origin).toBe("http://127.0.0.1:5555");
    expect(to.searchParams.get("state")).toBe("n1");
    expect(to.searchParams.get("error")).toBe("account_not_linked");
    expect(to.searchParams.get("code")).toBeNull();
  });

  it("never forwards an odd error value as it came", async () => {
    const redirect = "http://127.0.0.1:5555/cb?state=n1";
    const res = await app.request(
      `/api/desktop-auth/finish?redirect=${encodeURIComponent(redirect)}&error=${encodeURIComponent("<b>x</b>")}`,
    );
    expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe("unknown");
  });

  it("still refuses a non-loopback target when an error is present", async () => {
    const res = await app.request(
      "/api/desktop-auth/finish?redirect=" + encodeURIComponent("https://evil.example.com/x") + "&error=access_denied",
    );
    expect(res.status).toBe(400);
  });
});
