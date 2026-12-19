// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// Vault Settings → MCP: owners and admins are pointed to agent accounts
// (#435) for tokens that reach only part of a vault, with a link to Add agent.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const health = vi.hoisted(() => ({
  features: [] as string[],
  connections: { tokens: [] as unknown[], tools: [] as unknown[] },
}));
vi.mock("../../lib/auth/authManager", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  const am = real.authManager as { api: Record<string, unknown> };
  am.api.getHealth = async () => ({ ok: true, version: "t", features: health.features });
  am.api.listMcpConnections = async () => health.connections;
  return real;
});

import { McpTab, groupTools } from "../McpTab";
import { useStore } from "../../store";

let host: HTMLDivElement;
let root: Root;
let n = 0;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  // A fresh address each time: server features are remembered per address.
  n += 1;
  useStore.setState({
    serverUrl: `http://tip-${n}.test`,
    session: { user: { id: "u", email: "u@example.com", name: "U" }, activeOrganizationId: "org" },
  } as never);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const tip = () => host.querySelector(".mcp-agent-row");
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

it("owners and admins see it on a server with agent accounts, and the link opens Add agent", async () => {
  health.features = ["agent-accounts"];
  const onAddAgent = vi.fn();
  await act(async () => root.render(createElement(McpTab, { onAddAgent })));
  await settle();
  expect(tip()?.textContent).toContain("Agent accounts");
  expect(tip()?.textContent).toContain("Let an AI reach only some notes.");
  const link = [...tip()!.querySelectorAll("button")].find((b) => b.textContent === "Add agent");
  expect(link).toBeDefined();
  await act(async () => link!.click());
  expect(onAddAgent).toHaveBeenCalledTimes(1);
});

it("members (no Add agent) don't see it", async () => {
  health.features = ["agent-accounts"];
  await act(async () => root.render(createElement(McpTab, {})));
  await settle();
  expect(tip()).toBeNull();
  expect(host.textContent).toContain("Server address");
});

it("no tokens yet: no Access tokens section at all; one token shows it", async () => {
  health.features = [];
  health.connections = { tokens: [], tools: [] };
  await act(async () => root.render(createElement(McpTab, {})));
  await settle();
  expect(host.querySelector(".mcp-tokens")).toBeNull();
  expect(host.textContent).not.toContain("Access tokens");
  expect(host.textContent).not.toContain("No tokens yet");
  expect([...host.querySelectorAll("button")].some((b) => b.textContent === "New token")).toBe(true);
  await act(async () => root.unmount());
  root = createRoot(host);
  health.connections = {
    tokens: [{ id: "t1", name: "My token", tokenPrefix: "mcp_ab", createdAt: new Date().toISOString(), lastUsedAt: null }],
    tools: [],
  };
  await act(async () => root.render(createElement(McpTab, {})));
  await settle();
  expect(host.querySelector(".mcp-tokens")?.textContent).toContain("Access tokens");
  expect(host.textContent).toContain("My token");
  health.connections = { tokens: [], tools: [] };
});

it("a server without agent accounts doesn't show it", async () => {
  health.features = [];
  await act(async () => root.render(createElement(McpTab, { onAddAgent: () => {} })));
  await settle();
  expect(tip()).toBeNull();
});

it("New token sits in the page header, and a token's tools come in plain groups", async () => {
  health.features = [];
  await act(async () => root.render(createElement(McpTab, {})));
  await settle();
  const head = host.querySelector(".members-access-header");
  expect(head?.textContent).toContain("MCP");
  expect([...head!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["New token"]);
  const tool = (name: string, access: "read" | "write" | "destructive") => ({ name, access, description: name });
  const groups = groupTools([tool("search_notes", "read"), tool("delete_note", "destructive"), tool("list_notes", "read"), tool("edit_note", "write")]);
  expect(groups.map((g) => [g.label, g.tools.map((t) => t.name)])).toEqual([
    ["Can read", ["list_notes", "search_notes"]],
    ["Can change", ["edit_note"]],
    ["Can delete", ["delete_note"]],
  ]);
  expect(groupTools([tool("read_note", "read")]).map((g) => g.label)).toEqual(["Can read"]);
});

it("clicking anywhere on a token's row opens its tools; Revoke doesn't", async () => {
  health.features = [];
  health.connections = {
    tokens: [{ id: "t1", name: "Laptop", tokenPrefix: "mcp_abc", useCount: 0, lastUsedAt: null, createdAt: new Date().toISOString(), lastClient: null }],
    tools: [{ name: "read_note", access: "read", description: "" }],
  };
  await act(async () => root.render(createElement(McpTab, {})));
  await settle();
  const head = host.querySelector(".mcp-conn-head") as HTMLElement;
  expect(host.querySelector(".mcp-tool-groups")).toBeNull();
  await act(async () => (host.querySelector(".mcp-conn-name") as HTMLElement).click());
  expect(host.querySelector(".mcp-tool-groups")?.textContent).toContain("read_note");
  expect(head.getAttribute("aria-expanded")).toBe("true");
  await act(async () => head.click());
  expect(host.querySelector(".mcp-tool-groups")).toBeNull();
  await act(async () => (host.querySelector(".mcp-revoke") as HTMLElement).click());
  expect(host.querySelector(".mcp-tool-groups")).toBeNull();
  expect([...host.querySelectorAll("button")].some((b) => /tools/i.test(b.textContent ?? ""))).toBe(false);
  health.connections = { tokens: [], tools: [] };
});

it("a plain member's tool list leaves out the owner/admin tools; an owner's keeps them", async () => {
  health.features = [];
  health.connections = {
    tokens: [{ id: "t1", name: "Laptop", tokenPrefix: "mcp_abc", useCount: 0, lastUsedAt: null, createdAt: new Date().toISOString(), lastClient: null }],
    tools: [
      { name: "read_note", access: "read", description: "" },
      { name: "manage_group", access: "destructive", description: "", managersOnly: true },
    ],
  };
  for (const [manager, shows] of [[false, false], [true, true]] as const) {
    await act(async () => root.render(createElement(McpTab, { manager, key: String(manager) })));
    await settle();
    await act(async () => (host.querySelector(".mcp-conn-name") as HTMLElement).click());
    const text = host.querySelector(".mcp-tool-groups")?.textContent ?? "";
    expect(text).toContain("read_note");
    expect(text.includes("manage_group")).toBe(shows);
  }
  health.connections = { tokens: [], tools: [] };
});
