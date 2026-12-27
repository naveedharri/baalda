// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ createMcpToken: vi.fn(), getHealth: vi.fn() }));
vi.mock("../../lib/auth/authManager", () => ({ authManager: { api, getServerUrl: () => "http://test.invalid" } }));
vi.mock("../../lib/sync/docSession", () => ({ syncManager: { registry: { vaultId: "v1" } } }));
vi.mock("../../lib/toast", () => ({ toast: vi.fn() }));
vi.mock("../../store", async () => {
  const { create } = await import("zustand");
  return { useStore: create(() => ({})) };
});
import { endLabel, NewMcpTokenDialog } from "../McpTab";
import { forgetServerFeatures } from "../../lib/serverFeatures";

let root: Root;
let host: HTMLDivElement;
const onClose = vi.fn();
const wait = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
const click = (el: Element) => act(async () => { (el as HTMLElement).click(); });
const byText = (sel: string, text: string) => [...document.querySelectorAll(sel)].find((e) => e.textContent?.includes(text))!;
async function show(features: string[]) {
  forgetServerFeatures();
  api.getHealth.mockResolvedValue({ ok: true, features });
  await act(async () => root.render(createElement(NewMcpTokenDialog, { mcpUrl: "http://x/api/mcp", onCreated: vi.fn(), onClose })));
  await wait();
}

describe("a new token's end date", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    api.createMcpToken.mockResolvedValue({ id: "t", name: "MCP token", token: "mcp_x", tokenPrefix: "mcp_x", createdAt: "", lastUsedAt: null, useCount: 0, lastClient: null });
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });
  afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; });

  it("is Never unless picked, and the pick is sent", async () => {
    await show(["token-end-date"]);
    const picked = () => document.querySelector('[role=radio][aria-checked="true"]')?.textContent;
    expect(picked()).toBe("Never");
    expect(document.body.textContent).toContain("It works until you remove it.");
    await click(byText("[role=radio]", "In 30 days"));
    // The arrow keys move the pick too.
    await act(async () => { byText("[role=radio]", "In 30 days").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(picked()).toBe("In 90 days");
    expect(document.body.textContent).toMatch(/It stops working on .*\d{4}\./);
    await click(byText("button", "Create token"));
    await wait();
    expect(api.createMcpToken).toHaveBeenCalledWith("MCP token", "v1", 90);
  });

  it("sends none by default", async () => {
    await show(["token-end-date"]);
    await click(byText("button", "Create token"));
    await wait();
    expect(api.createMcpToken).toHaveBeenCalledWith("MCP token", "v1");
  });

  it("is not offered by a server that would ignore it", async () => {
    await show([]);
    expect(document.querySelector("[role=radiogroup]")).toBeNull();
  });

  it("says when a token stops, or that it did", () => {
    const now = Date.parse("2027-01-10T12:00:00Z");
    expect(endLabel(null, now)).toBeNull();
    expect(endLabel("2027-02-03T12:00:00Z", now)).toMatch(/^works until .*2027/);
    expect(endLabel("2027-01-03T12:00:00Z", now)).toMatch(/^stopped on .*2027/);
  });
});
