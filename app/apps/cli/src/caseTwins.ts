// Two names in one folder that differ only in capitals (Plan.md and plan.md).
// Mac and Windows disks can't hold both; a Linux disk can. The server keeps one
// name per spelling-ignoring-capitals, and the sync engine treats such names as
// one note, so syncing the pair would put one file's text into the other.
// The command line therefore never syncs a folder that holds such a pair: it
// says which names, and touches neither file.

import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { BUILD_DIRS, isFloorName } from "../../desktop/src/lib/syncRules/folders";

const fold = (name: string) => name.normalize("NFC").toLowerCase();

/** Names Baalda never syncs: no pair among them matters. */
function skipped(name: string): boolean {
  return name.startsWith(".") || isFloorName(name) || BUILD_DIRS.includes(name);
}

/** The first pair of names in `dir` (relative `rel`) that differ only in capitals. */
function pairIn(dir: string, rel: string): [string, string] | null {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  return pairAmong(names, rel);
}

/** The first two of `names` (one folder's entries) that differ only in capitals. */
export function pairAmong(names: readonly string[], rel = ""): [string, string] | null {
  const seen = new Map<string, string>();
  for (const n of names) {
    if (skipped(n)) continue;
    const k = fold(n);
    const other = seen.get(k);
    if (other !== undefined && other !== n) return [rel ? `${rel}/${other}` : other, rel ? `${rel}/${n}` : n];
    seen.set(k, n);
  }
  return null;
}

/** Walk the whole folder (no symlinks followed) for the first such pair. */
export function findCaseTwins(root: string): [string, string] | null {
  const stack: string[] = [""];
  while (stack.length > 0) {
    const rel = stack.pop() as string;
    const abs = rel ? join(root, rel) : root;
    const pair = pairIn(abs, rel);
    if (pair) return pair;
    let names: string[];
    try {
      names = readdirSync(abs);
    } catch {
      continue;
    }
    for (const n of names) {
      if (skipped(n)) continue;
      try {
        if (lstatSync(join(abs, n)).isDirectory()) stack.push(rel ? `${rel}/${n}` : n);
      } catch {
        // gone meanwhile
      }
    }
  }
  return null;
}

/** The pair, if any, along the folders of the changed paths (one look per folder). */
export function caseTwinsAlong(root: string, relPaths: readonly string[]): [string, string] | null {
  const looked = new Set<string>();
  for (const p of relPaths) {
    const parts = p.split("/");
    for (let i = 0; i < parts.length; i++) {
      const rel = parts.slice(0, i).join("/");
      if (looked.has(rel)) continue;
      looked.add(rel);
      const pair = pairIn(rel ? join(root, rel) : root, rel);
      if (pair) return pair;
    }
  }
  return null;
}

export function caseTwinsMessage([a, b]: [string, string]): string {
  return (
    `Two names in this folder differ only in capitals: "${a}" and "${b}". ` +
    "Baalda counts them as the same name, as Mac and Windows do, so it can't sync both. " +
    "Rename or remove one, then run it again."
  );
}
