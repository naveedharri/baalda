// SPDX-License-Identifier: Apache-2.0
// Whole-app zoom (Cmd/Ctrl + = / + / - / 0) that is remembered.
//
// Tauri's `zoomHotkeysEnabled` polyfill would keep the level in a private
// variable, so every launch would start at 100%. Instead the level is stored
// per device and re-applied at startup. Steps, limits and keys match the polyfill
// (20% steps, 20%–1000%, 0 resets to 100%). Image previews keep their own
// Cmd/Ctrl +/-/0 because they stop the event before it reaches window.

import { setWebviewZoom } from "./ipc";

const KEY = "context.appZoom";
export const APP_ZOOM_MIN = 0.2;
export const APP_ZOOM_MAX = 10;
const STEP = 0.2;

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
  if (e.key === "-") return clampAppZoom(current - STEP);
  if (e.key === "0") return 1;
  return null;
}

let level = 1;

function apply(next: number): void {
  level = next;
  writeAppZoom(next);
  void setWebviewZoom(next).catch(() => {
    /* not in Tauri (web preview) — nothing to zoom */
  });
}

/** Restore the saved level and start listening. Call once, before first paint. */
export function initAppZoom(isMac: boolean): void {
  level = readAppZoom();
  if (level !== 1) apply(level);
  window.addEventListener("keydown", (e) => {
    const next = nextAppZoom(e, level, isMac);
    if (next !== null) apply(next);
  });
  // WebView2's own Ctrl+wheel zoom is off with the polyfill gone; keep it on
  // Windows/Linux. A handler that already used the wheel (graph, lightbox) wins.
  if (!isMac) {
    window.addEventListener(
      "wheel",
      (e) => {
        if (!e.ctrlKey || e.defaultPrevented || e.deltaY === 0) return;
        e.preventDefault();
        apply(clampAppZoom(level + (e.deltaY < 0 ? STEP : -STEP)));
      },
      { passive: false },
    );
  }
}
