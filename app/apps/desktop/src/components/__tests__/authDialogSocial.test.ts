// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// The sign-in card's Google/Microsoft buttons and the server's "no new password
// accounts" switch (#404).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthDialog } from "../AuthDialog";
import { useStore } from "../../store";

const methods = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../../store", async () => {
  const { create } = await import("zustand");
  return { useStore: create(() => ({})), isTurnOnSyncAfterAuthRequested: () => false };
});
vi.mock("../../lib/auth/authManager", () => ({
  authManager: { api: { getAuthMethods: async () => methods.current } },
}));
vi.mock("../../lib/prefs", () => ({ readServerChoice: () => "custom", writeServerChoice: vi.fn() }));
vi.mock("../../lib/rememberedEmail", () => ({ initialEmail: () => "", readRememberedEmail: () => "", rememberEmailAddress: vi.fn(), writeRememberEmail: vi.fn() }));
vi.mock("../../lib/rememberedPassword", () => ({ readRememberPassword: () => false, saveRememberedPassword: vi.fn(), writeRememberPassword: vi.fn() }));
vi.mock("../../lib/useRememberedPassword", () => ({ useRememberedPassword: () => ["", vi.fn()] }));

let root: Root;
const signInWithProvider = vi.fn();
const patch = (state: Record<string, unknown>) =>
  (useStore as unknown as { setState: (s: Record<string, unknown>) => void }).setState(state);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  signInWithProvider.mockReset();
  patch({
    serverUrl: "https://notes.example.com",
    authStatus: "signed-out",
    authError: null,
    pendingServerLink: null,
    invitePrompt: null,
    signIn: vi.fn(),
    signUp: vi.fn(),
    signInWithProvider,
  });
  root = createRoot(document.createElement("div"));
});
afterEach(() => act(() => root.unmount()));

const render = async (initialMode: "sign-in" | "sign-up" = "sign-in") => {
  await act(async () => root.render(createElement(AuthDialog, { onClose: vi.fn(), initialMode })));
};
const buttons = () => [...document.body.querySelectorAll("button")].map((b) => b.textContent?.trim() ?? "");
const button = (text: string) =>
  [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);

it("shows only the sign-ins the server offers, Google before Microsoft", async () => {
  methods.current = { emailPassword: true, passwordSignUp: true, google: true, microsoft: true };
  await render();
  const names = buttons().filter((t) => t.startsWith("Continue with"));
  expect(names).toEqual(["Continue with Google", "Continue with Microsoft"]);

  await act(async () => root.unmount());
  root = createRoot(document.createElement("div"));
  methods.current = { emailPassword: true, passwordSignUp: true, google: false, microsoft: true };
  await render();
  expect(buttons().filter((t) => t.startsWith("Continue with"))).toEqual(["Continue with Microsoft"]);
});

it("Continue with ChatGPT comes last, and runs the ChatGPT flow", async () => {
  methods.current = { emailPassword: true, passwordSignUp: true, google: true, microsoft: true, chatgpt: true };
  signInWithProvider.mockResolvedValue(undefined);
  await render();
  expect(buttons().filter((t) => t.startsWith("Continue with"))).toEqual([
    "Continue with Google",
    "Continue with Microsoft",
    "Continue with ChatGPT",
  ]);
  const tagged = [...document.body.querySelectorAll("[data-oai-siwc-button]")].map((b) => b.textContent?.trim());
  expect(tagged).toEqual(["Continue with ChatGPT"]);
  await act(async () => button("Continue with ChatGPT")!.click());
  expect(signInWithProvider).toHaveBeenCalledWith("chatgpt");
});

it("Continue with Microsoft runs the Microsoft flow", async () => {
  methods.current = { emailPassword: true, passwordSignUp: true, google: true, microsoft: true };
  signInWithProvider.mockResolvedValue(undefined);
  await render();
  await act(async () => button("Continue with Microsoft")!.click());
  expect(signInWithProvider).toHaveBeenCalledWith("microsoft");
});

it("says why a refused Microsoft sign-in didn't go through", async () => {
  methods.current = { emailPassword: true, passwordSignUp: true, microsoft: true };
  signInWithProvider.mockRejectedValue(new Error("Sign-in failed: account_not_linked"));
  await render();
  await act(async () => button("Continue with Microsoft")!.click());
  expect((useStore.getState() as { authError: string }).authError).toBe(
    "This email already has a Baalda account. Sign in the way you did before.",
  );
});

it("with new password accounts off: no Sign up tab, and a card opened on sign-up shows sign-in", async () => {
  methods.current = { emailPassword: true, passwordSignUp: false, microsoft: true };
  await render("sign-up");
  expect(button("Sign up")).toBeUndefined();
  expect(button("Create account")).toBeUndefined();
  expect(button("Sign in")).toBeDefined();
  expect(document.body.textContent).toContain("New here? Use Continue with Microsoft.");
});

it("an older server that never says keeps the way to create an account", async () => {
  methods.current = { emailPassword: true, google: true };
  await render();
  // The redesigned card (onboarding direction 1) switches with a "Create
  // account" link under the form instead of a Sign up tab.
  expect(button("Create account")).toBeDefined();
  expect(document.body.textContent).not.toContain("New here?");
});