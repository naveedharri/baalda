// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMembersAccessCaches } from "../../lib/membersAccessCaches";
import { ApiError } from "../../lib/api";
import { MemberProfilePage } from "../MemberProfilePage";
import { AddAgentDialog } from "../AddAgentDialog";
import { useStore } from "../../store";

const api = vi.hoisted(() => ({
  listAccessTree: vi.fn(), resolveAccessSummary: vi.fn(), resolveAccessSummaries: vi.fn(), setBulkAccess: vi.fn(), getMemberActivity: vi.fn(),
  getAccessBoard: vi.fn(), getHealth: vi.fn(), getBaseUrl: vi.fn(() => "http://test.invalid"),
  listAgentKeys: vi.fn(), createAgentKey: vi.fn(), revokeAgentKey: vi.fn(), createAgent: vi.fn(),
}));
vi.mock("../../lib/auth/authManager", () => ({
  authManager: { api, getServerUrl: () => "http://test.invalid" },
}));
vi.mock("../../lib/sync/docSession", () => ({
  syncManager: { registry: { vaultId: "v1" }, retryHeldRegistrations: vi.fn() },
}));
vi.mock("../FileTree", () => ({ iconForPath: () => null }));
vi.mock("../../lib/toast", () => ({ toast: vi.fn() }));
vi.mock("../../store", async () => {
  const { create } = await import("zustand");
  return { useStore: create(() => ({})) };
});

const patchStore = (state: Record<string, unknown>) =>
  (useStore as unknown as { setState: (state: Record<string, unknown>) => void }).setState(state);

const agent = {
  userId: "a1", memberId: "m9", role: "member" as const, name: "Research agent", email: "",
  image: null, joinedAt: "2026-12-01T10:00:00Z", lastActiveAt: null, access: { level: "view" as const }, agent: true,
};
const person = {
  userId: "u2", memberId: "m2", role: "member" as const, name: "Sara Khan", email: "sara@team.test",
  image: null, joinedAt: null, lastActiveAt: null, access: { level: "custom" as const },
};
const tokenRow = {
  id: "t1", name: "VPS", tokenPrefix: "mcp_abcd", createdAt: "2026-12-01T10:00:00Z", lastUsedAt: null,
  useCount: 0, lastClient: null,
};

let root: Root;
let host: HTMLDivElement;
const settle = async () => {
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
};
const type = async (el: HTMLInputElement, value: string) => {
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const click = async (el: Element) => {
  await act(async () => { (el as HTMLElement).click(); });
};
// A busy button carries its hidden "…ing" label too: match the visible one.
const button = (label: string) =>
  [...document.querySelectorAll("button")].find((b) =>
    (b.querySelector(".skills-busy-stack > span:first-child")?.textContent ?? b.textContent)?.trim() === label) ?? null;

beforeEach(() => {
  resetMembersAccessCaches();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  patchStore({ locks: [], denies: [], tree: null, serverUrl: "http://test.invalid" });
  api.getHealth.mockResolvedValue({ ok: true, features: [] });
  api.listAgentKeys.mockResolvedValue([tokenRow]);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

function renderProfile(member: Record<string, unknown>, initialTab: string, canAct = true) {
  return act(async () => root.render(createElement(MemberProfilePage, {
    orgId: "org-1", vaultName: "Product team", member, initialTab, canAct, canSetAccess: canAct, present: false,
    showAccessTab: true,
    teamAccess: { mode: "private", posture: "sealed", grantId: "g", overrides: [] },
    onClose: vi.fn(), onChanged: vi.fn().mockResolvedValue(undefined), onItemWritten: vi.fn(), onRoleChange: vi.fn(), onRemove: vi.fn(),
  } as never)));
}

describe("agent profile (#435)", () => {
  it("shows the Agent tag, no email or role menu, and a Tokens tab", async () => {
    await renderProfile(agent, "info");
    await settle();
    const text = host.textContent ?? "";
    expect(host.querySelector(".member-agent-tag")?.textContent).toBe("Agent");
    expect(text).not.toContain("Email");
    expect(text).not.toContain("Make admin");
    expect(text).toContain("Remove this agent");
    const tabs = [...host.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
    expect(tabs).toContain("Tokens");
  });

  it("a person has no Tokens tab, and asking for one opens Personal info", async () => {
    await renderProfile(person, "tokens");
    await settle();
    const tabs = [...host.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
    expect(tabs).not.toContain("Tokens");
    expect(host.textContent).toContain("sara@team.test");
    expect(api.listAgentKeys).not.toHaveBeenCalled();
  });

  it("someone who can't act on the agent gets no Tokens tab", async () => {
    await renderProfile(agent, "tokens", false);
    await settle();
    const tabs = [...host.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
    expect(tabs).not.toContain("Tokens");
    expect(api.listAgentKeys).not.toHaveBeenCalled();
  });

  it("Tokens lists the agent's tokens and makes a new one as the agent", async () => {
    api.createAgentKey.mockResolvedValue({ ...tokenRow, id: "t2", name: "Server", token: "mcp_secret_value" });
    await renderProfile(agent, "tokens");
    await settle();
    expect(api.listAgentKeys).toHaveBeenCalledWith("org-1", "a1");
    expect(host.textContent).toContain("VPS");
    await click(button("New token")!);
    expect(document.body.textContent).toContain("New token for Research agent");
    const input = document.querySelector<HTMLInputElement>(".modal input")!;
    await type(input, "Server");
    await click(button("Create token")!);
    await settle();
    expect(api.createAgentKey).toHaveBeenCalledWith("org-1", "a1", "Server", "v1");
    expect(document.body.textContent).toContain("mcp_secret_value");
  });

  it("Revoke asks first, then removes the token", async () => {
    api.revokeAgentKey.mockResolvedValue(undefined);
    await renderProfile(agent, "tokens");
    await settle();
    await click(button("Revoke")!);
    expect(document.body.textContent).toContain("stops reaching the vault right away");
    await click(button("Revoke token")!);
    await settle();
    expect(api.revokeAgentKey).toHaveBeenCalledWith("org-1", "a1", "t1");
    expect(host.textContent).toContain("No tokens yet");
  });
});

describe("Add an agent (#435)", () => {
  function renderDialog(onAdded = vi.fn()) {
    return act(async () => root.render(createElement(AddAgentDialog, {
      orgId: "org-1", groups: [], canManageBilling: true, onClose: vi.fn(), onAdded,
    })));
  }

  it("starts on No access, says so, and sends the name with it", async () => {
    const onAdded = vi.fn();
    api.createAgent.mockResolvedValue({ userId: "a2", name: "Writer", createdAt: "", createdBy: null, keys: 0, lastUsedAt: null });
    await renderDialog(onAdded);
    expect(document.body.textContent).toContain("empty vault");
    await click(button("Add agent")!);
    expect(document.body.textContent).toContain("Give the agent a name.");
    expect(api.createAgent).not.toHaveBeenCalled();
    await type(document.querySelector<HTMLInputElement>('input[aria-label="Agent name"]')!, "  Writer ");
    await click(button("Add agent")!);
    await settle();
    expect(api.createAgent).toHaveBeenCalledWith("org-1", { name: "Writer", access: "none" });
    expect(onAdded).toHaveBeenCalledWith(expect.objectContaining({ userId: "a2" }));
  });

  it("a Free account's second agent is refused in plain words", async () => {
    api.createAgent.mockRejectedValue(new ApiError(402, "agent_limit_reached", { error: "agent_limit_reached", code: "agent_limit_reached" }));
    await renderDialog();
    await type(document.querySelector<HTMLInputElement>('input[aria-label="Agent name"]')!, "Second");
    await click(button("Add agent")!);
    await settle();
    expect(document.body.textContent).toContain("Free includes one agent. Upgrade to Team to add more.");
  });
});
