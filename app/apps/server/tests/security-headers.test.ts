import { afterAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { pool } from "../src/db/pool.js";

/** Baseline headers every answer carries unless its route set its own. */
const app = createApp(testAppDeps());

describe("security headers", () => {
  afterAll(async () => {
    await pool.end();
  });

  it("API answers and server pages carry the baseline", async () => {
    for (const path of ["/health", "/forgot-password", "/api/auth-methods", "/no-such-route"]) {
      const res = await app.request(path);
      expect(res.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(res.headers.get("x-frame-options"), path).toBe("DENY");
      expect(res.headers.get("x-robots-tag"), path).toBe("noindex");
      expect(res.headers.get("referrer-policy"), path).toBe("same-origin");
      // Powerful features this server's pages never use are switched off.
      expect(res.headers.get("permissions-policy"), path).toContain("camera=()");
      expect(res.headers.get("permissions-policy"), path).toContain("microphone=()");
    }
  });

  it("shared note pages keep their own policy and may be embedded", async () => {
    const res = await app.request("/p/not-a-real-token");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-frame-options")).toBeNull();
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    // The note page carries Permissions-Policy too, but must keep media playing:
    // the deny-list never names autoplay or fullscreen.
    const pp = res.headers.get("permissions-policy") ?? "";
    expect(pp).toContain("geolocation=()");
    expect(pp).not.toContain("autoplay");
    expect(pp).not.toContain("fullscreen");
  });

  it("asserts HTTPS to the browser only when the request arrived over TLS", async () => {
    // Behind the TLS-terminating proxy (x-forwarded-proto: https) every answer,
    // API or public page, tells the browser to stay on HTTPS.
    for (const path of ["/health", "/p/not-a-real-token"]) {
      const res = await app.request(path, { headers: { "x-forwarded-proto": "https" } });
      expect(res.headers.get("strict-transport-security"), path).toBe("max-age=31536000");
    }
    // Plain HTTP (no such header) is never told to force a protocol it isn't on.
    const plain = await app.request("/health");
    expect(plain.headers.get("strict-transport-security")).toBeNull();
    // Nor does a self-hosted server, over TLS or not: the rule would cover every
    // other port of its machine too.
    vi.stubEnv("BAALDA_DEPLOYMENT", "self-hosted");
    const own = await app.request("/health", { headers: { "x-forwarded-proto": "https" } });
    vi.unstubAllEnvs();
    expect(own.headers.get("strict-transport-security")).toBeNull();
  });

  it("a browser preflight from the app still passes", async () => {
    const res = await app.request("/api/auth/get-session", {
      method: "OPTIONS",
      headers: { origin: "tauri://localhost", "access-control-request-method": "GET" },
    });
    expect(res.headers.get("access-control-allow-origin")).toBe("tauri://localhost");
  });

  it("a preflight may be reused: the webview need not ask before every call", async () => {
    const res = await app.request("/api/vaults/x/keys/mine", {
      method: "OPTIONS",
      headers: { origin: "tauri://localhost", "access-control-request-method": "GET", "access-control-request-headers": "authorization,x-baalda-version" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-max-age")).toBe("7200");
  });
});
