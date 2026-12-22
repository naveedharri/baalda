// The Baalda command line. `baalda help` lists the commands.

import "./platform/globals";
import { CliError, EXIT, failureValue } from "./config";
import { login, logout, use, vaultCreate, vaults, whoami } from "./account";
import { statusCmd, sync } from "./sync";
import { stopCmd } from "./background";
import { doctor } from "./doctor";
import { VERSION } from "./http";
import { note, say, sayJson } from "./out";
import { parseArgs } from "./args";

const HELP = `Baalda command line ${VERSION}: keep a Baalda vault in sync with a folder.

Signing in
  baalda login                 sign in as yourself (a code you allow in a browser or the app)
  baalda login --with-token    use a token made in the app (read from standard input)
  baalda logout                sign out on this computer
  baalda whoami                who this command line is signed in as

Vaults
  baalda vaults                your vaults (* = the one sync uses)
  baalda use <vault>           the vault sync uses when none is named
  baalda vault create <name>   make a new vault

Syncing
  baalda sync [folder]         sync once and stop (default folder: ~/Baalda Vaults/<vault>)
  baalda sync --watch          keep syncing until stopped (Ctrl-C)
  baalda sync --background     keep syncing after this window is closed
  baalda stop [folder]         stop a sync that keeps going (--all: every one)
  baalda status [folder]       what the last or running sync did
  baalda doctor [folder]       check this computer and the server

Options
  --vault <name>      which vault (name or id)
  --server <url>      which Baalda server (default: the last one you signed in to)
  --json              answer in JSON
  --mode mirror       keep a read-only copy: nothing goes to the server, changes made here are put back
  --upload-folder     allow syncing a folder that already has files
  --timeout <min>     stop a one-time sync after this many minutes (default 30)
  --no-browser        don't open a browser for baalda login
  --verbose           show what the sync engine is doing

Environment
  BAALDA_TOKEN, BAALDA_SERVER   a token and server for services (wins over a saved sign-in)

Exit codes: 0 done, 1 failed, 2 signed out or no access, 3 folder missing,
4 update needed, 5 folder in use by another app.`;

async function main(): Promise<void> {
  const { words, flags } = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = words;
  if (flags.version) return say(VERSION);
  if (flags.help || !cmd || cmd === "help") return say(HELP);
  switch (cmd) {
    case "login":
      return login(flags);
    case "logout":
      return logout(flags);
    case "whoami":
      return whoami(flags);
    case "vaults":
      return vaults(flags);
    case "vault":
      if (rest[0] === "create") return vaultCreate(flags, rest.slice(1).join(" "));
      throw new CliError("Usage: baalda vault create <name>", EXIT.error);
    case "use":
      return use(flags, rest.join(" ") || undefined);
    case "sync":
      return sync(flags, rest[0]);
    case "stop":
      return stopCmd(flags, rest[0]);
    case "status":
      return statusCmd(flags, rest[0]);
    case "doctor":
      return doctor(flags, rest[0]);
    default:
      throw new CliError(`There is no command "${cmd}". See: baalda help`, EXIT.error);
  }
}

main().then(
  () => {
    // `sync --watch` keeps running on its own timers and sockets.
  },
  (e: unknown) => {
    // With --json a failure is one JSON value on stdout too, so a script
    // reading it never gets nothing.
    const failed = failureValue(e);
    note(e instanceof CliError ? e.message : `Something went wrong: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    if (process.argv.includes("--json")) sayJson(failed);
    process.exit(failed.exitCode);
  },
);
