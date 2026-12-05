// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// An agent's Tokens tab (#435) uses the MCP page's layout: the address card,
// then a full-width token list with New token on the heading's right.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const keys = vi.hoisted(() => ({ rows: [] as unknown[], tools: [] as unknown[] }));
vi.mock("../../lib/auth/authManager", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  const am = real.authManager as { api: Record<string, unknown> };
  am.api.listAgentKeys = async () => keys.rows;
  am.api.listMcpConnections = async () => ({ tokens: [], tools: keys.tools });
  return real;
});

import { AgentTokens } from "../AgentTokens";
import { useStore } from "../../store";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  useStore.setState({ serverUrl: "http://agent-tokens.test" } as never);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

it("New token sits on the Tokens heading, and each token has a plain Revoke", async () => {
  keys.rows = [{ id: "k1", name: "Laptop", tokenPrefix: "mcp_abc", useCount: 0, lastUsedAt: null, createdAt: new Date().toISOString(), lastClient: null }];
  keys.tools = [];
  await act(async () => root.render(createElement(AgentTokens, { orgId: "o", agentId: "a", agentName: "Agent Brown" })));
  await settle();
  const head = host.querySelector(".mcp-tokens-head");
  expect(head?.textContent).toContain("Tokens");
  expect([...head!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["New token"]);
  expect(host.querySelector(".mcp-rows")?.textContent).toContain("Server address");
  expect(host.querySelector(".mcp-rows")?.textContent).not.toContain("New token");
  const row = host.querySelector(".mcp-conn-list.is-static .mcp-conn");
  expect(row?.textContent).toContain("Not connected");
  expect(row?.querySelector("button.mcp-ghost-btn.mcp-revoke")?.textContent).toBe("Revoke");
});

it("no tokens says so in two words", async () => {
  keys.rows = [];
  await act(async () => root.render(createElement(AgentTokens, { orgId: "o", agentId: "a", agentName: "Agent Brown" })));
  await settle();
  expect(host.querySelector(".mcp-empty")?.textContent).toBe("No tokens yet.");
});

it("clicking a token's row shows what it can do, without the owner/admin tools", async () => {
  keys.rows = [{ id: "k1", name: "Laptop", tokenPrefix: "mcp_abc", useCount: 0, lastUsedAt: null, createdAt: new Date().toISOString(), lastClient: null }];
  keys.tools = [
    { name: "read_note", access: "read", description: "" },
    { name: "edit_note", access: "write", description: "" },
    { name: "manage_access", access: "destructive", description: "", managersOnly: true },
    { name: "list_access_audit", access: "read", description: "", managersOnly: true },
  ];
  await act(async () => root.render(createElement(AgentTokens, { orgId: "o", agentId: "a", agentName: "Agent Brown" })));
  await settle();
  expect(host.querySelector(".mcp-conn-list.is-static")).toBeNull();
  await act(async () => (host.querySelector(".mcp-conn-name") as HTMLElement).click());
  const groups = host.querySelector(".mcp-tool-groups")!;
  expect(groups.textContent).toContain("read_note");
  expect(groups.textContent).toContain("edit_note");
  expect(groups.textContent).not.toContain("manage_access");
  expect(groups.textContent).not.toContain("list_access_audit");
  expect(groups.textContent).toContain("Agent Brown can open");
  await act(async () => (host.querySelector(".mcp-revoke") as HTMLElement).click());
  expect(host.querySelector(".mcp-tool-groups")).not.toBeNull();
  keys.tools = [];
});
