// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// Account Settings → Appearance → "Help when making a vault": off, a new vault
// starts with the starter notes, no start pop-up, no start cards and no
// Getting started list.
import { beforeEach, describe, expect, it, vi } from "vitest";
const written = vi.hoisted(() => [] as string[]);
vi.mock("../../lib/ipc", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  getRecentVaults: async () => [],
  writeNoteIfMissing: async (path: string) => {
    written.push(path);
  },
}));
import { seedWelcomeContent, WELCOME_NOTE_PATH } from "../../lib/vault/seed";
import { setStartGuidesOff, startGuidesOff, writeGettingStarted, markMadeHere } from "../../lib/gettingStarted";
import { offerStartChoice, prepareStartChoice, useStore } from "../../store";
import { offerNewVaultList, startGettingStarted } from "../onboarding/GettingStarted";

const tree = (n: number) => ({ name: "", path: "", kind: "folder", children: Array.from({ length: n }, (_, i) => ({ id: `n${i}.md`, name: `n${i}.md`, path: `n${i}.md`, isDir: false })) });

describe("start help switched off", () => {
  beforeEach(() => {
    localStorage.clear();
    useStore.setState({ startChoice: false, vault: { path: "/v", name: "v", epoch: { id: 1 } } as never, tree: tree(0) as never, titles: [] as never });
  });

  it("is on by default and the switch remembers its answer", () => {
    expect(startGuidesOff()).toBe(false);
    setStartGuidesOff(true);
    expect(startGuidesOff()).toBe(true);
    setStartGuidesOff(false);
    expect(startGuidesOff()).toBe(false);
  });

  it("a new vault gets no pop-up and starts with the starter notes", async () => {
    setStartGuidesOff(true);
    await prepareStartChoice("/", "v");
    // false = not taken over: seedWelcomeContent writes the starter notes.
    expect(await offerStartChoice()).toBe(false);
    expect(useStore.getState().startChoice).toBe(false);
    written.length = 0;
    expect(await seedWelcomeContent()).toBe(WELCOME_NOTE_PATH);
    expect(written).toContain(WELCOME_NOTE_PATH);
    expect(useStore.getState().startChoice).toBe(false);
  });

  it("on, the new vault is left to the pop-up: no starter notes written", async () => {
    written.length = 0;
    expect(await seedWelcomeContent()).toBeNull();
    expect(written).toEqual([]);
  });

  it("on, a new vault still asks", async () => {
    expect(await offerStartChoice()).toBe(true);
    expect(useStore.getState().startChoice).toBe(true);
  });

  it("no Getting started list starts, from a start path or for a new vault", () => {
    setStartGuidesOff(true);
    useStore.setState({ tree: tree(3) as never, titles: ["a", "b", "c"] as never });
    markMadeHere("/v");
    startGettingStarted();
    expect(offerNewVaultList("/v")).toBe(false);
    expect(localStorage.getItem("baalda.gettingStarted:/v")).toBeNull();
    // On again: it starts.
    setStartGuidesOff(false);
    expect(offerNewVaultList("/v")).toBe(true);
  });

  it("a list already there is kept, only hidden, so turning it back on brings it back", () => {
    writeGettingStarted("/v", { open: true, baseNotes: 0, ai: false, done: {} });
    setStartGuidesOff(true);
    expect(localStorage.getItem("baalda.gettingStarted:/v")).not.toBeNull();
  });
});
