// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// The start pop-up, the empty vault and Getting started.
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({ files: [] as string[], bodies: new Map<string, string>() }));
const syncAsked = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ipc", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  writeNote: async (path: string) => void disk.files.push(path),
  writeNoteIfMissing: async (path: string, body?: string) => {
    if (disk.files.includes(path)) return false;
    disk.files.push(path);
    disk.bodies.set(path, body ?? "");
    return true;
  },
  readNote: async (path: string) => {
    if (!disk.files.includes(path)) throw new Error("missing");
    return disk.bodies.get(path) ?? "";
  },
  deleteFile: async (path: string) => {
    disk.files = disk.files.filter((p) => p !== path);
    disk.bodies.delete(path);
  },
  deleteFolderIfEmpty: async () => true,
  listChildren: async () => disk.files.map((p) => ({ name: p, path: p, kind: "file" })),
  getRecentVaults: async () => [],
}));

vi.mock("../../store", async (orig) => ({ ...((await orig()) as Record<string, unknown>), requestTurnOnSyncAfterAuth: syncAsked }));

import { ASK_START_AGAIN_MS, EditorEmpty } from "../EditorPlaceholders";
import { GettingStarted, startGettingStarted } from "../onboarding/GettingStarted";
import { EXAMPLE_PROMPTS, openStart, StartScreen } from "../onboarding/StartScreen";
import { announceInvited, forgetGettingStarted, markMadeHere, markStartDone, readGettingStarted, setStartGuidesOff, startDone, updateGettingStarted } from "../../lib/gettingStarted";
import { VAULT_TEMPLATES } from "../../lib/vault/templates";
import { createVaultWithStart, freeVaultFolder, useStore } from "../../store";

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
  disk.bodies = new Map();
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

it("notes written for them (starter notes, a template, an AI) tick the first step from the start; an empty vault's list does not", () => {
  set({ titles: notes(20) });
  startGettingStarted();
  expect(done("/a")).toEqual({ write: true });
  set({ vault: vault("/ai"), titles: [] });
  startGettingStarted({ ai: true });
  expect(done("/ai")).toEqual({ write: true, ai: true });
  set({ vault: vault("/blank"), titles: [] });
  startGettingStarted();
  expect(done("/blank")).toEqual({});
});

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
  // The folder this vault opens with: sync is about THIS vault.
  localStorage.setItem("context.orgVaults", JSON.stringify({ o1: "/a" }));
  startGettingStarted();
  set({ session: { activeOrganizationId: "o1", user: { id: "me" } } });
  await render(GettingStarted);
  await change({ members: [{ id: "1", organizationId: "o1", userId: "me", role: "owner" }, { id: "2", organizationId: "o1", userId: "u2", role: "member" }] });
  expect(done("/a")?.invite).toBeUndefined();
  await change({ syncEnabled: true });
  expect(done("/a")).toMatchObject({ sync: true, invite: true });
});

it("another vault's roster, or people already there when I joined, tick nothing", async () => {
  startGettingStarted();
  set({ session: { activeOrganizationId: "o1", user: { id: "me" } }, syncEnabled: true });
  await render(GettingStarted);
  // The last vault's members, still in the store.
  await change({ members: [{ id: "1", organizationId: "old", userId: "me", role: "owner" }, { id: "2", organizationId: "old", userId: "u2", role: "member" }] });
  expect(done("/a")?.invite).toBeUndefined();
  // A joiner: someone else owns this vault.
  await change({ members: [{ id: "1", organizationId: "o1", userId: "owner", role: "owner" }, { id: "2", organizationId: "o1", userId: "me", role: "member" }] });
  expect(done("/a")?.invite).toBeUndefined();
});

it("Turn on sync while signed out asks for this folder, or it would never run", async () => {
  startGettingStarted();
  const setAuthPrompt = vi.fn();
  set({ setAuthPrompt });
  await render(GettingStarted);
  // Only the next step shows its button: open Turn on sync by its title.
  expect(all(".gsp-go").map((b) => b.textContent)).toEqual(["Write a note"]);
  await click(all(".gsp-step-title").find((b) => b.textContent === "Turn on sync"));
  expect(all(".gsp-text")).toHaveLength(1);
  await click(all(".gsp-go").find((b) => b.textContent === "Sign in to sync"));
  expect(syncAsked).toHaveBeenCalledWith(true, "/a");
  expect(setAuthPrompt).toHaveBeenCalledWith("sign-in");
});

it("while sync turns on, the Turn on sync step says so and can't be pressed again", async () => {
  startGettingStarted();
  set({ authStatus: "signed-in" });
  await render(GettingStarted);
  const btn = () => all(".gsp-go").find((b) => /Turn on sync|Turning on/.test(b.textContent ?? "")) as HTMLButtonElement | undefined;
  await click(all(".gsp-step-title").find((b) => b.textContent === "Turn on sync"));
  expect(btn()?.textContent).toBe("Turn on sync");
  await change({ turningOnSync: true });
  expect(btn()?.textContent).toContain("Turning on…");
  expect(btn()?.disabled).toBe(true);
  await change({ turningOnSync: false });
  expect(btn()?.textContent).toBe("Turn on sync");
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
  // Step 3 of 3: a prompt to make it theirs, naming the template. Nothing waits
  // on it, and the template is written, so there is no going back.
  expect(useStore.getState().startChoice).toBe(true);
  expect($(".st-count")?.textContent).toBe("Step 3 of 3");
  const prompt = $(".st-field span")?.textContent;
  expect(prompt).toContain(`personalize my Baalda vault in "/a"`);
  // Said in the prompt itself: real notes never stay mixed with the examples.
  expect(prompt).toContain("remove the template's example notes");
  expect(prompt).toContain("Show me the plan first");
  expect($(".st-field span")?.textContent).toContain(`"${VAULT_TEMPLATES[1].title}" template`);
  // Back returns to the templates (see below).
  expect(all("button").find((b) => b.textContent?.includes("Back"))).toBeDefined();
  expect(next()?.disabled).toBe(false);
  expect(next()?.textContent).toContain("Open my vault");
  expect(useStore.getState().openNoteByPath).not.toHaveBeenCalled();
  await click(next());
  await settle();
  expect(useStore.getState().openNoteByPath).toHaveBeenCalledWith("Welcome.md");
  expect(useStore.getState().startChoice).toBe(false);
  expect(readGettingStarted("/a")).toMatchObject({ open: true, done: { write: true } });
});

it("the template's step count reads 2 of 3 while picking", async () => {
  await openTemplates();
  expect($(".st-count")?.textContent).toBe("Step 2 of 3");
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

it("another vault opening closes the pop-up with nothing written there", async () => {
  await render(StartScreen);
  await change({ startChoice: true });
  expect($(".st-card")).not.toBeNull();
  await change({ vault: vault("/team") });
  await settle();
  expect(useStore.getState().startChoice).toBe(false);
  expect(disk.files).toEqual([]);
});

for (const before of [null, "/old"]) {
  it(`in the real order (${before ?? "no vault"}, then a new vault, then the pop-up) it stays and its way writes there`, async () => {
    set({ vault: before ? vault(before) : null });
    await render(StartScreen);
    await change({ vault: vault("/new"), tree: empty });
    await change({ startChoice: true });
    await settle();
    expect(useStore.getState().startChoice).toBe(true);
    expect($(".st-card")).not.toBeNull();
    await click(all(".st-way")[1]);
    await settle();
    await click(all(".st-tpl")[1]);
    await click($(".st-next"));
    await settle();
    expect(disk.files.length).toBeGreaterThan(0);
    await click($(".st-next"));
    await settle();
    expect(useStore.getState().startChoice).toBe(false);
  });
}

it("a new vault that gets the start pop-up opens with it: its page never shows first", async () => {
  const seen: Array<{ path?: string; start: boolean }> = [];
  const ipcMod = await import("../../lib/ipc");
  // No early open signal this time: the vault first shows from adopting it.
  const spy = vi.spyOn(ipcMod, "createVault").mockResolvedValue(vault("/new") as never);
  const stop = useStore.subscribe((s) => seen.push({ path: s.vault?.path, start: s.startChoice }));
  try {
    const v = await createVaultWithStart("/root", "new");
    await act(async () => {
      await useStore.getState().adoptOpenedVault(v, { seed: true });
    });
  } finally {
    stop();
    spy.mockRestore();
  }
  expect(seen.find((s) => s.path === "/new")?.start).toBe(true);
});

it("Rust's open signal, arriving before the create returns, shows the new vault with its pop-up", async () => {
  const ipcMod = await import("../../lib/ipc");
  const seen: Array<{ path?: string; start: boolean }> = [];
  const spy = vi.spyOn(ipcMod, "createVault").mockImplementation(async () => {
    // Rust announces the vault while making it.
    useStore.getState().setVault(vault("/made") as never);
    return vault("/made") as never;
  });
  const stop = useStore.subscribe((s) => seen.push({ path: s.vault?.path, start: s.startChoice }));
  try {
    const v = await createVaultWithStart("/root", "made");
    await act(async () => {
      await useStore.getState().adoptOpenedVault(v, { seed: true });
    });
  } finally {
    stop();
    spy.mockRestore();
  }
  expect(seen.find((s) => s.path === "/made")?.start).toBe(true);
  expect(useStore.getState().startChoice).toBe(true);
});

it("a create that fails leaves nothing behind for the next folder opened", async () => {
  const ipcMod = await import("../../lib/ipc");
  const spy = vi.spyOn(ipcMod, "createVault").mockRejectedValue(new Error("name taken"));
  await expect(createVaultWithStart("/root", "taken")).rejects.toThrow("name taken");
  spy.mockRestore();
  // An existing folder opened next (Open existing): no pop-up over it.
  useStore.getState().setVault(vault("/existing") as never);
  expect(useStore.getState().startChoice).toBe(false);
});

it("a template that failed part-way can be finished, writing only what is missing", async () => {
  await openTemplates();
  await click(all(".st-tpl")[1]);
  // The disk fails after the first file.
  const ipcMod = await import("../../lib/ipc");
  let writes = 0;
  const spy = vi.spyOn(ipcMod, "writeNoteIfMissing").mockImplementation(async (path: string) => {
    if (++writes > 1) throw new Error("disk full");
    disk.files.push(path);
    return true;
  });
  const tree = () => ({ ...empty, children: disk.files.map((p) => ({ id: p, name: p, path: p, isDir: false })) });
  set({ refreshTree: vi.fn(async () => set({ tree: tree() })) });
  await click($(".st-next"));
  await settle();
  expect(disk.files).toHaveLength(1);
  expect($(".st-card")).not.toBeNull();
  // Again, with the disk fine: the same template finishes, writing only what's missing.
  spy.mockRestore();
  await click($(".st-next"));
  await settle();
  expect(disk.files.length).toBeGreaterThan(1);
  expect(new Set(disk.files).size).toBe(disk.files.length);
  await click($(".st-next"));
  await settle();
  expect(useStore.getState().startChoice).toBe(false);
});

it("after a part-way failure, a file another app wrote meanwhile still stops the template", async () => {
  await openTemplates();
  await click(all(".st-tpl")[1]);
  const ipcMod = await import("../../lib/ipc");
  let writes = 0;
  const spy = vi.spyOn(ipcMod, "writeNoteIfMissing").mockImplementation(async (path: string) => {
    if (++writes > 1) throw new Error("disk full");
    disk.files.push(path);
    return true;
  });
  const tree = () => ({ ...empty, children: disk.files.map((p) => ({ id: p, name: p, path: p, isDir: false })) });
  set({ refreshTree: vi.fn(async () => set({ tree: tree() })) });
  await click($(".st-next"));
  await settle();
  spy.mockRestore();
  disk.files.push("From my AI.md");
  await click($(".st-next"));
  await settle();
  expect(disk.files).toHaveLength(2);
  expect($(".st-card")?.textContent).toMatch(/already has something in it/);
});

it("the same vault signalled again (its open event) keeps the pop-up", async () => {
  await render(StartScreen);
  await change({ startChoice: true });
  const current = useStore.getState().vault as { path: string; name: string; epoch: unknown } | null;
  expect(current).not.toBeNull();
  await change({ vault: { ...current! } });
  await settle();
  expect(useStore.getState().startChoice).toBe(true);
  expect($(".st-card")).not.toBeNull();
});

it("Back after the AI prompt was copied keeps the folder", async () => {
  const deleteLocalVault = vi.fn(async () => {});
  const closeLocalVault = vi.fn(async () => {});
  set({ deleteLocalVault, closeLocalVault, refreshTree: vi.fn(async () => {}) });
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } });
  await render(StartScreen);
  await change({ startChoice: true });
  await click(all(".st-way")[0]);
  await settle();
  await click($(".st-copy"));
  await settle();
  await click(all("button").find((b) => b.textContent === "Back"));
  await settle();
  await click(all("button").find((b) => b.textContent === "Back"));
  await settle();
  expect(deleteLocalVault).not.toHaveBeenCalled();
  expect(closeLocalVault).toHaveBeenCalled();
});

it("a new vault's pop-up has no X and Escape does nothing: a way has to be picked", async () => {
  await render(StartScreen);
  await change({ startChoice: true });
  expect($(".st-card .ad-close")).toBeNull();
  expect(document.activeElement).toBe($(".st-card"));
  await act(async () => void $(".st-card")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(useStore.getState().startChoice).toBe(true);
  // On every screen of it.
  await click(all(".st-way")[1]);
  await settle();
  expect($(".st-card .ad-close")).toBeNull();
  // Starter notes: the list for this vault follows, signed out too.
  await click(all("button").find((b) => b.textContent === "Back"));
  await settle();
  await click(all(".st-way")[2]);
  await settle();
  expect(useStore.getState().startChoice).toBe(false);
  expect(disk.files.length).toBeGreaterThan(0);
  expect(readGettingStarted("/a")).toMatchObject({ open: true });
});

it("closing while an AI is building the vault gives the AI's list, so its notes never tick the first step", async () => {
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } });
  await render(StartScreen);
  // From the empty vault's "With your AI" card: that pop-up has an X.
  await act(async () => openStart("ai"));
  await click($(".st-copy"));
  await settle();
  // The AI reaches the vault: its first file appears.
  await change({ tree: { ...empty, children: [{ id: "AGENTS.md", name: "AGENTS.md", path: "AGENTS.md", isDir: false }] }, titles: notes(1) });
  await settle();
  await click($(".st-card .ad-close"));
  await settle();
  expect(disk.files).toEqual([]);
  expect(readGettingStarted("/a")).toMatchObject({ open: true, ai: true, done: { ai: true } });
  expect(useStore.getState().startChoice).toBe(false);
  expect(startDone("/a")).toBe(true);
});

it("the AI steps each open to say how; the step to do now starts open", async () => {
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } });
  await render(StartScreen);
  await change({ startChoice: true });
  await click(all(".st-way")[0]);
  await settle();
  await click($(".st-copy"));
  await settle();
  // Copied: pasting is the step to do, open with its how-to.
  const open = () => all(".st-guide > li.is-open");
  expect(open()).toHaveLength(1);
  expect(open()[0].textContent).toMatch(/Paste it into your AI app/);
  expect($(".st-guide-help")?.textContent).toMatch(/Claude.*Codex.*Cursor/);
  expect($(".st-guide-help")?.textContent).toMatch(/Cowork/);
  expect($(".st-guide-help")?.textContent).toMatch(/answer its questions until it says it's done/i);
  expect($(".st-guide-help")?.textContent).toMatch(/Baalda sees them by itself/);
  // Two short steps, no more.
  expect(all(".st-guide-help .st-help-steps > li")).toHaveLength(2);
  // Another step opens instead; pressing it again closes it.
  const heads = all(".st-guide-head");
  await click(heads[2]);
  expect(open()).toHaveLength(1);
  expect($(".st-guide-help")?.textContent).toMatch(/start your AI in this vault's folder/);
  await click(heads[2]);
  expect(open()).toHaveLength(0);
  expect(heads[2].getAttribute("aria-expanded")).toBe("false");
});

it("the steps are numbered 1 to 3 until done; once the AI writes, step 2 counts its notes and Use it every day opens with prompts to copy", async () => {
  const writeText = vi.fn(async (_: string) => {});
  Object.assign(navigator, { clipboard: { writeText } });
  await render(StartScreen);
  await change({ startChoice: true });
  await click(all(".st-way")[0]);
  await settle();
  const marks = () => all(".st-guide .st-progress-dot").map((d) => d.textContent);
  expect(marks()).toEqual(["1", "2", "3"]);
  expect(all(".st-guide-head .st-progress-label").map((l) => l.textContent)[2]).toBe("Use it every day");
  await click($(".st-copy"));
  await settle();
  expect(marks()).toEqual(["", "2", "3"]);
  // The AI reaches the vault and writes two notes.
  await change({ tree: { ...empty, children: [{ id: "AGENTS.md", name: "AGENTS.md", path: "AGENTS.md", isDir: false }] }, titles: notes(2) });
  await settle();
  expect(marks()).toEqual(["", "", "3"]);
  expect(all(".st-guide .st-progress-sub")[1].textContent).toMatch(/Your AI is building your vault: 2 notes so far/);
  // The last step is the one to do now, open with how to come back and prompts.
  const openLi = all(".st-guide > li.is-open");
  expect(openLi).toHaveLength(1);
  expect(openLi[0].textContent).toMatch(/Use it every day/);
  expect(all(".st-example")).toHaveLength(EXAMPLE_PROMPTS.length);
  await click($(".st-example .st-copy"));
  await settle();
  expect(writeText).toHaveBeenLastCalledWith(EXAMPLE_PROMPTS[0]);
  expect(marks()).toEqual(["", "", ""]);
});

it("the prompt and its Copy button sit inside step 1, and the step to do always opens, even after one was shut", async () => {
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } });
  await render(StartScreen);
  await change({ startChoice: true });
  await click(all(".st-way")[0]);
  await settle();
  const openLi = () => all(".st-guide > li.is-open");
  // Step 1 is open with the prompt in it; nothing sits above the steps.
  expect(openLi()).toHaveLength(1);
  expect(openLi()[0].querySelector(".st-field .st-copy")).not.toBeNull();
  expect(document.querySelector(".st-pane > .st-field")).toBeNull();
  // Shut it by hand, then copy from step 1 opened again.
  const heads = all(".st-guide-head");
  await click(heads[0]);
  expect(openLi()).toHaveLength(0);
  await click(heads[0]);
  await click($(".st-copy"));
  await settle();
  // Step 2 is now the one to do: it opens.
  expect(openLi()).toHaveLength(1);
  expect(openLi()[0].textContent).toMatch(/Paste it into your AI app/);
  // Shut step 2; when the AI starts, step 3 opens anyway.
  await click(all(".st-guide-head")[1]);
  expect(openLi()).toHaveLength(0);
  await change({ tree: { ...empty, children: [{ id: "AGENTS.md", name: "AGENTS.md", path: "AGENTS.md", isDir: false }] }, titles: notes(1) });
  await settle();
  expect(openLi()).toHaveLength(1);
  expect(openLi()[0].textContent).toMatch(/Use it every day/);
});

it("Escape closes the pop-up opened from the empty vault's cards", async () => {
  await render(StartScreen);
  await act(async () => openStart("template"));
  expect(document.activeElement).toBe($(".st-card"));
  expect($(".st-card .ad-close")).not.toBeNull();
  await act(async () => void $(".st-card")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(useStore.getState().startChoice).toBe(false);
});

it("a new vault that never got a way to start asks again when it opens empty; Back then only closes it", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const deleteLocalVault = vi.fn(async () => {});
    const closeLocalVault = vi.fn(async () => {});
    // A fresh opening of the vault (each opening has its own epoch).
    set({ deleteLocalVault, closeLocalVault, refreshTree: vi.fn(async () => {}), vault: { ...vault("/a"), epoch: "/a#reopened" } });
    markMadeHere("/a");
    await act(async () => root.render(createElement("div", null, createElement(EditorEmpty), createElement(StartScreen))));
    expect(useStore.getState().startChoice).toBe(false);
    await act(async () => { vi.advanceTimersByTime(ASK_START_AGAIN_MS + 50); });
    expect(useStore.getState().startChoice).toBe(true);
    expect($(".st-card .ad-close")).toBeNull();
    await click(all("button").find((b) => b.textContent === "Back"));
    await settle();
    expect(deleteLocalVault).not.toHaveBeenCalled();
    expect(closeLocalVault).toHaveBeenCalled();
    // The vault is still on screen while it closes: it never asks a second time.
    await act(async () => { vi.advanceTimersByTime(ASK_START_AGAIN_MS * 3); });
    expect(useStore.getState().startChoice).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("closing the pop-up opened from the empty vault's cards never brings the other one up", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    set({ vault: { ...vault("/a"), epoch: "/a#cards" } });
    markMadeHere("/a");
    await act(async () => root.render(createElement("div", null, createElement(EditorEmpty), createElement(StartScreen))));
    await act(async () => openStart("template"));
    await click($(".st-card .ad-close"));
    expect(useStore.getState().startChoice).toBe(false);
    await act(async () => { vi.advanceTimersByTime(ASK_START_AGAIN_MS * 3); });
    expect(useStore.getState().startChoice).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("a new vault's pop-up closes into the vault once something else is in it, with its list", async () => {
  await render(StartScreen);
  await change({ startChoice: true });
  expect($(".st-card .ad-close")).toBeNull();
  // Files dragged in from outside: none of the ways can write here any more.
  await change({ tree: { ...empty, children: [{ id: "x.md", name: "x.md", path: "x.md", isDir: false }] }, titles: notes(1) });
  expect($(".st-card .ad-close")?.getAttribute("aria-label")).toBe("Close and open my vault");
  await click($(".st-card .ad-close"));
  await settle();
  expect(useStore.getState().startChoice).toBe(false);
  expect(startDone("/a")).toBe(true);
  // Its own notes count as already there.
  expect(readGettingStarted("/a")).toMatchObject({ open: true, ai: false, done: {} });
  expect(disk.files).toEqual([]);
});

it("forgetting a deleted vault forgets that it chose a way, so a new one in its folder asks", () => {
  markMadeHere("/gone");
  markStartDone("/gone");
  forgetGettingStarted("/gone");
  expect(startDone("/gone")).toBe(false);
});

it("never asks again in a vault that chose a way, one it did not make, or one with notes", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    await act(async () => root.render(createElement(EditorEmpty)));
    // Not made here (opened or joined).
    await act(async () => { vi.advanceTimersByTime(ASK_START_AGAIN_MS + 50); });
    expect(useStore.getState().startChoice).toBe(false);
    // Made here, a way chosen, then emptied by hand.
    markMadeHere("/b");
    markStartDone("/b");
    await change({ vault: vault("/b") });
    await act(async () => { vi.advanceTimersByTime(ASK_START_AGAIN_MS + 50); });
    expect(useStore.getState().startChoice).toBe(false);
    // Made here, never chosen, but someone wrote in it.
    markMadeHere("/c");
    await change({ vault: vault("/c"), tree: { ...empty, children: [{ id: "x.md", name: "x.md", path: "x.md", isDir: false }] } });
    await act(async () => { vi.advanceTimersByTime(ASK_START_AGAIN_MS + 50); });
    expect(useStore.getState().startChoice).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("picking a way marks the vault, so emptying it later never asks again", async () => {
  await render(StartScreen);
  await change({ startChoice: true });
  expect(startDone("/a")).toBe(false);
  await click(all(".st-way")[2]);
  await settle();
  expect(startDone("/a")).toBe(true);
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

// A tree from what is on disk, folders included (a template's folders).
const diskTree = () => {
  const dirs = new Set<string>();
  for (const p of disk.files) if (p.includes("/")) dirs.add(p.split("/")[0]);
  const kids = [
    ...[...dirs].map((d) => ({ id: d, name: d, path: d, isDir: true, children: disk.files.filter((p) => p.startsWith(d + "/")).map((p) => ({ id: p, name: p, path: p, isDir: false })) })),
    ...disk.files.filter((p) => !p.includes("/")).map((p) => ({ id: p, name: p, path: p, isDir: false })),
  ];
  return { ...empty, children: kids };
};
const toTemplateStep3 = async (i = 1) => {
  set({ refreshTree: vi.fn(async () => set({ tree: diskTree() })) });
  await openTemplates();
  await click(all(".st-tpl")[i]);
  await click($(".st-next"));
  await settle();
};
// The pane sliding out is still in the page for a moment: the newest title.
const title = () => all("#st-title").slice(-1)[0]?.textContent ?? "";
const backBtn = () => all("button").find((b) => b.textContent?.trim().endsWith("Back"));

it("the template's last step says it is optional and about personalizing, and Back returns to the templates without writing again", async () => {
  await toTemplateStep3(1);
  expect(title()).toContain(`Personalize your ${VAULT_TEMPLATES[1].title} template`);
  expect(title()).toContain("Optional");
  const written = [...disk.files];
  await click(backBtn());
  expect($(".st-count")?.textContent).toBe("Step 2 of 3");
  expect(all(".st-tpl[aria-checked=true]")).toHaveLength(1);
  // The same template again: on to its last step, nothing written twice.
  await click($(".st-next"));
  await settle();
  expect($(".st-count")?.textContent).toBe("Step 3 of 3");
  expect(disk.files).toEqual(written);
});

it("Back, then another template: the first one comes out and the new one goes in", async () => {
  await toTemplateStep3(1);
  await click(backBtn());
  await click(all(".st-tpl")[2]);
  await click($(".st-next"));
  await settle();
  expect(disk.files).toContain(`${VAULT_TEMPLATES[2].folders[0].name}/AGENTS.md`);
  expect(disk.files.some((p) => p.startsWith(`${VAULT_TEMPLATES[1].folders[0].name}/`))).toBe(VAULT_TEMPLATES[2].folders.some((f) => f.name === VAULT_TEMPLATES[1].folders[0].name));
  expect(title()).toContain(`Personalize your ${VAULT_TEMPLATES[2].title} template`);
});

it("once anything in the template was changed (an AI started on it), it is never swapped and nothing is removed", async () => {
  await toTemplateStep3(1);
  disk.bodies.set("Welcome.md", "Changed by my AI");
  await click(backBtn());
  await click(all(".st-tpl")[2]);
  const before = [...disk.files];
  await click($(".st-next"));
  await settle();
  expect(disk.files).toEqual(before);
  expect($(".st-error")?.textContent).toMatch(/can't be swapped/);
});

it("a file added beside the template also keeps it", async () => {
  await toTemplateStep3(1);
  disk.files.push("From my AI.md");
  await click(backBtn());
  await click(all(".st-tpl")[2]);
  await click($(".st-next"));
  await settle();
  expect(disk.files).toContain("From my AI.md");
  expect(disk.files).toContain("Welcome.md");
  expect($(".st-error")?.textContent).toMatch(/can't be swapped/);
});

it("Back, then starter notes instead: the template comes out first", async () => {
  await toTemplateStep3(1);
  await click(backBtn());
  await click(backBtn());
  expect($(".st-count")?.textContent).toBe("Step 1 of 2");
  await click(all(".st-way")[2]);
  await settle();
  expect(disk.files.some((p) => p.startsWith(`${VAULT_TEMPLATES[1].folders[0].name}/`))).toBe(false);
  expect(disk.files.length).toBeGreaterThan(0);
});

it("closing the template's last step (X or Escape) opens the vault and starts its list, also from the empty vault's cards", async () => {
  set({ refreshTree: vi.fn(async () => set({ tree: diskTree() })) });
  await render(StartScreen);
  await act(async () => openStart("template"));
  await settle();
  await click(all(".st-tpl")[1]);
  await click($(".st-next"));
  await settle();
  expect(title()).toContain("Personalize");
  await act(async () => void all(".st-card").slice(-1)[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await settle();
  expect(useStore.getState().startChoice).toBe(false);
  expect(useStore.getState().openNoteByPath).toHaveBeenCalledWith("Welcome.md");
  expect(readGettingStarted("/a")).toMatchObject({ open: true });
});

it("Back out of a new vault after the personalize prompt was copied keeps the folder and its template", async () => {
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } });
  const deleteLocalVault = vi.fn(async () => {});
  const closeLocalVault = vi.fn(async () => {});
  set({ deleteLocalVault, closeLocalVault });
  await toTemplateStep3(1);
  await click($(".st-copy"));
  await settle();
  await click(backBtn());
  await click(backBtn());
  await click(backBtn());
  await settle();
  expect(deleteLocalVault).not.toHaveBeenCalled();
  expect(closeLocalVault).toHaveBeenCalled();
  expect(disk.files).toContain("Welcome.md");
});

it("Back out of a new vault before copying takes the template out and the empty vault away", async () => {
  const deleteLocalVault = vi.fn(async () => {});
  set({ deleteLocalVault, closeLocalVault: vi.fn(async () => {}) });
  await toTemplateStep3(1);
  await click(backBtn());
  await click(backBtn());
  await click(backBtn());
  await settle();
  expect(disk.files).toEqual([]);
  expect(deleteLocalVault).toHaveBeenCalledWith("/a");
});

it("start help switched off: no ways to start in an empty vault, and the list and its top bar button hide until it is back on", async () => {
  setStartGuidesOff(true);
  await render(EditorEmpty);
  await settle();
  expect(all(".ob-empty-card")).toHaveLength(0);
  await act(async () => root.unmount());
  root = createRoot(host);

  setStartGuidesOff(false);
  set({ titles: notes(3) });
  startGettingStarted();
  await render(GettingStarted);
  expect($(".gs-pill")).not.toBeNull();
  await act(async () => setStartGuidesOff(true));
  expect($(".gs-pill")).toBeNull();
  // Kept, only hidden: back on, it is there again.
  await act(async () => setStartGuidesOff(false));
  expect($(".gs-pill")).not.toBeNull();
});

it("start help switched off: a new vault that never chose a way is not asked again", async () => {
  vi.useFakeTimers();
  try {
    setStartGuidesOff(true);
    set({ vault: vault("/a#off") });
    markMadeHere("/a#off");
    await render(StartScreen);
    await act(async () => root.render(createElement("div", null, createElement(EditorEmpty), createElement(StartScreen))));
    await act(async () => { vi.advanceTimersByTime(ASK_START_AGAIN_MS * 3); });
    expect(useStore.getState().startChoice).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("a template prompt handed out keeps the folder even after swapping to another template, then Back out", async () => {
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } });
  const deleteLocalVault = vi.fn(async () => {});
  set({ deleteLocalVault, closeLocalVault: vi.fn(async () => {}) });
  await toTemplateStep3(1);
  await click($(".st-copy"));
  await settle();
  await click(backBtn());
  await settle();
  await click(all(".st-tpl")[2]);
  await click($(".st-next"));
  await settle();
  expect(title()).toContain("Personalize");
  await click(backBtn());
  await click(backBtn());
  await click(backBtn());
  await settle();
  expect(deleteLocalVault).not.toHaveBeenCalled();
});

it("a template prompt handed out keeps the folder after switching to the AI way without copying there, then Back", async () => {
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } });
  const deleteLocalVault = vi.fn(async () => {});
  set({ deleteLocalVault, closeLocalVault: vi.fn(async () => {}) });
  await toTemplateStep3(1);
  await click($(".st-copy"));
  await settle();
  await click(backBtn());
  await click(backBtn());
  await settle();
  await click(all(".st-way")[0]);
  await settle();
  await click(backBtn());
  await click(backBtn());
  await settle();
  expect(deleteLocalVault).not.toHaveBeenCalled();
});

it("a vault made where an earlier one was deleted outside the app starts fresh: its own list, and asks again if no way was picked", async () => {
  // What the old folder left on this computer: a finished, hidden list and a way picked.
  localStorage.setItem("baalda.gettingStarted:/again", JSON.stringify({ open: false, baseNotes: 3, ai: false, done: { write: true, sync: true } }));
  markStartDone("/again");
  const ipcMod = await import("../../lib/ipc");
  const spy = vi.spyOn(ipcMod, "createVault").mockResolvedValue(vault("/again") as never);
  try {
    await createVaultWithStart("/root", "again");
  } finally {
    spy.mockRestore();
  }
  expect(readGettingStarted("/again")).toBeNull();
  expect(startDone("/again")).toBe(false);
});

it("an invite ticks the list only in the folder of the vault it went to", async () => {
  localStorage.setItem("context.orgVaults", JSON.stringify({ o1: "/a" }));
  startGettingStarted();
  await render(GettingStarted);
  // Another vault's invite (an expired one resent from Activity).
  await act(async () => announceInvited("o2"));
  expect(done("/a")?.invite).toBeUndefined();
  await act(async () => announceInvited(null));
  expect(done("/a")?.invite).toBeUndefined();
  await act(async () => announceInvited("o1"));
  expect(done("/a")?.invite).toBe(true);
});

it("a list on screen goes when its path is forgotten (a new vault made in that folder)", async () => {
  startGettingStarted();
  await render(GettingStarted);
  expect($(".gs-pill")).not.toBeNull();
  await act(async () => forgetGettingStarted("/a"));
  expect($(".gs-pill")).toBeNull();
});

it("a joined vault's new folder carries no list left by a folder deleted outside the app", async () => {
  const ipcMod = await import("../../lib/ipc");
  const root = vi.spyOn(ipcMod, "getVaultsRoot").mockResolvedValue("/root" as never);
  const dirs = vi.spyOn(ipcMod, "listVaultsRootDirs").mockResolvedValue([] as never);
  localStorage.setItem("baalda.gettingStarted:/root/team", JSON.stringify({ open: true, baseNotes: 0, ai: false, done: {} }));
  markMadeHere("/root/team");
  try {
    expect(await freeVaultFolder("Team")).toBe("/root/team");
  } finally {
    root.mockRestore();
    dirs.mockRestore();
  }
  expect(readGettingStarted("/root/team")).toBeNull();
});
