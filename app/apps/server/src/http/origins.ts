// SPDX-License-Identifier: Apache-2.0
import { config } from "../config.js";

/**
 * Origins allowed to call the API cross-origin. The Tauri desktop UI runs on
 * http://localhost:1420 in dev and tauri://localhost / http://tauri.localhost
 * in packaged builds; the configured auth URL is included so a same-origin web
 * client works too. Extra origins can be added via CORS_ORIGINS (comma-list).
 */
export function allowedOrigins(): string[] {
  const defaults = [
    "http://localhost:1420",
    "tauri://localhost",
    "http://tauri.localhost",
  ];
  try {
    defaults.push(new URL(config.betterAuthUrl).origin);
  } catch {
    // betterAuthUrl isn't a full URL — skip; defaults still apply.
  }
  const extra = (process.env.CORS_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set([...defaults, ...extra]));
}
