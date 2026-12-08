// SPDX-License-Identifier: Apache-2.0
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { Admission, heavyAdmission, isHeavyRequest } from "../src/http/admission.js";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("heavy-request admission", () => {
  it("names the heavy routes and leaves the light ones alone", () => {
    expect(isHeavyRequest("GET", "/api/notes")).toBe(true);
    expect(isHeavyRequest("GET", "/api/folders")).toBe(true);
    expect(isHeavyRequest("GET", "/api/vaults/v1/locks")).toBe(true);
    expect(isHeavyRequest("POST", "/api/mcp")).toBe(true);
    expect(isHeavyRequest("POST", "/api/vaults/v1/access-check")).toBe(true);
    expect(isHeavyRequest("POST", "/api/notes")).toBe(false);
    expect(isHeavyRequest("GET", "/api/notes/abc/versions")).toBe(false);
    expect(isHeavyRequest("POST", "/api/sync-token")).toBe(false);
    expect(isHeavyRequest("GET", "/health")).toBe(false);
  });

  it("runs up to the slot count, then queues in order and hands each slot on", async () => {
    const gate = new Admission(2, 10, 60_000);
    const a = await gate.acquire();
    const b = await gate.acquire();
    const order: string[] = [];
    const c = gate.acquire().then((r) => (order.push("c"), r));
    const d = gate.acquire().then((r) => (order.push("d"), r));
    await tick();
    expect(gate.inFlight).toBe(2);
    expect(gate.queued).toBe(2);
    a!();
    a!(); // a second release of the same slot does nothing
    await tick();
    expect(order).toEqual(["c"]);
    b!();
    await tick();
    expect(order).toEqual(["c", "d"]);
    (await c)!();
    (await d)!();
    expect(gate.inFlight).toBe(0);
  });

  it("turns a request away when the line is full or the wait runs out", async () => {
    const full = new Admission(1, 1, 60_000);
    await full.acquire();
    void full.acquire();
    expect(await full.acquire()).toBeNull();
    const slow = new Admission(1, 10, 20);
    await slow.acquire();
    expect(await slow.acquire()).toBeNull();
    expect(slow.queued).toBe(0);
  });

  it("answers 503 server_busy with Retry-After, and frees the slot when a route throws", async () => {
    const gate = new Admission(1, 0, 50);
    const app = new Hono();
    app.use("/api/*", heavyAdmission(gate));
    let hold: () => void = () => {};
    app.get("/api/notes", async (c) => {
      if (c.req.query("boom")) throw new Error("boom");
      await new Promise<void>((r) => (hold = r));
      return c.json({ ok: true });
    });
    app.get("/api/me", (c) => c.json({ light: true }));
    const first = app.request("/api/notes");
    await tick();
    const busy = await app.request("/api/notes");
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("5");
    expect(((await busy.json()) as { code: string }).code).toBe("server_busy");
    // Light requests never wait.
    expect((await app.request("/api/me")).status).toBe(200);
    hold();
    expect((await first).status).toBe(200);
    expect((await app.request("/api/notes?boom=1")).status).toBe(500);
    expect(gate.inFlight).toBe(0);
  });
});
