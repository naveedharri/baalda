// Where the command line keeps its sign-ins: one file, readable only by this
// user (a server has no keychain). Tokens are never printed.

import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  const dir = envSetting("BAALDA_CONFIG_DIR");
  if (dir) return dir;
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

/**
 * What is remembered about `folder`. On Windows `c:\Notes` and `C:\notes` are
 * one folder: matched ignoring capitals there, or a missing folder typed the
 * other way would look new and be made again.
 */
export function knownFolder(s: Saved, folder: string, platform: string = process.platform) {
  const exact = s.folders?.[folder];
  if (exact || platform !== "win32") return exact;
  const want = folder.toLowerCase();
  return Object.entries(s.folders ?? {}).find(([k]) => k.toLowerCase() === want)?.[1];
}

/** Rename over a file; Windows refuses for a moment while anything (a virus scanner) has it open. */
export function replaceFile(from: string, to: string): void {
  for (let i = 0; ; i++) {
    try {
      return renameSync(from, to);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (process.platform !== "win32" || i >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (i + 1));
    }
  }
}

export function save(s: Saved): void {
  const p = credentialsPath();
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  replaceFile(tmp, p);
  try {
    chmodSync(p, 0o600);
  } catch {
    /* Windows: permissions come from the user profile folder */
  }
}

/**
 * Read, change and write the saved file as one step. Several runs starting
 * together each remember their folder: without taking turns the last one wrote
 * back what it had read, and the others' folders (or a sign-in made meanwhile)
 * were forgotten.
 */
export function updateSaved(change: (s: Saved) => void): void {
  const lock = `${credentialsPath()}.lock`;
  const cannot = (e: unknown) =>
    new CliError(`Could not write to ${configDir()} (${(e as NodeJS.ErrnoException).code ?? e}). BAALDA_CONFIG_DIR can name another folder.`, EXIT.error);
  try {
    mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  } catch (e) {
    throw cannot(e);
  }
  let held = false;
  for (let i = 0; i < 200 && !held; i++) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      held = true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      // Windows answers EPERM for a moment while the file is being let go.
      if (code !== "EEXIST" && !(process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code))) throw cannot(e);
      // Held for milliseconds; an old one was left by a run that was killed.
      try {
        if (Date.now() - statSync(lock).mtimeMs > 5_000) rmSync(lock, { force: true });
      } catch {
        /* just let go */
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    const s = loadSaved();
    change(s);
    save(s);
  } finally {
    if (held) rmSync(lock, { force: true });
  }
}

/** "api.baalda.com" → "https://api.baalda.com"; no trailing slash. */
export function normalizeServer(raw: string): string {
  let s = raw.trim();
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new CliError(`"${raw.trim()}" is not a server address.`, EXIT.error);
  }
  if (u.protocol === "http:" && !plainHttpOk(u.hostname) && process.env.BAALDA_ALLOW_HTTP !== "1") {
    throw new CliError(
      `${u.host} is a plain http address: your sign-in would cross the network unprotected. ` +
        `Use https://${u.host}, or set BAALDA_ALLOW_HTTP=1 if you are sure.`,
      EXIT.error,
    );
  }
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

/**
 * Plain http only where the sign-in never leaves a private network: this
 * computer, private addresses, and names that can't be on the internet (one
 * word, as a Docker Compose service is called, or .local / .internal).
 */
/** An environment setting, with an empty one (`BAALDA_SERVER=` in a compose file) read as not set. */
export function envSetting(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v ? v : undefined;
}

export function plainHttpOk(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1") return true;
  if (h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan")) return true;
  const ip = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }
  if (/^f[cd][0-9a-f]{2}:/.test(h) || h.startsWith("fe80:")) return true;
  return !h.includes(".") && !h.includes(":");
}

/** Which server and sign-in to use: environment first, then the saved one. */
export function resolveSignIn(opts: { server?: string }): {
  server: string;
  signIn: SavedSignIn | null;
  fromEnv: boolean;
} {
  const envToken = envSetting("BAALDA_TOKEN");
  const saved = loadSaved();
  const server = normalizeServer(opts.server ?? envSetting("BAALDA_SERVER") ?? saved.current ?? DEFAULT_SERVER);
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

/** A failed command as one JSON value: what --json prints, so a script reading it never gets nothing. */
export function failureValue(e: unknown): { ok: false; error: string; exitCode: number } {
  if (e instanceof CliError) return { ok: false, error: e.message, exitCode: e.code };
  return { ok: false, error: e instanceof Error ? e.message : String(e), exitCode: EXIT.error };
}
