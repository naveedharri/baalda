// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// The start pop-up, the empty vault and Getting started.
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({ files: [] as string[] }));
const syncAsked = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ipc", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  writeNote: async (path: string) => void disk.files.push(path),
  listChildren: async () => disk.files.map((p) => ({ name: p, path: p, kind: "file" })),
  getRecentVaults: async () => [],
}));

vi.mock("../../store", async (orig) => ({ ...((await orig()) as Record<string, unknown>), requestTurnOnSyncAfterAuth: syncAsked }));

import { EditorEmpty } from "../EditorPlaceholders";
import { GettingStarted, startGettingStarted } from "../onboarding/GettingStarted";
import { StartScreen } from "../onboarding/StartScreen";
import { forgetGettingStarted, readGettingStarted, updateGettingStarted } from "../../lib/gettingStarted";
import { VAULT_TEMPLATES } from "../../lib/vault/templates";
import { useStore } from "../../store";

const real = useStore.getState();
const vault = (path: string) => ({ path, name: path.slice(1), epoch: path });
const notes = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `n${i}.md`, title: `n${i}` }));
const set = (s: Record<string, unknown>) => useStore.setState(s as never);
const empty = { name: "", path: "", kind: "folder", children: [] };

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  disk.files = [];
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  set({
    ...real, vault: vault("/a"), tree: empty, titles: [], members: [], organizations: [], session: null,
    authStatus: "signed-out", syncEnabled: false, openFolderIsSynced: false, vaultVisibility: null, startChoice: false,
    openNoteByPath: vi.fn(async () => {}), refreshTitles: vi.fn(async () => {}),
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const render = (c: ComponentType) => act(async () => root.render(createElement(c)));
const change = (s: Record<string, unknown>) => act(async () => set(s));
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const $ = (sel: string) => document.querySelector<HTMLElement>(sel);
const all = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
const click = (el: HTMLElement | null | undefined) => act(async () => el?.click());
const done = (path: string) => readGettingStarted(path)?.done;

it("a step done in one vault is not ticked in the next", async () => {
  set({ titles: notes(5) });
  startGettingStarted();
  await render(GettingStarted);
  await change({ titles: notes(6) });
  expect(done("/a")).toEqual({ write: true });

  // The next vault opens while the store still holds the last one's titles
  // and members.
  set({ vault: vault("/b"), titles: [], members: [] });
  startGettingStarted();
  set({ vault: vault("/a"), titles: notes(6), members: [{ id: "1" }, { id: "2" }] });
  await render(GettingStarted);
  await change({ vault: vault("/b") });
  expect(done("/b")).toEqual({});
  await change({ titles: [] });
  expect(done("/b")).toEqual({});
  await change({ titles: notes(1) });
  expect(done("/b")).toEqual({ write: true });
});

it("teammates count only in a synced vault", async () => {
  startGettingStarted();
  await render(GettingStarted);
  await change({ members: [{ id: "1" }, { id: "2" }] });
  expect(done("/a")?.invite).toBeUndefined();
  await change({ syncEnabled: true });
  expect(done("/a")).toMatchObject({ sync: true, invite: true });
});

it("Turn on sync while signed out asks for this folder, or it would never run", async () => {
  startGettingStarted();
  const setAuthPrompt = vi.fn();
  set({ setAuthPrompt });
  await render(GettingStarted);
  await click(all(".gsp-go").find((b) => b.textContent === "Sign in to sync"));
  expect(syncAsked).toHaveBeenCalledWith(true, "/a");
  expect(setAuthPrompt).toHaveBeenCalledWith("sign-in");
});

it("Write a note ticks only when a note was made, and keeps what else was ticked", async () => {
  startGettingStarted();
  const createNoteIn = vi.fn(async (): Promise<string | null> => null);
  set({ createNoteIn });
  await render(GettingStarted);
  await click($(".gsp-go"));
  expect(done("/a")).toEqual({});
  createNoteIn.mockImplementation(async () => {
    updateGettingStarted("/a", (now) => ({ done: { ...now.done, ai: true } }));
    return "Untitled.md";
  });
  await click($(".gsp-go"));
  expect(done("/a")).toEqual({ ai: true, write: true });
  forgetGettingStarted("/a");
  expect(readGettingStarted("/a")).toBeNull();
});

const openTemplates = async () => {
  await render(StartScreen);
  await change({ startChoice: true });
  await click(all(".st-way")[1]);
  await settle();
};

it("a template is picked first, one at a time, then used", async () => {
  await openTemplates();
  const next = () => $(".st-next") as HTMLButtonElement | null;
  expect(next()?.disabled).toBe(true);
  await click(all(".st-tpl")[2]);
  await click(all(".st-tpl")[1]);
  expect(all(".st-tpl[aria-checked=true]").map((e) => e.querySelector("b")?.textContent)).toEqual([VAULT_TEMPLATES[1].title]);
  expect(disk.files).toEqual([]);
  await click(next());
  await settle();
  expect(disk.files).toContain(`${VAULT_TEMPLATES[1].folders[0].name}/AGENTS.md`);
  expect(useStore.getState().openNoteByPath).toHaveBeenCalledWith("Welcome.md");
  expect(useStore.getState().startChoice).toBe(false);
});

it("never writes over what an AI put in the vault meanwhile", async () => {
  await openTemplates();
  await click(all(".st-tpl")[0]);
  disk.files = ["AGENTS.md"];
  await click($(".st-next"));
  await settle();
  expect(disk.files).toEqual(["AGENTS.md"]);
  expect($(".st-error")?.textContent).toContain("already has something in it");
  expect(useStore.getState().startChoice).toBe(true);
});

it("Escape closes the start pop-up", async () => {
  await render(StartScreen);
  await change({ startChoice: true });
  expect(document.activeElement).toBe($(".st-card"));
  await act(async () => void $(".st-card")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(useStore.getState().startChoice).toBe(false);
});

it("an empty folder offers the ways to start, a team's vault still downloading does not", async () => {
  await render(EditorEmpty);
  await settle();
  expect(all(".ob-empty-card")).toHaveLength(3);
  await change({ openFolderIsSynced: true });
  expect(all(".ob-empty-card")).toHaveLength(0);
});

it("every template's first steps name folders it has", () => {
  for (const t of VAULT_TEMPLATES) {
    const names = t.folders.map((f) => f.name);
    for (const s of t.firstSteps) {
      for (const [, name] of s.matchAll(/\{([^}]+)\}/g)) expect(names, `${t.id}: ${s}`).toContain(name);
    }
  }
});
