// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { createDashboardBridge, DASHBOARD_PROTOCOL, dashboardExternalUrl, dashboardPath, dashboardUrl, type DashboardReply } from "../bridge";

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
    // 21st+ were refused, and the first 20 held their slots forever.
    await Promise.all(Array.from({ length: 25 }, (_, i) => send(String(i))));
    expect(replies.filter((r) => r.error === "Too many pending requests")).toHaveLength(5);
    expect(replies.filter((r) => r.error === "Baalda took too long to answer")).toHaveLength(20);
    expect(replies.every((r) => !("result" in r))).toBe(true);
    hang = false; await send("next");
    expect(replies[replies.length - 1]).toEqual({ channel: DASHBOARD_PROTOCOL, id: "next", result: "ok" });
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
