// SPDX-License-Identifier: Apache-2.0
// The window can still be moved by its top while a pop-up is open.
//
// The two header rows along the top edge move the window (`data-tauri-drag-region`),
// but a pop-up's backdrop covers them. A press on a backdrop within that same
// top strip moves the window once the mouse has moved a little; a plain click
// there still does what it did (most pop-ups close). Nothing is drawn.

import { startWindowDrag } from "./ipc";

/** How far the mouse goes before a press becomes a drag. */
const DRAG_PX = 4;
/** Height of the header row when the stylesheet does not say (tests). */
const STRIP_PX = 48;

/** A full-window layer lying over the page: a pop-up's backdrop. */
export function isBackdrop(el: Element | null, win: Window = window): boolean {
  if (!(el instanceof HTMLElement)) return false;
  // The image viewer drags the picture; header rows already move the window.
  if (el.closest(".image-lightbox, [data-tauri-drag-region]")) return false;
  const pos = win.getComputedStyle(el).position;
  const parent = el.parentElement;
  const fixed = pos === "fixed" || (pos === "absolute" && !!parent && win.getComputedStyle(parent).position === "fixed");
  if (!fixed) return false;
  const r = el.getBoundingClientRect();
  return r.left <= 0 && r.top <= 0 && r.right >= win.innerWidth && r.bottom >= win.innerHeight;
}

export function installBackdropDrag(win: Window = window, startDrag: () => Promise<void> = startWindowDrag): () => void {
  let from: { x: number; y: number } | null = null;
  let dragged = false;

  const strip = () =>
    parseFloat(win.getComputedStyle(win.document.documentElement).getPropertyValue("--chrome-row-h")) || STRIP_PX;

  const onDown = (e: MouseEvent) => {
    dragged = false;
    from = e.button === 0 && e.clientY < strip() && isBackdrop(e.target as Element | null, win) ? { x: e.clientX, y: e.clientY } : null;
  };
  const onMove = (e: MouseEvent) => {
    if (!from) return;
    if ((e.buttons & 1) === 0) {
      from = null; // let go somewhere we did not see
      return;
    }
    if (Math.abs(e.clientX - from.x) < DRAG_PX && Math.abs(e.clientY - from.y) < DRAG_PX) return;
    from = null;
    dragged = true;
    void startDrag().catch(() => {});
  };
  const onUp = () => {
    from = null;
  };
  // Where the system hands the release back, it must not count as a click on
  // the backdrop and close the pop-up.
  const onClick = (e: MouseEvent) => {
    if (!dragged) return;
    dragged = false;
    e.preventDefault();
    e.stopPropagation();
  };

  win.addEventListener("mousedown", onDown, true);
  win.addEventListener("mousemove", onMove, true);
  win.addEventListener("mouseup", onUp, true);
  win.addEventListener("click", onClick, true);
  return () => {
    win.removeEventListener("mousedown", onDown, true);
    win.removeEventListener("mousemove", onMove, true);
    win.removeEventListener("mouseup", onUp, true);
    win.removeEventListener("click", onClick, true);
  };
}
