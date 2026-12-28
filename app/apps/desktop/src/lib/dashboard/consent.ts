// SPDX-License-Identifier: Apache-2.0
/**
 * "Let this page read your notes?" An HTML page reads notes through the bridge
 * with the rights of whoever is looking at it, and a page can send what it
 * reads out of the app. So a page reads, lists or searches notes only after
 * the person allowed it.
 *
 * Asked once per page (decided 2026-12-27; it used to ask again after every
 * change, which for a page an AI keeps up to date was every time). The answer
 * is kept per account and page (its doc id, so a rename keeps it) on this
 * computer. A "Don't allow" lasts while the page stays open; opening it again
 * asks again. Pages that never read notes never ask.
 */

/** v1 held allowed versions, given on the promise that a changed page asks again. */
const STORAGE_KEY = "baalda.dashboardConsent.v2";
/** Pages remembered in all; the oldest drop off. */
const KEPT_PAGES = 2000;

export const NOT_ALLOWED = "This page is not allowed to read your notes";

type Store = Pick<Storage, "getItem" | "setItem">;
let memory: Record<string, string> = {};
const fallback: Store = { getItem: (k) => memory[k] ?? null, setItem: (k, v) => { memory[k] = v; } };
function storage(): Store {
  try {
    if (typeof localStorage !== "undefined") return localStorage;
  } catch { /* blocked storage: remembered for this run only */ }
  return fallback;
}

/** Allowed pages, oldest first. */
function load(): string[] {
  try {
    const parsed = JSON.parse(storage().getItem(STORAGE_KEY) ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}
const pageKey = (owner: string, docId: string) => `${owner}\n${docId}`;

export function isPageAllowed(owner: string, docId: string): boolean {
  return load().includes(pageKey(owner, docId));
}

export function allowPage(owner: string, docId: string): void {
  const key = pageKey(owner, docId);
  const next = [...load().filter((k) => k !== key), key].slice(-KEPT_PAGES);
  try { storage().setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* full storage: asks again next time */ }
}

const asking = new Map<string, Promise<boolean | null>>();

/** For tests: forget this run's answers. */
export function resetDashboardConsent(): void {
  asking.clear();
  memory = {};
}

/**
 * The check a read waits on. `ask`: shows the question; true = Allow, false =
 * Don't allow, null = closed without an answer (the page went away). Two views
 * of one page share one question. `declined` belongs to the open view, so a
 * page that reloads after a change does not ask again.
 */
export function dashboardReadGate(options: {
  owner: string;
  docId: string;
  declined: { current: boolean };
  ask: () => Promise<boolean | null>;
}): () => Promise<void> {
  const { owner, docId, declined } = options;
  return async function allowReads(): Promise<void> {
    if (isPageAllowed(owner, docId)) return;
    if (declined.current) throw new Error(NOT_ALLOWED);
    const key = pageKey(owner, docId);
    let answer = asking.get(key);
    if (!answer) {
      answer = options.ask().finally(() => asking.delete(key));
      asking.set(key, answer);
    }
    const ok = await answer;
    if (ok === false) declined.current = true;
    if (!ok) throw new Error(NOT_ALLOWED);
    allowPage(owner, docId);
  };
}

/**
 * Does the page run code it fetches each time it opens, without naming the
 * exact file it expects (`integrity`)? The question says so: that part can
 * change without anybody editing the page.
 */
export function codeFromTheWeb(html: string): boolean {
  if (!/https:\/\/(cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|unpkg\.com)\//i.test(html)) return false;
  const page = new DOMParser().parseFromString(html, "text/html");
  for (const s of Array.from(page.querySelectorAll("script"))) {
    const src = s.getAttribute("src");
    if (src ? /^(https?:)?\/\//i.test(src.trim()) && !s.getAttribute("integrity") : /https:\/\/(cdnjs\.|cdn\.jsdelivr|unpkg\.)/i.test(s.textContent ?? "")) return true;
  }
  return false;
}
