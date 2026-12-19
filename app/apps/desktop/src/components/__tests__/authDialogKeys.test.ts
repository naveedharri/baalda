// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// The sign-in card's keys and focus: Escape steps back before it closes,
// and flipping to sign in puts the cursor in the email box.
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
      getAuthMethods: async () => ({ emailPassword: true, passwordSignUp: true, passwordReset: true }),
      health: () => new Promise<void>((resolve, reject) => { health.next = { resolve, reject }; }),
    },
  },
}));
vi.mock("../../lib/prefs", () => ({ readServerChoice: () => "custom", writeServerChoice: vi.fn() }));
vi.mock("../../lib/rememberedEmail", () => ({ initialEmail: () => "", readRememberedEmail: () => "", rememberEmailAddress: vi.fn(), writeRememberEmail: vi.fn() }));
vi.mock("../../lib/rememberedPassword", () => ({ readRememberPassword: () => false, saveRememberedPassword: vi.fn(), writeRememberPassword: vi.fn() }));
vi.mock("../../lib/useRememberedPassword", () => ({ useRememberedPassword: () => ["", vi.fn()] }));

let root: Root;
const onClose = vi.fn();
const patch = (state: Record<string, unknown>) =>
  (useStore as unknown as { setState: (s: Record<string, unknown>) => void }).setState(state);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  onClose.mockClear();
  patch({
    serverUrl: "https://notes.example.com",
    authStatus: "signed-out",
    authError: null,
    pendingServerLink: null,
    invitePrompt: null,
    signIn: vi.fn(),
    signUp: vi.fn(),
    signInWithProvider: vi.fn(),
    setServerUrl: vi.fn(),
    clearServerLink: vi.fn(),
  });
  root = createRoot(document.createElement("div"));
});
afterEach(() => act(() => root.unmount()));

const render = async (initialMode: "sign-in" | "sign-up" = "sign-in") => {
  await act(async () => root.render(createElement(AuthDialog, { onClose, initialMode } as never)));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};
const button = (text: string) =>
  [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
const escape = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
const q = (sel: string) => document.body.querySelector<HTMLElement>(sel);

it("Escape on the server step goes back to sign in, not out of the card", async () => {
  await render();
  await act(async () => button("Change")!.click());
  expect(q('input[aria-label="Server address"]')).not.toBeNull();
  await escape();
  await act(async () => { await new Promise((r) => setTimeout(r, 250)); });
  expect(onClose).not.toHaveBeenCalled();
  expect(q('input[aria-label="Server address"]')).toBeNull();
  expect(q('input[aria-label="Email"]')).not.toBeNull();
  await escape();
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("Escape on the reset form goes back to sign in", async () => {
  await render();
  await act(async () => button("Forgot password?")!.click());
  expect(q("#ad-title")?.textContent).toBe("Reset your password");
  await escape();
  expect(onClose).not.toHaveBeenCalled();
  expect(q("#ad-title")?.textContent).toBe("Sign in to Baalda");
});

it("flipping from sign up to sign in puts the cursor in the email box", async () => {
  await render("sign-up");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Name");
  await act(async () => button("Sign in")!.click());
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Email");
});
