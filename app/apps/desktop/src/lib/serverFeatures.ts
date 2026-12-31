// Server capability detection: is the backend this app talks to new enough?
//
// Pure (no I/O) so it runs under vitest. The fetch lives in `api.ts getHealth`
// and the polling in `components/BackendBehindNotice.tsx`; the result is a UI
// mirror in the store and never gates sync on its own.
//
// `GET /health` grew `features` / `version` / `minDesktopVersion`. A server that
// predates that answers `{ ok: true }` with no `features` at all, and that is
// exactly the "behind" case: it lacks every feature this app requires. An
// UNREACHABLE server is a different thing (offline, wrong URL, a hiccup) and is
// never reported as outdated: unknown shows nothing.

/** Features this desktop needs from its server. Extend as the wire grows. */
export const REQUIRED_SERVER_FEATURES: readonly string[] = ["notes-with-state"];

/** Host of the managed instance (`PRODUCTION_SERVER_URL`). */
export const MANAGED_SERVER_HOST = "api.baalda.com";

export interface ServerHealth {
  ok: boolean;
  /** Empty for a server that predates feature advertising. */
  features: string[];
  version?: string;
  minDesktopVersion?: string;
  /**
   * The newest desktop release the server has seen, and whether its build is
   * out on every platform. Absent while the server does not know (or predates it).
   */
  desktopRelease?: { version: string; complete: boolean };
  /** The guide "Set up with your AI" points the AI at (server AI_SETUP_URL). */
  aiSetupUrl?: string;
  /** The biggest video the server takes, in bytes. */
  maxVideoBytes?: number;
}

export interface BackendStatus {
  outdated: boolean;
  /** Required features the server did not advertise. Empty unless outdated. */
  missing: string[];
  serverVersion?: string;
  /** True when the server URL is the managed `api.baalda.com`. */
  managed: boolean;
}

/**
 * Parse a `/health` body. Tolerates the old `{ ok: true }` shape (features
 * become `[]`) and drops non-string entries. Anything that is not a Baalda
 * health answer (`ok !== true`, not an object) returns null: unknown.
 */
export function parseHealth(body: unknown): ServerHealth | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (b.ok !== true) return null;
  const features = Array.isArray(b.features)
    ? b.features.filter((f): f is string => typeof f === "string")
    : [];
  const out: ServerHealth = { ok: true, features };
  if (typeof b.version === "string" && b.version) out.version = b.version;
  if (typeof b.minDesktopVersion === "string" && b.minDesktopVersion) {
    out.minDesktopVersion = b.minDesktopVersion;
  }
  const dr = b.desktopRelease as { version?: unknown; complete?: unknown } | null | undefined;
  if (dr && typeof dr === "object" && typeof dr.version === "string" && dr.version && typeof dr.complete === "boolean") {
    out.desktopRelease = { version: dr.version, complete: dr.complete };
  }
  if (typeof b.aiSetupUrl === "string" && /^https?:\/\/\S+$/i.test(b.aiSetupUrl)) {
    out.aiSetupUrl = b.aiSetupUrl;
  }
  if (typeof b.maxVideoBytes === "number" && b.maxVideoBytes > 0) out.maxVideoBytes = b.maxVideoBytes;
  return out;
}

/** True when `serverUrl`'s host is the managed instance. Malformed ⇒ false. */
export function isManagedServer(serverUrl: string | null | undefined): boolean {
  if (!serverUrl) return false;
  try {
    return new URL(serverUrl.trim()).hostname.toLowerCase() === MANAGED_SERVER_HOST;
  } catch {
    return false;
  }
}

/**
 * Judge a health answer. `health` null (fetch failed, unreachable, not
 * Baalda) ⇒ not outdated: we only warn when the server answered and
 * demonstrably lacks something.
 */
export function backendStatus(
  health: ServerHealth | null,
  serverUrl: string | null | undefined,
  required: readonly string[] = REQUIRED_SERVER_FEATURES,
): BackendStatus {
  const managed = isManagedServer(serverUrl);
  if (!health || !health.ok) return { outdated: false, missing: [], managed };
  const have = new Set(health.features);
  const missing = required.filter((f) => !have.has(f));
  const status: BackendStatus = { outdated: missing.length > 0, missing, managed };
  if (health.version) status.serverVersion = health.version;
  return status;
}

/** How often the app re-checks while open. */
export const BACKEND_CHECK_INTERVAL_MS = 10 * 60 * 1000;

// ---- Cached feature list for the sync layer -----------------------------
//
// The sync layer branches on what the server accepts (`notes-with-state`,
// `bootstrap-only`). It shares the SAME `/health` answer the sidebar poll
// fetches: one promise per server URL, primed by the poll and reused by sync.
// There is no second poller. A failed fetch is not cached (unknown ⇒ retried
// on the next ask) and answers the empty set, which reads as "old server", the
// safe direction: the old two-step flow still works against a new server.

export const NOTES_WITH_STATE = "notes-with-state";
export const BOOTSTRAP_ONLY = "bootstrap-only";
/** One-step file upload: a blob intent may carry `register`, and the `files`
 *  row is created with the bytes (no separate `POST /api/files`). */
export const FILES_WITH_BYTES = "files-with-bytes";
/** A blob intent takes `size: 0`: empty tree files sync like any other. */
export const EMPTY_FILES = "empty-files";
/** Small file steps (intent, complete, download address) sent many at a time. */
export const BLOB_BATCH = "blob-batch";
/** A big upload can be picked up again where it stopped. */
export const RESUMABLE_FILES = "resumable-files";
/** Client-held vault keys (W3): `/api/vaults/:id/keys/*`, `/api/me/keys`,
 *  `X-Baalda-VK`. Absent ⇒ every vault-key step is a no-op. */
export const VAULT_KEYS = "vault-keys";
/** `DELETE /api/folders/:id?ifEmpty=1`: a folder deleted on disk can reach the
 *  server without cascading over anything this device did not delete. */
export const FOLDER_DELETE_IF_EMPTY = "folder-delete-if-empty";
/** `POST /api/folders/swap`: two folders trade places in one step. */
export const FOLDER_SWAP = "folder-swap";
/** The same route takes `{cycle: [ids]}`: folders trading places in a ring. */
export const FOLDER_CYCLE = "folder-cycle";
/** The server starts a social sign-in from the browser (ties the handoff to it). */
export const DESKTOP_AUTH_BEGIN = "desktop-auth-begin";

/** A new AI token can be given an end date. */
export const TOKEN_END_DATE = "token-end-date";

const featureCache = new Map<string, Promise<ServerHealth | null>>();

function urlKey(serverUrl: string | null | undefined): string {
  return (serverUrl ?? "").trim().replace(/\/+$/, "");
}

/** Record a health answer the sidebar poll already fetched. */
export function primeServerFeatures(
  serverUrl: string | null | undefined,
  health: ServerHealth | null,
): void {
  if (!health) return; // unknown is never cached
  featureCache.set(urlKey(serverUrl), Promise.resolve(health));
}

/**
 * The server's advertised features, fetched at most once per URL while the
 * answer is known. `fetchHealth` is `api.getHealth`. Call once per connect.
 */
export async function serverFeatures(
  serverUrl: string | null | undefined,
  fetchHealth: () => Promise<ServerHealth | null>,
): Promise<ReadonlySet<string>> {
  return new Set((await serverHealth(serverUrl, fetchHealth))?.features ?? []);
}

/** The whole cached `/health` answer behind {@link serverFeatures}. */
export async function serverHealth(
  serverUrl: string | null | undefined,
  fetchHealth: () => Promise<ServerHealth | null>,
): Promise<ServerHealth | null> {
  const key = urlKey(serverUrl);
  let p = featureCache.get(key);
  if (!p) {
    // A health call that throws, or answers nothing, is "unknown" like an unreachable server.
    p = Promise.resolve()
      .then(fetchHealth)
      .catch(() => null);
    featureCache.set(key, p);
  }
  const health = await p;
  if (!health) {
    if (featureCache.get(key) === p) featureCache.delete(key);
    return null;
  }
  return health;
}

/** Drop the cached answer (server URL change, reconnect after an upgrade). */
export function forgetServerFeatures(serverUrl?: string | null): void {
  if (serverUrl === undefined) featureCache.clear();
  else featureCache.delete(urlKey(serverUrl));
}

/**
 * The guide an AI on this computer is told to follow. A server may name its own
 * copy, but only Baalda's website or the server's own address is accepted, and
 * only over https (a server on this computer may use http).
 */
export function trustedGuideUrl(serverUrl: string, guide: string | undefined, fallback: string): string {
  try {
    const g = new URL(guide ?? "");
    const host = g.hostname.toLowerCase();
    const own = new URL(serverUrl).hostname.toLowerCase();
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(host);
    if (g.username || g.password) return fallback;
    if (g.protocol !== "https:" && !local) return fallback;
    return host === "baalda.com" || host.endsWith(".baalda.com") || host === own ? g.href : fallback;
  } catch {
    return fallback;
  }
}
