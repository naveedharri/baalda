// The account commands: login, logout, whoami, vaults, vault create, use.

import { spawn } from "node:child_process";
import { slugifyName, slugSuffix } from "../../desktop/src/lib/orgSlug";
import {
  CliError,
  EXIT,
  loadSaved,
  normalizeServer,
  resolveSignIn,
  knownFolder,
  updateSaved,
  envSetting,
  DEFAULT_SERVER,
  type Saved,
  type SavedSignIn,
} from "./config";
import { call, platformName } from "./http";
import { plain, say, sayJson, type Flags } from "./out";

export const CLI_CLIENT_ID = "baalda-cli";

interface Who {
  kind: "person" | "token";
  userId: string;
  email: string;
  name: string;
  /** A token's one vault. */
  vault?: { id: string; name: string | null };
  agent?: boolean;
}

/** Who a sign-in is, as the server says now. Throws signed-out on 401. */
export async function whoIs(server: string, signIn: SavedSignIn): Promise<Who> {
  if (signIn.kind === "token") {
    const r = await call<{
      user: { id: string; email: string; name: string };
      token: { organizationId: string; vaultName: string | null; agent: boolean };
    }>(server, "GET", "/api/token/session", { token: signIn.token });
    return {
      kind: "token",
      userId: r.body.user.id,
      email: r.body.user.email,
      name: r.body.user.name,
      vault: { id: r.body.token.organizationId, name: r.body.token.vaultName },
      agent: r.body.token.agent,
    };
  }
  const r = await call<{ user?: { id: string; email: string; name: string } } | null>(
    server,
    "GET",
    "/api/auth/get-session",
    { token: signIn.token },
  );
  if (!r.body?.user) throw new CliError("You are signed out. Run: baalda login", EXIT.signedOut);
  return { kind: "person", userId: r.body.user.id, email: r.body.user.email, name: r.body.user.name };
}

/**
 * The server a folder already syncs with, when it isn't the one signed in to
 * last and none was named: a folder stays with its server, as it stays with its
 * vault after `baalda use`.
 */
export function folderServer(
  s: Saved,
  folder: string | null,
  named: { server?: string; token?: string },
): string | undefined {
  if (!folder || named.server || named.token) return undefined;
  const at = knownFolder(s, folder)?.server;
  if (!at || at === s.current) return undefined;
  if (!s.servers[at]) {
    throw new CliError(`This folder syncs with ${at}, where you are signed out. Run: baalda login --server ${at}`, EXIT.signedOut);
  }
  return at;
}

export function requireSignIn(flags: Flags): { server: string; signIn: SavedSignIn; fromEnv: boolean } {
  const r = resolveSignIn({ server: flags.server as string | undefined });
  if (!r.signIn) {
    throw new CliError(`You are not signed in to ${r.server}. Run: baalda login`, EXIT.signedOut);
  }
  return { server: r.server, signIn: r.signIn, fromEnv: r.fromEnv };
}

/**
 * The page to open for a code, only when it is this server's own sign-in page:
 * the address comes from the server, and opening whatever it names (another
 * site, a file, an app link, or on Windows text the command shell would run)
 * is not this program's to do.
 */
export function signInPage(server: string, url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.origin !== new URL(server).origin || u.pathname !== "/device") return null;
  if ([...u.searchParams.keys()].some((k) => k !== "user_code")) return null;
  const code = u.searchParams.get("user_code");
  if (code !== null && !/^[A-Za-z0-9-]{1,16}$/.test(code)) return null;
  // Written again from the checked parts, so nothing else in it comes along.
  return `${u.origin}/device${code === null ? "" : `?user_code=${code}`}`;
}

function openBrowser(url: string): void {
  const cmd =
    process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
  try {
    const child = spawn(cmd[0], cmd.slice(1), { stdio: "ignore", detached: true, windowsHide: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* no browser: the link is printed */
  }
}

function canOpenBrowser(flags: Flags): boolean {
  if (flags["no-browser"] || !process.stdout.isTTY) return false;
  if (process.platform === "darwin" || process.platform === "win32") return true;
  return !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    process.stderr.write("Paste the token, then press Enter: ");
  }
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) {
    chunks.push(c as Buffer);
    if (process.stdin.isTTY && Buffer.concat(chunks).includes(10)) break;
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function remember(server: string, signIn: SavedSignIn): void {
  updateSaved((s) => {
    const before = s.servers[server];
    s.servers[server] = { ...signIn, defaultVault: before?.userId === signIn.userId ? before.defaultVault : undefined };
    s.current = server;
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function login(flags: Flags): Promise<void> {
  const server = normalizeServer(
    (flags.server as string | undefined) ?? envSetting("BAALDA_SERVER") ?? loadSaved().current ?? DEFAULT_SERVER,
  );

  if (flags["with-token"]) {
    const token = await readStdin();
    if (!token) throw new CliError("No token was given.", EXIT.error);
    const draft: SavedSignIn = {
      kind: token.startsWith("mcp_") ? "token" : "person",
      token,
      email: "",
      userId: "",
      savedAt: new Date().toISOString(),
    };
    const who = await whoIs(server, draft).catch((e: unknown) => {
      if (e instanceof CliError && e.code === EXIT.signedOut) {
        throw new CliError("The server did not accept that token.", EXIT.signedOut);
      }
      throw e;
    });
    remember(server, { ...draft, email: who.email, userId: who.userId });
    if (flags.json) return sayJson({ server, ...who });
    say(
      who.kind === "token"
        ? `Saved. This token syncs the vault "${who.vault?.name ?? who.vault?.id}" as ${who.agent ? "the agent " : ""}${who.name || who.email}.`
        : `Signed in as ${who.email}.`,
    );
    return;
  }

  const start = await call<{
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
    error?: string;
  }>(server, "POST", "/api/auth/device/code", { body: { client_id: CLI_CLIENT_ID }, raw: true });
  if (start.status === 403) {
    throw new CliError(
      "Signing in with a code is turned off on this server. Make a token in the app (Vault Settings, then MCP) and run: baalda login --with-token",
      EXIT.error,
    );
  }
  if (start.status === 404) {
    throw new CliError("This server is too old for baalda login. Use a token: baalda login --with-token", EXIT.error);
  }
  if (start.status !== 200) {
    const b = start.body as { message?: string; error?: string };
    throw new CliError(`Could not start signing in (${b.message ?? b.error ?? start.status}).`, EXIT.error);
  }
  const code = `${start.body.user_code.slice(0, 4)}-${start.body.user_code.slice(4)}`;
  process.stderr.write(
    plain(`\nTo sign in, open this page in a browser:\n\n    ${start.body.verification_uri}\n\nand enter the code:  ${code}\n\n`) +
      `You can also approve it in the Baalda app: Account Settings, then Sign in a command line.\n\n`,
  );
  const page = signInPage(server, start.body.verification_uri_complete);
  if (page && canOpenBrowser(flags)) openBrowser(page);
  process.stderr.write("Waiting for you to allow it…\n");

  let interval = Math.max(1, start.body.interval) * 1000;
  const until = Date.now() + start.body.expires_in * 1000;
  let token: string | null = null;
  while (Date.now() < until) {
    await sleep(interval);
    const r = await call<{ access_token?: string; error?: string }>(server, "POST", "/api/auth/device/token", {
      body: {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: start.body.device_code,
        client_id: CLI_CLIENT_ID,
      },
      raw: true,
    }).catch(() => null); // a dropped connection: ask again next time
    if (!r) continue;
    if (r.status === 200 && r.body.access_token) {
      token = r.body.access_token;
      break;
    }
    const err = r.body?.error;
    if (err === "authorization_pending") continue;
    if (err === "slow_down") {
      interval += 5000;
      continue;
    }
    if (err === "access_denied") throw new CliError("Not allowed. Nothing was signed in.", EXIT.signedOut);
    if (err === "expired_token") break;
    if (r.status === 429) {
      interval += 5000;
      continue;
    }
    throw new CliError(`Signing in failed (${err ?? r.status}).`, EXIT.error);
  }
  if (!token) throw new CliError("The code ran out. Run baalda login again.", EXIT.error);

  const draft: SavedSignIn = { kind: "person", token, email: "", userId: "", savedAt: new Date().toISOString() };
  const who = await whoIs(server, draft);
  remember(server, { ...draft, email: who.email, userId: who.userId });
  // Names this sign-in in the person's computers list ("a Linux computer").
  await call(server, "POST", "/api/me/computers/seen", { token, body: { platform: platformName() }, raw: true }).catch(
    () => {},
  );
  if (flags.json) return sayJson({ server, ...who });
  say(`Signed in as ${who.email}. Your other computers will show a notice about this sign-in.`);
}

export async function logout(flags: Flags): Promise<void> {
  if (envSetting("BAALDA_TOKEN")) {
    throw new CliError("This command line uses BAALDA_TOKEN. Remove it from the environment instead.", EXIT.error);
  }
  const { server, signIn } = requireSignIn(flags);
  let ended = true;
  if (signIn.kind === "person") {
    // Ends the sign-in on the server too, so the saved copy is worthless.
    ended = await call(server, "POST", "/api/auth/sign-out", { token: signIn.token, body: {}, raw: true }).then(
      (r) => (r.status >= 200 && r.status < 300) || r.status === 401,
      () => false,
    );
  }
  updateSaved((s) => {
    delete s.servers[server];
    // Keep naming this server, so "you are signed out" says where.
    if (s.current === server && Object.keys(s.servers).length) s.current = Object.keys(s.servers)[0];
  });
  if (flags.json) return sayJson({ server, signedOut: true, endedOnServer: signIn.kind === "person" ? ended : false });
  if (!ended) {
    return say(
      `Forgotten on this computer, but ${server} didn't confirm the sign-out, so this sign-in may still work there. To end it, open the app: Account Settings, Profile, Your computers.`,
    );
  }
  say(
    signIn.kind === "token"
      ? "Forgotten on this computer. The token itself still works until it is deleted in the app."
      : "Signed out.",
  );
}

export async function whoami(flags: Flags): Promise<void> {
  const { server, signIn, fromEnv } = requireSignIn(flags);
  const who = await whoIs(server, signIn);
  const def = loadSaved().servers[server]?.defaultVault;
  if (flags.json) return sayJson({ server, fromEnvironment: fromEnv, ...who, defaultVault: def ?? null });
  if (who.kind === "token") {
    say(`${who.agent ? "Agent" : "Token of"} ${who.name || who.email}, for the vault "${who.vault?.name ?? who.vault?.id}" on ${server}`);
  } else {
    say(`${who.email} on ${server}${def ? ` (vault: ${def.name})` : ""}`);
  }
}

export interface VaultRow {
  id: string;
  name: string;
  slug?: string;
}

export async function listVaults(server: string, signIn: SavedSignIn): Promise<VaultRow[]> {
  if (signIn.kind === "token") {
    const who = await whoIs(server, signIn);
    return who.vault ? [{ id: who.vault.id, name: who.vault.name ?? who.vault.id }] : [];
  }
  const r = await call<VaultRow[]>(server, "GET", "/api/auth/organization/list", { token: signIn.token });
  return (r.body ?? []).map((o) => ({ id: o.id, name: o.name, slug: o.slug }));
}

/** By id, exact name (any case), or a name only one vault starts with. */
export function pickVault(rows: VaultRow[], wanted: string): VaultRow {
  const w = wanted.trim().toLowerCase();
  const byId = rows.find((r) => r.id === wanted.trim());
  if (byId) return byId;
  const exact = rows.filter((r) => r.name.toLowerCase() === w || r.slug === w);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new CliError(
      `More than one vault is called "${wanted}". Use its id:\n${exact.map((r) => `  ${r.id}  ${r.name}`).join("\n")}`,
      EXIT.error,
    );
  }
  const prefix = rows.filter((r) => r.name.toLowerCase().startsWith(w));
  if (prefix.length === 1) return prefix[0];
  throw new CliError(`No vault called "${wanted}". See them with: baalda vaults`, EXIT.error);
}

export async function vaults(flags: Flags): Promise<void> {
  const { server, signIn } = requireSignIn(flags);
  const rows = await listVaults(server, signIn);
  const def = loadSaved().servers[server]?.defaultVault?.id;
  if (flags.json) return sayJson(rows.map((r) => ({ ...r, default: r.id === def })));
  if (rows.length === 0) return say("No vaults yet. Make one: baalda vault create <name>");
  for (const r of rows) say(`${r.id === def ? "*" : " "} ${r.name}   (${r.id})`);
}

export async function use(flags: Flags, wanted: string | undefined): Promise<void> {
  if (!wanted) throw new CliError("Which vault? Usage: baalda use <vault>", EXIT.error);
  const { server, signIn, fromEnv } = requireSignIn(flags);
  if (fromEnv) throw new CliError("A token from BAALDA_TOKEN always syncs its own vault.", EXIT.error);
  const v = pickVault(await listVaults(server, signIn), wanted);
  updateSaved((s) => {
    if (s.servers[server]) s.servers[server].defaultVault = { id: v.id, name: v.name };
  });
  if (flags.json) return sayJson(v);
  say(`baalda sync will now use the vault "${v.name}".`);
}

export async function vaultCreate(flags: Flags, name: string | undefined): Promise<void> {
  const clean = (name ?? "").trim();
  if (!clean) throw new CliError("Give it a name: baalda vault create <name>", EXIT.error);
  const { server, signIn } = requireSignIn(flags);
  if (signIn.kind === "token") {
    throw new CliError("A token can't make vaults. Sign in as a person: baalda login", EXIT.error);
  }
  let made: VaultRow | null = null;
  for (let i = 0; i < 4 && !made; i++) {
    const slug = i === 0 ? slugifyName(clean) : `${slugifyName(clean)}-${slugSuffix()}`;
    const r = await call<VaultRow & { message?: string; code?: string }>(
      server,
      "POST",
      "/api/auth/organization/create",
      { token: signIn.token, body: { name: clean, slug }, raw: true },
    );
    if (r.status >= 200 && r.status < 300) made = r.body;
    else if (![400, 409, 422].includes(r.status)) {
      throw new CliError(`Could not make the vault (${r.body?.message ?? r.body?.code ?? r.status}).`, EXIT.error);
    }
  }
  if (!made) throw new CliError("Could not make the vault. Try another name.", EXIT.error);
  const { id, name: madeName } = made;
  updateSaved((s) => {
    // Nothing is saved for a sign-in that came from BAALDA_TOKEN.
    const mine = s.servers[server];
    if (mine && !mine.defaultVault) mine.defaultVault = { id, name: madeName };
  });
  if (flags.json) return sayJson({ id: made.id, name: made.name, slug: made.slug });
  say(`Made the vault "${made.name}". Start syncing it with: baalda sync --vault "${made.name}"`);
}
