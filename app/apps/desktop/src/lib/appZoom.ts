// SPDX-License-Identifier: Apache-2.0
// Whole-app zoom (Cmd/Ctrl + = / + / - / 0) that is remembered.
//
// Tauri's `zoomHotkeysEnabled` polyfill would keep the level in a private
// variable, so every launch would start at 100%. Instead the level is stored
// per device and re-applied at startup. The keys match the polyfill (0 resets
// to 100%); the range is narrower (below). Image previews keep their own
// Cmd/Ctrl +/-/0 because they stop the event before it reaches window.

import { setWebviewZoom, webviewWidthPx, windowScaleFactor } from "./ipc";
import { dismissToast, toast } from "./toast";

const KEY = "context.appZoom";
// 100% (the normal size) up to 150%, in 10% steps (decided 2026-12-04): the
// app is never drawn smaller than designed, and never so large it stops fitting.
export const APP_ZOOM_MIN = 1;
export const APP_ZOOM_MAX = 1.5;
/** Where a computer starts, and where ⌘0 / Reset go: the normal size (110% was tried and dropped, 2026-12-04). */
export const APP_ZOOM_DEFAULT = 1;
const STEP = 0.1;

export function clampAppZoom(level: number): number {
  if (!Number.isFinite(level)) return APP_ZOOM_DEFAULT;
  return Math.round(Math.min(APP_ZOOM_MAX, Math.max(APP_ZOOM_MIN, level)) * 10) / 10;
}

export function readAppZoom(): number {
  try {
    const raw = localStorage.getItem(KEY);
    return raw === null ? APP_ZOOM_DEFAULT : clampAppZoom(Number(raw));
  } catch {
    return APP_ZOOM_DEFAULT;
  }
}

function writeAppZoom(level: number): void {
  try {
    localStorage.setItem(KEY, String(level));
  } catch {
    /* localStorage unavailable — the level holds for this session only */
  }
}

/** The level a zoom key asks for, or null when the event is not one. */
export function nextAppZoom(
  e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey?: boolean },
  current: number,
  isMac: boolean,
): number | null {
  if (!(isMac ? e.metaKey : e.ctrlKey) || e.altKey) return null;
  if (e.key === "=" || e.key === "+") return clampAppZoom(current + STEP);
  if (e.key === "-" || e.key === "_") return clampAppZoom(current - STEP);
  if (e.key === "0") return APP_ZOOM_DEFAULT;
  return null;
}

let level = 1;
let platformMac = false;
const listeners = new Set<() => void>();

/** Called whenever the level changes (keys, wheel, Reset or the setting). */
export function subscribeAppZoom(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** The levels a person can pick, 100% to 150%. */
export const APP_ZOOM_LEVELS: readonly number[] = [1, 1.1, 1.2, 1.3, 1.4, 1.5];

/** Account Settings → Appearance: set the level outright. No message: the setting shows it. */
export function setAppZoom(next: number): void {
  const n = clampAppZoom(next);
  if (n !== level) apply(n, false, platformMac);
}

/** The level the whole app is drawn at now (1 = 100%). */
export function getAppZoom(): number {
  return level;
}

/**
 * CSS px to the window's logical px. A native child view (a linked Claude or
 * ChatGPT dashboard) is placed in logical px, but the page measures in CSS px,
 * which the zoom scales: without this it sat in the wrong place at any level
 * but 100%.
 */
export function toLogicalBounds(
  b: { x: number; y: number; width: number; height: number },
  zoom = level,
): { x: number; y: number; width: number; height: number } {
  return { x: b.x * zoom, y: b.y * zoom, width: b.width * zoom, height: b.height * zoom };
}

/**
 * One zoom step per this much wheel travel. A mouse notch is about 100 px, but
 * a trackpad pinch or a smooth wheel sends dozens of small events, and a step
 * per event threw the app to 1000% or 20% in one gesture.
 */
export const WHEEL_STEP_DELTA = 100;

/** Adds one wheel event to the running total; a step once it is far enough. */
export function wheelZoomStep(
  acc: number,
  e: { deltaY: number; deltaMode: number },
): { acc: number; step: -1 | 0 | 1 } {
  // deltaMode 1 = lines, 2 = pages (rare); both count as at least a notch.
  const delta = e.deltaMode === 0 ? e.deltaY : Math.sign(e.deltaY) * WHEEL_STEP_DELTA;
  const total = acc + delta;
  if (Math.abs(total) < WHEEL_STEP_DELTA) return { acc: total, step: 0 };
  return { acc: 0, step: total < 0 ? 1 : -1 };
}

/**
 * How many units of an OS file-drop position make one page (CSS) px. Tauri
 * labels the position physical, but only Windows (WebView2) reports physical
 * px; macOS and Linux report the view's own points (logical px). Treated as
 * physical on a Mac, every drop read at half its height and width on a Retina
 * screen: no folder lit up while dragging and the files landed in whatever row
 * sat at that wrong spot. The page zoom is measured too (the webview's width
 * against the page's), since WebKit leaves devicePixelRatio alone when zoomed.
 */
export function dropUnitsPerCss(
  physicalWidth: number,
  scaleFactor: number,
  pageWidth: number,
  windows: boolean,
): number | null {
  if (!(physicalWidth > 0) || !(pageWidth > 0)) return null;
  const units = windows ? physicalWidth : physicalWidth / (scaleFactor > 0 ? scaleFactor : 1);
  return units / pageWidth;
}

let physicalPerCss: number | null = null;
const onWindows = (): boolean => typeof navigator !== "undefined" && /Windows/.test(navigator.userAgent);

export async function measurePhysicalPerCss(): Promise<void> {
  try {
    const [width, scale] = await Promise.all([webviewWidthPx(), windowScaleFactor()]);
    physicalPerCss = dropUnitsPerCss(width, scale, window.innerWidth, onWindows());
  } catch {
    physicalPerCss = null; // not in Tauri
  }
}

/** An OS file-drop position in page px. */
export function physicalToCss(px: number): number {
  return px / (physicalPerCss ?? (onWindows() ? window.devicePixelRatio || 1 : level));
}

let shownToast: number | null = null;

function apply(next: number, announce: boolean, isMac: boolean): void {
  level = next;
  writeAppZoom(next);
  for (const fn of listeners) fn();
  setWebviewZoom(next).catch(() => {
    /* not in Tauri (web preview) — nothing to zoom */
  });
  console.info(`[zoom] level=${next}`);
  if (!announce) return;
  // Say what happened and how to undo it: a zoom pressed by accident is
  // remembered, so it must never be a mystery.
  if (shownToast !== null) dismissToast(shownToast);
  const pct = `${Math.round(next * 100)}%`;
  const normal = `${Math.round(APP_ZOOM_DEFAULT * 100)}%`;
  shownToast = next === APP_ZOOM_DEFAULT
    ? toast(`Zoom ${pct}`, "neutral")
    : toast(`Zoom ${pct}. Press ${isMac ? "⌘0" : "Ctrl+0"} to go back to ${normal}.`, "neutral", {
        action: { label: "Reset", run: () => apply(APP_ZOOM_DEFAULT, true, isMac) },
      });
}

/** Restore the saved level and start listening. Call once, before first paint. Returns a stop. */
export function initAppZoom(isMac: boolean): () => void {
  platformMac = isMac;
  level = readAppZoom();
  // The webview starts at 100%. Nothing is written here: a computer that never
  // picked a level follows the default, even if the default changes later.
  if (level !== 1) {
    setWebviewZoom(level).catch(() => {
      /* not in Tauri (web preview) — nothing to zoom */
    });
  }
  const onKey = (e: KeyboardEvent) => {
    // Something that already used the key (an image preview's own zoom) wins.
    if (e.defaultPrevented) return;
    const next = nextAppZoom(e, level, isMac);
    if (next === null) return;
    e.preventDefault();
    if (next !== level) apply(next, true, isMac);
  };
  window.addEventListener("keydown", onKey);
  // WebView2's own Ctrl+wheel zoom is off with the polyfill gone; keep it on
  // Windows/Linux. A handler that already used the wheel (graph, lightbox) wins.
  let onWheel: ((e: WheelEvent) => void) | null = null;
  if (!isMac) {
    let acc = 0;
    let lastAt = 0;
    onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey || e.defaultPrevented || e.deltaY === 0) return;
      e.preventDefault();
      // A pause starts a new gesture.
      if (e.timeStamp - lastAt > 400) acc = 0;
      lastAt = e.timeStamp;
      const r = wheelZoomStep(acc, e);
      acc = r.acc;
      if (r.step === 0) return;
      const next = clampAppZoom(level + r.step * STEP);
      if (next !== level) apply(next, true, isMac);
    };
    window.addEventListener("wheel", onWheel, { passive: false });
  }
  return () => {
    window.removeEventListener("keydown", onKey);
    if (onWheel) window.removeEventListener("wheel", onWheel);
  };
}
