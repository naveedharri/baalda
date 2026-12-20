// SPDX-License-Identifier: Apache-2.0
// The "Getting started" list of every vault this app makes (and of local
// vaults used before it existed), kept per vault on this computer. The list itself is components/onboarding/GettingStarted.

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
  /** Offered in a local vault someone already used before the list existed
   *  (never synced, notes in it), not one a start path just made. */
  kind?: "existing";
};

const key = (vaultPath: string) => `baalda.gettingStarted:${vaultPath}`;

/** Fired when the saved list of any vault changes. */
export const GETTING_STARTED_CHANGED = "baalda:getting-started";
/** Fired when an invite is sent (see {@link announceInvited}). */
export const INVITED = "baalda:invited";

/** An invite went out for this vault (org). Only the list of the folder bound to
 *  that vault ticks "Invite a teammate": an invite can go to another vault (an
 *  expired one resent from Activity, or the last synced vault while a folder on
 *  this computer only is open). */
export function announceInvited(organizationId: string | null | undefined): void {
  window.dispatchEvent(new CustomEvent(INVITED, { detail: { organizationId: organizationId ?? null } }));
}
/** Fired when an AI app is connected (an MCP token is made, Vault Settings →
 *  MCP): the one trace of an AI app the app can see. */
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

const GUIDES_OFF = "baalda.startGuides.off";

/** Account Settings → Appearance → "Help when making a vault" switched off, on
 *  this computer: a new vault starts with the starter notes, no "How do you want to start?"
 *  pop-up, no start cards and no Getting started list in any vault. */
export function startGuidesOff(): boolean {
  try {
    return localStorage.getItem(GUIDES_OFF) === "1";
  } catch {
    return false;
  }
}

export function setStartGuidesOff(off: boolean): void {
  try {
    if (off) localStorage.setItem(GUIDES_OFF, "1");
    else localStorage.removeItem(GUIDES_OFF);
  } catch {
    /* blocked storage: the switch won't stick */
  }
  window.dispatchEvent(new Event(GETTING_STARTED_CHANGED));
}

/** "Turn this off?" clicked while signed out: the switch is in Account
 *  Settings, which needs an account, so sign-in opens first and this takes
 *  them on to it once they are in (cleared when the sign-in card is closed). */
let guidesSettingAfterAuth = false;
export function requestGuidesSettingAfterAuth(on: boolean): void {
  guidesSettingAfterAuth = on;
}
export function takeGuidesSettingAfterAuth(): boolean {
  const was = guidesSettingAfterAuth;
  guidesSettingAfterAuth = false;
  return was;
}

const EXISTING_OFF = "baalda.gettingStarted.existingOff";

/** "Hide for good" in one of the lists offered to an existing local vault: no
 *  other such vault on this computer offers one again. */
export function existingListsOff(): boolean {
  try {
    return localStorage.getItem(EXISTING_OFF) === "1";
  } catch {
    return false;
  }
}

export function turnOffExistingLists(): void {
  try {
    localStorage.setItem(EXISTING_OFF, "1");
  } catch {
    /* blocked storage: each vault's own list still stays hidden */
  }
}

const startDoneKey = (vaultPath: string) => `baalda.start.done:${vaultPath}`;

/** A way to start was chosen in this vault (starter notes, a template, or an AI
 *  that wrote here). A new vault that never got that far asks again when it
 *  opens empty; one that did is left alone, even if it is emptied later. */
export function startDone(vaultPath: string): boolean {
  try {
    return localStorage.getItem(startDoneKey(vaultPath)) === "1";
  } catch {
    return true;
  }
}

/** The way chosen was taken back (a template swapped for another way). */
export function clearStartDone(vaultPath: string): void {
  try {
    localStorage.removeItem(startDoneKey(vaultPath));
  } catch {
    /* blocked storage */
  }
}

export function markStartDone(vaultPath: string): void {
  try {
    localStorage.setItem(startDoneKey(vaultPath), "1");
  } catch {
    /* blocked storage: an emptied vault may offer the start again */
  }
}

const madeHereKey = (vaultPath: string) => `baalda.gettingStarted.madeHere:${vaultPath}`;

/** This app made the vault (New vault): it is new whatever is in it (the
 *  starter notes it was given), never one someone used before the list existed. */
export function markMadeHere(vaultPath: string): void {
  try {
    localStorage.setItem(madeHereKey(vaultPath), "1");
  } catch {
    /* blocked storage: the start pop-up's own list still works */
  }
}

export function madeHere(vaultPath: string): boolean {
  try {
    return localStorage.getItem(madeHereKey(vaultPath)) === "1";
  } catch {
    return false;
  }
}

/** The vault was deleted: a new one in the same folder starts its own list. */
export function forgetGettingStarted(vaultPath: string): void {
  try {
    localStorage.removeItem(key(vaultPath));
    localStorage.removeItem(madeHereKey(vaultPath));
    localStorage.removeItem(startDoneKey(vaultPath));
  } catch {
    /* nothing saved, nothing to forget */
  }
  // A list already on screen for this path reads it again (and goes). Also
  // called from the store outside any window (its tests run in Node).
  if (typeof window !== "undefined") window.dispatchEvent(new Event(GETTING_STARTED_CHANGED));
}