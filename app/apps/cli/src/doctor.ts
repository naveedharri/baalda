// `baalda doctor`: what would stop syncing on this computer, in plain words.

import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSignIn } from "./config";
import { whoIs } from "./account";
import { call, VERSION } from "./http";
import { addonPath, nativeTarget } from "./addon";
import { say, sayJson, type Flags } from "./out";
import { keysOn } from "./serverKeys";
import { caseTwinsMessage, findCaseTwins } from "./caseTwins";

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/** "0.1.9" older than "0.1.10"? A build that names no version ("dev") is never older. */
export function isOlder(have: string, want: string): boolean {
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number);
  const a = parse(have);
  const b = parse(want);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

function countFolders(root: string, cap = 200_000): number {
  let n = 0;
  const walk = (d: string) => {
    if (n >= cap) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory() && !e.isSymbolicLink() && e.name !== ".context" && e.name !== ".git" && e.name !== "node_modules") {
        n++;
        walk(join(d, e.name));
      }
    }
  };
  walk(root);
  return n;
}

export async function doctor(flags: Flags, folderArg: string | undefined): Promise<void> {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  const major = Number(process.versions.node.split(".")[0]);
  add("Node", major >= 22, `${process.versions.node}${major >= 22 ? "" : " (needs 22 or newer)"}`);

  try {
    const require = createRequire(import.meta.url);
    require(addonPath());
    add("Native part", true, nativeTarget() ?? `${process.platform}-${process.arch}`);
  } catch (e) {
    add("Native part", false, (e as Error).message.split("\n")[0]);
  }

  if (process.platform === "linux") {
    const ca = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"].find((p) =>
      existsSync(p),
    );
    // Without a store the bundled roots are used: fine for public servers, not
    // for a company's own certificate authority.
    add("Certificates", true, ca ?? "none on this computer: the bundled ones are used (install ca-certificates for your company's own)");
  }

  const { server, signIn } = resolveSignIn({ server: flags.server as string | undefined });
  let features: string[] = [];
  try {
    const h = await call<{ version?: string; features?: string[]; minDesktopVersion?: string }>(
      server,
      "GET",
      "/health",
      { raw: true },
    );
    features = h.body?.features ?? [];
    add("Server", h.status === 200, `${server}, version ${h.body?.version ?? "?"}`);
    const min = h.body?.minDesktopVersion;
    if (min && isOlder(VERSION, min)) {
      add("Version", false, `${VERSION}; this server wants ${min} or newer: npm install -g @baalda/cli`);
    }
    const keys = keysOn(features);
    add(
      "Vault keys",
      keys !== "tooOld",
      { server: "kept by the server", none: "not used by this server", tooOld: "this server is too old for the command line" }[keys],
    );
  } catch (e) {
    add("Server", false, (e as Error).message);
  }

  if (!signIn) add("Signed in", false, "no: run baalda login");
  else {
    try {
      const who = await whoIs(server, signIn);
      add("Signed in", true, who.kind === "token" ? `token for "${who.vault?.name}"` : who.email);
      if (signIn.kind === "token") {
        add("Server accepts tokens", features.includes("token-sync"), features.includes("token-sync") ? "yes" : "no");
      }
    } catch (e) {
      add("Signed in", false, (e as Error).message);
    }
  }

  if (folderArg) {
    const folder = resolve(folderArg);
    if (!existsSync(folder)) add("Folder", false, `${folder} does not exist`);
    else {
      try {
        accessSync(folder, constants.W_OK);
        add("Folder", statSync(folder).isDirectory(), folder);
      } catch {
        add("Folder", false, `${folder} can't be written to`);
      }
      try {
        const lock = JSON.parse(readFileSync(join(folder, ".context", "sync.lock"), "utf8")) as {
          app: string;
          host: string;
          heartbeatAt: number;
        };
        const live = Date.now() - lock.heartbeatAt < 90_000;
        add(
          "Other apps",
          true,
          live ? `synced right now by ${lock.app === "cli" ? "a command line" : "the Baalda app"} on ${lock.host}` : "none",
        );
      } catch {
        add("Other apps", true, "none");
      }
      const twins = findCaseTwins(folder);
      add("Names", !twins, twins ? caseTwinsMessage(twins) : "no two names differ only in capitals");
      if (process.platform === "linux") {
        try {
          const max = Number(readFileSync("/proc/sys/fs/inotify/max_user_watches", "utf8").trim());
          const folders = countFolders(folder) + 1;
          add(
            "Folder watching",
            folders < max * 0.8,
            `${folders} folders, limit ${max}${folders < max * 0.8 ? "" : ": raise fs.inotify.max_user_watches"}`,
          );
        } catch {
          /* not readable here */
        }
      }
    }
  }

  if (flags.json) {
    sayJson({ version: VERSION, ok: checks.every((c) => c.ok), checks });
  } else {
    say(`Baalda command line ${VERSION}`);
    for (const c of checks) say(`${c.ok ? "ok " : "NO "} ${c.name}: ${c.detail}`);
  }
  if (!checks.every((c) => c.ok)) process.exitCode = 1;
}
