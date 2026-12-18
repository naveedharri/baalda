// SPDX-License-Identifier: Apache-2.0
// The "Getting started" list of a person's first vault, kept per vault on this
// device. The list itself is components/onboarding/GettingStarted.

export type StepId = "write" | "sync" | "ai" | "invite";

export type GettingStartedState = {
  open: boolean;
  /** Notes in the vault when the list started, to see new ones. */
  baseNotes: number;
  /** The vault wasn't synced when the list started, so that is one of the steps. */
  needsSync?: boolean;
  /** Set up by an AI: it keeps writing notes, so only "Write a note" ticks the first step. */
  ai: boolean;
  done: Partial<Record<StepId, boolean>>;
  /** The pop-up is shut; the pill in the top bar stays. */
  folded?: boolean;
};

const key = (vaultPath: string) => `baalda.gettingStarted:${vaultPath}`;

/** Fired when the saved list of any vault changes. */
export const GETTING_STARTED_CHANGED = "baalda:getting-started";
/** Fired by the store when an invite is sent. */
export const INVITED = "baalda:invited";
/** Fired when someone copies the folder or the prompt in Connect AI: an AI app
 *  on this computer leaves no other trace the app can see. */
export const AI_CONNECT = "baalda:ai-connect";

export function readGettingStarted(vaultPath: string): GettingStartedState | null {
  try {
    const raw = localStorage.getItem(key(vaultPath));
    return raw ? (JSON.parse(raw) as GettingStartedState) : null;
  } catch {
    return null;
  }
}

export function writeGettingStarted(vaultPath: string, state: GettingStartedState): void {
  try {
    localStorage.setItem(key(vaultPath), JSON.stringify(state));
  } catch {
    /* storage full or blocked: the list just won't persist */
  }
  window.dispatchEvent(new Event(GETTING_STARTED_CHANGED));
}

/** Change part of a vault's list, from what is saved now and not from what a
 *  component rendered earlier. Does nothing in a vault without a list. */
export function updateGettingStarted(
  vaultPath: string,
  change: (now: GettingStartedState) => Partial<GettingStartedState>,
): void {
  const now = readGettingStarted(vaultPath);
  if (now) writeGettingStarted(vaultPath, { ...now, ...change(now) });
}

/** The vault was deleted: a new one in the same folder starts its own list. */
export function forgetGettingStarted(vaultPath: string): void {
  try {
    localStorage.removeItem(key(vaultPath));
  } catch {
    /* nothing saved, nothing to forget */
  }
}
