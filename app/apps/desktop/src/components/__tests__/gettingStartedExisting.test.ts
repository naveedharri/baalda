// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// Getting started for someone who used Baalda before it existed: a local vault
// with notes, never synced, by a person with no vault on Baalda at all.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({
  config: null as string | null | Error,
  vaults: [] as unknown[] | Error,
  known: [] as unknown[],
  orgCalls: 0,
}));
vi.mock("../../lib/ipc", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  createVault: async (parent: string, name: string) => ({ path: parent + "/" + name, name, epoch: parent + "/" + name }),
  getRecentVaults: async () => [],
  getVaultConfig: async () => {
    if (env.config instanceof Error) throw env.config;
    return env.config;
  },
}));
vi.mock("../../lib/auth/authManager", async (orig) => {
  const mod = (await orig()) as { authManager: Record<string, unknown> };
  return {
    ...mod,
    authManager: new Proxy(mod.authManager, {
      get(t, k) {
        if (k === "api") {
          return {
            listOrganizations: async () => {
              env.orgCalls++;
              if (env.vaults instanceof Error) throw env.vaults;
              return env.vaults;
            },
            listMcpConnections: async () => ({ tokens: [] }),
          };
        }
        return Reflect.get(t, k);
      },
    }),
  };
});
vi.mock("../../store", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  readKnownVaults: () => env.known,
}));

import { EXISTING_OFFER_DELAY_MS, GettingStarted, offerExistingVaultList, startGettingStarted } from "../onboarding/GettingStarted";
import { existingListsOff, readGettingStarted, updateGettingStarted } from "../../lib/gettingStarted";
import { createVaultWithStart, ONBOARDING_SEEN_KEY, useStore } from "../../store";

const real = useStore.getState();
const vault = (path: string) => ({ path, name: path.slice(1), epoch: path });
const withNotes = { name: "", path: "", kind: "folder", children: [{ name: "Plan.md", path: "Plan.md", kind: "file" }] };
const empty = { name: "", path: "", kind: "folder", children: [] };
const set = (s: Record<string, unknown>) => useStore.setState(s as never);

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  Object.assign(env, { config: null, vaults: [], known: [], orgCalls: 0 });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  set({
    ...real, vault: vault("/old"), tree: withNotes, titles: [{ path: "Plan.md", title: "Plan" }], members: [], organizations: [],
    session: null, authStatus: "signed-out", syncEnabled: false, turningOnSync: false, openFolderIsSynced: false, startChoice: false,
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  host.remove();
});

const list = (p = "/old") => readGettingStarted(p);

it("a local vault with notes, never synced, gets the list with its first step done and sync next", async () => {
  expect(await offerExistingVaultList("/old")).toBe(true);
  expect(list()).toMatchObject({ open: true, kind: "existing", needsSync: true, ai: false, done: { write: true } });
  await act(async () => root.render(createElement(GettingStarted)));
  expect(document.querySelector(".gs-pill")?.textContent).toContain("Next steps");
  expect(document.querySelector(".gs-pill-count")?.textContent).toBe("1/4");
  expect(document.querySelector(".gsp-title")?.textContent).toBe("Get more from Baalda");
  expect(document.querySelector(".gsp-note")?.textContent).toBe("Right now your notes are only on this computer.");
  expect(document.querySelector(".gsp-step.is-next b")?.textContent).toBe("Turn on sync");
  expect(document.querySelector(".gsp-step.is-next .gsp-go")?.textContent).toBe("Sign in to sync");
  // Synced: the line about this computer goes.
  await act(async () => set({ syncEnabled: true }));
  expect(document.querySelector(".gsp-note")).toBeNull();
});

it("never in a synced vault, one made local only, or one synced under an older version", async () => {
  set({ openFolderIsSynced: true });
  expect(await offerExistingVaultList("/old")).toBe(false);
  set({ openFolderIsSynced: null });
  expect(await offerExistingVaultList("/old")).toBe(false);
  set({ openFolderIsSynced: false, syncEnabled: true });
  expect(await offerExistingVaultList("/old")).toBe(false);
  set({ syncEnabled: false, turningOnSync: true });
  expect(await offerExistingVaultList("/old")).toBe(false);
  set({ turningOnSync: false });
  for (const config of [
    JSON.stringify({ unsyncedAt: "2026-01-01T00:00:00Z", unsyncedFrom: "org1" }),
    JSON.stringify({ serverVaultId: "v1", docs: {} }),
    JSON.stringify({ organizationId: "org1", serverVaultId: "v1" }),
  ]) {
    env.config = config;
    expect(await offerExistingVaultList("/old")).toBe(false);
  }
  env.config = new Error("unreadable");
  expect(await offerExistingVaultList("/old")).toBe(false);
  expect(list()).toBeNull();
  // A plain local config (no vault named) is fine.
  env.config = JSON.stringify({ spellings: {} });
  expect(await offerExistingVaultList("/old")).toBe(true);
});

it("never for someone who already has a vault on Baalda, alone or with a team, and never asks again", async () => {
  set({ authStatus: "signed-in" });
  env.vaults = new Error("offline");
  expect(await offerExistingVaultList("/old")).toBe(false);
  expect(existingListsOff()).toBe(false);
  env.vaults = [];
  set({ vault: vault("/solo") });
  expect(await offerExistingVaultList("/solo")).toBe(true);
  set({ vault: vault("/old") });
  env.vaults = [{ id: "o1", name: "Team", slug: "team" }];
  expect(await offerExistingVaultList("/old")).toBe(false);
  expect(list()).toBeNull();
  expect(existingListsOff()).toBe(true);
  const asked = env.orgCalls;
  expect(await offerExistingVaultList("/old")).toBe(false);
  expect(env.orgCalls).toBe(asked);
});

it("signed out: never on a computer that knows a vault of theirs on Baalda", async () => {
  env.known = [{ id: "o1", name: "Team" }];
  expect(await offerExistingVaultList("/old")).toBe(false);
  expect(env.orgCalls).toBe(0);
  expect(existingListsOff()).toBe(true);
});

it("never in an empty vault, while the start pop-up is up, or where a list already is", async () => {
  set({ tree: empty });
  expect(await offerExistingVaultList("/old")).toBe(false);
  // Folders or files but no note: nothing says a note was ever written.
  set({ tree: withNotes, titles: [] });
  expect(await offerExistingVaultList("/old")).toBe(false);
  set({ titles: [{ path: "Plan.md", title: "Plan" }] });
  set({ tree: withNotes, startChoice: true });
  expect(await offerExistingVaultList("/old")).toBe(false);
  set({ startChoice: false, authStatus: "unknown" });
  expect(await offerExistingVaultList("/old")).toBe(false);
  set({ authStatus: "signed-out" });
  // A new person's list, hidden for good, stays hidden.
  startGettingStarted();
  updateGettingStarted("/old", () => ({ open: false }));
  expect(await offerExistingVaultList("/old")).toBe(false);
  expect(list()).toMatchObject({ open: false });
  expect(list()?.kind).toBeUndefined();
});

it("Hide for good stops it in every other such vault; a new person's list doesn't", async () => {
  set({ vault: vault("/new") });
  startGettingStarted();
  await act(async () => root.render(createElement(GettingStarted)));
  (document.querySelector(".gsp-link") as HTMLElement).click();
  expect(existingListsOff()).toBe(false);

  await act(async () => set({ vault: vault("/old") }));
  expect(await offerExistingVaultList("/old")).toBe(true);
  await act(async () => set({ vault: vault("/old2") }));
  await act(async () => set({ vault: vault("/old") }));
  await act(async () => (document.querySelector(".gsp-link") as HTMLElement).click());
  expect(list()?.open).toBe(false);
  expect(existingListsOff()).toBe(true);
  set({ vault: vault("/other") });
  expect(await offerExistingVaultList("/other")).toBe(false);
});

it("offered on its own a few seconds after the vault is on screen, not for a vault already left", async () => {
  vi.useFakeTimers();
  await act(async () => root.render(createElement(GettingStarted)));
  await act(async () => { vi.advanceTimersByTime(EXISTING_OFFER_DELAY_MS - 500); });
  expect(list()).toBeNull();
  await act(async () => set({ vault: vault("/next") }));
  await act(async () => { vi.advanceTimersByTime(EXISTING_OFFER_DELAY_MS + 100); });
  vi.useRealTimers();
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(list()).toBeNull();
  expect(list("/next")).toMatchObject({ kind: "existing" });
  expect(document.querySelector(".gsp-title")?.textContent).toBe("Get more from Baalda");
});

it("a vault this app just made never gets it, even when it skipped the start pop-up and holds starter notes", async () => {
  // Signed out, the start already gone through on this computer, no vault known:
  // a second New vault gets the starter notes straight away.
  localStorage.setItem(ONBOARDING_SEEN_KEY, "1");
  const made = await createVaultWithStart("/root", "Second");
  expect(made.path).toBe("/root/Second");
  vi.useFakeTimers();
  await act(async () => root.render(createElement(GettingStarted)));
  await act(async () => set({ vault: vault("/root/Second"), tree: withNotes, titles: [{ path: "Welcome.md", title: "Welcome" }], startChoice: false }));
  await act(async () => { vi.advanceTimersByTime(EXISTING_OFFER_DELAY_MS + 1000); });
  vi.useRealTimers();
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(list("/root/Second")).toBeNull();
  expect(await offerExistingVaultList("/root/Second")).toBe(false);
  expect(document.querySelector(".gs-pill")).toBeNull();
  // A folder that was there before (opened, not made) still gets it.
  set({ vault: vault("/old") });
  expect(await offerExistingVaultList("/old")).toBe(true);
});
