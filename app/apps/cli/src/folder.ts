// Which folder a vault syncs into, and the checks before one is opened.

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CliError, EXIT } from "./config";

/** `~/Baalda Vaults/<name>`: not the desktop's place (Documents/Baalda Vaults), since the two can't share a folder. */
export function defaultFolder(name: string): string {
  const safe = name.replace(/[\\/:*?"<>|]/g, "-").replace(/^[.\s]+|[.\s]+$/g, "") || "Vault";
  // Names Windows keeps for devices ("con", "nul.txt") can't be a folder there.
  const reserved = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(safe);
  return join(homedir(), "Baalda Vaults", reserved ? `${safe} vault` : safe);
}

/** The vault this folder was synced with, from `.context/config.json`. */
export function stampedOrgId(folder: string): string | null {
  try {
    const c = JSON.parse(readFileSync(join(folder, ".context", "config.json"), "utf8")) as {
      organizationId?: string;
    };
    return c.organizationId ?? null;
  } catch {
    return null;
  }
}

function hasVisibleFiles(folder: string): boolean {
  try {
    return readdirSync(folder).some((n) => !n.startsWith("."));
  } catch {
    return false;
  }
}

/** The checks before anything is opened. Throws with the exit code to use. */
export function checkFolder(opts: {
  folder: string;
  vaultId: string;
  vaultName: string;
  known: boolean;
  uploadFolder: boolean;
}): void {
  const { folder } = opts;
  if (!existsSync(folder)) {
    if (opts.known) {
      throw new CliError(
        `The folder ${folder} is missing. It was synced before, so it is not made again (it may be on a disk that is not connected). To start over, make the folder yourself.`,
        EXIT.folderMissing,
      );
    }
    mkdirSync(folder, { recursive: true });
    return;
  }
  const stamp = stampedOrgId(folder);
  if (stamp && stamp !== opts.vaultId) {
    throw new CliError(
      `This folder belongs to another vault. Pick another folder for "${opts.vaultName}".`,
      EXIT.error,
    );
  }
  if (!stamp && !opts.uploadFolder && hasVisibleFiles(folder)) {
    throw new CliError(
      `This folder already has files and was never synced. Syncing would put them in the vault "${opts.vaultName}" for everyone who can see it. Pick an empty folder, or add --upload-folder if that is what you want.`,
      EXIT.error,
    );
  }
}

