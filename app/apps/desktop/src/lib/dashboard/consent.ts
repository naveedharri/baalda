// SPDX-License-Identifier: Apache-2.0
/**
 * "Let this page read your notes?" An HTML page reads notes through the bridge
 * with the rights of whoever is looking at it, and a page can send what it
 * reads out of the app. So a page reads, lists or searches notes only after
 * the person allowed the exact version that is loaded: Rust records every
 * version a view loaded (`dashboard_view_served`), and each of them must have
 * been allowed on this computer by this account. A changed page asks again.
 *
 * Remembered per account and page: the last few allowed versions. A "Don't
 * allow" lasts while the page stays open (the page reloading itself does not
 * ask again); opening it again asks again. Pages that never read notes never ask.
 */

const STORAGE_KEY = "baalda.dashboardConsent.v1";
/** Allowed versions kept per page (a page edited back and forth stays allowed). */
const KEPT_PER_PAGE = 8;
/** Pages remembered in all; the oldest drop off. */
const KEPT_PAGES = 200;
/** Rust's marker for a view that loaded too many versions (see dashboard.rs). */
const TOO_MANY_VERSIONS = "too-many-versions";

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

type Saved = Record<string, string[]>;
function load(): Saved {
  try {
    const raw = storage().getItem(STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Saved) : {};
  } catch {
    return {};
  }
}
const pageKey = (owner: string, docId: string) => `${owner}\n${docId}`;

export function allowedVersions(owner: string, docId: string): string[] {
  const list = load()[pageKey(owner, docId)];
  return Array.isArray(list) ? list.filter((h) => typeof h === "string") : [];
}

/** Remember versions as allowed (newest last). Never the overflow marker. */
export function allowVersions(owner: string, docId: string, hashes: string[]): void {
  const saved = load();
  const key = pageKey(owner, docId);
  const next = [...(saved[key] ?? []).filter((h) => !hashes.includes(h)), ...hashes.filter((h) => h !== TOO_MANY_VERSIONS)].slice(-KEPT_PER_PAGE);
  delete saved[key];
  saved[key] = next;
  const keys = Object.keys(saved);
  for (const old of keys.slice(0, Math.max(0, keys.length - KEPT_PAGES))) delete saved[old];
  try { storage().setItem(STORAGE_KEY, JSON.stringify(saved)); } catch { /* full storage: asks again next time */ }
}

/** SHA-256 hex of the page text as the file holds it (UTF-8). */
export async function pageVersion(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const asking = new Map<string, Promise<boolean | null>>();

/** For tests: forget this run's answers. */
export function resetDashboardConsent(): void {
  asking.clear();
  memory = {};
}

/**
 * The check a read waits on. `served`: the versions this view loaded.
 * `ask`: shows the question; true = Allow, false = Don't allow, null = closed
 * without an answer (the page went away). Two views of one page share one
 * question.
 */
export function dashboardReadGate(options: {
  owner: string;
  docId: string;
  served: () => Promise<string[]>;
  ask: () => Promise<boolean | null>;
}): () => Promise<void> {
  const { owner, docId } = options;
  const declined = new Set<string>();
  return async function allowReads(): Promise<void> {
    // A version that loads while the question is open is asked about too.
    for (let round = 0; round < 3; round++) {
      const served = await options.served();
      if (!served.length || served.includes(TOO_MANY_VERSIONS)) throw new Error(NOT_ALLOWED);
      const known = new Set(allowedVersions(owner, docId));
      const missing = served.filter((h) => !known.has(h));
      if (!missing.length) return;
      if (missing.some((h) => declined.has(h))) throw new Error(NOT_ALLOWED);
      const key = `${pageKey(owner, docId)}\n${missing.join(",")}`;
      let answer = asking.get(key);
      if (!answer) {
        answer = options.ask().finally(() => asking.delete(key));
        asking.set(key, answer);
      }
      const ok = await answer;
      if (ok === null) throw new Error(NOT_ALLOWED);
      if (!ok) {
        for (const h of missing) declined.add(h);
        throw new Error(NOT_ALLOWED);
      }
      allowVersions(owner, docId, missing);
    }
    throw new Error(NOT_ALLOWED);
  };
}

/**
 * Does the page run code it fetches each time it opens, without naming the
 * exact file it expects (`integrity`)? What was allowed can't cover that part.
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
