// `baalda sync --background` and `baalda stop`.
//
// Every run that keeps going leaves a small record in the settings folder
// (runs/<pid>.json) and looks there for a request to stop. A request is a file,
// not a signal: Windows has no way to ask a program without a window to end,
// and a process id alone may by now belong to something else.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { CliError, EXIT, configDir, replaceFile } from "./config";
import { say, sayJson, type Flags } from "./out";

export interface RunRecord {
  pid: number;
  folder: string;
  background: boolean;
  startedAt: string;
  log?: string;
}

/** Set for a run started by --background: where its lines go. */
const LOG_ENV = "BAALDA_BACKGROUND_LOG";
const LOG_MAX = 5 * 1024 * 1024;
/** A run touches its record this often; one much older belongs to a run that died. */
const TOUCH_MS = 10_000;
const DEAD_AFTER_MS = 60_000;

const runsDir = () => join(configDir(), "runs");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** This run was started by --background. */
export const inBackground = () => !!process.env[LOG_ENV];

/** The folder itself when it is reached through a link (as typed when it is gone). */
function real(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
}

export function sameFolder(a: string, b: string, platform: string = process.platform): boolean {
  if (platform === process.platform) [a, b] = [real(a), real(b)];
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** The runs going on this computer for this user; records left by dead ones are removed. */
export function listRuns(): RunRecord[] {
  let names: string[];
  try {
    names = readdirSync(runsDir());
  } catch {
    return [];
  }
  const out: RunRecord[] = [];
  for (const n of names) {
    const pid = Number(/^(\d+)\.json$/.exec(n)?.[1]);
    if (!pid) continue;
    const p = join(runsDir(), n);
    try {
      if (!alive(pid) || Date.now() - statSync(p).mtimeMs > DEAD_AFTER_MS) {
        // Only a process that is gone: a computer waking from sleep has old records of live runs.
        if (!alive(pid)) {
          rmSync(p, { force: true });
          rmSync(join(runsDir(), `${pid}.stop`), { force: true });
        }
        continue;
      }
      const r = JSON.parse(readFileSync(p, "utf8")) as RunRecord;
      if (r.pid === pid && typeof r.folder === "string") out.push(r);
    } catch {
      /* being written, or gone meanwhile */
    }
  }
  return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

/** Record this run and call `onStop` once when asked to stop. */
export function recordRun(folder: string, onStop: () => void): void {
  const mine = join(runsDir(), `${process.pid}.json`);
  const request = join(runsDir(), `${process.pid}.stop`);
  const log = process.env[LOG_ENV];
  const record: RunRecord = { pid: process.pid, folder, background: !!log, startedAt: new Date().toISOString(), log };
  try {
    mkdirSync(runsDir(), { recursive: true, mode: 0o700 });
    rmSync(request, { force: true });
    writeFileSync(`${mine}.tmp`, JSON.stringify(record), { mode: 0o600 });
    replaceFile(`${mine}.tmp`, mine);
  } catch {
    return; // settings folder can't be written (a container): Ctrl-C and signals still stop it
  }
  let touched = Date.now();
  const timer = setInterval(() => {
    if (existsSync(request)) {
      clearInterval(timer);
      rmSync(request, { force: true });
      onStop();
      return;
    }
    if (Date.now() - touched >= TOUCH_MS) {
      touched = Date.now();
      try {
        utimesSync(mine, new Date(), new Date());
      } catch {
        /* the settings folder went away */
      }
    }
  }, 1_000);
  timer.unref();
  process.on("exit", () => {
    rmSync(mine, { force: true });
    rmSync(request, { force: true });
  });
}

/** Which run `baalda stop` means: the folder named, else the only one going. */
export function pickRun(runs: RunRecord[], folder: string | null, all: boolean, platform?: string): RunRecord[] {
  if (all) return runs;
  if (folder) return runs.filter((r) => sameFolder(r.folder, folder, platform));
  if (runs.length > 1) {
    throw new CliError(
      `More than one folder is syncing. Say which, or use --all:\n${runs.map((r) => `  ${r.folder}`).join("\n")}`,
      EXIT.error,
    );
  }
  return runs;
}

export async function stopCmd(flags: Flags, folderArg: string | undefined): Promise<void> {
  const picked = pickRun(listRuns(), folderArg ? resolve(folderArg) : null, !!flags.all);
  for (const r of picked) writeFileSync(join(runsDir(), `${r.pid}.stop`), "", { mode: 0o600 });
  // A run puts its last changes away first (15 s at most).
  const until = Date.now() + 25_000;
  while (picked.some((r) => alive(r.pid) && existsSync(join(runsDir(), `${r.pid}.json`))) && Date.now() < until) await sleep(200);
  const left = picked.filter((r) => alive(r.pid) && existsSync(join(runsDir(), `${r.pid}.json`)));
  if (left.length) {
    throw new CliError(`Still stopping: ${left.map((r) => `${r.folder} (process ${r.pid})`).join(", ")}. Look again in a moment.`, EXIT.error);
  }
  if (flags.json) return sayJson({ stopped: picked.map((r) => r.folder) });
  if (!picked.length) return say(folderArg ? `Nothing is syncing ${resolve(folderArg)}.` : "Nothing is syncing.");
  for (const r of picked) say(`Stopped syncing ${r.folder}. The files stay.`);
}

export async function startInBackground(o: {
  flags: Flags;
  folder: string;
  vault: { id: string; name: string };
  server: string;
}): Promise<void> {
  const { flags, folder, vault } = o;
  if (listRuns().some((r) => sameFolder(r.folder, folder))) {
    throw new CliError(`${folder} is already syncing. Stop it with: baalda stop`, EXIT.folderInUse);
  }
  // Beside the sign-ins, not in the vault folder: Windows can't remove a
  // folder while a program has a file open in it.
  const logs = join(configDir(), "logs");
  try {
    mkdirSync(logs, { recursive: true, mode: 0o700 });
  } catch (e) {
    throw new CliError(`Could not write to ${configDir()} (${(e as NodeJS.ErrnoException).code}), where a background sync keeps its log. BAALDA_CONFIG_DIR can name another folder.`, EXIT.error);
  }
  const safe = basename(folder).replace(/[^\p{L}\p{N}._-]+/gu, "-").slice(0, 60);
  const log = join(logs, `${safe}-${createHash("sha256").update(folder).digest("hex").slice(0, 8)}.log`);
  if (existsSync(log) && statSync(log).size > LOG_MAX) replaceFile(log, `${log}.1`);
  const from = existsSync(log) ? statSync(log).size : 0;
  const fd = openSync(log, "a", 0o600);
  const args = [process.argv[1], "sync", folder, "--vault", vault.id, "--server", o.server, "--watch"];
  if (flags.mode) args.push("--mode", String(flags.mode));
  if (flags["upload-folder"]) args.push("--upload-folder");
  if (flags.verbose) args.push("--verbose");
  let ended: number | null = null;
  const child = spawn(process.execPath, args, {
    detached: true,
    windowsHide: true,
    cwd: homedir(),
    stdio: ["ignore", fd, fd],
    env: { ...process.env, [LOG_ENV]: log },
  });
  child.on("error", () => (ended = EXIT.error));
  child.on("exit", (code) => (ended = code ?? EXIT.error));
  closeSync(fd);
  const lastLines = () => readFileSync(log).subarray(from).toString("utf8").trim().split("\n").slice(-5).join("\n");
  const connected = () => {
    try {
      const s = JSON.parse(readFileSync(join(folder, ".context", "cli-status.json"), "utf8")) as { pid: number; vaultChannel: string };
      return s.pid === child.pid && s.vaultChannel === "synced";
    } catch {
      return false;
    }
  };
  const until = Date.now() + 45_000;
  while (ended === null && !connected() && Date.now() < until) await sleep(250);
  if (ended !== null) throw new CliError(`It did not start:\n${lastLines()}`, ended || EXIT.error);
  child.unref();
  if (flags.json) sayJson({ background: true, pid: child.pid, folder, vault, log });
  else {
    say(`"${vault.name}" is syncing in the background, in ${folder}.`);
    if (!connected()) say("It is still connecting; it keeps trying by itself.");
    say("");
    say("  See how it is doing:  baalda status " + quoted(folder));
    say("  Stop it:              baalda stop");
    say(`  What it says:         ${log}`);
    say("");
    say("It goes on after you close this window. After a restart of the computer, start it again.");
  }
  process.exit(EXIT.ok);
}

const quoted = (s: string) => (/\s/.test(s) ? `"${s}"` : s);
