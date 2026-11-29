// The save-your-key popup built into the app: shown ONCE for a vault this
// computer keyed, after its first sync has settled (the channel live, no bulk
// run moving work, `SETTLE_MS` quiet). It goes through the message center's one
// slot and dialog like a server message, but is local: no receipts, no
// "Remind me later", never taken down by a server listing. Server messages
// (docs/MESSAGES.md) keep their own rules; a listed vault's server popup wins
// over this one, so nobody gets both.

import { isBulkPhase, type SyncProgress } from "../sync/vaultScope";
import type { DeliveredMessage, MessageSpec } from "./types";

export const KEY_PROMPT_ID = "builtin-save-vault-key";
/** Quiet time after the first sync settles before the popup shows. */
export const SETTLE_MS = 8_000;

export const KEY_PROMPT_SPEC: MessageSpec = {
  id: KEY_PROMPT_ID,
  perVault: true,
  display: { kind: "popup", size: "medium", dismissible: false },
  priority: 100,
  icon: "key",
  tone: "important",
  title: "Keep a copy of your vault key",
  body: "{vaultName} is protected by a key that only your team's computers hold. If you ever lose access to them, this key is the only way to get your notes back.\n\nSave it somewhere safe, like your password manager.",
  actions: [
    { id: "save", kind: "save-vault-key", label: "Save to file", style: "primary", then: "done" },
    { id: "open", kind: "open-settings", target: "vault:general#security", label: "Show key", then: "close" },
    { id: "already", kind: "done", label: "I already saved it", style: "quiet", then: "done" },
  ],
};

export function keyPromptMessage(orgId: string, vaultId: string, vaultName: string): DeliveredMessage {
  return { spec: KEY_PROMPT_SPEC, orgId, vaultId, vaultName, showCount: 0, lastShownAt: null, local: true };
}

/** The first sync is done: the channel is live and no bulk run is moving work. */
export function syncSettled(s: { vaultSyncStatus: string; syncProgress: SyncProgress | null }): boolean {
  return s.vaultSyncStatus === "synced" && !isBulkPhase(s.syncProgress?.phase);
}

/** A server message that asks to save this vault's key. */
export function isSaveKeyMessage(m: DeliveredMessage, vaultId: string): boolean {
  return m.vaultId === vaultId && (m.spec?.actions ?? []).some((a) => a?.kind === "save-vault-key");
}
