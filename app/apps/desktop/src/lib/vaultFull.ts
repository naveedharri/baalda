/**
 * The sidebar card for a Free vault near or at its note limit (2026-12-18).
 * Pure so it is testable: the card shows once the notes left are at most
 * {@link ALMOST_FULL_LEFT} of the PLAN's limit, and says "full" at the vault's
 * own limit. Judged by notes left, not a share of the vault's own limit: a vault
 * from before the limit has its old notes plus an allowance, and a share of that
 * would call a large one almost full the day the limit came in. No limit (Team,
 * self-hosted, billing off, or an older server) shows nothing. The words never
 * say "Team": someone working alone just wants more notes.
 */
export const ALMOST_FULL_LEFT = 0.2;

export interface VaultFullView {
  full: boolean;
  notes: number;
  limit: number;
  /** 0..100, for the progress bar. */
  percent: number;
}

export function vaultFullView(
  notes: number | null | undefined,
  limit: number | null | undefined,
  planLimit: number | null | undefined = limit,
): VaultFullView | null {
  if (notes == null || limit == null || !Number.isFinite(limit) || limit <= 0) return null;
  const plan = planLimit != null && Number.isFinite(planLimit) && planLimit > 0 ? Math.min(planLimit, limit) : limit;
  if (limit - notes > plan * ALMOST_FULL_LEFT) return null;
  return { full: notes >= limit, notes, limit, percent: Math.min(100, Math.round((notes / limit) * 100)) };
}

/** The open refused note's strip: why your team can't see it. No count: a
 *  vault may already be far past the limit. */
export function noteLimitChipText(isOwner: boolean, ownerName: string | null): string {
  // No plan name: Free counts per vault, Plus across the account.
  const why = "This vault's plan has reached its note limit, so your team can't see this note.";
  return isOwner ? why : `${why} ${ownerName ? `Ask ${ownerName}` : "Ask the vault owner"} to upgrade.`;
}

export interface VaultFullCopy {
  title: string;
  subtitle: string;
  body: string;
  /** The meter's right-hand label. */
  meter: string;
}

/** The card's words. A full vault names no counts: it may hold far more notes
 *  than the limit already (accounts from before the limit). */
export function vaultFullCopy(
  v: VaultFullView,
  canUpgrade: boolean,
  ownerName: string | null,
  planName: "Free" | "Plus" = "Free",
): VaultFullCopy {
  const ask = `${ownerName ? `Ask ${ownerName}` : "Ask the vault owner"} to upgrade`;
  if (v.full) {
    return {
      title: planName === "Plus" ? "Your notes are at the limit" : "This vault is full",
      subtitle: `${planName} plan note limit reached`,
      body: canUpgrade ? "New notes stay on this computer until you upgrade." : `New notes stay on this computer. ${ask}.`,
      meter: "Limit reached",
    };
  }
  const left = v.limit - v.notes;
  return {
    title: planName === "Plus" ? "Your notes are almost at the limit" : "This vault is almost full",
    subtitle: `${planName} plan note limit`,
    body: canUpgrade ? "Upgrade for unlimited notes." : `${ask} for unlimited notes.`,
    meter: `${left.toLocaleString("en-US")} ${left === 1 ? "note" : "notes"} left`,
  };
}

/** Hours "Not now" hides the full-vault card when the server doesn't say. */
export const DEFAULT_REMINDER_HOURS = 168;

/** What "Not now" remembers for one vault: when, and how many notes were held back then. */
export interface VaultFullSnooze {
  at: number;
  held: number;
}

/**
 * Is the full-vault card snoozed? "Not now" hides it for `hours` (from the
 * server, so the interval can change without a release), and a note held back
 * after that brings it back at once: the moment it matters again.
 */
export function vaultFullSnoozed(
  snooze: VaultFullSnooze | null,
  now: number,
  held: number,
  hours: number | null | undefined,
): boolean {
  if (!snooze) return false;
  const h = typeof hours === "number" && Number.isFinite(hours) && hours >= 0 ? hours : DEFAULT_REMINDER_HOURS;
  if (held > snooze.held) return false;
  return now - snooze.at < h * 3_600_000;
}

const SNOOZE_KEY = (orgId: string) => `context.vaultFull.snooze.${orgId}`;

export function readVaultFullSnooze(orgId: string): VaultFullSnooze | null {
  try {
    const raw = localStorage.getItem(SNOOZE_KEY(orgId));
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<VaultFullSnooze>;
    return typeof v.at === "number" && typeof v.held === "number" ? { at: v.at, held: v.held } : null;
  } catch {
    return null;
  }
}

export function writeVaultFullSnooze(orgId: string, snooze: VaultFullSnooze): void {
  try {
    localStorage.setItem(SNOOZE_KEY(orgId), JSON.stringify(snooze));
  } catch {
    /* no storage: the card simply shows again next launch */
  }
}

/**
 * Notes held back for the note limit go again when the server's usage answer
 * shows room. Returns the key to remember for that ask, or null: no room,
 * nothing held, or this same answer (vault, count, limit) was already acted
 * on, so a server that still refuses is not asked again until something moves.
 */
export function heldNotesRetryKey(
  orgId: string,
  notes: number,
  limit: number | null,
  held: number,
  lastKey: string | null,
): string | null {
  if (held <= 0) return null;
  if (limit !== null && notes >= limit) return null;
  const key = `${orgId}|${notes}|${limit ?? "none"}`;
  return key === lastKey ? null : key;
}
