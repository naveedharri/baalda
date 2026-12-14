// Vaults offered to this user (#452; server members/vault-transfer.ts).
//
// The owner of a vault offers it to a member; that member sees a notice here
// and accepts or declines. Read at sign-in, whenever the server's live
// `vault-transfer` hint arrives (vaultSyncEngine → vaultTransferLive), on focus,
// and every minute while the window has focus but no vault channel is live to
// carry the hint. Only on a server that lists the `vault-transfer` feature.
// "Not now" hides an offer until the window next gets focus; it is never
// answered for them, and it ends by itself on the server after 7 days.
import { authManager } from "./auth/authManager";
import type { VaultTransferOffer } from "./api";
import { serverFeatures } from "./serverFeatures";
import { needsInvitationPoll } from "./invitationLive";
import { onVaultTransferHint } from "./vaultTransferLive";
import { useStore } from "../store";

const POLL_MS = 60_000;

/** The server feature (`GET /health`) that turns this on. */
export const VAULT_TRANSFER_FEATURE = "vault-transfer";

let offers: VaultTransferOffer[] = [];
let shown: VaultTransferOffer | null = null;
const listeners = new Set<() => void>();
const notNow = new Set<string>();
let running = false;
let inflight: Promise<void> | null = null;
let again = false;

function emit(): void {
  for (const fn of [...listeners]) fn();
}

function setOffers(next: VaultTransferOffer[]): void {
  offers = next;
  const pick = pickOffer(offers, notNow);
  if (pick?.orgId === shown?.orgId && pick?.fromName === shown?.fromName && pick?.orgName === shown?.orgName) return;
  shown = pick;
  emit();
}

/** The offer the notice shows: the oldest one not put off (pure, for tests). */
export function pickOffer(list: readonly VaultTransferOffer[], hidden: ReadonlySet<string>): VaultTransferOffer | null {
  return list.find((o) => !hidden.has(o.orgId)) ?? null;
}

export function currentVaultTransfer(): VaultTransferOffer | null {
  return shown;
}
export function subscribeVaultTransfers(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

async function readOnce(): Promise<void> {
  const s = useStore.getState();
  if (s.authStatus !== "signed-in" || !s.session) {
    setOffers([]);
    return;
  }
  const url = s.serverUrl;
  const features = await serverFeatures(url, () => authManager.api.getHealth(url)).catch(() => null);
  if (!features?.has(VAULT_TRANSFER_FEATURE)) {
    setOffers([]);
    return;
  }
  const list = await authManager.api.listVaultTransfers().catch(() => null);
  if (list) setOffers(list);
}

/**
 * Read the list again. A call made while a read is running is not lost: one
 * more read follows it (a hint that the offer ended can land mid-read).
 */
export function refreshVaultTransfers(): Promise<void> {
  if (inflight) {
    again = true;
    return inflight;
  }
  inflight = (async () => {
    try {
      do {
        again = false;
        await readOnce();
      } while (again);
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Start once (App mount). Returns the stop function. */
export function startVaultTransferWatch(): () => void {
  if (running) return () => undefined;
  running = true;
  let lastKey: string | null = null;
  const unsubStore = useStore.subscribe((st) => {
    const key = st.authStatus === "signed-in" && st.session ? `${st.serverUrl}|${st.session.user.id}` : null;
    if (key === lastKey) return;
    lastKey = key;
    notNow.clear();
    void refreshVaultTransfers();
  });
  void refreshVaultTransfers();
  const poll = setInterval(() => {
    if (document.hasFocus() && needsInvitationPoll(useStore.getState().vaultSyncStatus)) void refreshVaultTransfers();
  }, POLL_MS);
  const onFocus = () => {
    notNow.clear();
    void refreshVaultTransfers();
  };
  window.addEventListener("focus", onFocus);
  const offHint = onVaultTransferHint((hint) => {
    void refreshVaultTransfers();
    // An offer ended: it may have been accepted, so this person's role in that
    // vault (owner ↔ admin) changed. Re-read the vault list and roster.
    if (hint.t === "vault-transfer-gone") void useStore.getState().refreshVault().catch(() => undefined);
  });
  return () => {
    running = false;
    window.removeEventListener("focus", onFocus);
    unsubStore();
    offHint();
    clearInterval(poll);
  };
}

/** Take the vault. Throws the server's refusal (a plan limit, an ended offer). */
export async function acceptVaultTransfer(orgId: string): Promise<void> {
  await authManager.api.acceptVaultTransfer(orgId);
  setOffers(offers.filter((o) => o.orgId !== orgId));
  // Roles changed: the vault list and the open vault's role re-read.
  await useStore.getState().refreshVault().catch(() => undefined);
}

export async function declineVaultTransfer(orgId: string): Promise<void> {
  await authManager.api.endVaultTransfer(orgId);
  setOffers(offers.filter((o) => o.orgId !== orgId));
}

/** Hide this offer until the window next gets focus. */
export function notNowVaultTransfer(orgId: string): void {
  notNow.add(orgId);
  setOffers(offers);
}

/** Words for a refused accept, in the app's plain language. */
export function acceptRefusalMessage(e: unknown): string {
  const msg = (e as { body?: { message?: unknown }; message?: unknown })?.body?.message;
  if (typeof msg === "string" && msg) return msg;
  return "The vault couldn't be moved to you. Try again in a moment.";
}
