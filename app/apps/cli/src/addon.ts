// Where the native part (crates/baalda-node) is: one answer for every command.
//
// 1. BAALDA_NODE_ADDON, for development and tests.
// 2. A file next to the bundle (a checkout's dist/, or a Docker image that
//    copies it there).
// 3. The package for this computer, which npm installs beside the main one as
//    an optional dependency (only the one matching this computer is fetched).

import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError, EXIT } from "./config";
import { PACKAGE_NAME } from "./http";

export const ADDON_FILE = "baalda_node.node";

/** The computers a native part is built for, by npm's os/cpu names. */
// Windows is not in the beta: its native part has never been run there.
export const NATIVE_TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64-gnu", "linux-arm64-gnu"] as const;

/** Alpine and other musl systems: the Linux builds need glibc. */
export function isMusl(): boolean {
  if (process.platform !== "linux") return false;
  const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined;
  return !report?.header?.glibcVersionRuntime;
}

/** This computer's target name, or null when none is built for it. */
export function nativeTarget(): string | null {
  const base = `${process.platform}-${process.arch}`;
  const name =
    process.platform === "linux" ? `${base}-gnu` : process.platform === "win32" ? `${base}-msvc` : base;
  return (NATIVE_TARGETS as readonly string[]).includes(name) ? name : null;
}

export function addonPath(): string {
  const own = process.env.BAALDA_NODE_ADDON?.trim();
  if (own) return resolve(own);
  const beside = join(dirname(fileURLToPath(import.meta.url)), ADDON_FILE);
  if (existsSync(beside)) return beside;
  if (isMusl()) {
    throw new CliError(
      "This computer uses musl (Alpine Linux, for example), which the Baalda command line doesn't support yet. Use a Debian or Ubuntu based system or image.",
      EXIT.error,
    );
  }
  const target = nativeTarget();
  if (!target) {
    throw new CliError(`The Baalda command line doesn't run on ${process.platform}-${process.arch} yet.`, EXIT.error);
  }
  try {
    return createRequire(import.meta.url).resolve(`${PACKAGE_NAME}-${target}/${ADDON_FILE}`);
  } catch {
    throw new CliError(
      `The part of the Baalda command line for this computer (${target}) is missing. Install it again: npm install -g ${PACKAGE_NAME}`,
      EXIT.error,
    );
  }
}
