// SPDX-License-Identifier: Apache-2.0
// Whole-app zoom (Cmd/Ctrl + = / + / - / 0) that is remembered.
//
// Tauri's `zoomHotkeysEnabled` polyfill would keep the level in a private
// variable, so every launch would start at 100%. Instead the level is stored
// per device and re-applied at startup. The keys match the polyfill (0 resets
// to 100%); the range is narrower (below). Image previews keep their own
// Cmd/Ctrl +/-/0 because they stop the event before it reaches window.

import { setWebviewZoom, webviewWidthPx } from "./ipc";
import { dismissToast, toast } from "./toast";

const KEY = "context.appZoom";
// 100% (the normal size) up to 150%, in 10% steps (decided 2026-12-04): the
// app is never drawn smaller than designed, and never so large it stops fitting.
export const APP_ZOOM_MIN = 1;
export const APP_ZOOM_MAX = 1.5;
const STEP = 0.1;

export function clampAppZoom(level: number): number {
  if (!Number.isFinite(level)) return 1;
  return Math.round(Math.min(APP_ZOOM_MAX, Math.max(APP_ZOOM_MIN, level)) * 10) / 10;
}

export function readAppZoom(): number {
  try {
    const raw = localStorage.getItem(KEY);
    return raw === null ? 1 : clampAppZoom(Number(raw));
  } catch {
    return 1;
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
  if (e.key === "0") return 1;
  return null;
}

let level = 1;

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
 * Physical px per page (CSS) px, measured. The OS reports a file drop in
 * physical px. macOS (WebKit) leaves devicePixelRatio alone when the app is
 * zoomed (2 at 150% on a Retina screen, seen in the log), while WebView2 folds
 * the zoom into it, so dividing by devicePixelRatio alone put a drop on the
 * wrong row at any zoom but 100% on a Mac. Measuring the webview against the
 * page width is right everywhere.
 */
let physicalPerCss: number | null = null;

export async function measurePhysicalPerCss(): Promise<void> {
  try {
    const width = await webviewWidthPx();
    physicalPerCss = width > 0 && window.innerWidth > 0 ? width / window.innerWidth : null;
  } catch {
    physicalPerCss = null; // not in Tauri
  }
}

/** A physical-px position (an OS file drop) in page px. */
export function physicalToCss(px: number): number {
  return px / (physicalPerCss ?? (window.devicePixelRatio || 1));
}

let shownToast: number | null = null;

function apply(next: number, announce: boolean, isMac: boolean): void {
  level = next;
  writeAppZoom(next);
  setWebviewZoom(next).catch(() => {
    /* not in Tauri (web preview) — nothing to zoom */
  });
  console.info(`[zoom] level=${next}`);
  if (!announce) return;
  // Say what happened and how to undo it: a zoom pressed by accident is
  // remembered, so it must never be a mystery.
  if (shownToast !== null) dismissToast(shownToast);
  const pct = `${Math.round(next * 100)}%`;
  shownToast = next === 1
    ? toast("Zoom 100%", "neutral")
    : toast(`Zoom ${pct}. Press ${isMac ? "⌘0" : "Ctrl+0"} to go back to 100%.`, "neutral", {
        action: { label: "Reset", run: () => apply(1, true, isMac) },
      });
}

/** Restore the saved level and start listening. Call once, before first paint. Returns a stop. */
export function initAppZoom(isMac: boolean): () => void {
  level = readAppZoom();
  if (level !== 1) apply(level, false, isMac);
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
