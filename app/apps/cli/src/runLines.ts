// Small decisions of a sync run, kept apart so they can be tested alone.

import { pickVault, type VaultRow } from "./account";
import { CliError, EXIT } from "./config";

/**
 * Which vault a sync uses: --vault, else the vault the folder already syncs
 * (this command line synced it with this server, or the folder carries the
 * stamp of a vault this person can see), else the one set with `baalda use`,
 * else the only one.
 */
export function decideVault(input: {
  rows: VaultRow[];
  flagVault?: string;
  syncedHere?: string | null;
  stamped?: string | null;
  defaultVault?: { id: string; name: string } | null;
}): VaultRow {
  const { rows } = input;
  if (input.flagVault) return pickVault(rows, input.flagVault);
  if (input.syncedHere) {
    const still = rows.find((r) => r.id === input.syncedHere);
    // Removed from it, or it was deleted: said as access ended, like a run
    // that was going when it happened. The files stay.
    if (!still) throw new CliError("You are no longer in the vault this folder syncs. The files are kept.", EXIT.signedOut);
    return still;
  }
  if (input.stamped) {
    const stamped = rows.find((r) => r.id === input.stamped);
    if (stamped) return stamped;
  }
  const def = input.defaultVault;
  if (def) {
    const still = rows.find((r) => r.id === def.id);
    if (!still) {
      throw new CliError(
        `You are no longer in the vault "${def.name}". Pick another: baalda vaults, then baalda use <vault>`,
        EXIT.signedOut,
      );
    }
    return still;
  }
  if (rows.length === 1) return rows[0];
  if (rows.length === 0) throw new CliError("You have no vaults yet. Make one: baalda vault create <name>", EXIT.error);
  throw new CliError(
    `Which vault? Add --vault <name>, or set one with baalda use <name>:\n${rows.map((r) => `  ${r.name}`).join("\n")}`,
    EXIT.error,
  );
}

/** Most "not sent" reasons a run says (each once); a run that lists more keeps quiet. */
export const NOT_SENT_SAID_MAX = 5000;

/**
 * The `[not sent]` lines a run that keeps going has not said yet: each thing
 * that will not reach the server and why, once. Notes merely waiting to go up
 * are not said. `said` is the run's memory of what it said.
 */
export function newNotSentLines(notSent: readonly { path: string; why: string }[], said: Set<string>): string[] {
  const lines: string[] = [];
  for (const n of notSent) {
    const key = `${n.path.toLowerCase()}\u0000${n.why}`;
    if (n.why === "not sent yet" || said.has(key)) continue;
    if (said.size >= NOT_SENT_SAID_MAX) break;
    said.add(key);
    lines.push(`[not sent] ${n.path}: ${n.why}`);
  }
  return lines;
}

export const LOST_AFTER_MS = 30_000;
export const LOST_LINE = "Lost the connection to the server. Changes made here are kept and go up when it is back; trying again.";
export const BACK_LINE = "Connected to the server again.";

/**
 * Says a connection lost for more than half a minute, once, and its return:
 * a server log otherwise shows nothing through an outage. Before the first
 * connection nothing is said (the start has its own messages), nor for a
 * refusal (`no-access` ends the run in its own words).
 */
export function connectionNotices(say: (line: string) => void, isStopping: () => boolean) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let saidLost = false;
  let everConnected = false;
  let current = "";
  return (state: string) => {
    current = state;
    if (state === "synced") {
      everConnected = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (saidLost) say(BACK_LINE);
      saidLost = false;
    } else if (everConnected && !timer && !saidLost && state !== "no-access") {
      timer = setTimeout(() => {
        timer = null;
        if (isStopping() || current === "synced") return;
        saidLost = true;
        say(LOST_LINE);
      }, LOST_AFTER_MS);
      (timer as { unref?: () => void }).unref?.();
    }
  };
}
