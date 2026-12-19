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
  removeAgent: vi.fn(), finishAgent: vi.fn(), renameAgent: vi.fn(), addGroupMembers: vi.fn(), removeGroupMember: vi.fn(),
}));
vi.mock("../../lib/auth/authManager", () => ({
  authManager: { api, getServerUrl: () => "http://test.invalid" },
}));
vi.mock("../../lib/sync/docSession", () => ({
  syncManager: { registry: { vaultId: "v1" }, retryHeldRegistrations: vi.fn() },
}));
vi.mock("../FileTree", () => ({ iconForPath: () => null }));
vi.mock("../MemberAccessBoard", async (orig) => ({
  ...(await orig<typeof import("../MemberAccessBoard")>()),
  MemberAccessBoard: (p: { member: { name: string }; hideSetEverything?: boolean }) =>
    createElement("div", { className: "stub-board", "data-hide-set": String(!!p.hideSetEverything) }, `Board for ${p.member.name}`),
}));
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
  api.removeAgent.mockResolvedValue(undefined);
  api.finishAgent.mockImplementation(async (_o: string, id: string) => ({ userId: id, name: "Writer", createdAt: "", createdBy: null, keys: 0, lastUsedAt: null }));
  api.renameAgent.mockResolvedValue(undefined);
  api.addGroupMembers.mockResolvedValue({ added: 1 });
  api.removeGroupMember.mockResolvedValue({ removed: true });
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

describe("Add an agent (#435): two steps, like a new group", () => {
  const made = { userId: "a2", name: "Writer", createdAt: "2026-12-03T00:00:00Z", createdBy: null, keys: 0, lastUsedAt: null };
  function renderDialog(props: Record<string, unknown> = {}) {
    return act(async () => root.render(createElement(AddAgentDialog, {
      orgId: "org-1", groups: [], canManageBilling: true, onClose: vi.fn(), onAdded: vi.fn(), ...props,
    } as never)));
  }
  const nameInput = () => document.querySelector<HTMLInputElement>('input[aria-label="Agent name"]')!;

  it("step 1 is a small window; Next makes an unfinished agent, step 2 its board, only Add agent finishes it", async () => {
    const onAdded = vi.fn();
    api.createAgent.mockResolvedValue(made);
    await renderDialog({ onAdded });
    expect(document.querySelector(".modal.is-wizard.is-compact")).not.toBeNull();
    await type(nameInput(), "  Writer ");
    await click(button("Next")!);
    await settle();
    expect(api.createAgent).toHaveBeenCalledWith("org-1", { name: "Writer", draft: true, access: "none" });
    expect(document.body.textContent).toContain("Board for Writer");
    expect(document.querySelector(".modal.is-wizard.is-compact")).toBeNull();
    expect(api.finishAgent).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    api.createAgentKey.mockResolvedValue({ ...tokenRow, id: "t9", name: "Writer token", token: "mcp_first_token" });
    await click(button("Add agent")!);
    await settle();
    expect(api.finishAgent).toHaveBeenCalledWith("org-1", "a2");
    // Its first token is made and shown to copy; the page opens once it's closed.
    expect(api.createAgentKey).toHaveBeenCalledTimes(1);
    expect(api.createAgentKey).toHaveBeenCalledWith("org-1", "a2", "Writer token", "v1");
    expect(document.body.textContent).toContain("mcp_first_token");
    expect(document.body.textContent).toContain("Writer is ready");
    expect(onAdded).not.toHaveBeenCalled();
    await click(button("Done")!);
    await settle();
    expect(onAdded).toHaveBeenCalledWith(expect.objectContaining({ userId: "a2" }));
    expect(api.removeAgent).not.toHaveBeenCalled();
  });

  it("when its token can't be made, the agent stays added and its page opens", async () => {
    const onAdded = vi.fn();
    api.createAgent.mockResolvedValue(made);
    api.createAgentKey.mockRejectedValue(new Error("offline"));
    await renderDialog({ onAdded });
    await type(nameInput(), "Writer");
    await click(button("Next")!);
    await settle();
    await click(button("Add agent")!);
    await settle();
    expect(onAdded).toHaveBeenCalledWith(expect.objectContaining({ userId: "a2" }));
    expect(api.removeAgent).not.toHaveBeenCalled();
  });

  it("the window grows smoothly into the board and shrinks back, and the board has no Set everything to", async () => {
    const calls: { el: Element; frames: Keyframe[] }[] = [];
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    const savedAnimate = proto.animate;
    const savedRect = proto.getBoundingClientRect;
    proto.animate = function (this: Element, frames: Keyframe[]) {
      calls.push({ el: this, frames });
      return { id: "", cancel() {}, addEventListener() {} };
    };
    proto.getBoundingClientRect = function (this: Element) {
      if (!this.classList.contains("modal")) return { width: 0, height: 0 };
      return this.classList.contains("is-compact") ? { width: 640, height: 404 } : { width: 1040, height: 760 };
    };
    try {
      api.createAgent.mockResolvedValue(made);
      await renderDialog();
      await type(nameInput(), "Writer");
      await click(button("Next")!);
      await settle();
      const modal = document.querySelector(".modal")!;
      const sizes = () => calls.filter((c) => c.el === modal).map((c) => c.frames);
      expect(sizes()).toEqual([[{ width: "640px", height: "404px" }, { width: "1040px", height: "760px" }]]);
      expect(calls.some((c) => c.el.classList.contains("group-wizard-body"))).toBe(true);
      expect(document.querySelector(".stub-board")!.getAttribute("data-hide-set")).toBe("true");
      await click(button("← Back")!);
      await settle();
      expect(sizes()[1]).toEqual([{ width: "1040px", height: "760px" }, { width: "640px", height: "404px" }]);
    } finally {
      proto.animate = savedAnimate;
      proto.getBoundingClientRect = savedRect;
    }
  });

  it("an empty name takes the suggested one, never a name the vault already has", async () => {
    api.createAgent.mockResolvedValue(made);
    await renderDialog({ takenNames: ["Agent Brown"] });
    const suggested = nameInput().placeholder;
    expect(suggested).toMatch(/^Agent \w+$/);
    expect(suggested).not.toBe("Agent Brown");
    await click(button("Next")!);
    await settle();
    expect(document.body.textContent).not.toContain("Give the agent a name");
    expect(api.createAgent).toHaveBeenCalledWith("org-1", { name: suggested, draft: true, access: "none" });
  });

  it("Enter and a click on Next together make one agent", async () => {
    let resolve!: (v: unknown) => void;
    api.createAgent.mockReturnValue(new Promise((r) => { resolve = r; }));
    await renderDialog();
    await type(nameInput(), "Writer");
    await act(async () => {
      nameInput().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      button("Next")!.click();
    });
    resolve(made);
    await settle();
    expect(api.createAgent).toHaveBeenCalledTimes(1);
  });

  it("a seat taken meanwhile is said at Add agent; closing then removes the unfinished agent", async () => {
    const onClose = vi.fn();
    api.createAgent.mockResolvedValue(made);
    api.finishAgent.mockRejectedValue(new ApiError(402, "agent_limit_reached", { error: "agent_limit_reached", code: "agent_limit_reached" }));
    await renderDialog({ onClose });
    await type(nameInput(), "Writer");
    await click(button("Next")!);
    await settle();
    await click(button("Add agent")!);
    await settle();
    expect(document.body.textContent).toContain("Your plan's agents are all in use. Upgrade to Team to add more.");
    await click(document.querySelector('[aria-label="Close"]')!);
    expect(api.removeAgent).toHaveBeenCalledWith("org-1", "a2");
    expect(onClose).toHaveBeenCalled();
  });

  it("if finishing fails the window stays open and says why", async () => {
    const onAdded = vi.fn();
    api.createAgent.mockResolvedValue(made);
    api.finishAgent.mockRejectedValue(new ApiError(404, "agent_not_found", { error: "agent_not_found", code: "agent_not_found" }));
    await renderDialog({ onAdded });
    await type(nameInput(), "Writer");
    await click(button("Next")!);
    await settle();
    await click(button("Add agent")!);
    await settle();
    expect(onAdded).not.toHaveBeenCalled();
    expect(document.querySelector(".auth-error")).not.toBeNull();
  });

  it("groups picked at step 1 go with it; Back can change the name and groups", async () => {
    api.createAgent.mockResolvedValue(made);
    const groups = [
      { id: "g1", name: "Content team", color: null, autoJoin: false, memberIds: [], grants: [] },
      { id: "g2", name: "Research", color: null, autoJoin: false, memberIds: [], grants: [] },
    ];
    await renderDialog({ groups });
    await type(nameInput(), "Writer");
    const box = (label: string) => [...document.querySelectorAll("label.group-picker-row")].find((l) => l.textContent?.includes(label))!.querySelector("input")!;
    await click(box("Content team"));
    await click(button("Next")!);
    await settle();
    expect(api.createAgent).toHaveBeenCalledWith("org-1", { name: "Writer", draft: true, groupIds: ["g1"] });
    await click(button("← Back")!);
    await type(nameInput(), "Writer 2");
    await click(box("Content team"));
    await click(box("Research"));
    await click(button("Next")!);
    await settle();
    expect(api.createAgent).toHaveBeenCalledTimes(1);
    expect(api.renameAgent).toHaveBeenCalledWith("org-1", "a2", "Writer 2");
    expect(api.addGroupMembers).toHaveBeenCalledWith("org-1", "g2", ["a2"]);
    expect(api.removeGroupMember).toHaveBeenCalledWith("org-1", "g1", "a2");
  });

  it("closing at step 2 removes the agent it made", async () => {
    const onClose = vi.fn();
    api.createAgent.mockResolvedValue(made);
    api.removeAgent.mockResolvedValue(undefined);
    await renderDialog({ onClose });
    await type(nameInput(), "Writer");
    await click(button("Next")!);
    await settle();
    await click(document.querySelector('[aria-label="Close"]')!);
    expect(api.removeAgent).toHaveBeenCalledWith("org-1", "a2");
    expect(onClose).toHaveBeenCalled();
  });

  it("a Free account's second agent is refused in plain words at step 1", async () => {
    api.createAgent.mockRejectedValue(new ApiError(402, "agent_limit_reached", { error: "agent_limit_reached", code: "agent_limit_reached" }));
    await renderDialog();
    await type(nameInput(), "Second");
    await click(button("Next")!);
    await settle();
    expect(document.body.textContent).toContain("Your plan's agents are all in use. Upgrade to Team to add more.");
    expect(document.body.textContent).not.toContain("Board for");
  });
});

describe("agents look like agents everywhere (#435)", () => {
  it("the Agent tag and robot face follow what the members list taught", async () => {
    const { rememberAgent, resetAvatarImages } = await import("../../lib/avatarIdentity");
    const { AgentTag } = await import("../AgentTag");
    const { Avatar } = await import("../Avatar");
    resetAvatarImages();
    await act(async () => root.render(createElement("div", null,
      createElement(Avatar, { label: "Bot", userId: "a9" }), createElement(AgentTag, { userId: "a9" }))));
    expect(host.querySelector(".member-agent-tag")).toBeNull();
    const before = host.querySelector(".avatar")!.innerHTML;
    await act(async () => rememberAgent("a9", true));
    expect(host.querySelector(".member-agent-tag")?.textContent).toBe("Agent");
    const robot = host.querySelector(".avatar")!.innerHTML;
    expect(robot).not.toBe(before);
    // Another agent gets another robot.
    await act(async () => { rememberAgent("a8", true); root.render(createElement(Avatar, { label: "Bot 2", userId: "a8" })); });
    expect(host.querySelector(".avatar")!.innerHTML).not.toBe(robot);
    resetAvatarImages();
  });
});
