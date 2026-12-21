// Where the command line keeps its sign-ins: one file, readable only by this
// user (a server has no keychain). Tokens are never printed.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_SERVER = "https://api.baalda.com";

export interface SavedSignIn {
  /** A person's sign-in (`baalda login`) or a token made in the app. */
  kind: "person" | "token";
  token: string;
  email: string;
  userId: string;
  savedAt: string;
  /** `baalda use`: the vault `sync` picks when none is named. */
  defaultVault?: { id: string; name: string };
}

export interface Saved {
  version: 1;
  current?: string;
  servers: Record<string, SavedSignIn>;
  /** Folders this computer has synced, so a missing one is never re-created. */
  folders?: Record<string, { server: string; orgId: string; firstSyncedAt: string }>;
}

export function configDir(): string {
  if (process.env.BAALDA_CONFIG_DIR) return process.env.BAALDA_CONFIG_DIR;
  if (process.platform === "win32" && process.env.APPDATA) return join(process.env.APPDATA, "baalda");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "baalda");
}

export function credentialsPath(): string {
  return join(configDir(), "credentials.json");
}

export function loadSaved(): Saved {
  const p = credentialsPath();
  if (!existsSync(p)) return { version: 1, servers: {} };
  try {
    const s = JSON.parse(readFileSync(p, "utf8")) as Saved;
    return { version: 1, servers: s.servers ?? {}, current: s.current, folders: s.folders ?? {} };
  } catch {
    throw new CliError(`Could not read ${p}. Delete it and sign in again.`, 1);
  }
}

export function save(s: Saved): void {
  const p = credentialsPath();
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, p);
  try {
    chmodSync(p, 0o600);
  } catch {
    /* Windows: permissions come from the user profile folder */
  }
}

/** "api.baalda.com" → "https://api.baalda.com"; no trailing slash. */
export function normalizeServer(raw: string): string {
  let s = raw.trim();
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  const u = new URL(s);
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

/** Which server and sign-in to use: environment first, then the saved one. */
export function resolveSignIn(opts: { server?: string }): {
  server: string;
  signIn: SavedSignIn | null;
  fromEnv: boolean;
} {
  const envToken = process.env.BAALDA_TOKEN?.trim();
  const saved = loadSaved();
  const server = normalizeServer(opts.server ?? process.env.BAALDA_SERVER ?? saved.current ?? DEFAULT_SERVER);
  if (envToken) {
    return {
      server,
      fromEnv: true,
      signIn: {
        kind: envToken.startsWith("mcp_") ? "token" : "person",
        token: envToken,
        email: "",
        userId: "",
        savedAt: "",
      },
    };
  }
  return { server, signIn: saved.servers[server] ?? null, fromEnv: false };
}

/** An expected failure: printed as a sentence, exits with `code`. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

/**
 * Worth asking again: no answer at all, a server restarting behind its proxy
 * (502/503/504, 408), or one asking for fewer requests (429). `retryAfterMs`
 * is the server's own Retry-After, when it gave one.
 */
export class NetworkError extends CliError {
  constructor(
    message: string,
    code: number,
    readonly retryAfterMs?: number,
  ) {
    super(message, code);
  }
}

/** Exit codes (docs/CLI.md). */
export const EXIT = {
  ok: 0,
  error: 1,
  signedOut: 2,
  folderMissing: 3,
  updateNeeded: 4,
  folderInUse: 5,
} as const;
