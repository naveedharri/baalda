// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// Getting started for every vault this app makes, and for someone who used
// Baalda before it existed: a local vault with notes, never synced, by a person
// with no vault on Baalda at all. "Hide for good" ends the list in that vault only.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({
  config: null as string | null | Error,
  vaults: [] as unknown[] | Error,
  known: [] as unknown[],
  orgCalls: 0,
  mcp: { tokens: [] as unknown[], connectors: [] as unknown[] },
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
            listMcpConnections: async () => env.mcp,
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

import { EXISTING_OFFER_DELAY_MS, GettingStarted, NEW_VAULT_LIST_DELAY_MS, offerExistingVaultList, offerNewVaultList, startGettingStarted } from "../onboarding/GettingStarted";
import { AI_CONNECT, existingListsOff, markMadeHere, readGettingStarted, updateGettingStarted } from "../../lib/gettingStarted";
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
  Object.assign(env, { config: null, vaults: [], known: [], orgCalls: 0, mcp: { tokens: [], connectors: [] } });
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
  localStorage.setItem("context.orgVaults", JSON.stringify({ o1: "/old" }));
  await act(async () => set({ syncEnabled: true, authStatus: "signed-in", session: { user: { id: "me" }, activeOrganizationId: "o1" } }));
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

it("Hide for good ends the list in that vault only: every other vault, new or old, still gets its own", async () => {
  set({ vault: vault("/new") });
  startGettingStarted();
  await act(async () => root.render(createElement(GettingStarted)));
  await act(async () => (document.querySelector(".gsp-link") as HTMLElement).click());
  expect(list("/new")?.open).toBe(false);
  // Never again in this vault…
  startGettingStarted();
  expect(list("/new")?.open).toBe(false);
  // …while a vault made later gets its own,
  markMadeHere("/later");
  await act(async () => set({ vault: vault("/later") }));
  expect(offerNewVaultList("/later")).toBe(true);
  // and an old local vault is still offered one.
  await act(async () => set({ vault: vault("/old") }));
  expect(await offerExistingVaultList("/old")).toBe(true);
});

it("Hide for good in an old local vault's list ends it there only", async () => {
  expect(await offerExistingVaultList("/old")).toBe(true);
  await act(async () => root.render(createElement(GettingStarted)));
  await act(async () => (document.querySelector(".gsp-link") as HTMLElement).click());
  expect(list()?.open).toBe(false);
  expect(existingListsOff()).toBe(false);
  expect(await offerExistingVaultList("/old")).toBe(false);
  await act(async () => set({ vault: vault("/other") }));
  expect(await offerExistingVaultList("/other")).toBe(true);
});

it("the X only folds the list away: the pill stays and other vaults still get theirs", async () => {
  set({ vault: vault("/new") });
  startGettingStarted();
  await act(async () => root.render(createElement(GettingStarted)));
  await act(async () => (document.querySelector(".gs-pill") as HTMLElement).click());
  expect(list("/new")).toMatchObject({ open: true, folded: true });
  expect(document.querySelector(".gs-pill")).not.toBeNull();
});

it("a computer where Hide for good once ended every list (an earlier test build) gives new vaults theirs again", async () => {
  localStorage.setItem("baalda.gettingStarted.off", "1");
  markMadeHere("/fresh");
  set({ vault: vault("/fresh") });
  expect(offerNewVaultList("/fresh")).toBe(true);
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

it("a vault this app just made gets the new-vault list, never the old-vault one, even when its start pop-up was closed", async () => {
  // Signed out, the start already gone through on this computer: a new vault
  // still asks how to start, and once its pop-up is closed its notes are there.
  localStorage.setItem(ONBOARDING_SEEN_KEY, "1");
  const made = await createVaultWithStart("/root", "Second");
  // The pop-up comes with the vault as it opens.
  await act(async () => useStore.getState().setVault(vault("/root/Second") as never));
  expect(useStore.getState().startChoice).toBe(true);
  expect(made.path).toBe("/root/Second");
  vi.useFakeTimers();
  await act(async () => root.render(createElement(GettingStarted)));
  const starters = Array.from({ length: 20 }, (_, i) => ({ path: `S${i}.md`, title: `S${i}` }));
  await act(async () => set({ vault: vault("/root/Second"), tree: withNotes, titles: starters, startChoice: false }));
  await act(async () => { vi.advanceTimersByTime(EXISTING_OFFER_DELAY_MS + 1000); });
  vi.useRealTimers();
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  // Its starter notes count as the first note.
  expect(list("/root/Second")).toMatchObject({ open: true, baseNotes: 20, needsSync: true, ai: false, done: { write: true } });
  expect(list("/root/Second")?.kind).toBeUndefined();
  expect(await offerExistingVaultList("/root/Second")).toBe(false);
  expect(document.querySelector(".gs-pill")?.textContent).toContain("Get started");
  expect(document.querySelector(".gs-pill-count")?.textContent).toBe("1/4");
  // A folder that was there before (opened, not made) still gets the old-vault one.
  set({ vault: vault("/old"), openFolderIsSynced: false });
  expect(await offerExistingVaultList("/old")).toBe(true);
});

it("every new vault gets its own list, started once its notes stop arriving, so starter notes never tick the first step", async () => {
  vi.useFakeTimers();
  markMadeHere("/n1");
  await act(async () => root.render(createElement(GettingStarted)));
  const notes = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `N${i}.md`, title: `N${i}` }));
  await act(async () => set({ vault: vault("/n1"), tree: withNotes, titles: notes(3) }));
  // Notes still landing: the wait starts over each time.
  for (const n of [8, 14, 20]) {
    await act(async () => { vi.advanceTimersByTime(NEW_VAULT_LIST_DELAY_MS - 200); });
    expect(list("/n1")).toBeNull();
    await act(async () => set({ titles: notes(n) }));
  }
  await act(async () => { vi.advanceTimersByTime(NEW_VAULT_LIST_DELAY_MS + 50); });
  expect(list("/n1")).toMatchObject({ open: true, baseNotes: 20, done: {} });
  // A note written now does tick it.
  await act(async () => set({ titles: notes(21) }));
  expect(list("/n1")?.done.write).toBe(true);
  // The next vault made starts from zero again.
  markMadeHere("/n2");
  await act(async () => set({ vault: vault("/n2"), tree: withNotes, titles: notes(20) }));
  await act(async () => { vi.advanceTimersByTime(NEW_VAULT_LIST_DELAY_MS + 50); });
  expect(list("/n2")).toMatchObject({ open: true, baseNotes: 20, done: {} });
  expect(list("/n1")?.done.write).toBe(true);
});

it("a new vault that syncs leaves the sync step out; one signed in but local keeps it", async () => {
  markMadeHere("/s1");
  set({ vault: vault("/s1"), authStatus: "signed-in", syncEnabled: true, openFolderIsSynced: true });
  expect(offerNewVaultList("/s1")).toBe(true);
  expect(list("/s1")?.needsSync).toBe(false);
  markMadeHere("/s2");
  set({ vault: vault("/s2"), syncEnabled: false, openFolderIsSynced: false });
  expect(offerNewVaultList("/s2")).toBe(true);
  expect(list("/s2")?.needsSync).toBe(true);
});

it("never in a vault opened or joined (not made here), while the start pop-up is up, while empty, or where a list already is", async () => {
  set({ vault: vault("/joined"), authStatus: "signed-in", syncEnabled: true, openFolderIsSynced: true });
  expect(offerNewVaultList("/joined")).toBe(false);
  markMadeHere("/m");
  set({ vault: vault("/m"), syncEnabled: false, openFolderIsSynced: false, startChoice: true });
  expect(offerNewVaultList("/m")).toBe(false);
  set({ startChoice: false, tree: empty, titles: [] });
  expect(offerNewVaultList("/m")).toBe(false);
  set({ tree: withNotes, titles: [] });
  expect(offerNewVaultList("/m")).toBe(false);
  set({ titles: [{ path: "Plan.md", title: "Plan" }] });
  // Another vault is open now: nothing written for /m.
  set({ vault: vault("/elsewhere") });
  expect(offerNewVaultList("/m")).toBe(false);
  set({ vault: vault("/m") });
  // The start pop-up's own list (an AI built it) is kept as it is.
  startGettingStarted({ ai: true });
  expect(offerNewVaultList("/m")).toBe(false);
  expect(list("/m")).toMatchObject({ ai: true, done: { ai: true } });
});

it("Connect your AI ticks when an AI app signed in to the vault itself (a connector, no token)", async () => {
  localStorage.setItem("context.orgVaults", JSON.stringify({ oT: "/team" }));
  set({ vault: vault("/team"), authStatus: "signed-in", openFolderIsSynced: true, syncEnabled: true, session: { user: { id: "me" }, activeOrganizationId: "oT" } });
  startGettingStarted();
  await act(async () => root.render(createElement(GettingStarted)));
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(list("/team")?.done.ai).toBeUndefined();
  // Claude added Baalda from its own settings; the app sees it next time it comes to the front.
  env.mcp = { tokens: [], connectors: [{ name: "Claude", connectedAt: "2026-12-19T10:00:00.000Z" }] };
  await act(async () => { window.dispatchEvent(new Event("focus")); await new Promise((r) => setTimeout(r, 20)); });
  expect(list("/team")?.done.ai).toBe(true);
});

it("an older server that names no connectors ticks only on a token", async () => {
  localStorage.setItem("context.orgVaults", JSON.stringify({ oT2: "/team2" }));
  set({ vault: vault("/team2"), authStatus: "signed-in", openFolderIsSynced: true, syncEnabled: true, session: { user: { id: "me" }, activeOrganizationId: "oT2" } });
  startGettingStarted();
  env.mcp = { tokens: [] } as never;
  await act(async () => root.render(createElement(GettingStarted)));
  await act(async () => { window.dispatchEvent(new Event("focus")); await new Promise((r) => setTimeout(r, 20)); });
  expect(list("/team2")?.done.ai).toBeUndefined();
  env.mcp = { tokens: [{ id: "t1" }] } as never;
  await act(async () => { window.dispatchEvent(new Event("focus")); await new Promise((r) => setTimeout(r, 20)); });
  expect(list("/team2")?.done.ai).toBe(true);
});

it("in a vault on this computer only, another vault's token or connector never ticks Connect your AI", async () => {
  set({ vault: vault("/local"), authStatus: "signed-in", openFolderIsSynced: false, syncEnabled: false });
  env.mcp = { tokens: [{ id: "t-other" }], connectors: [{ name: "Claude", connectedAt: "2026-12-19T10:00:00.000Z" }] };
  startGettingStarted();
  await act(async () => root.render(createElement(GettingStarted)));
  await act(async () => { window.dispatchEvent(new Event("focus")); await new Promise((r) => setTimeout(r, 20)); });
  // A token made from settings while this local vault is open is another vault's too.
  await act(async () => { window.dispatchEvent(new Event(AI_CONNECT)); await new Promise((r) => setTimeout(r, 20)); });
  expect(list("/local")?.done.ai).toBeUndefined();
  // Once it syncs, the server's answer is about this vault.
  localStorage.setItem("context.orgVaults", JSON.stringify({ oL: "/local" }));
  await act(async () => { set({ syncEnabled: true, openFolderIsSynced: true, session: { user: { id: "me" }, activeOrganizationId: "oL" } }); await new Promise((r) => setTimeout(r, 20)); });
  expect(list("/local")?.done.ai).toBe(true);
});

it("right after opening another folder, the last vault's sync, people and AI never tick steps here", async () => {
  const me = { id: "me" };
  // Vault B (this computer only) has a list waiting on sync.
  set({ vault: vault("/b"), authStatus: "signed-in", syncEnabled: false, openFolderIsSynced: false, titles: [], tree: { name: "", path: "", kind: "folder", children: [] } });
  startGettingStarted();
  expect(list("/b")?.needsSync).toBe(true);
  // Vault A syncs, has a teammate and an invite out, and an AI connected.
  localStorage.setItem("context.orgVaults", JSON.stringify({ orgA: "/a" }));
  env.mcp = { tokens: [{ id: "tA" }], connectors: [] };
  set({
    vault: vault("/a"), syncEnabled: true, openFolderIsSynced: true,
    session: { user: me, activeOrganizationId: "orgA" },
    members: [{ organizationId: "orgA", userId: "me", role: "owner" }, { organizationId: "orgA", userId: "sam", role: "member" }],
    pendingInvitations: [{ id: "i1", organizationId: "orgA", email: "x@y.z", role: "member", status: "pending" }],
  });
  await act(async () => root.render(createElement(GettingStarted)));
  // Opening B: the folder's own announcement lands first; the store still says A syncs.
  await act(async () => { set({ vault: vault("/b") }); await new Promise((r) => setTimeout(r, 20)); });
  await act(async () => { window.dispatchEvent(new Event("focus")); window.dispatchEvent(new Event(AI_CONNECT)); await new Promise((r) => setTimeout(r, 20)); });
  expect(list("/b")?.done).toEqual({});
  // Then the switch lands: sync off.
  await act(async () => { set({ syncEnabled: false, openFolderIsSynced: false }); await new Promise((r) => setTimeout(r, 20)); });
  expect(list("/b")?.done).toEqual({});
  // B turns on sync as its own vault: only now does the sync step tick; nobody
  // has been invited to B, and the AI answer is now about B.
  env.mcp = { tokens: [], connectors: [] };
  await act(async () => {
    localStorage.setItem("context.orgVaults", JSON.stringify({ orgA: "/a", orgB: "/b" }));
    set({ session: { user: me, activeOrganizationId: "orgB" }, members: [{ organizationId: "orgB", userId: "me", role: "owner" }], pendingInvitations: [], syncEnabled: true });
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(list("/b")?.done).toEqual({ sync: true });
});

it("an invite waiting in another vault never ticks this vault's invite step", async () => {
  localStorage.setItem("context.orgVaults", JSON.stringify({ orgB: "/b" }));
  set({
    vault: vault("/b"), authStatus: "signed-in", syncEnabled: true, openFolderIsSynced: true,
    session: { user: { id: "me" }, activeOrganizationId: "orgB" },
    members: [{ organizationId: "orgB", userId: "me", role: "owner" }],
    // Not yet re-read after the switch: still the last vault's invitations.
    pendingInvitations: [{ id: "i1", organizationId: "orgA", email: "x@y.z", role: "member", status: "pending" }],
  });
  startGettingStarted();
  await act(async () => root.render(createElement(GettingStarted)));
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(list("/b")?.done.invite).toBeUndefined();
  await act(async () => { set({ pendingInvitations: [{ id: "i2", organizationId: "orgB", email: "x@y.z", role: "member", status: "pending" }] }); await new Promise((r) => setTimeout(r, 20)); });
  expect(list("/b")?.done.invite).toBe(true);
});

it("a vault someone else owns never gets the new-vault list, even in a folder this app once made", async () => {
  markMadeHere("/shared");
  localStorage.setItem("context.orgVaults", JSON.stringify({ oS: "/shared" }));
  set({
    vault: vault("/shared"), authStatus: "signed-in", syncEnabled: true, openFolderIsSynced: true,
    session: { user: { id: "me" }, activeOrganizationId: "oS" },
    members: [{ organizationId: "oS", userId: "boss", role: "owner" }, { organizationId: "oS", userId: "me", role: "member" }],
  });
  expect(offerNewVaultList("/shared")).toBe(false);
  // Their own new synced vault does.
  set({ members: [{ organizationId: "oS", userId: "me", role: "owner" }] });
  expect(offerNewVaultList("/shared")).toBe(true);
});
