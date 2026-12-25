// SPDX-License-Identifier: Apache-2.0
// Keyboard shortcuts work as soon as the window is in front.
//
// On a Mac the window can be in front while the page inside it does not have
// the keyboard: after the window first appears, after a reload, and after
// coming back from another app. Keys then go nowhere until a click, so ⌘+ (and
// ⌘K, ⌘P …) did nothing until the person clicked in the app. Whenever the
// window has the keyboard and the page does not, the page is given it.
//
// Never from behind: nothing happens unless this window is already the one in
// front, so it never takes focus from another app. A linked Claude/ChatGPT tab
// is its own page; while one is open it keeps the keyboard it had.

//
// On a Mac the page can also miss that its window is the active one again. It
// then gets no mouse moves at all: nothing reacts to the mouse until it is
// clicked. Whenever that shows (the window comes to the front, was resized, or
// is pressed, and the page still does not count as active), the page is told
// again.

import { focusPageWebview, focusThisWindow, onWindowFocusChanged, wakePage, windowIsFocused } from "./ipc";

/** Time for the page to hear about a change of window by itself. */
const SETTLE_MS = 200;
/** Telling the page comes back as "the window came to the front": never in a loop. */
const WAKE_GAP_MS = 5_000;
let wokenAt = -Infinity;

const isMac = () => document.documentElement.dataset.platform === "macos";
const settle = () => new Promise<void>((r) => setTimeout(r, SETTLE_MS));
const note = (line: string) => {
  console.info(line);
  void import("@tauri-apps/plugin-log").then(({ info }) => info(line)).catch(() => {});
};

/** The window is in front and the page still does not know: tell it again. */
export async function wakeIfAsleep(): Promise<boolean> {
  if (!isMac()) return false;
  await settle();
  try {
    if (linkedViews > 0 || document.hasFocus() || !(await windowIsFocused())) return false;
    if (performance.now() - wokenAt < WAKE_GAP_MS) return false;
    wokenAt = performance.now();
    await wakePage();
    await settle();
    note(`[focus] the page did not know its window was active; told it again (${document.hasFocus() ? "it does now" : "it still does not"})`);
    return true;
  } catch {
    return false; // not in Tauri (web preview)
  }
}

/** A press in the page whose window did not come to the front with it. */
export async function pressedInPage(): Promise<void> {
  if (!isMac() || document.hasFocus()) return;
  await settle();
  if (linkedViews > 0 || document.hasFocus()) return;
  try {
    if (!(await windowIsFocused())) {
      await focusThisWindow();
      note("[focus] a press in the page had not brought the window to the front; did it");
    }
  } catch {
    return;
  }
  await claimPageFocus();
}

let linkedViews = 0;

/** A linked dashboard's own view is on screen; returns the undo. */
export function linkedViewShown(): () => void {
  linkedViews += 1;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    linkedViews -= 1;
  };
}

/** Give the page the keyboard if the window has it and the page does not. */
export async function claimPageFocus(): Promise<boolean> {
  if (linkedViews > 0 || document.hasFocus()) return false;
  try {
    if (!(await windowIsFocused())) {
      console.info("[focus] page without the keyboard, but another app is in front; left alone");
      return false;
    }
    // Re-checked: a click may have landed while we asked.
    if (linkedViews > 0 || document.hasFocus()) return false;
    await focusPageWebview();
    console.info("[focus] the window was in front without the keyboard on the page; gave it");
    void wakeIfAsleep();
    return true;
  } catch {
    return false; // not in Tauri (web preview)
  }
}

/** At start (and after a reload) and every time the window comes to the front. Returns a stop. */
export function initPageFocus(): () => void {
  void claimPageFocus();
  let stopped = false;
  let unlisten: (() => void) | null = null;
  let resized: ReturnType<typeof setTimeout> | undefined;
  const onResize = () => {
    clearTimeout(resized);
    resized = setTimeout(() => {
      if (isMac()) void claimPageFocus();
    }, 300);
  };
  // Cmd-press works in a window behind without bringing it forward: a Mac habit.
  const onPress = (e: Event) => {
    if (!(e as MouseEvent).metaKey) void pressedInPage();
  };
  window.addEventListener("resize", onResize);
  window.addEventListener("pointerdown", onPress, true);
  onWindowFocusChanged((focused) => {
    if (focused) void claimPageFocus();
  })
    .then((un) => {
      if (stopped) un();
      else unlisten = un;
    })
    .catch(() => {
      /* not in Tauri */
    });
  return () => {
    stopped = true;
    clearTimeout(resized);
    window.removeEventListener("resize", onResize);
    window.removeEventListener("pointerdown", onPress, true);
    unlisten?.();
  };
}
