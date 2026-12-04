// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { createDashboardBridge, DASHBOARD_MAX_UNSETTLED, DASHBOARD_MAX_WAITING, DASHBOARD_PROTOCOL, dashboardExternalUrl, dashboardPath, dashboardUrl, type DashboardReply } from "../bridge";

describe("dashboard boundary", () => {
  it("only dispatches messages from the active opaque frame", async () => {
    const source = {}, replies: DashboardReply[] = [];
    let calls = 0;
    const bridge = createDashboardBridge({ source: () => source, current: () => true, methods: { "notes.list": () => { calls++; return []; } }, reply: (reply) => replies.push(reply) });
    const data = { channel: DASHBOARD_PROTOCOL, id: "1", method: "notes.list" };
    await bridge.handle({ source: {}, origin: "null", data });
    await bridge.handle({ source, origin: "https://example.com", data });
    expect(calls).toBe(0);
    await bridge.handle({ source, origin: "null", data });
    expect(calls).toBe(1); expect(replies[0].result).toEqual([]);
    await bridge.handle({ source, origin: "null", data: { ...data, method: "__proto__" } });
    expect(replies[1].error).toBe("Unknown dashboard method");
  });
  it("drops an in-flight answer after a vault switch", async () => {
    const source = {}, replies: DashboardReply[] = []; let current = true;
    let done!: (result: string) => void;
    const bridge = createDashboardBridge({ source: () => source, current: () => current, methods: { read: () => new Promise<string>((resolve) => { done = resolve; }) }, reply: (reply) => replies.push(reply) });
    const running = bridge.handle({ source, origin: "null", data: { channel: DASHBOARD_PROTOCOL, id: "1", method: "read" } });
    current = false; done("private"); await running;
    expect(replies).toEqual([{ channel: DASHBOARD_PROTOCOL, id: "1", error: "Dashboard is not active" }]);
  });
  it("answers instead of dropping while the frame is mounted but not current", async () => {
    const source = {}, replies: DashboardReply[] = []; let calls = 0;
    const bridge = createDashboardBridge({ source: () => source, current: () => false, methods: { read: () => { calls++; return "private"; } }, reply: (reply) => replies.push(reply) });
    await bridge.handle({ source, origin: "null", data: { channel: DASHBOARD_PROTOCOL, id: "1", method: "read" } });
    expect(calls).toBe(0);
    expect(replies).toEqual([{ channel: DASHBOARD_PROTOCOL, id: "1", error: "Dashboard is not active" }]);
  });
  it("answers a read that never settles and frees its slot (2026-11-30 saturation)", async () => {
    const source = {}, replies: DashboardReply[] = [];
    let hang = true;
    const bridge = createDashboardBridge({ source: () => source, current: () => true, timeoutMs: 20, reply: (reply) => replies.push(reply),
      methods: { read: () => hang ? new Promise(() => {}) : "ok" } });
    const send = (id: string) => bridge.handle({ source, origin: "null", data: { channel: DASHBOARD_PROTOCOL, id, method: "read" } });
    // 25 reads behind one hung permission listing: before the deadline the
    // first 20 held their slots forever and the rest were refused. Now the
    // extra 5 wait for a slot, and every one hears back by its deadline.
    await Promise.all(Array.from({ length: 25 }, (_, i) => send(String(i))));
    expect(replies).toHaveLength(25);
    expect(replies.filter((r) => r.error === "Baalda took too long to answer")).toHaveLength(25);
    expect(replies.every((r) => !("result" in r))).toBe(true);
    hang = false; await send("next");
    expect(replies[replies.length - 1]).toEqual({ channel: DASHBOARD_PROTOCOL, id: "next", result: "ok" });
  });
  it("work that never ends can't pile up: past the bound the page is told to wait, and it recovers", async () => {
    const source = {}, replies: DashboardReply[] = [];
    const stuck: Array<() => void> = [];
    const bridge = createDashboardBridge({ source: () => source, current: () => true, timeoutMs: 5, reply: (reply) => replies.push(reply),
      methods: { read: () => new Promise<string>((resolve) => { stuck.push(() => resolve("late")); }), ping: () => "pong" } });
    const send = (id: string, method = "read") => bridge.handle({ source, origin: "null", data: { channel: DASHBOARD_PROTOCOL, id, method } });
    // Two rounds of 20 stuck reads, each answered at its deadline.
    for (let round = 0; round < DASHBOARD_MAX_UNSETTLED / 20; round++) await Promise.all(Array.from({ length: 20 }, (_, i) => send(`r${round}-${i}`)));
    expect(replies.filter((r) => r.error === "Baalda took too long to answer")).toHaveLength(DASHBOARD_MAX_UNSETTLED);
    await send("more", "ping");
    expect(replies[replies.length - 1]).toEqual({ channel: DASHBOARD_PROTOCOL, id: "more", error: "Baalda is busy. Try again in a moment." });
    // The stuck work ends; the page is served again.
    stuck.forEach((done) => done());
    await new Promise((r) => setTimeout(r, 0));
    await send("again", "ping");
    expect(replies[replies.length - 1]).toEqual({ channel: DASHBOARD_PROTOCOL, id: "again", result: "pong" });
  });
  it("a page asking 300 questions at once gets 300 answers, at most 20 working at a time", async () => {
    const source = {}, replies: DashboardReply[] = [];
    let running = 0, peak = 0;
    const bridge = createDashboardBridge({ source: () => source, current: () => true, reply: (reply) => replies.push(reply),
      methods: { read: async (params) => { running++; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 1)); running--; return params; } } });
    await Promise.all(Array.from({ length: 300 }, (_, i) => bridge.handle({ source, origin: "null", data: { channel: DASHBOARD_PROTOCOL, id: String(i), method: "read", params: i } })));
    expect(replies).toHaveLength(300);
    expect(replies.every((r) => r.result === Number(r.id))).toBe(true);
    expect(peak).toBe(20);
  });
  it("past the waiting room the page is refused at once, never left hanging", async () => {
    const source = {}, replies: DashboardReply[] = [];
    const ends: Array<() => void> = [];
    const bridge = createDashboardBridge({ source: () => source, current: () => true, reply: (reply) => replies.push(reply),
      methods: { read: () => new Promise<string>((resolve) => { ends.push(() => resolve("ok")); }) } });
    const sends = Array.from({ length: 20 + DASHBOARD_MAX_WAITING + 3 }, (_, i) => bridge.handle({ source, origin: "null", data: { channel: DASHBOARD_PROTOCOL, id: String(i), method: "read" } }));
    await new Promise((r) => setTimeout(r, 0));
    expect(replies.map((r) => r.error)).toEqual(Array(3).fill("Too many pending requests"));
    // Each ending frees a slot for the next waiting request, until all are done.
    while (ends.length) { ends.splice(0).forEach((end) => end()); await new Promise((r) => setTimeout(r, 0)); }
    await Promise.all(sends);
    expect(replies.filter((r) => r.result === "ok")).toHaveLength(20 + DASHBOARD_MAX_WAITING);
  });
  it("turns a synchronous method throw into an error answer", async () => {
    const source = {}, replies: DashboardReply[] = [];
    const bridge = createDashboardBridge({ source: () => source, current: () => true, reply: (reply) => replies.push(reply), methods: { read: () => { throw new Error("Invalid state key"); } } });
    await bridge.handle({ source, origin: "null", data: { channel: DASHBOARD_PROTOCOL, id: "1", method: "read" } });
    expect(replies[0]).toEqual({ channel: DASHBOARD_PROTOCOL, id: "1", error: "Invalid state key" });
  });
  it("drops an old frame's reply after the frame is replaced", async () => {
    let source: object = {};
    const old = source, replies: DashboardReply[] = [];
    let done!: (result: string) => void;
    const bridge = createDashboardBridge({ source: () => source, current: () => true, methods: { read: () => new Promise<string>((resolve) => { done = resolve; }) }, reply: (reply) => replies.push(reply) });
    const running = bridge.handle({ source: old, origin: "null", data: { channel: DASHBOARD_PROTOCOL, id: "1", method: "read" } });
    source = {}; done("old private response"); await running;
    expect(replies).toEqual([]);
  });
  it("does not trust null sources before a frame mounts", async () => {
    let calls = 0;
    const bridge = createDashboardBridge({ source: () => null, current: () => true, methods: { read: () => { calls++; } }, reply: () => {} });
    await bridge.handle({ source: null, origin: "null", data: { channel: DASHBOARD_PROTOCOL, id: "1", method: "read" } });
    expect(calls).toBe(0);
  });
  it("refuses oversized requests before dispatch and stops after disposal", async () => {
    const source = {}, replies: DashboardReply[] = []; let calls = 0;
    const bridge = createDashboardBridge({ source: () => source, current: () => true, methods: { read: () => { calls++; } }, reply: (reply) => replies.push(reply) });
    const data = { channel: DASHBOARD_PROTOCOL, id: "1", method: "read", params: "x".repeat(65537) };
    await bridge.handle({ source, origin: "null", data });
    expect(replies[0].error).toBe("Request is too large"); expect(calls).toBe(0);
    bridge.dispose(); await bridge.handle({ source, origin: "null", data: { ...data, params: null } });
    expect(replies).toHaveLength(1);
  });
  it("rejects filesystem and navigation escapes", () => {
    for (const path of ["../x.md", "/x.md", ".context/config.json", "a/.secret.md", "a\\x.md", "https://evil/x.html", "x.png", "node_modules/x.md", "x\u0000.md"]) expect(() => dashboardPath(path)).toThrow();
    for (const url of ["javascript:alert(1)", "http://example.com", "https://user:pass@example.com", "baalda://x"]) expect(() => dashboardExternalUrl(url)).toThrow();
    expect(dashboardUrl("Projects/My Home.html", 4, "windows")).toBe("http://baalda-view.localhost/__baalda/vault/4/Projects/My%20Home.html");
    expect(() => dashboardUrl("Home.html", NaN, "windows")).toThrow();
  });
});
