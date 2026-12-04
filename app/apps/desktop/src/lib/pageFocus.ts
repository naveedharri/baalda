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

import { focusPageWebview, onWindowFocusChanged, windowIsFocused } from "./ipc";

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
    unlisten?.();
  };
}
