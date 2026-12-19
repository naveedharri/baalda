// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// The sign-in card's server step: a check left behind never switches the
// server, the managed server clears the "Connected to" chip, and Join keeps
// the way to a team's own server.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthDialog } from "../AuthDialog";
import { useStore } from "../../store";

const health = vi.hoisted(() => ({ next: null as null | { resolve: () => void; reject: (e: Error) => void } }));
vi.mock("../../store", async () => {
  const { create } = await import("zustand");
  return { useStore: create(() => ({})), isTurnOnSyncAfterAuthRequested: () => false };
});
vi.mock("../../lib/auth/authManager", () => ({
  authManager: {
    api: {
      getAuthMethods: async () => ({ emailPassword: true, passwordSignUp: true }),
      health: () => new Promise<void>((resolve, reject) => { health.next = { resolve, reject }; }),
    },
  },
}));
vi.mock("../../lib/prefs", () => ({ readServerChoice: () => "custom", writeServerChoice: vi.fn() }));
vi.mock("../../lib/rememberedEmail", () => ({ initialEmail: () => "", readRememberedEmail: () => "", rememberEmailAddress: vi.fn(), writeRememberEmail: vi.fn() }));
vi.mock("../../lib/rememberedPassword", () => ({ readRememberPassword: () => false, saveRememberedPassword: vi.fn(), writeRememberPassword: vi.fn() }));
vi.mock("../../lib/useRememberedPassword", () => ({ useRememberedPassword: () => ["", vi.fn()] }));

let root: Root;
const setServerUrl = vi.fn(async (url: string) => patch({ serverUrl: url }));
const patch = (state: Record<string, unknown>) =>
  (useStore as unknown as { setState: (s: Record<string, unknown>) => void }).setState(state);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setServerUrl.mockClear();
  health.next = null;
  patch({
    serverUrl: "https://notes.example.com",
    authStatus: "signed-out",
    authError: null,
    pendingServerLink: null,
    invitePrompt: null,
    signIn: vi.fn(),
    signUp: vi.fn(),
    signInWithProvider: vi.fn(),
    setServerUrl,
    clearServerLink: vi.fn(),
  });
  root = createRoot(document.createElement("div"));
});
afterEach(() => act(() => root.unmount()));

const render = async (context?: { kind: "join" }) => {
  await act(async () => root.render(createElement(AuthDialog, { onClose: vi.fn(), initialMode: "sign-in", context } as never)));
};
const button = (text: string) =>
  [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
const typeAddress = async (value: string) => {
  const input = document.body.querySelector<HTMLInputElement>('input[aria-label="Server address"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.form!.requestSubmit());
};

it("Back during a slow check leaves the server alone when the check comes back", async () => {
  await render();
  await act(async () => button("Change")!.click());
  await typeAddress("slow.example.org");
  expect(health.next).not.toBeNull();
  await act(async () => document.body.querySelector<HTMLButtonElement>('button[aria-label="Back to sign in"]')!.click());
  await act(async () => health.next!.resolve());
  expect(setServerUrl).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain("Connected to slow.example.org");
});

it("the managed server clears the Connected to chip of the server before it", async () => {
  await render();
  await act(async () => button("Change")!.click());
  await typeAddress("team.example.org");
  await act(async () => health.next!.resolve());
  expect(document.body.textContent).toContain("Connected to team.example.org");
  await act(async () => button("Change")!.click());
  const managed = [...document.body.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Use "))!;
  await act(async () => managed.click());
  expect(document.body.textContent).not.toContain("Connected to team.example.org");
});

it("Join with a code still offers the way to a team's own server", async () => {
  await render({ kind: "join" });
  expect(button("Change") ?? button("Use a self-hosted server")).toBeDefined();
});

it("the address is selected once when the server step opens, not again on every redraw", async () => {
  const select = vi.spyOn(HTMLInputElement.prototype, "select");
  try {
    await render();
    await act(async () => button("Change")!.click());
    expect(select).toHaveBeenCalledTimes(1);
    // A failed check redraws the step with its message, the address unchanged.
    await act(async () => document.body.querySelector<HTMLInputElement>('input[aria-label="Server address"]')!.form!.requestSubmit());
    await act(async () => health.next!.reject(new Error("offline")));
    patch({ authError: null, invitePrompt: null });
    await act(async () => patch({ pendingServerLink: null }));
    expect(select).toHaveBeenCalledTimes(1);
    // Back, then Change again: a new visit selects it again.
    await act(async () => document.body.querySelector<HTMLButtonElement>('button[aria-label="Back to sign in"]')!.click());
    await act(async () => button("Change")!.click());
    expect(select).toHaveBeenCalledTimes(2);
  } finally {
    select.mockRestore();
  }
});
