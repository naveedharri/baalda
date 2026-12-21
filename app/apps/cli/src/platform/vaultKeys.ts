// Stand-in for the desktop's `lib/vaultKeys/runtime` (the build points the
// sync code's import here). The command line keeps no vault keys: it works only
// with servers that hold them (`server-keys` in /health). Before the first
// sync pass it asks the server to hold this vault's key, which also keys a new
// vault on the server before any note goes up; a vault the server can't hold a
// key for stops with a plain message (open it once in the app).

import { api } from "../../../desktop/src/lib/auth/authManager";

export const VAULT_KEY_PAUSE_REASON = "vault-key";

const blocked = new Set<string>();
let onBlocked: ((vaultId: string) => void) | null = null;

/** The CLI hears here when a vault can't sync for want of a key. */
export function setVaultKeyBlockedHandler(fn: ((vaultId: string) => void) | null): void {
  onBlocked = fn;
}

export function isVaultKeyBlocked(vaultId: string | null | undefined): boolean {
  return !!vaultId && blocked.has(vaultId);
}
export function onVaultKeyEvent(_cb: (e: unknown) => void): () => void {
  return () => {};
}
export function vaultKeysClosed(): void {}
export function vaultKeysNudge(): void {}
export function vaultKeysFrameNudge(): void {}
export function vaultKeysOpened(_opts: { userId: string; vaultId: string; orgId: string }): void {}

async function serverHoldsKeys(): Promise<boolean> {
  const res = await fetch(new URL("/health", api.getBaseUrl()));
  if (!res.ok) throw new Error(`health ${res.status}`);
  const body = (await res.json()) as { features?: string[] };
  return (body.features ?? []).includes("server-keys");
}

/** Ask the server to hold (or make) this vault's key. True = held. */
export async function askServerToHold(vaultId: string): Promise<boolean> {
  const r = await api.depositVaultKey(vaultId, null);
  return r.held === true;
}

/** The open-time gate (`syncManager.setVaultKeyGate`). */
export async function cliVaultKeyGate(opts: { vaultId: string }): Promise<"proceed" | "paused"> {
  let ok = false;
  try {
    ok = (await serverHoldsKeys()) && (await askServerToHold(opts.vaultId));
  } catch {
    ok = false;
  }
  if (ok) {
    blocked.delete(opts.vaultId);
    return "proceed";
  }
  blocked.add(opts.vaultId);
  onBlocked?.(opts.vaultId);
  return "paused";
}

/** `api.setKeyRequiredHandler`: a route said key_required; ask once more. */
export async function cliKeyRequired(vaultId: string): Promise<boolean> {
  const held = await askServerToHold(vaultId).catch(() => false);
  if (!held) {
    blocked.add(vaultId);
    onBlocked?.(vaultId);
  }
  return held;
}
