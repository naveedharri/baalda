// Relay for the live `vault-transfer` hints (#452). The sync engine only
// relays, so it never imports the store; lib/vaultTransfers.ts and the
// Members tab listen.
export type VaultTransferHint = { t: "vault-transfer" | "vault-transfer-gone"; orgId: string };

const listeners = new Set<(hint: VaultTransferHint) => void>();

export function onVaultTransferHint(fn: (hint: VaultTransferHint) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Called by the vault sync engine for every vault-transfer frame. */
export function notifyVaultTransferHint(hint: VaultTransferHint): void {
  for (const fn of [...listeners]) fn(hint);
}
