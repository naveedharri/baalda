// "This computer just created this vault's key": the save-your-key popup is
// owed once, after the vault's first sync settles (`messages/firstSyncKeyPrompt.ts`).
// Set by the vault-keys runtime on its `created` state (a vault keyed by this
// device: a new vault, or an older one converted here), cleared when the popup is
// on screen or the key is saved. Kept on this device across relaunches: a quit
// before the first upload finished still shows it next time. A vault keyed
// earlier, or on another computer, never owes it.

import { authManager } from "../auth/authManager";

const owedKey = (vaultId: string) => `context.vaultKeyPromptOwed:${authManager.getServerUrl()}|${vaultId}`;

export function oweKeyPrompt(vaultId: string): void {
  try {
    localStorage.setItem(owedKey(vaultId), "1");
  } catch {
    /* storage unavailable: no popup, the Security section still has the key */
  }
}

export function keyPromptOwed(vaultId: string): boolean {
  try {
    return localStorage.getItem(owedKey(vaultId)) === "1";
  } catch {
    return false;
  }
}

export function clearKeyPrompt(vaultId: string): void {
  try {
    localStorage.removeItem(owedKey(vaultId));
  } catch {
    /* nothing to clear */
  }
}
