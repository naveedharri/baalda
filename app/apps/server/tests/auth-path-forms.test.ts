// SPDX-License-Identifier: Apache-2.0
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { pool } from "../src/db/pool.js";

const app = createApp(testAppDeps());
afterAll(async () => {
  await pool.end();
});

describe("sign-in paths only in their plain form", () => {
  it("refuses a doubled, trailing or encoded slash before Better Auth sees it", async () => {
    for (const path of [
      "/api/auth//organization/leave",
      "/api/auth/organization/leave/",
      "/api/auth/organization%2fleave",
      "/api/auth/organization//list-invitations",
      "/api/auth/revoke-other-sessions/",
    ]) {
      const res = await app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(res.status, path).toBe(404);
    }
    // The plain form still reaches its guard.
    const plain = await app.request("/api/auth/organization/leave", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(plain.status).toBe(403);
    expect(((await plain.json()) as { error: string }).error).toBe("leave_not_supported_here");
  });
});
