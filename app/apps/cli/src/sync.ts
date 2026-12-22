// `baalda sync`: keep one vault folder in sync with the desktop app's own
// sync engine, unchanged. Once (until nothing is owed) or `--watch` (until
// stopped).

import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { flushStorage, keepStorageIn, routeRequests, sendHeaders } from "./platform/globals";
import { handleLocally, setHost, type NativeHost } from "./platform/tauri-core";
import { deliver, listen } from "./platform/tauri-event";
import {
  cliKeyRequired,
  cliVaultKeyGate,
  isVaultKeyBlocked,
  setVaultKeyBlockedHandler,
} from "./platform/vaultKeys";
import { listVaults, pickVault, folderServer, requireSignIn, whoIs } from "./account";
import { CliError, EXIT, NetworkError, envSetting, knownFolder, loadSaved, replaceFile, updateSaved } from "./config";
import { note, say, sayJson, type Flags } from "./out";
import { checkFolder, defaultFolder, stampedOrgId } from "./folder";
import { addonPath } from "./addon";
import { inBackground, recordRun, startInBackground } from "./background";
import { caseTwinsAlong, caseTwinsMessage, findCaseTwins } from "./caseTwins";
import { connectionNotices, decideVault, newNotSentLines } from "./runLines";
import { call } from "./http";

const FOLDER_IN_USE = "This folder is in use";
/** What asks a run to stop. Windows has no SIGTERM: closing its window is SIGHUP, Ctrl-Break SIGBREAK. */
const STOP_SIGNALS: NodeJS.Signals[] =
  process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
const STATUS_FILE = "cli-status.json";

export interface NotSent {
  path: string;
  why: string;
}

/** Every change this program made to files in the folder, one per line. */
const CHANGES_LOG = ".context/cli-changes.log";
const CHANGES_LOG_MAX = 5 * 1024 * 1024;

export interface CliStatus {
  pid: number;
  mode: "once" | "watch";
  /** A read-only copy (--mode mirror): nothing is sent. */
  readOnly?: boolean;
  server: string;
  vault: { id: string; name: string };
  email: string;
  startedAt: string;
  updatedAt: string;
  state: "starting" | "syncing" | "synced" | "stopped" | "failed";
  vaultChannel: string;
  pending: string[];
  lastSyncedAt: string | null;
  /** Notes and files on this computer the server does not have, and why. */
  notSent: NotSent[];
  stoppedBecause?: string;
  /** How many changes of each kind this run made to files here. */
  changes?: Record<string, number>;
  recent: string[];
}

/**
 * The vault a sign-in syncs: --vault, else the vault the folder already syncs
 * (this command line synced it with this server, or the folder carries the
 * stamp of a vault this person can see), else the one set with `baalda use`,
 * else the only one.
 */
async function chooseVault(
  flags: Flags,
  server: string,
  signIn: ReturnType<typeof requireSignIn>["signIn"],
  folder?: string | null,
) {
  const who = await whoIs(server, signIn);
  if (signIn.kind === "token") {
    const v = { id: who.vault!.id, name: who.vault!.name ?? who.vault!.id };
    if (flags.vault && pickVault([v], String(flags.vault)).id !== v.id) {
      throw new CliError("This token is for another vault.", EXIT.error);
    }
    return { who, vault: v };
  }
  const rows = await listVaults(server, signIn);
  const known = folder ? knownFolder(loadSaved(), folder) : undefined;
  const syncedHere = known && known.server === server ? known.orgId : null;
  const vault = decideVault({
    rows,
    flagVault: flags.vault ? String(flags.vault) : undefined,
    syncedHere,
    stamped: folder && !syncedHere ? stampedOrgId(folder) : null,
    defaultVault: loadSaved().servers[server]?.defaultVault ?? null,
  });
  return { who, vault };
}

export async function sync(flags: Flags, folderArg: string | undefined): Promise<void> {
  if (flags.mode && flags.mode !== "two-way" && flags.mode !== "mirror") {
    throw new CliError("--mode is two-way or mirror.", EXIT.error);
  }
  const mirror = flags.mode === "mirror";
  // Checked when the options are read (args.ts).
  const timeoutMin = flags.timeout === undefined ? 30 : Number(flags.timeout);
  const watch = !!flags.watch;
  const verbose = !!flags.verbose || !!process.env.BAALDA_DEBUG;
  if (verbose) process.env.BAALDA_VERBOSE = "1";
  const folderGiven = folderArg ? resolve(folderArg) : null;
  const own = folderServer(loadSaved(), folderGiven, {
    server: (flags.server as string | undefined) ?? envSetting("BAALDA_SERVER"),
    token: envSetting("BAALDA_TOKEN"),
  });
  const { server, signIn } = requireSignIn(own ? { ...flags, server: own } : flags);
  // Stopped while still waiting for the server: nothing has started, nothing
  // to put away. (Without this a service manager's stop read as a crash.)
  const stopEarly = () => {
    note("Stopped. Nothing was changed.");
    process.exit(EXIT.ok);
  };
  for (const sig of STOP_SIGNALS) process.on(sig, stopEarly);
  // A run that keeps going outlives a server that is down for a while (a
  // restart, the network coming up after boot); a run once says so and ends.
  const untilReachable = async <T,>(step: () => Promise<T>): Promise<T> => {
    for (let wait = 5_000; ; wait = Math.min(wait * 2, 60_000)) {
      try {
        return await step();
      } catch (e) {
        if (!watch || !(e instanceof NetworkError)) throw e;
        const ms = Math.max(wait * (0.5 + Math.random() / 2), e.retryAfterMs ?? 0);
        note(`${e.message} Trying again in ${Math.round(ms / 1000)} s.`);
        await new Promise((r) => setTimeout(r, ms));
      }
    }
  };
  // `baalda stop` reaches a run that keeps going from here on, also while it
  // waits for the server.
  let onStopRequest: () => void = stopEarly;
  if (watch && !flags.background && folderGiven) recordRun(folderGiven, () => onStopRequest());
  const { who, vault } = await untilReachable(() => chooseVault(flags, server, signIn, folderGiven));
  const folder = resolve(folderArg ?? defaultFolder(vault.name));
  const saved = loadSaved();
  checkFolder({
    folder,
    vaultId: vault.id,
    vaultName: vault.name,
    known: !!knownFolder(saved, folder),
    uploadFolder: !!flags["upload-folder"],
  });
  if (flags.background) return startInBackground({ flags, folder, vault, server });
  if (watch && !folderGiven) recordRun(folder, () => onStopRequest());

  // ---- what the engine prints ----
  const recent: string[] = [];
  const keepLine = (line: string) => {
    recent.push(`${new Date().toISOString()} ${line}`);
    if (recent.length > 50) recent.shift();
  };
  const fmt = (args: unknown[]) =>
    args.map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : JSON.stringify(a))).join(" ");
  // Changes made to files here (`[reconcile] <kind>: <path>`) always show,
  // but a first download put back after a crash can be a thousand of them:
  // the first SHOWN_PER_KIND of each kind, then a count (all with --verbose).
  const SHOWN_PER_KIND = 10;
  const shownByKind = new Map<string, number>();
  const unshownByKind = new Map<string, number>();
  const changeCounts: Record<string, number> = {};
  // Every one of them, kept in the folder (what the screen leaves out too).
  let changesLog: string | null = null;
  const logChange = (line: string) => {
    if (!changesLog) return;
    try {
      if (existsSync(changesLog) && statSync(changesLog).size > CHANGES_LOG_MAX) {
        renameSync(changesLog, `${changesLog}.1`);
      }
      appendFileSync(changesLog, `${new Date().toISOString()} ${line}\n`);
    } catch {
      /* the folder may be going away; the screen still has it */
    }
  };
  const sayUnshown = () => {
    for (const [kind, n] of unshownByKind) {
      if (n > 0) note(`[reconcile] ${kind}: ${n} more, all listed in ${changesLog ?? CHANGES_LOG}`);
    }
    unshownByKind.clear();
  };
  const quietLog =
    (always: boolean) =>
    (...args: unknown[]) => {
      const line = fmt(args);
      // The engine's own one-line copy; reportChange says it with its detail.
      if (/^\[reconcile\] \w+:/.test(line)) return;
      if (verbose) return note(line);
      if (!always) return;
      // An error the engine retries says the same line on every try: once per
      // ten minutes is enough for a server log.
      const key = line.slice(0, 160);
      const now = Date.now();
      if ((errorSaidAt.get(key) ?? -Infinity) > now - 600_000) return;
      errorSaidAt.set(key, now);
      if (errorSaidAt.size > 1000) errorSaidAt.clear();
      note(line);
    };
  const errorSaidAt = new Map<string, number>();
  /** One change made to files here, as `[reconcile] <kind>: <path> (<what>)`. */
  const reportChange = (kind: string, line: string) => {
    keepLine(line);
    logChange(line);
    changeCounts[kind] = (changeCounts[kind] ?? 0) + 1;
    const shown = shownByKind.get(kind) ?? 0;
    if (verbose || shown < SHOWN_PER_KIND) {
      shownByKind.set(kind, shown + 1);
      note(line);
    } else unshownByKind.set(kind, (unshownByKind.get(kind) ?? 0) + 1);
  };
  // A long run says what it held back once a minute, and starts showing again.
  const summaryTimer = setInterval(() => {
    sayUnshown();
    shownByKind.clear();
  }, 60_000);
  summaryTimer.unref();
  console.log = quietLog(false);
  console.info = quietLog(false);
  console.debug = quietLog(false);
  console.warn = quietLog(false);
  console.error = quietLog(true);

  // ---- native part ----
  const require = createRequire(import.meta.url);
  let Host: new (cb: (text: string) => void) => NativeHost;
  try {
    ({ Host } = require(addonPath()) as { Host: typeof Host });
  } catch (e) {
    throw new CliError(`The native part of the command line is missing (${(e as Error).message}). Reinstall it.`, EXIT.error);
  }
  const host = new Host((text) => {
    const { event, payload } = JSON.parse(text) as { event: string; payload: unknown };
    deliver(event, payload);
  });
  setHost(host);
  handleLocally("get_server_url", () => server);
  handleLocally("set_server_url", () => null);
  handleLocally("keychain_get", () => signIn.token);
  handleLocally("keychain_set", () => null);
  handleLocally("keychain_delete", () => null);
  handleLocally("vault_secret_get", () => null);
  // A token is no sign-in: the app's sign-in check asks Better Auth, which
  // never answers for one. The server's token route answers in its shape.
  if (signIn.kind === "token") routeRequests((p) => (p === "/api/auth/get-session" ? "/api/token/session" : null));
  // A read-only copy: the server refuses every change from this run (it is
  // the judge), and this program treats every note as view-only, so an edit
  // made here is put back and a new file stays on this computer.
  if (mirror) {
    // Unreachable is not "too old": a run that keeps going waits for it.
    const health = (
      await untilReachable(() => call<{ features?: string[] }>(server, "GET", "/health", { raw: true }))
    ).body;
    if (!health?.features?.includes("read-only-copy")) {
      throw new CliError("This server can't keep a read-only copy yet (it needs an update). Nothing was synced.", EXIT.error);
    }
    sendHeaders({ "x-baalda-read-only": "1" });
    // The server is the judge; this is the second lock. Uploads go out from the
    // native part, which never sees that header, so none may start here.
    for (const cmd of ["upload_attachment"]) {
      handleLocally(cmd, () => {
        throw new Error("read-only copy: nothing is sent to the server");
      });
    }
  }

  const { authManager, api } = await import("../../desktop/src/lib/auth/authManager");
  const ipc = await import("../../desktop/src/lib/ipc");
  const { syncManager, DETAILS_DUE } = await import("../../desktop/src/lib/sync/docSession");
  const { routesToAttachmentSync } = await import("../../desktop/src/lib/sync/attachments");
  const { onClientOutdated } = await import("../../desktop/src/lib/api");
  const { lockScopesByPath, lockBlocksCaller } = await import("../../desktop/src/lib/locks");
  const { reconcileReport } = await import("../../desktop/src/lib/sync/reconcileReport");
  // The app's small notices ("You can only view pic.png, so…") as lines.
  const { setToastSink } = await import("./platform/toast");
  setToastSink((text) => note(`[notice] ${text}`));
  // The app keys some details by code; say those in words.
  const DETAIL_WORDS: Record<string, string> = {
    "delete-not-creator": "only the person who made it can delete it; put back",
    "delete-view-only": "you can only view it; put back",
    self: "your own access change",
  };
  // Files that left this folder for a teammate's delete or for access that
  // ended: the app shows these as the tree changing; a server log needs words.
  syncManager.setRemovalListener((path: string, reason: "deleted" | "revoked" | "gone") => {
    if (reason === "deleted") reportChange("deleted", `[reconcile] deleted: ${path} (a teammate deleted it)`);
    else if (reason === "revoked") {
      reportChange("accessRemoved", `[reconcile] accessRemoved: ${path} (this sign-in can no longer see it)`);
    } else reportChange("removed", `[reconcile] removed: ${path} (no longer on the server for this sign-in)`);
  });
  reconcileReport.subscribe(() => {
    for (const it of reconcileReport.drain()) {
      const where = it.path ?? it.docId ?? "";
      const detail = it.detail ? (DETAIL_WORDS[it.detail] ?? it.detail) : "";
      reportChange(it.kind, `[reconcile] ${it.kind}: ${where}${detail ? ` (${detail})` : ""}`);
    }
  });

  // ---- status, stopping ----
  const status: CliStatus = {
    pid: process.pid,
    mode: watch ? "watch" : "once",
    readOnly: mirror,
    server,
    vault,
    email: who.email,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    state: "starting",
    vaultChannel: "idle",
    pending: [],
    lastSyncedAt: null,
    notSent: [],
    recent,
  };
  /** Everything on this computer the server does not have yet, with why. */
  const notSentNow = (): NotSent[] => {
    const byPath = new Map<string, NotSent>();
    const add = (path: string, why: string) => {
      // In a read-only copy every one of these was made here and never goes up.
      if (mirror) why = "made on this computer; a read-only copy sends nothing";
      if (!byPath.has(path.toLowerCase())) byPath.set(path.toLowerCase(), { path, why });
    };
    const failures = syncManager.syncFailures();
    // A read-only copy puts edits back: there is no edit left to send.
    if (!mirror) for (const f of failures.content) add(f.relPath, f.reason);
    for (const f of failures.registry) if (f.kind !== "pull") add(f.path, f.reason);
    for (const [path, why] of syncManager.localOnlyFilePaths()) {
      add(path, why === "kept" ? "kept on this computer only (the server refused it)" : "not sent yet");
    }
    for (const path of syncManager.refusedFilePaths()) add(path, "the server refused it; it stays on this computer");
    for (const path of syncManager.unsyncedNotePaths()) add(path, "not sent yet");
    return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  };

  let opened = false;
  // A run that keeps going says once, on screen, each thing that will not
  // reach the server and why (a note over the size limit, a refused file):
  // otherwise only `baalda status` knew. Notes merely waiting to go up are not said.
  const notSentSaid = new Set<string>();
  const writeStatus = () => {
    if (!opened) return;
    status.updatedAt = new Date().toISOString();
    status.pending = syncManager.pendingWork();
    status.changes = { ...changeCounts };
    const notSent = notSentNow();
    status.notSent = notSent.slice(0, 500);
    if (watch) {
      for (const line of newNotSentLines(notSent, notSentSaid)) {
        keepLine(line);
        note(line);
      }
    }
    try {
      const p = join(folder, ".context", STATUS_FILE);
      writeFileSync(`${p}.tmp`, JSON.stringify(status, null, 2));
      replaceFile(`${p}.tmp`, p);
    } catch {
      /* the folder may be gone: the run is ending anyway */
    }
  };

  let stopping = false;
  const stop = async (code: number, why?: string) => {
    if (stopping) return;
    stopping = true;
    if (why) note(why);
    if (flags.json && code !== EXIT.ok) sayJson({ ok: false, error: why ?? "stopped", exitCode: code });
    sayUnshown();
    status.state = code === 0 ? "stopped" : "failed";
    status.stoppedBecause = why;
    writeStatus();
    syncManager.disable();
    await Promise.race([syncManager.whenClosed(), new Promise((r) => setTimeout(r, 15_000))]);
    flushStorage();
    host.close();
    process.exit(code);
  };
  const fatal = (code: number, why: string) => void stop(code, why);
  onStopRequest = () => void stop(EXIT.ok, "Stopped on request.");
  // Only stop() ends a run. The engine's own timers and sockets don't keep
  // Node going once it gives up (a server that stops taking this sign-in),
  // and a service must never read that as "done": an empty event loop is
  // said and ends as a failure.
  process.on("beforeExit", () => {
    if (!stopping) fatal(EXIT.error, "Syncing stopped by itself. Nothing was deleted for anyone; run it again to go on.");
  });

  let interrupted = 0;
  for (const sig of STOP_SIGNALS) {
    process.off(sig, stopEarly);
    process.on(sig, () => {
      interrupted++;
      if (interrupted > 1) process.exit(130);
      note("Stopping… (press Ctrl-C again to stop at once)");
      void stop(EXIT.ok);
    });
  }

  // ---- sign-in ----
  let session = await authManager.init();
  // No answer is not a refusal: only a server that answered "no" signs out.
  for (let wait = 5_000; !session && authManager.waitingForServer; wait = Math.min(wait * 2, 60_000)) {
    if (!watch) throw new CliError(`Could not check this sign-in with ${server} (it may be down or restarting). Nothing was changed.`, EXIT.error);
    note(`Could not check this sign-in with ${server}. Trying again in ${Math.round(wait / 1000)} s.`);
    await new Promise((r) => setTimeout(r, wait * (0.5 + Math.random() / 2)));
    session = await authManager.init();
  }
  if (!session) throw new CliError("The server did not accept this sign-in. Run: baalda login", EXIT.signedOut);

  // ---- the folder ----
  // A pair of names differing only in capitals (only a Linux disk holds one)
  // would sync as one note, one file's text over the other's: never start.
  const twins = existsSync(folder) ? findCaseTwins(folder) : null;
  if (twins) {
    host.close();
    throw new CliError(`${caseTwinsMessage(twins)} Nothing was changed.`, EXIT.error);
  }
  let info: Awaited<ReturnType<typeof ipc.openVault>>;
  // A run that keeps going waits for another command line run to let go (a
  // container restarted on another host name can't see the old one is gone,
  // and its lock frees itself within a minute and a half); a run once, or the
  // desktop app holding the folder, is answered at once.
  const waitUntil = Date.now() + 120_000;
  let said = false;
  for (;;) {
    try {
      info = await ipc.openVault(folder);
      break;
    } catch (e) {
      const m = String(e).replace(/^Error:\s*/, "");
      const cliHolds = m.startsWith(FOLDER_IN_USE) && m.includes("the Baalda command line");
      // Started with --background, someone is waiting for the answer.
      const wait = watch && !inBackground() && Date.now() < waitUntil;
      if (wait && cliHolds && !stopping) {
        // The holder's host name may hold dots: cut at the sentence that follows it.
        if (!said) note(`${m.replace(/\.\s+Stop it there first[\s\S]*$/, "")}. Waiting up to 2 minutes for it to stop…`);
        said = true;
        await new Promise((r) => setTimeout(r, 10_000));
        continue;
      }
      host.close();
      if (m.startsWith(FOLDER_IN_USE)) throw new CliError(m, EXIT.folderInUse);
      throw new CliError(`Could not open ${folder}: ${m}`, EXIT.error);
    }
  }
  opened = true;
  keepStorageIn(join(folder, ".context", "cli-storage.json"));
  changesLog = join(folder, CHANGES_LOG);
  await listen("sync-lock-lost", (e: { payload?: { host?: string } }) => {
    // The lock file goes with its folder: say which happened.
    if (!existsSync(folder)) {
      fatal(EXIT.folderMissing, `The folder ${folder} is gone. Stopped; nothing was deleted for anyone.`);
    } else {
      fatal(EXIT.folderInUse, `Another app is now syncing this folder${e.payload?.host ? ` (on ${e.payload.host})` : ""}. Stopped.`);
    }
  });

  // The desktop's files-changed wiring (App.tsx), with no open note.
  await ipc.onFilesChanged((changes, ignored, rulesFile) => {
    if (ignored.length > 0) syncManager.noteIgnoredPaths(ignored);
    if (rulesFile) syncManager.rulesFileChanged();
    if (changes.length === 0 || stopping) return;
    // Such a pair made while running stops the run before the engine sees it.
    const pair = caseTwinsAlong(
      folder,
      changes.map((c) => c.path),
    );
    if (pair) {
      fatal(EXIT.error, `${caseTwinsMessage(pair)} Stopped; neither file was sent or changed.`);
      return;
    }
    syncManager.noteSwapCandidates(changes);
    const forSync: typeof changes = [];
    for (const e of changes) {
      if (routesToAttachmentSync(e.path)) syncManager.handleAttachmentChanged(e.path);
      else forSync.push(e);
    }
    if (forSync.length > 0) syncManager.handleLocalFilesChanged(forSync);
  });
  await ipc.onFilesIndexed((p) => syncManager.handleFilesIndexed(p));

  // ---- what the desktop's screens plug into the engine ----
  syncManager.setVaultKeyGate(cliVaultKeyGate);
  syncManager.setEarlyVaultChannelCheck((vaultId) => !isVaultKeyBlocked(vaultId));
  api.setKeyRequiredHandler(cliKeyRequired);
  setVaultKeyBlockedHandler(() =>
    fatal(
      EXIT.error,
      "The server can't open this vault's notes yet. Open the vault once in the Baalda app, then try again.",
    ),
  );
  onClientOutdated(() =>
    fatal(EXIT.updateNeeded, "This version of the Baalda command line is too old for this server. Update it: npm install -g @baalda/cli"),
  );
  // Deleted, or left, while the connection was down: the sign-in is as good as
  // ever, and the engine would call it signed out or ask forever.
  const vaultGone = async () => {
    if (signIn.kind === "token") return false;
    try {
      await whoIs(server, signIn);
      return !(await listVaults(server, signIn)).some((v) => v.id === vault.id);
    } catch {
      return false; // no answer proves nothing
    }
  };
  const goneMessage = `You are no longer in "${vault.name}": it was deleted, or your access ended. Stopped; the files are kept.`;
  syncManager.setSessionRejectedListener(() => {
    void vaultGone().then((gone) =>
      fatal(
        EXIT.signedOut,
        gone ? goneMessage : "Signed out: the server no longer accepts this sign-in. The files are kept.",
      ),
    );
  });
  const goneTimer = setInterval(() => {
    if (stopping || status.vaultChannel === "synced" || status.state === "starting") return;
    void vaultGone().then((gone) => {
      if (gone && !stopping) fatal(EXIT.signedOut, goneMessage);
    });
  }, 20_000);
  goneTimer.unref();
  syncManager.setMemberRemovedListener((change: { userId: string; orgId: string }) => {
    if (change.userId !== who.userId || change.orgId !== vault.id) return;
    fatal(EXIT.signedOut, "You are no longer in this vault. Stopped; the files are kept.");
  });
  syncManager.setReadOnlyPathCheck(async () => {
    if (mirror) return () => true;
    const vaultId = syncManager.registry.vaultId;
    if (!vaultId) throw new Error("no vault");
    const overlay = await api.listVaultLocks(vaultId);
    const locks = overlay
      .filter((s) => s.permission === "locked" || s.permission === "readonly")
      .map((s) => (s.permission === "readonly" ? { ...s, permission: "locked" as const } : s));
    const lifts = overlay.filter((s) => s.permission === "edit");
    const map = lockScopesByPath(null, locks, who.userId, lifts, syncManager.registry.idToPathIndex());
    return (relPath: string) => lockBlocksCaller(map, relPath);
  });
  // Too many notes removed from the folder at once: never sent as deletes
  // (deleting for everyone happens in the app). The app puts them back when its
  // notice fades; here, after the same wait.
  let heldRestore: ReturnType<typeof setTimeout> | null = null;
  syncManager.setStructureNoticeListener((n) => {
    if (n.rootMissing) {
      fatal(EXIT.folderMissing, `The folder ${folder} is gone. Stopped; nothing was deleted for anyone.`);
      return;
    }
    if (n.pendingDelete && !heldRestore) {
      note(
        `${n.pendingDelete.count} notes were removed from this folder at once. They are not deleted for anyone and will be put back here in 20 seconds. To delete them for everyone, use the Baalda app.`,
      );
      heldRestore = setTimeout(() => {
        heldRestore = null;
        void syncManager.releaseDeleteDecision("dismiss");
      }, 20_000);
    }
  });
  syncManager.setSyncPauseListener((pause: unknown) => {
    if (pause) note(`Sync paused: ${JSON.stringify(pause)}`);
  });
  // A connection lost for more than half a minute is said once, and its return
  // too: a server log otherwise shows nothing through an outage.
  const connection = connectionNotices(note, () => stopping);
  syncManager.setVaultStatusListener((s: string) => {
    status.vaultChannel = s;
    if (s === "synced") status.lastSyncedAt = new Date().toISOString();
    connection(s);
    if (verbose) note(`[cli] vault ${s}`);
    // The server stopped letting this sign-in sync the vault (the engine asks
    // no more). A removal says so in its own words first; this is the rest:
    // a token the server no longer takes, sync with tokens turned off.
    if (s === "no-access") {
      setTimeout(
        () => fatal(EXIT.signedOut, "The server no longer lets this sign-in sync this vault. Stopped; the files are kept."),
        3000,
      );
    }
  });

  // ---- start, retrying what passes by itself ----
  status.state = "syncing";
  note(
    `${mirror ? "Keeping a read-only copy of" : "Syncing"} "${vault.name}" in ${folder}${watch ? " (stop with Ctrl-C)" : ""}`,
  );
  const deadline = Date.now() + timeoutMin * 60_000;
  let wait = 5_000;
  for (;;) {
    const r = await syncManager.enable(
      { ...session, activeOrganizationId: vault.id },
      { orgId: vault.id, name: vault.name, path: info.path, epoch: info.epoch, seedIfEmpty: false },
    );
    if (r.ok) break;
    if (stopping) return;
    if (!r.retryable || (!watch && Date.now() > deadline)) {
      const refused = /^(401|403)\b/.test(r.reason ?? "");
      return fatal(
        refused ? EXIT.signedOut : EXIT.error,
        refused
          ? `The server did not let this sign-in sync this vault (${r.reason}).`
          : `Could not start syncing: ${r.reason ?? "unknown reason"}.`,
      );
    }
    note(`Could not reach the server (${r.reason}). Trying again in ${Math.round(wait / 1000)} s.`);
    await new Promise((res) => setTimeout(res, wait * (0.5 + Math.random() / 2)));
    wait = Math.min(wait * 2, 60_000);
  }
  {
    if (!knownFolder(loadSaved(), folder)) {
      try {
        updateSaved((s) => {
          s.folders = s.folders ?? {};
          s.folders[folder] = { server, orgId: vault.id, firstSyncedAt: new Date().toISOString() };
        });
      } catch (e) {
        note((e as Error).message); // a container with read-only settings still syncs
      }
    }
  }
  const statusTimer = setInterval(writeStatus, 5_000);
  statusTimer.unref();

  if (watch) return; // runs until stopped

  // Once: until the engine owes nothing for a few seconds in a row.
  let quiet = 0;
  let everSynced = false;
  for (;;) {
    await new Promise((res) => setTimeout(res, 1_000));
    if (stopping) return;
    // Names and dates that will be read again later are not work for one run.
    const pending = syncManager.pendingWork().filter((w) => w !== DETAILS_DUE);
    everSynced ||= status.vaultChannel === "synced";
    quiet = pending.length === 0 && everSynced ? quiet + 1 : 0;
    if (quiet >= 3) break;
    if (Date.now() > deadline) {
      return fatal(EXIT.error, `Stopped after ${timeoutMin} minutes with work left: ${pending.join(", ")}.`);
    }
  }
  status.state = "synced";
  status.lastSyncedAt = new Date().toISOString();
  const notSent = notSentNow();
  sayUnshown();
  if (flags.json) sayJson({ vault, folder, synced: true, notSent, changes: changeCounts });
  else {
    say(`Synced "${vault.name}" into ${folder}.`);
    if (notSent.length) {
      say(
        mirror
          ? `${notSent.length} item(s) stay on this computer only (this is a read-only copy):`
          : `${notSent.length} item(s) are not on the server yet:`,
      );
      for (const n of notSent.slice(0, 10)) say(`  ${n.path}: ${n.why}`);
      if (notSent.length > 10) say(`  … and ${notSent.length - 10} more (baalda status --json lists them)`);
    }
  }
  await stop(EXIT.ok);
}

export async function statusCmd(flags: Flags, folderArg: string | undefined): Promise<void> {
  let folder = folderArg ? resolve(folderArg) : null;
  if (!folder) {
    const { server, signIn } = requireSignIn(flags);
    const { vault } = await chooseVault(flags, server, signIn, null);
    folder = defaultFolder(vault.name);
  }
  const p = join(folder, ".context", STATUS_FILE);
  if (!existsSync(p)) throw new CliError(`${folder} has not been synced from the command line yet.`, EXIT.error);
  const s = JSON.parse(readFileSync(p, "utf8")) as CliStatus;
  let running = false;
  try {
    process.kill(s.pid, 0);
    running = Date.now() - Date.parse(s.updatedAt) < 30_000;
  } catch {
    running = false;
  }
  if (flags.json) return sayJson({ ...s, running });
  say(`Vault:        ${s.vault.name}`);
  say(`Folder:       ${folder}`);
  say(`Signed in as: ${s.email} on ${s.server}`);
  say(`Running:      ${running ? `yes (${s.mode === "watch" ? "keeps syncing" : "once"})` : "no"}`);
  if (s.readOnly) say("Mode:         read-only copy (changes made here are put back)");
  say(`Last synced:  ${s.lastSyncedAt ?? "never"}`);
  if (!running && s.stoppedBecause) say(`Stopped:      ${s.stoppedBecause}`);
  if (running && s.pending.length) say(`Working on:   ${s.pending.join(", ")}`);
  if (s.notSent.length) {
    say(s.readOnly ? `On this computer only (${s.notSent.length}):` : `Not on the server yet (${s.notSent.length}):`);
    for (const n of s.notSent.slice(0, 20)) say(typeof n === "string" ? `  ${n}` : `  ${n.path}: ${n.why}`);
    if (s.notSent.length > 20) say(`  … and ${s.notSent.length - 20} more (--json lists them)`);
  }
  if (s.recent.length) {
    say("Recent:");
    for (const r of s.recent.slice(-10)) say(`  ${r}`);
  }
}
