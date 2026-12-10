// SPDX-License-Identifier: Apache-2.0
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  Admission,
  HEAVY_QUEUE_MAX,
  HEAVY_SHORT_WAIT_MS,
  HEAVY_SLOTS,
  HEAVY_WAIT_MS,
  heavyAdmission,
  heavyWaitMs,
  isHeavyRequest,
} from "../src/http/admission.js";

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

  it("waits rather than refuses a burst, and answers before the desktop gives up on a listing", () => {
    // 512 desktops at once on a production copy: 400 places refused ~40% of
    // the listings production's code only slowed down. The desktop aborts a
    // listing after 120 s (REGISTRY_LISTING_TIMEOUT_MS).
    expect(HEAVY_SLOTS + HEAVY_QUEUE_MAX).toBeGreaterThanOrEqual(5_000);
    expect(HEAVY_WAIT_MS).toBeGreaterThanOrEqual(60_000);
    expect(HEAVY_WAIT_MS).toBeLessThan(120_000);
    expect(heavyWaitMs("GET", "/api/notes")).toBe(HEAVY_WAIT_MS);
    expect(heavyWaitMs("GET", "/api/vaults/v1/blobs")).toBe(HEAVY_WAIT_MS);
    // Access checks (the desktop gives up after 30 s) and MCP wait less.
    expect(heavyWaitMs("POST", "/api/vaults/v1/access-check")).toBe(HEAVY_SHORT_WAIT_MS);
    expect(heavyWaitMs("POST", "/api/mcp")).toBe(HEAVY_SHORT_WAIT_MS);
    expect(HEAVY_SHORT_WAIT_MS).toBeLessThan(30_000);
    expect(heavyWaitMs("GET", "/health")).toBeNull();
  });

  it("an access check or MCP call is not refused behind a line of listings longer than its wait", async () => {
    // One slot, each listing holds it 30 ms, the short request may wait 80 ms.
    // In one first-come line it sat behind ten listings (300 ms) and was
    // refused; production's code, with no line, answered it.
    const gate = new Admission(1, 100, 5_000);
    const order: string[] = [];
    const run = async (name: string, waitMs?: number) => {
      const release = await gate.acquire({ waitMs });
      if (!release) return void order.push(name + ":refused");
      await new Promise((r) => setTimeout(r, 30));
      order.push(name);
      release();
    };
    const all = [run("first")];
    for (let i = 0; i < 10; i++) all.push(run("listing" + i));
    all.push(run("check", 80));
    await Promise.all(all);
    expect(order).not.toContain("check:refused");
    expect(order.indexOf("check")).toBeLessThan(3);
    expect(order.filter((o) => o.startsWith("listing")).length).toBe(10);
    expect(gate.inFlight).toBe(0);
    expect(gate.queued).toBe(0);
  });

  it("listings still get their turn while short requests keep coming", async () => {
    const gate = new Admission(1, 100, 5_000);
    const held = await gate.acquire();
    const order: string[] = [];
    const wait = (name: string, waitMs?: number) =>
      gate.acquire({ waitMs }).then((release) => {
        order.push(name);
        release!();
      });
    const all = [wait("L1"), wait("L2")];
    for (let i = 1; i <= 8; i++) all.push(wait("s" + i, 1_000));
    await tick();
    expect(gate.queued).toBe(10);
    held!();
    await Promise.all(all);
    expect(order).toEqual(["s1", "s2", "s3", "L1", "s4", "s5", "s6", "L2", "s7", "s8"]);
    expect(gate.inFlight).toBe(0);
  });

  it("a short request that times out or hangs up leaves its own line", async () => {
    const gate = new Admission(1, 10, 5_000);
    const held = await gate.acquire();
    const ac = new AbortController();
    const gone = gate.acquire({ waitMs: 1_000, signal: ac.signal });
    const late = gate.acquire({ waitMs: 20 });
    await tick();
    expect(gate.queued).toBe(2);
    ac.abort();
    expect(await gone).toBeNull();
    expect(await late).toBeNull();
    expect(gate.queued).toBe(0);
    held!();
    expect(gate.inFlight).toBe(0);
  });

  it("a request whose caller hangs up leaves the line at once", async () => {
    const gate = new Admission(1, 10, 60_000);
    const held = await gate.acquire();
    const ac = new AbortController();
    const gone = gate.acquire({ signal: ac.signal });
    const next = gate.acquire();
    await tick();
    expect(gate.queued).toBe(2);
    ac.abort();
    expect(await gone).toBeNull();
    expect(gate.queued).toBe(1);
    held!();
    const r = await next; // the slot went to the one still waiting
    expect(r).not.toBeNull();
    r!();
    expect(gate.inFlight).toBe(0);
    // Already gone before asking: never queued.
    const ac2 = new AbortController();
    ac2.abort();
    expect(await new Admission(0, 10, 60_000).acquire({ signal: ac2.signal })).toBeNull();
  });

  it("a shorter wait for the route is honoured", async () => {
    const gate = new Admission(1, 10, 60_000);
    await gate.acquire();
    const t = Date.now();
    expect(await gate.acquire({ waitMs: 30 })).toBeNull();
    expect(Date.now() - t).toBeLessThan(1_000);
    expect(gate.queued).toBe(0);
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
