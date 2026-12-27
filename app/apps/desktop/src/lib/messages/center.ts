// The message center: fetches pending server-driven messages, picks the one to
// show (`select.ts`) and holds it for `MessagePopup` / `MessageBanner` / `MessageCard`. A side card may
// stay for days, so it gives way to any other message until someone starts
// answering it. It also
// shows the built-in save-your-key popup once after a vault's first sync
// (`firstSyncKeyPrompt.ts`), through the same slot.
// Fetches when signed in with a vault open (after the message's own delay), on
// the vault channel's `messages-changed` hint and every 10 min. Every failure is
// silent (console.warn): a message is never worth an error.

import { api } from "../auth/authManager";
import { syncManager } from "../sync/docSession";
import { currentVaultKeySession, isServerHeldVault, onVaultKeyEvent, serverHoldsVaultKeys } from "../vaultKeys/runtime";
import { clearKeyPrompt, keyPromptOwed } from "../vaultKeys/keyPromptOwed";
import { recordVaultKeySaved, vaultKeySavedHere } from "../vaultKeys/reportSavedFlag";
import { isSaveKeyMessage, keyPromptMessage, SETTLE_MS, syncSettled } from "./firstSyncKeyPrompt";
import { useStore } from "../../store";
import { onMessagesChanged } from "./live";
import { selectMessage, prepareMessage, messageKey, type PreparedMessage } from "./select";
import { isKnownTarget } from "./targets";
import type { DeliveredMessage, MessageReceiptEvent, MessageSpec } from "./types";

const POLL_MS = 10 * 60_000;
const DEFAULT_DELAY_S = 5;
/** Another dialog is open: look again this much later. */
const BUSY_RETRY_MS = 30_000;

let current: PreparedMessage | null = null;
let preview = false;
const listeners = new Set<() => void>();
/** Closed or acted on this session: not shown again until the next launch. */
const handled = new Set<string>();
/** Vaults whose built-in key popup showed this session: their server key popup waits for the next launch. */
const keyPromptShownFor = new Set<string>();

const isLocal = (m: PreparedMessage) => m.delivered.local === true;

export function currentMessage(): PreparedMessage | null {
  return current;
}

export function subscribeMessage(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function setCurrent(next: PreparedMessage | null): void {
  if (next === current) return;
  current = next;
  for (const l of [...listeners]) l();
}

function canRevealKey(vaultId: string): boolean {
  try {
    return currentVaultKeySession()?.revealVaultKey(vaultId) != null;
  } catch {
    return false;
  }
}

function context() {
  const s = useStore.getState();
  return {
    openOrgId: s.session?.activeOrganizationId ?? null,
    canRevealKey,
    userName: s.session?.user.name ?? null,
    skip: handled,
    knownTarget: isKnownTarget,
  };
}

/** Another modal is up (Settings, a confirm, What's new): a popup waits. */
function anotherDialogOpen(): boolean {
  return document.querySelector(".modal-backdrop:not(.message-backdrop)") != null;
}

/** A linked dashboard is a native view drawn over the page: it would cover a side card. */
function nativeViewShowing(): boolean {
  const el = document.querySelector(".dashboard-native-link");
  return el != null && el.getClientRects().length > 0;
}

/** The side card someone began answering: nothing replaces it. */
let answering: string | null = null;

export function messageBeingAnswered(m: PreparedMessage): void {
  answering = m.key;
}

/** Would another message take this one's place? */
function givesWay(m: PreparedMessage | null): boolean {
  return m != null && m.display === "card" && answering !== m.key;
}

/** Send the answer to a message's question. Throws when it was not kept, and the message stays. */
export async function answerMessage(m: PreparedMessage, choice: string, text: string): Promise<void> {
  if (!preview && !isLocal(m)) {
    await api.sendMessageAnswer(m.spec.id, { orgId: m.delivered.orgId, choice, ...(text.trim() ? { text: text.trim() } : {}) });
  }
  resolveMessage(m, "close");
}

function sendReceipt(m: PreparedMessage, event: MessageReceiptEvent, actionId?: string): void {
  // A built-in message has no server row to record against.
  if (preview || isLocal(m)) return;
  void api
    .sendMessageReceipt(m.spec.id, { orgId: m.delivered.orgId, event, ...(actionId ? { actionId } : {}) })
    .catch((e) => console.warn("message receipt failed:", e));
}

/** The message already reported as shown, so a re-run effect counts it once. */
let shownReported: PreparedMessage | null = null;

/** Called by the UI once the message is actually on screen. */
export function messageShown(m: PreparedMessage): void {
  if (shownReported === m) return;
  shownReported = m;
  if (isLocal(m) && m.delivered.vaultId) {
    // Once: on screen now, so it is no longer owed (here or after a relaunch).
    clearKeyPrompt(m.delivered.vaultId);
    keyPromptShownFor.add(m.delivered.vaultId);
    console.info("[messages] save-your-key popup shown after the first sync");
  }
  sendReceipt(m, "shown");
}

/** Close the message. `event` records what the person chose; `close` records nothing. */
export function resolveMessage(m: PreparedMessage, event: MessageReceiptEvent | "close", actionId?: string): void {
  handled.add(m.key);
  // "I already saved it" on the built-in popup is a key save, like the card's.
  if (isLocal(m) && actionId === "already" && m.delivered.vaultId) void recordVaultKeySaved(m.delivered.vaultId, "confirmed");
  if (event !== "close") sendReceipt(m, event, actionId);
  if (current?.key === m.key) setCurrent(null);
  if (!preview) {
    schedule(2_000);
    armKeyPrompt(2_000);
  }
}

let timer: number | null = null;
let openedAt = 0;
let running = false;

function schedule(ms: number): void {
  if (timer != null) window.clearTimeout(timer);
  timer = window.setTimeout(() => {
    timer = null;
    void refresh();
  }, ms);
}

async function refresh(): Promise<void> {
  const s = useStore.getState();
  if (!running || preview || s.authStatus !== "signed-in" || !s.vault) return;
  let list: DeliveredMessage[];
  try {
    list = await api.listMessages(
      context().openOrgId,
      current && !isLocal(current) ? { id: current.spec.id, orgId: current.delivered.orgId } : undefined,
    );
  } catch (e) {
    console.warn("messages fetch failed:", e);
    return;
  }
  // A vault whose built-in key popup showed this session: no second one now.
  list = list.filter((m) => !(m.vaultId && keyPromptShownFor.has(m.vaultId) && isSaveKeyMessage(m, m.vaultId)));
  if (current) {
    // The built-in popup is not on the server's list: only its own answer takes it down.
    if (isLocal(current)) return;
    // Answered on another computer (or archived): take it down here too.
    const showing = current.key;
    // Someone is writing an answer: never take their words away.
    if (answering === showing) return;
    if (!list.some((m) => messageKey(m) === showing)) {
      setCurrent(null);
      return;
    }
    if (!givesWay(current)) return;
    list = list.filter((m) => (m.spec.display?.kind ?? "popup") !== "card");
  }
  const pick = selectMessage(list, context());
  if (!pick || (current && !givesWay(current))) return;
  // The server already asks this vault's owner to save the key: that popup
  // shows, the built-in one is not owed any more.
  if (pick.delivered.vaultId && isSaveKeyMessage(pick.delivered, pick.delivered.vaultId)) clearKeyPrompt(pick.delivered.vaultId);
  // Wait out the message's own delay, counted from when the vault opened.
  const delay = Math.max(0, Math.min(600, pick.spec.trigger?.delaySeconds ?? DEFAULT_DELAY_S)) * 1000;
  const wait = openedAt + delay - Date.now();
  if (wait > 0) return schedule(wait);
  if ((pick.display === "popup" || pick.display === "card") && anotherDialogOpen()) return schedule(BUSY_RETRY_MS);
  if (pick.display === "card" && nativeViewShowing()) return schedule(BUSY_RETRY_MS);
  // The vault may have changed while we fetched.
  if (pick.delivered.orgId && pick.delivered.orgId !== context().openOrgId) return schedule(1_000);
  setCurrent(pick);
}

let promptTimer: number | null = null;
/** When the open vault's sync last became settled; null while it is busy. */
let settledSince: number | null = null;

function armKeyPrompt(ms: number): void {
  if (promptTimer != null) window.clearTimeout(promptTimer);
  promptTimer = window.setTimeout(() => {
    promptTimer = null;
    checkKeyPrompt();
  }, ms);
}

/**
 * The built-in save-your-key popup: once for a vault this computer keyed, when
 * its first sync has been settled for `SETTLE_MS`, the key is usable here and
 * no other dialog is up. Exported for tests.
 */
export function checkKeyPrompt(now = Date.now()): void {
  if (!running || preview) return;
  const s = useStore.getState();
  const orgId = s.session?.activeOrganizationId ?? null;
  const vaultId = syncManager.registry?.vaultId ?? null;
  if (s.authStatus !== "signed-in" || !s.vault || !orgId || !vaultId || !keyPromptOwed(vaultId)) {
    settledSince = null;
    return;
  }
  if (vaultKeySavedHere(vaultId)) return clearKeyPrompt(vaultId);
  // The server keeps vault keys: there is no key to save, so never asked.
  if (serverHoldsVaultKeys() || isServerHeldVault(vaultId)) return clearKeyPrompt(vaultId);
  if (!syncSettled(s) || !canRevealKey(vaultId)) {
    settledSince = null;
    return;
  }
  if (current && !givesWay(current)) return; // shows after the one on screen is answered
  settledSince ??= now;
  const wait = settledSince + SETTLE_MS - now;
  if (wait > 0) return armKeyPrompt(wait);
  if (anotherDialogOpen()) return armKeyPrompt(BUSY_RETRY_MS);
  const name = s.organizations.find((o) => o.id === orgId)?.name ?? s.vault.name ?? "Vault";
  const prepared = prepareMessage(keyPromptMessage(orgId, vaultId, name), context());
  if (prepared) setCurrent(prepared);
}

/** The built-in sample (`VITE_PREVIEW_MESSAGE=vault-key`): the plan's first message. */
export const SAMPLE_VAULT_KEY_MESSAGE: MessageSpec = {
  id: "save-vault-key-preview",
  perVault: true,
  display: { kind: "popup", size: "medium", dismissible: false },
  trigger: { on: "vault-open", delaySeconds: 8 },
  priority: 100,
  icon: "key",
  tone: "important",
  title: "Keep a copy of your vault key",
  body: "{vaultName} is protected by a key that only your team's computers hold. If you ever lose access to them, this key is the only way to get your notes back.\n\nSave it somewhere safe, like your password manager.",
  actions: [
    { id: "save", kind: "save-vault-key", label: "Save to file", style: "primary", then: "done" },
    { id: "open", kind: "open-settings", target: "vault:general#security", label: "Show key", then: "close" },
    { id: "later", kind: "remind-later", hours: 72, label: "Remind me later", style: "quiet", then: "snooze" },
    { id: "already", kind: "done", label: "I already saved it", style: "quiet", then: "done" },
  ],
};

function previewSpec(raw: string): MessageSpec | null {
  if (raw.trim() === "vault-key") return SAMPLE_VAULT_KEY_MESSAGE;
  try {
    return JSON.parse(raw) as MessageSpec;
  } catch (e) {
    console.warn("VITE_PREVIEW_MESSAGE is not JSON:", e);
    return null;
  }
}

/** Dev only: show `VITE_PREVIEW_MESSAGE` at once, no server, no receipts. */
function startPreview(raw: string): void {
  const spec = previewSpec(raw);
  if (!spec) return;
  const s = useStore.getState();
  const orgId = s.session?.activeOrganizationId ?? "preview-org";
  const prepared = prepareMessage(
    {
      spec,
      orgId: spec.perVault ? orgId : null,
      vaultId: spec.perVault ? (syncManager.registry?.vaultId ?? "preview-vault") : null,
      vaultName: spec.perVault ? (s.vault?.name ?? "My vault") : null,
      showCount: 0,
      lastShownAt: null,
    },
    // The preview always shows: no vault or key checks.
    { ...context(), openOrgId: orgId, canRevealKey: () => true, skip: undefined },
  );
  if (prepared) setCurrent(prepared);
}

/** Start the center once (App mount). Returns the stop function. */
export function startMessageCenter(): () => void {
  running = true;
  const raw = import.meta.env.DEV ? (import.meta.env.VITE_PREVIEW_MESSAGE as string | undefined) : undefined;
  if (raw) {
    preview = true;
    startPreview(raw);
    return () => {
      running = false;
    };
  }
  let lastKey: string | null = null;
  const onStore = () => {
    const s = useStore.getState();
    const key = s.authStatus === "signed-in" && s.vault ? `${s.session?.activeOrganizationId ?? ""}|${s.vault.path}` : null;
    if (key === lastKey) return;
    lastKey = key;
    // A different vault: its messages, not the last one's.
    if (current?.delivered.orgId) setCurrent(null);
    if (key) {
      openedAt = Date.now();
      schedule(1_000);
    }
  };
  const unsubStore = useStore.subscribe(onStore);
  onStore();
  // The built-in key popup follows the sync state and the key's arrival.
  const unsubPrompt = useStore.subscribe((st, prev) => {
    if (
      st.vaultSyncStatus !== prev.vaultSyncStatus ||
      st.syncProgress?.phase !== prev.syncProgress?.phase ||
      st.vault !== prev.vault ||
      st.authStatus !== prev.authStatus ||
      st.session?.activeOrganizationId !== prev.session?.activeOrganizationId
    ) {
      checkKeyPrompt();
    }
  });
  const unsubKeys = onVaultKeyEvent(() => checkKeyPrompt());
  checkKeyPrompt();
  const unsubLive = onMessagesChanged(() => schedule(500));
  const poll = window.setInterval(() => schedule(0), POLL_MS);
  return () => {
    running = false;
    unsubStore();
    unsubPrompt();
    unsubKeys();
    unsubLive();
    if (promptTimer != null) window.clearTimeout(promptTimer);
    promptTimer = null;
    window.clearInterval(poll);
    if (timer != null) window.clearTimeout(timer);
    timer = null;
  };
}
