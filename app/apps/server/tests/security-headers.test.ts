import { afterAll, describe, expect, it } from "vitest";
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
    }
  });

  it("shared note pages keep their own policy and may be embedded", async () => {
    const res = await app.request("/p/not-a-real-token");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-frame-options")).toBeNull();
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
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
