// SPDX-License-Identifier: Apache-2.0
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { readKnownVaults, readOrgVaults, requestTurnOnSyncAfterAuth, useStore } from "../../store";
import * as ipc from "../../lib/ipc";
import { vaultIsEmpty } from "../../lib/vault/seed";
import { authManager } from "../../lib/auth/authManager";
import {
  AI_CONNECT,
  existingListsOff,
  GETTING_STARTED_CHANGED,
  madeHere,
  INVITED,
  readGettingStarted,
  startGuidesOff,
  turnOffExistingLists,
  updateGettingStarted,
  writeGettingStarted,
  type StepId,
} from "../../lib/gettingStarted";
import { CheckMark } from "./icons";
import { Spinner } from "../Spinner";

/** True while the person has switched the start help off (Account Settings). */
export function useStartGuidesOff(): boolean {
  return useSyncExternalStore(
    (cb) => {
      window.addEventListener(GETTING_STARTED_CHANGED, cb);
      return () => window.removeEventListener(GETTING_STARTED_CHANGED, cb);
    },
    startGuidesOff,
  );
}

/** Called when a start path finishes: open the list for this vault. */
export function startGettingStarted(opts: { ai?: boolean } = {}): void {
  const st = useStore.getState();
  const v = st.vault;
  if (!v || readGettingStarted(v.path) || startGuidesOff()) return;
  // Notes already written for them (starter notes, a template, an AI) count
  // as the first note (decided 2026-12-19).
  const hasNotes = st.titles.length > 0 || (st.tree !== null && !vaultIsEmpty(st.tree)) || opts.ai === true;
  writeGettingStarted(v.path, {
    open: true,
    baseNotes: st.titles.length,
    needsSync: !st.syncEnabled && !st.turningOnSync && st.openFolderIsSynced !== true,
    ai: opts.ai === true,
    done: {
      ...(hasNotes ? { write: true } : {}),
      // An AI built this vault, so it is already connected.
      ...(opts.ai === true ? { ai: true } : {}),
    },
  });
}

/** How long a new vault's notes stay unchanged before its list starts: the
 *  starter notes (or a template, or a teammate's sync) have all landed, so they
 *  are counted as already there (and as the first note). */
export const NEW_VAULT_LIST_DELAY_MS = 2000;

/**
 * Every vault this app made (New vault) gets the list, not only someone's first:
 * sync, invite and AI are set up per vault, so each new one starts from zero.
 * The start pop-up starts its own; this is the backstop for a vault that got
 * its notes another way. Never in a vault someone joined or opened.
 */
export function offerNewVaultList(path: string): boolean {
  const st = useStore.getState();
  if (st.vault?.path !== path || readGettingStarted(path) || !madeHere(path) || startGuidesOff()) return false;
  if (st.startChoice || !st.tree || vaultIsEmpty(st.tree) || st.titles.length === 0) return false;
  // Someone else's vault that landed in a folder this app once made (that one
  // deleted outside the app): whoever makes a vault owns it.
  const org = st.session?.activeOrganizationId;
  const me = st.members.find((m) => m.organizationId === org && m.userId === st.session?.user.id);
  if (st.syncEnabled && org && readOrgVaults()[org] === path && me && me.role !== "owner") return false;
  startGettingStarted();
  return readGettingStarted(path) !== null;
}

/** How long a local vault is on screen before its list is offered: the app has
 *  settled (sync state, the tree), and the list arrives in front of the person. */
export const EXISTING_OFFER_DELAY_MS = 5000;

/**
 * The list for someone who used Baalda before it existed: a vault on this
 * computer only, with notes in it, never synced, by a person with no vault on
 * Baalda at all (anyone with one, alone or with a team, has had sync and knows
 * the way). Its first step is already done; sync is the next one. Offered once
 * per vault; "Hide for good" ends it in that vault only.
 */
export async function offerExistingVaultList(path: string): Promise<boolean> {
  const st = useStore.getState();
  const v = st.vault;
  if (!v || v.path !== path || readGettingStarted(path) || existingListsOff() || madeHere(path) || startGuidesOff()) return false;
  if (st.openFolderIsSynced !== false || st.syncEnabled || st.turningOnSync || st.startChoice) return false;
  if (st.authStatus !== "signed-in" && st.authStatus !== "signed-out") return false;
  if (!st.tree || vaultIsEmpty(st.tree) || st.titles.length === 0) return false;
  // Never synced: a folder made local only still names the vault it left, and
  // an unreadable config says nothing, so it waits for the next launch.
  const config = await ipc.getVaultConfig(v.epoch).catch(() => undefined);
  if (config === undefined) return false;
  if (config && /"(organizationId|serverVaultId|unsyncedFrom)"/.test(config)) return false;
  // Someone with a vault on Baalda is settled for good on this computer, so it
  // is never asked again (an unanswered question asks again next time).
  if (st.authStatus === "signed-in") {
    const vaults = await authManager.api.listOrganizations().catch(() => null);
    if (vaults === null) return false;
    if (vaults.length > 0) {
      turnOffExistingLists();
      return false;
    }
  } else if (readKnownVaults().length > 0) {
    turnOffExistingLists();
    return false;
  }
  const now = useStore.getState();
  if (now.vault?.path !== path || readGettingStarted(path) || existingListsOff() || startGuidesOff()) return false;
  if (now.syncEnabled || now.turningOnSync || now.startChoice || now.openFolderIsSynced !== false) return false;
  writeGettingStarted(path, {
    open: true,
    kind: "existing",
    baseNotes: now.titles.length,
    needsSync: true,
    ai: false,
    // Their notes are there already.
    done: { write: true },
  });
  return true;
}

type Step = { id: StepId; title: string; text: string; action: string; tone: string; icon: ReactNode };
const I = { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;

const STEPS: Step[] = [
  {
    id: "write",
    title: "Write your first note",
    text: "A plan, a meeting, an idea. Each note is a plain Markdown file.",
    action: "Write a note",
    tone: "blue",
    icon: <svg {...I}><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /><path d="M9 13h6M9 17h4" /></svg>,
  },
  {
    id: "sync",
    title: "Turn on sync",
    text: "Back it up and keep it the same on every computer.",
    action: "Turn on sync",
    tone: "green",
    icon: <svg {...I}><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16" /><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8" /><path d="M21 3v5h-5M3 21v-5h5" /></svg>,
  },
  {
    id: "ai",
    title: "Connect your AI",
    text: "Let Claude, ChatGPT, Codex or Cursor read and write your notes.",
    action: "Connect AI",
    tone: "purple",
    icon: <svg {...I}><path d="M12 3l1.8 4.6L18.5 9l-4.7 1.4L12 15l-1.8-4.6L5.5 9l4.7-1.4z" /><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" /></svg>,
  },
  {
    id: "invite",
    title: "Invite a teammate",
    text: "Work from the same notes, updated live as anyone edits.",
    action: "Invite someone",
    tone: "amber",
    icon: <svg {...I}><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M19 8v6M22 11h-6" /></svg>,
  },
];

/**
 * Getting started: a pill in the top bar of each vault this app made, and the
 * short list it opens at the bottom right. Write a note, turn on sync (left out
 * when it already syncs), connect AI, invite. Each step ticks itself when the
 * app sees it happen. Keyed by vault, so nothing carries over to the next one.
 */
export function GettingStarted() {
  const vaultPath = useStore((s) => s.vault?.path ?? null);
  // A vault used before the list existed: offered once things have settled.
  const local = useStore((s) => s.openFolderIsSynced === false && !s.syncEnabled && !s.turningOnSync && !s.startChoice);
  const hasItems = useStore((s) => !!s.tree && !vaultIsEmpty(s.tree) && s.titles.length > 0);
  const auth = useStore((s) => s.authStatus);
  useEffect(() => {
    if (!vaultPath || !local || !hasItems || auth === "unknown") return;
    if (readGettingStarted(vaultPath) || existingListsOff() || madeHere(vaultPath)) return;
    const t = setTimeout(() => void offerExistingVaultList(vaultPath), EXISTING_OFFER_DELAY_MS);
    return () => clearTimeout(t);
  }, [vaultPath, local, hasItems, auth]);
  // A vault this app made: its list starts once its notes stop arriving (the
  // timer starts over with each change to the count).
  const startChoice = useStore((s) => s.startChoice);
  const noteTotal = useStore((s) => s.titles.length);
  useEffect(() => {
    if (!vaultPath || !hasItems || startChoice) return;
    if (!madeHere(vaultPath) || readGettingStarted(vaultPath)) return;
    const t = setTimeout(() => void offerNewVaultList(vaultPath), NEW_VAULT_LIST_DELAY_MS);
    return () => clearTimeout(t);
  }, [vaultPath, hasItems, startChoice, noteTotal]);
  // Switched off in Account Settings: no list, in any vault, until it's back on.
  const off = useStartGuidesOff();
  return vaultPath && !off ? <StepsList key={vaultPath} vaultPath={vaultPath} /> : null;
}

function StepsList({ vaultPath }: { vaultPath: string }) {
  const reduce = useReducedMotion();
  const titles = useStore((s) => s.titles);
  // Only this vault's members, and only for someone who can invite: a joiner
  // finds people already there, which is no invite of theirs.
  const memberCount = useStore((s) => {
    const org = s.session?.activeOrganizationId;
    const mine = s.members.filter((m) => m.organizationId === org);
    const me = mine.find((m) => m.userId === s.session?.user.id);
    return me?.role === "owner" || me?.role === "admin" ? mine.length : 0;
  });
  const pendingInvites = useStore((s) => {
    const org = s.session?.activeOrganizationId;
    return s.pendingInvitations.filter((i) => i.organizationId === org).length;
  });
  const syncEnabled = useStore((s) => s.syncEnabled);
  // Sync, members and the server's answers belong to THIS vault only when the
  // vault the server has open for this person is the one bound to this folder.
  // Right after opening another folder the store still says "syncs" (for the
  // vault just left) until the switch lands; trusting it ticked steps here.
  const activeOrg = useStore((s) => s.session?.activeOrganizationId ?? null);
  const syncsHere = syncEnabled && activeOrg !== null && readOrgVaults()[activeOrg] === vaultPath;
  const signedIn = useStore((s) => s.authStatus === "signed-in");
  const turningOn = useStore((s) => s.turningOnSync);
  const folderSynced = useStore((s) => s.openFolderIsSynced);
  const [saved, setSaved] = useState(() => readGettingStarted(vaultPath));
  const needsSync = saved?.needsSync ?? (folderSynced === false && !syncEnabled);
  const steps = useMemo(() => STEPS.filter((s) => s.id !== "sync" || needsSync), [needsSync]);
  // The next step to do is the one that stands out.
  const nextId = steps.find((s) => saved?.done[s.id] !== true)?.id ?? null;

  useEffect(() => {
    const load = () => setSaved(readGettingStarted(vaultPath));
    load();
    window.addEventListener(GETTING_STARTED_CHANGED, load);
    return () => window.removeEventListener(GETTING_STARTED_CHANGED, load);
  }, [vaultPath]);

  // Right after a switch the store still holds the last vault's titles. Only a
  // list read since then says anything about this vault.
  const [firstTitles] = useState(titles);
  const noteCount = titles === firstTitles ? null : titles.length;

  // An AI is connected once this vault (synced) has an MCP token (made in Vault
  // settings, MCP, which also says so at once) or an AI app signed in to it
  // itself (a connector), seen when the window comes back to the front.
  // An invite counts once it is sent.
  const [aiConnected, setAiConnected] = useState(false);
  const [invited, setInvited] = useState(false);
  useEffect(() => {
    // A token made for this vault: only one that syncs is the server's vault.
    const onAi = () => {
      const s = useStore.getState();
      const org = s.session?.activeOrganizationId;
      if (s.syncEnabled && org && readOrgVaults()[org] === vaultPath) setAiConnected(true);
    };
    // An invite for the vault bound to this folder, not another of theirs.
    const onInvite = (e: Event) => {
      const org = (e as CustomEvent<{ organizationId?: string | null }>).detail?.organizationId;
      if (org && readOrgVaults()[org] === vaultPath) setInvited(true);
    };
    window.addEventListener(AI_CONNECT, onAi);
    window.addEventListener(INVITED, onInvite);
    return () => {
      window.removeEventListener(AI_CONNECT, onAi);
      window.removeEventListener(INVITED, onInvite);
    };
  }, [vaultPath]);
  // The server answers for the vault it has open for this person, which is this
  // vault only while it syncs: in a vault on this computer only, a token or a
  // connector belongs to another vault of theirs and says nothing here.
  const watchAi = signedIn && syncsHere && saved?.open === true && saved.done.ai !== true;
  useEffect(() => {
    if (!watchAi) return;
    let live = true;
    const check = () =>
      void authManager.api
        .listMcpConnections()
        // A token made, or an AI app that signed in itself (Claude's connector).
        .then((r) => { if (live && (r.tokens.length > 0 || (r.connectors?.length ?? 0) > 0)) setAiConnected(true); })
        .catch(() => {});
    check();
    window.addEventListener("focus", check);
    return () => {
      live = false;
      window.removeEventListener("focus", check);
    };
  }, [watchAi]);

  const auto = useMemo<Partial<Record<StepId, boolean>>>(() => {
    if (!saved) return {};
    return {
      write: !saved.ai && noteCount !== null && noteCount > saved.baseNotes,
      sync: needsSync && syncsHere,
      ai: aiConnected,
      // A vault on this computer only has no members; the store may still hold
      // another vault's.
      invite: (syncsHere && (memberCount > 1 || pendingInvites > 0)) || invited,
    };
  }, [saved, noteCount, needsSync, syncsHere, memberCount, pendingInvites, aiConnected, invited]);

  // Keep what was ticked automatically, so it stays ticked.
  useEffect(() => {
    if (!saved) return;
    const newly = (Object.keys(auto) as StepId[]).filter((k) => auto[k] && !saved.done[k]);
    if (newly.length === 0) return;
    updateGettingStarted(vaultPath, (now) => ({
      done: { ...now.done, ...Object.fromEntries(newly.map((k) => [k, true])) },
    }));
  }, [auto, saved, vaultPath]);

  if (!saved?.open) return null;

  // The steps open dialogs (sign in, settings), and closing one of those must
  // leave the list where it is. So a click outside doesn't shut it: only the X,
  // Escape, the pill or "Hide for good" do.
  const isDone = (id: StepId) => saved.done[id] === true;
  const count = steps.filter((s) => isDone(s.id)).length;
  const allDone = count === steps.length;
  const existing = saved.kind === "existing";
  // For good, in this vault only: every vault has its own list (decided
  // 2026-12-19). The list stays saved, closed, so it never starts again here.
  const hide = () => updateGettingStarted(vaultPath, () => ({ open: false }));
  const fold = () => updateGettingStarted(vaultPath, (now) => ({ folded: now.folded !== true }));
  const act = (id: StepId) => {
    const st = useStore.getState();
    // Writing a note from here is the step itself, even in a vault an AI fills.
    if (id === "write") {
      void st.createNoteIn("").then((path) => {
        if (path) updateGettingStarted(vaultPath, (now) => ({ done: { ...now.done, write: true } }));
      });
    }
    if (id === "sync") {
      if (signedIn) void st.turnOnSyncNow();
      else {
        requestTurnOnSyncAfterAuth(true, useStore.getState().vault?.path);
        st.setAuthPrompt("sign-in");
      }
    }
    // Vault settings, MCP.
    if (id === "ai") st.requestSettings("mcp");
    // Straight to the invite window, not just the page with its button.
    if (id === "invite") st.requestSettings("members", "invite");
  };
  const ease = [0.22, 1, 0.36, 1] as const;
  const pct = Math.round((count / steps.length) * 100);
  const actionLabel = (st: Step) => (st.id === "sync" && !signedIn ? "Sign in to sync" : st.action);

  const sheetOpen = saved.folded !== true;
  return (
    <>
      <button
        type="button"
        className={`gs-pill${sheetOpen ? " active" : ""}`}
        onClick={fold}
        aria-expanded={sheetOpen}
        title={existing ? "Next steps" : "Getting started"}
      >
        <span className="gs-pill-ring" style={{ ["--p" as string]: `${pct}%` }} aria-hidden="true" />
        <span>{existing ? "Next steps" : "Get started"}</span>
        <span className="gs-pill-count">
          {count}/{steps.length}
        </span>
      </button>
      {createPortal(
        <AnimatePresence>
          {sheetOpen && (
            <motion.aside
              key="gsp"
              className="gsp"
              style={{ transformOrigin: "bottom right" }}
              aria-label={existing ? "Next steps" : "Getting started"}
              initial={reduce ? false : { y: 8, scale: 0.97, opacity: 0 }}
              animate={{ y: 0, scale: 1, opacity: 1, transition: { duration: 0.2, ease } }}
              exit={reduce ? { opacity: 0 } : { y: 8, scale: 0.97, opacity: 0, transition: { duration: 0.14, ease } }}
              onKeyDown={(e) => { if (e.key === "Escape") fold(); }}
            >
              <div className="gsp-head">
                <span className="gsp-title">{allDone ? "You’re all set" : existing ? "Get more from Baalda" : "Getting started"}</span>
                <span className="gsp-count">
                  {count} of {steps.length}
                </span>
                <button type="button" className="icon-btn gsp-icon" onClick={fold} aria-label="Close" title="Close">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                    <path d="M6 6l12 12M18 6 6 18" />
                  </svg>
                </button>
              </div>
              <div className="gsp-body">
                <div className="gsp-meter" aria-hidden="true">
                  <i style={{ width: `${pct}%` }} />
                </div>
                {existing && needsSync && !isDone("sync") && (
                  <p className="gsp-note">Right now your notes are only on this computer.</p>
                )}
                <ol className="gsp-steps">
                  {steps.map((st) => {
                    const d = isDone(st.id);
                    const now = st.id === nextId;
                    return (
                      <li key={st.id} className={`gsp-step gsp-tone-${st.tone}${d ? " is-done" : ""}${now ? " is-next" : ""}`}>
                        <span className="gsp-tile">{d ? <CheckMark size={12} /> : st.icon}</span>
                        <span className="gsp-words">
                          <b>{st.title}</b>
                          {!d && <span className="gsp-text">{st.text}</span>}
                          {!d && (
                            <button
                              type="button"
                              className={now ? "primary sm gsp-go" : "ghost-pill gsp-go"}
                              onClick={() => act(st.id)}
                              // Turning on sync takes a moment: say so here too, not only in the sidebar.
                              disabled={st.id === "sync" && turningOn}
                              aria-busy={st.id === "sync" && turningOn ? true : undefined}
                            >
                              {st.id === "sync" && turningOn ? (
                                <>
                                  <Spinner size="xs" tone={now ? "on-accent" : "inherit"} /> Turning on…
                                </>
                              ) : (
                                actionLabel(st)
                              )}
                            </button>
                          )}
                        </span>
                      </li>
                    );
                  })}
                </ol>
                {allDone ? (
                  <button type="button" className="primary sm gsp-done" onClick={hide}>
                    Done
                  </button>
                ) : (
                  <p className="gsp-foot">
                    Each step ticks itself when you do it.{" "}
                    <button type="button" className="gsp-link" onClick={hide}>
                      Hide for good
                    </button>
                  </p>
                )}
              </div>
            </motion.aside>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </>
  );
}