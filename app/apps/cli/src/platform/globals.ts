// What the desktop's sync code expects from a webview, for Node. Imported
// FIRST by the entry point, before any desktop module is evaluated.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { replaceFile } from "../config";

const g = globalThis as Record<string, unknown>;

/**
 * `fetch`, wrapped once here, before any desktop module takes its own copy of
 * it (the API client keeps the `fetch` it was made with). `routeRequests`
 * may then send one path elsewhere: a token's sign-in check goes to the
 * server's token route, since the usual one only answers for a person.
 * BAALDA_TRACE_HTTP=1 prints each request's method, path and answer.
 */
const realFetch = globalThis.fetch.bind(globalThis);
let reroute: ((path: string) => string | null) | null = null;
let extraHeaders: Record<string, string> = {};
/** Headers added to every request (a read-only copy says so on each one). */
export function sendHeaders(h: Record<string, string>): void {
  extraHeaders = { ...h };
}
export function routeRequests(fn: ((path: string) => string | null) | null): void {
  reroute = fn;
}
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  let target: RequestInfo | URL = input;
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (reroute) {
    const u = new URL(href);
    const to = reroute(u.pathname);
    if (to) {
      u.pathname = to;
      target = typeof input === "string" || input instanceof URL ? u.href : new Request(u.href, input);
    }
  }
  if (Object.keys(extraHeaders).length) {
    const headers = new Headers(init?.headers ?? (target instanceof Request ? target.headers : undefined));
    for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
    init = { ...init, headers };
  }
  const res = await realFetch(target, init);
  if (process.env.BAALDA_TRACE_HTTP) {
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    process.stderr.write(`[http] ${method} ${new URL(href).pathname} → ${res.status}\n`);
  }
  return res;
};

/**
 * `localStorage`: kept in memory, and once `keepStorageIn` names a file, saved
 * there (a moment after each change, and on `flushStorage`), so what the sync
 * code remembers between runs (refused files, retry marks) survives a restart.
 */
const mem = new Map<string, string>();
let file: string | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

function writeNow(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!file) return;
  try {
    // Never made again: a vault folder that went away (an unplugged disk, a
    // move) must stay gone, not come back holding only this file.
    if (!existsSync(dirname(file))) return;
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(mem)));
    replaceFile(tmp, file);
  } catch (e) {
    process.stderr.write(`[cli] could not save ${file}: ${(e as Error).message}\n`);
  }
}

function changed(): void {
  if (!file || timer) return;
  timer = setTimeout(writeNow, 1000);
  timer.unref?.();
}

export function keepStorageIn(path: string): void {
  file = path;
  try {
    const saved = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
    for (const [k, v] of Object.entries(saved)) if (!mem.has(k)) mem.set(k, String(v));
  } catch {
    /* first run */
  }
  changed();
}

export function flushStorage(): void {
  writeNow();
}

const storage = {
  getItem: (k: string) => (mem.has(k) ? (mem.get(k) as string) : null),
  setItem: (k: string, v: string) => {
    mem.set(k, String(v));
    changed();
  },
  removeItem: (k: string) => {
    if (mem.delete(k)) changed();
  },
  clear: () => {
    mem.clear();
    changed();
  },
  key: (i: number) => [...mem.keys()][i] ?? null,
  get length() {
    return mem.size;
  },
} as Storage;

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => (m.has(k) ? (m.get(k) as string) : null),
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  } as Storage;
}

// The sync code learns it is on Windows from the user agent (windowsPaths.ts:
// names Windows can't hold are left out, trailing dots and spaces matched).
// Node's own names no system, so without this those guards were off there.
if (process.platform === "win32") {
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent: `Node.js/${process.versions.node} (Windows NT)`, platform: "Win32", language: "en", onLine: true },
    configurable: true,
  });
}

if (!g.window) g.window = globalThis;
if (!g.localStorage) g.localStorage = storage;
if (!g.sessionStorage) g.sessionStorage = memoryStorage();
// `window.addEventListener("focus" | "online" | …)`: there is no window, so
// nothing ever fires. Node's globalThis is not an EventTarget.
if (typeof g.addEventListener !== "function") g.addEventListener = () => {};
if (typeof g.removeEventListener !== "function") g.removeEventListener = () => {};
if (typeof g.dispatchEvent !== "function") g.dispatchEvent = () => true;
