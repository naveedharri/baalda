// Which server does a folder on this computer sync with?
//
// A vault id alone does not say: ids come from whichever server the app is on,
// so a folder is only that vault's folder when the server matches too. Two
// records, in this order:
//   1. this computer's own, by path (`context.folderServers`), written each
//      time a folder is bound to a vault;
//   2. `serverUrl` in the folder's `.context/config.json`, which travels with
//      the folder and serves when the first one was lost.
// A folder from before either existed has no answer and keeps working as it did.

const FOLDER_SERVERS_KEY = "context.folderServers";

function normal(url: string): string {
  try {
    const u = new URL(url);
    // The same host moving to https is the same server.
    const web = (u.protocol === "https:" || u.protocol === "http:") && u.port === "";
    return web ? u.hostname + u.pathname.replace(/\/+$/, "") : (u.origin + u.pathname).replace(/\/+$/, "");
  } catch {
    return url.trim().replace(/\/+$/, "").toLowerCase();
  }
}

export function sameServer(a: string, b: string): boolean {
  return normal(a) === normal(b);
}

/** The name shown to people: the host, else the address as it is. */
export function serverName(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** Null too where there is no such storage (a test, a locked-down webview). */
function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function parse(raw: string | null): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw ?? "null") as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function read(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [path, url] of Object.entries(parse(stored(FOLDER_SERVERS_KEY)) ?? {})) {
    if (typeof url === "string") out[path] = url;
  }
  return out;
}

function write(map: Record<string, string>): void {
  try {
    localStorage.setItem(FOLDER_SERVERS_KEY, JSON.stringify(map));
  } catch {
    /* quota/unavailable: the folder's own stamp still answers */
  }
}

export function recordFolderServer(path: string, serverUrl: string): void {
  const map = read();
  if (map[path] === serverUrl) return;
  map[path] = serverUrl;
  write(map);
}

export function forgetFolderServer(path: string): void {
  const map = read();
  if (!(path in map)) return;
  delete map[path];
  write(map);
}

/** The server `path` syncs with, or null when nothing says. */
export function serverOfFolder(path: string, stampServer?: string | null): string | null {
  return read()[path] ?? (stampServer || null);
}

/** The server `path` syncs with when that is not `current`, else null. */
export function otherServerOf(path: string, current: string, stampServer?: string | null): string | null {
  const home = serverOfFolder(path, stampServer);
  return home !== null && !sameServer(home, current) ? home : null;
}

/** The bindings that hold on `current`: a folder of another server is no vault's folder here. */
export function bindingsOn(current: string, all: Readonly<Record<string, string>>): Record<string, string> {
  const servers = read();
  return Object.fromEntries(
    Object.entries(all).filter(([, path]) => servers[path] === undefined || sameServer(servers[path], current)),
  );
}

/**
 * Once, for the folders bound before this record existed: the server whose
 * vault lists (`lists`: server → vault ids seen there) name the vault, when
 * exactly one does. Anything else stays unanswered.
 */
export function recordOlderFolders(
  all: Readonly<Record<string, string>>,
  lists: () => ReadonlyMap<string, ReadonlySet<string>>,
): void {
  if (stored(FOLDER_SERVERS_KEY) !== null) return;
  const map: Record<string, string> = {};
  const seen = Object.keys(all).length > 0 ? lists() : new Map<string, ReadonlySet<string>>();
  for (const [orgId, path] of Object.entries(all)) {
    const at = [...seen].filter(([, ids]) => ids.has(orgId)).map(([server]) => server);
    if (at.length === 1) map[path] = at[0];
  }
  write(map);
}

/** What the vault lists kept on this computer say: server → vault ids seen there. */
export function vaultListsHere(knownPrefix: string, ledgerKey: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (server: string, ids: unknown[]) => {
    const key = [...out.keys()].find((s) => sameServer(s, server)) ?? server;
    const set = out.get(key) ?? new Set<string>();
    for (const id of ids) if (typeof id === "string") set.add(id);
    out.set(key, set);
  };
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(knownPrefix)) continue;
    try {
      const list = JSON.parse(localStorage.getItem(key) ?? "[]") as unknown;
      if (Array.isArray(list)) add(key.slice(knownPrefix.length), list.map((v) => (v as { id?: unknown } | null)?.id));
    } catch {
      /* a broken list says nothing */
    }
  }
  for (const [key, ids] of Object.entries(parse(stored(ledgerKey)) ?? {})) {
    const cut = key.lastIndexOf("|");
    if (cut > 0 && Array.isArray(ids)) add(key.slice(0, cut), ids);
  }
  return out;
}
