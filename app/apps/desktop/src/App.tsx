import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { EditorView } from "@codemirror/view";
import "./App.css";
import "./styles/redesign.css";
import "./styles/narrow.css";
import "./styles/onboarding.css";
import "./styles/start.css";
import { AccountMenu } from "./components/AccountMenu";
import { BackendBehindNotice } from "./components/BackendBehindNotice";
import { VaultFullCard } from "./components/VaultFullCard";
import { AsyncButton } from "./components/AsyncButton";
import { Banner } from "./components/Banner";
import { Avatar } from "./components/Avatar";
import { useOnline, useSyncedFolder } from "./lib/syncedFolder";
import { requestGuidesSettingAfterAuth, takeGuidesSettingAfterAuth } from "./lib/gettingStarted";
import { forgetLayouts, prewarmGraphLayout } from "./lib/graph/prelayout";
import { loadSettings as loadGraphSettings } from "./lib/graph/graphSettings";
import { ReconcileBanner } from "./components/ReconcileBanner";
import { HeldDeleteNotice } from "./components/HeldDeleteNotice";
import { NoteRemovedNotice } from "./components/NoteRemovedNotice";
import { useNoticeSlot } from "./components/useNoticeSlot";
import { useVaultKeyBlocked } from "./components/useVaultKeyBlocked";
import { useLiveInvitations } from "./components/useLiveInvitations";
import { useLiveVaultList } from "./components/useLiveVaultList";
import { NotSyncingBannerView, notSyncingReason } from "./components/NotSyncingBanner";
import { SyncPausedBannerView } from "./components/SyncPausedBanner";
import { VaultUnsyncedBannerView } from "./components/VaultUnsyncedBanner";
import { CreateRefusalBannerView, createRefusalBanner } from "./components/CreateRefusalBanner";
import {
  LOCATE_FOLDER,
  RESTORE_HERE,
  SWITCH_VAULT,
  VaultFolderMissingBannerView,
} from "./components/VaultFolderMissing";
import { ActivityBadge, ActivityHost } from "./components/activitySource";
import { SilentBoundary } from "./components/SilentBoundary";
import { BacklinksPanel } from "./components/BacklinksPanel";
import { EditorEmpty, EditorSkeleton } from "./components/EditorPlaceholders";
import { StartScreen } from "./components/onboarding/StartScreen";
import { SignupQuestions } from "./components/onboarding/SignupQuestions";
import { GettingStarted } from "./components/onboarding/GettingStarted";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { HomeDashboardDialog } from "./components/HomeDashboardDialog";
import { DashboardHeaderActionsContext } from "./components/DashboardHeaderActions";
import { DashboardAgentRunner } from "./components/DashboardAgentRunner";
import { HomePicker, HomeSection, PinnedSection } from "./components/HomeNavigation";
import { FileTree } from "./components/FileTree";
import { SyncBadge, syncBadgeHold } from "./components/Identity";
import { SearchPanel } from "./components/SearchPanel";
import { SidebarHeader } from "./components/SidebarHeader";
import { Spinner } from "./components/Spinner";
import { SidebarResizer } from "./components/SidebarResizer";
import { SidebarToggle } from "./components/SidebarToggle";
import { GraphButton } from "./components/GraphButton";
import { TabBar } from "./components/TabBar";
import { VirtualTabHost } from "./components/VirtualTabHost";
import { Toasts } from "./components/Toasts";
import { MessagePopup } from "./components/MessagePopup";
import { MessageBanner } from "./components/MessageBanner";
import { MessageCard } from "./components/MessageCard";
import { VaultKeyPrompts } from "./components/VaultKeyPrompts";
import { NewSignInPrompt } from "./components/NewSignInPrompt";
import { VaultTransferPrompt } from "./components/VaultTransferPrompt";
import { VaultKeyWaitingNotice } from "./components/VaultKeyWaitingNotice";
import { toast } from "./lib/toast";
import { saveForReload, tabsToRestore, takeTabs } from "./lib/reloadRestore";
import { RightPanel } from "./components/RightPanel";
import { TalkStatus } from "./components/TalkButton";
import { usePendingReviewCount } from "./components/ReviewTab";
import { bridgeManager } from "./lib/bridge";
import * as ipc from "./lib/ipc";
import { FILES_AND_FOLDERS_SETTINGS_URL, folderErrorText } from "./lib/vault/folderErrors";
import { LOCATE_ORIGINAL, autoRestoredNoticeText } from "./lib/vault/missingFolder";
import * as perf from "./lib/perf";
import { implicatedFolders, refreshWorthy } from "./lib/tree/lazyTree";
import { DISK_DELETE_GRACE_MS, syncManager } from "./lib/sync/docSession";
import {
  OPEN_NOTE_REMOVED_SLACK_MS,
  scheduleOpenNoteRemovedCheck,
} from "./lib/openNoteRemoval";
import { routesToAttachmentSync } from "./lib/sync/attachments";
import {
  backgroundUpdateCheck,
  checkForUpdate,
  clearJustUpdated,
  installUpdate,
  isNewerVersion,
  isUpdateBlocking,
  justUpdatedTo,
  launchUpdateGate,
  RELEASES_PAGE_URL,
  onServerReleaseHint,
  setReleaseCompleteProbe,
  UPDATE_POLL_MS,
  serverRequiresUpdate,
  useUpdateState,
} from "./lib/updater";
import { onClientOutdated } from "./lib/api";
import { setUpdateHintHandler } from "./lib/updateHint";
import {
  isSilentRelease,
  notesForVersion,
  releaseNoteItems,
  releaseNoteVideo,
  type ReleaseVideo,
} from "./lib/releaseNotes";
import { runConfetti } from "./lib/celebrate/celebrate";
import { UpdateGateView } from "./components/UpdateGateView";
import { WhatsNewDialog } from "./components/WhatsNewDialog";
import { viewerFor } from "./lib/formats";
import { effectiveHomeNote, homeSidebarVisitKey } from "./lib/pins";
import { lockBlocksCaller, lockScopesByPath } from "./lib/locks";
import { onOpenFileRequest } from "./lib/openFileRequest";
import { forgetCatalogs } from "./lib/skills/catalogCache";
import { notifySkillsChanged, startSkillsSync } from "./lib/skills/syncHost";
import { startAgentInfoWatch } from "./lib/agentInfo";
import { setCommentAuthorSource } from "./lib/editor/comments";
import { SHOW_SKILLS_SHORTCUT, SkillsShortcut } from "./components/skills/SkillsShortcut";
import { editorMeasureStyle } from "./lib/editorMeasure";
import { noteLabel } from "./lib/notePath";
import { ShareNoteButton } from "./components/ShareNoteButton";
import { AttachmentSyncNotice } from "./components/AttachmentSyncNotice";
import { AccountLapsedNotice } from "./components/AccountLapsedNotice";
import { listenForNoteLinks } from "./lib/deepLink";
import { useSidebarWidth } from "./lib/useSidebarWidth";
import { readSidebarHidden, writeSidebarHidden } from "./lib/prefs";
import { LAUNCH_OFFLINE_AFTER_MS, requestOpenVault, requestTurnOnSyncAfterAuth, useStore } from "./store";
import { clearPendingNoteLink } from "./lib/noteLinkFlow";
import { prefetchAfterPaint } from "./lib/prefetch";
import { revealWindowOnce } from "./lib/windowReveal";
import { authManager } from "./lib/auth/authManager";
import { createMemberPicturesLoader } from "./lib/memberPictures";

/* Lazy chunks. Each of these is either a rare deliberate action (the graph),
   a modal (settings, auth), or big enough that the first paint should not wait
   on it (the editor carries CodeMirror + lezer). `lib/prefetch.ts` warms the
   editor right after the first paint, so the first note click is still
   instant. */
const Editor = lazy(() => import("./components/Editor").then((m) => ({ default: m.Editor })));
const GraphView = lazy(() =>
  import("./components/GraphView").then((m) => ({ default: m.GraphView })),
);
const VaultPicker = lazy(() =>
  import("./components/VaultPicker").then((m) => ({ default: m.VaultPicker })),
);
const AuthDialog = lazy(() =>
  import("./components/AuthDialog").then((m) => ({ default: m.AuthDialog })),
);

/**
 * The file behind the open note vanished from disk (Finder, `rm`, a script, an
 * AI tidying the vault).
 *
 * In a synced vault that is now a real delete: the sync layer permanently
 * removes the note for the team, exactly like the
 * sidebar's Delete (see `SyncManager.drainDiskDeletes`). The banner says so
 * rather than implying the app lost track of the file — and it still only offers
 * to close, because the editor may hold text the user has not saved anywhere.
 */
/** Folder path chips at the top-left of the note page (mockup v4). */
function NoteBreadcrumb() {
  const path = useStore((s) => s.openNote?.path ?? null);
  if (!path) return null;
  const parts = path.split("/");
  const folders = parts.slice(0, -1);
  return (
    <nav className="rd-crumbs" aria-label="Note location">
      {folders.map((f, i) => (
        <span key={i} className="rd-crumb">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2h8.4A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" /></svg>
          {f}
        </span>
      ))}
      {folders.length > 0 && <span className="rd-crumb-sep">/</span>}
      <span className="rd-crumb">{noteLabel(path)}</span>
    </nav>
  );
}

function RemovedBanner() {
  const noteRemoved = useStore((s) => s.noteRemoved);
  const openNote = useStore((s) => s.openNote);
  // Latched when the file vanished, not read live: propagating the delete drops
  // the note's mapping, which would otherwise re-word the banner mid-sentence.
  const synced = useStore((s) => s.noteRemovedSynced);
  // A pending choice (Close note): holds the slot until answered, never fades.
  const visible = useNoticeSlot("removed-on-disk", !!noteRemoved && !!openNote);
  return (
    <Banner show={visible}>
      <span>
        <strong>{openNote ? noteLabel(openNote.path) : ""}</strong> was deleted on disk
        {synced ? " and permanently removed for the team." : "."}
      </span>
      <div className="banner-actions">
        <button
          className="primary"
          onClick={() => {
            // The file is gone — drop its tab too, and let the neighbour tab
            // (if any) take the screen rather than an empty editor.
            const open = useStore.getState().openNote;
            if (open) useStore.getState().closeTab(open.path);
            else useStore.getState().closeNote();
          }}
        >
          Close note
        </button>
      </div>
    </Banner>
  );
}

/**
 * The signed-out / no-access strip (#145).
 *
 * A user on a self-hosted server was signed out without noticing: the vault
 * opened, the notes rendered, the edits were accepted, and the only thing that
 * said otherwise was the sync pill in the sidebar corner, which reads "Offline"
 * — a state that normally fixes itself. Days of external file edits and
 * server-side MCP edits then merged character-by-character on the next sign-in.
 * So the fact goes where the eyes are: a full-width strip above the note.
 *
 * Wired here, alongside the other banners, so `NotSyncingBannerView` stays a
 * pure component and its one decision (`notSyncingReason`) stays unit-testable.
 * Sign in raises the same card the account menu does, via the store's
 * `authPrompt` — the one path that is already de-duplicated against the
 * link-driven prompts (see `PromptedAuthDialog`).
 */
function NotSyncingBanner() {
  const authStatus = useStore((s) => s.authStatus);
  const hasSession = useStore((s) => s.session != null);
  const syncStatus = useStore((s) => s.syncStatus);
  const vaultSyncStatus = useStore((s) => s.vaultSyncStatus);
  const folderIsSynced = useStore((s) => s.openFolderIsSynced);
  const noteOpen = useStore((s) => s.openNote != null);
  const authOffline = useStore((s) => s.authOffline);
  const takenBy = useStore((s) => (s.syncTakenBy && s.syncTakenBy.epoch === s.vault?.epoch ? s.syncTakenBy : null));
  const reason = notSyncingReason({
    takenByOtherApp: takenBy != null,
    authOffline,
    authStatus,
    hasSession,
    syncStatus,
    vaultSyncStatus,
    folderIsSynced,
    noteOpen,
  });
  // Not transient: this strip IS the fact that sync is off (#145).
  const visible = useNoticeSlot("not-syncing", reason != null);
  return (
    <NotSyncingBannerView
      reason={visible ? reason : null}
      otherAppHost={takenBy?.host ?? null}
      onSignIn={() => useStore.getState().setAuthPrompt("sign-in")}
    />
  );
}

/**
 * "Sync paused" while the server's shrink burst brake holds our writes (#252).
 * The minute tick only refreshes the "in about N min" countdown.
 */
function SyncPausedBanner() {
  const pause = useStore((s) => s.syncPause);
  const dismissed = useStore((s) => s.syncPauseDismissed);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!pause) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, [pause]);
  const dismiss = () => useStore.getState().dismissSyncPause();
  const visible = useNoticeSlot("sync-paused", pause != null && dismissed !== pause.since, {
    onFade: dismiss,
  });
  return (
    <SyncPausedBannerView
      pause={visible ? pause : null}
      dismissed={dismissed}
      now={now}
      onDismiss={dismiss}
    />
  );
}

/**
 * The strip for a vault whose owner made it **local only** from somewhere else.
 *
 * The probe is here rather than in the launch chain because its two inputs land
 * at different times: the folder's stamp is peeked during the auto-reopen, but
 * `organizations` only arrives with the detached `initAuth`, and asking before
 * that would accuse every vault of being deleted for the first second of every
 * launch. Re-running it whenever the folder, the session or the vault list
 * changes costs one `peekVaultStamp` for a healthy vault — `checkUnsyncedVaultStamp`
 * answers those locally and never reaches the network.
 *
 * Wired here, alongside the other banners, so `VaultUnsyncedBannerView` stays a
 * pure component and its one decision (`planUnsyncStamp`) stays unit-testable.
 */
function VaultUnsyncedBanner() {
  const vaultPath = useStore((s) => s.vault?.path ?? null);
  const authStatus = useStore((s) => s.authStatus);
  // The IDS, not the count: swapping one vault for another (left one, joined
  // one) leaves `organizations.length` identical, and the probe's whole question
  // is whether THIS folder's org is still in that list. A joined string is exact
  // and just as cheap as reading the length.
  const orgIds = useStore((s) => s.organizations.map((o) => o.id).join(","));
  const pending = useStore((s) => s.vaultUnsynced);

  useEffect(() => {
    if (!vaultPath || authStatus !== "signed-in") return;
    void useStore
      .getState()
      .checkUnsyncedVaultStamp()
      .catch((e) => console.warn("[vault] unsynced-stamp check failed", e));
  }, [vaultPath, authStatus, orgIds]);

  // A pending choice (Keep local / Turn on sync): never fades.
  const visible = useNoticeSlot("vault-unsynced", pending != null && pending.path === vaultPath);
  return (
    <VaultUnsyncedBannerView
      show={visible}
      onKeepLocal={() => useStore.getState().keepUnsyncedVaultLocal()}
      onTurnOnSync={() => useStore.getState().resyncUnsyncedVault()}
    />
  );
}

/**
 * "You were removed from <vault>" / "You left <vault>": this device deleted
 * that vault's folder after the server said the membership ended
 * (`handleMembershipLost`). Informational: fades after NOTICE_FADE_MS.
 *
 * Also runs the launch membership check once per signed-in (server, user):
 * a removal that happened while the app was closed is caught here.
 */
function MembershipLostBanner() {
  const notice = useStore((s) => s.membershipLost);
  const authStatus = useStore((s) => s.authStatus);
  const userId = useStore((s) => s.session?.user.id ?? null);
  const serverUrl = useStore((s) => s.serverUrl);
  const checked = useRef<string | null>(null);

  useEffect(() => {
    // Safe before the vault list loads: only a server `notMember` acts, and
    // `handleMembershipLost` re-lists the account's vaults before it deletes.
    if (authStatus !== "signed-in" || !userId) return;
    const key = `${serverUrl}|${userId}`;
    if (checked.current === key) return;
    checked.current = key;
    void useStore
      .getState()
      .checkLostMemberships()
      .catch((e) => console.warn("[vault] membership check failed", e));
  }, [authStatus, userId, serverUrl]);

  const dismiss = () => useStore.getState().dismissMembershipLost();
  const visible = useNoticeSlot("membership-lost", notice != null, { onFade: dismiss });
  return (
    <CreateRefusalBannerView
      text={visible && notice ? { lead: notice.text, detail: "" } : null}
      onDismiss={dismiss}
    />
  );
}

/**
 * New notes the server refused to create for access (`no_write_access`,
 * `root_frozen`). Read on every run's progress, since the refusals are
 * recorded by those runs.
 */
function CreateRefusalBanner() {
  const syncEnabled = useStore((s) => s.syncEnabled);
  useStore((s) => s.syncProgress);
  const runToken = useStore((s) => s.failedRunToken);
  const [dismissedRunToken, setDismissedRunToken] = useState<number | null>(null);
  const text = createRefusalBanner({
    syncEnabled,
    refusals: syncManager.registry.heldRefusals(),
    runToken,
    dismissedRunToken,
  });
  const dismiss = () => setDismissedRunToken(runToken);
  const visible = useNoticeSlot("create-refusal", text != null, { onFade: dismiss });
  return (
    <CreateRefusalBannerView
      text={visible ? text : null}
      onDismiss={dismiss}
    />
  );
}

/**
 * The vault folder itself moved, was renamed, was deleted or its drive was
 * unmounted (#221, #228). The sync layer has already stopped every structural
 * step for it and the tabs are closed; the banner offers the recovery directly:
 * Restore here (recreate the folder where it was and sync it down — a synced
 * vault only) or Locate folder… (bind the folder where it now lives). Both run
 * the same store actions as the Set-up prompt, and both reopen the vault, which
 * clears the missing state and resumes sync.
 */
function VaultRootMissingBanner() {
  const missing = useStore((s) => s.structureNotice.rootMissing);
  const synced = useStore((s) => s.syncEnabled && !!s.session?.activeOrganizationId);
  const [busy, setBusy] = useState(false);
  const run = (fn: () => Promise<void>) => async () => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast(`Couldn't recover the vault folder: ${e instanceof Error ? e.message : String(e)}`, "error");
    } finally {
      setBusy(false);
    }
  };
  // A pending choice (Restore here / Locate folder…): never fades.
  const visible = useNoticeSlot("root-missing", missing);
  return (
    <VaultFolderMissingBannerView
      show={visible}
      synced={synced}
      busy={busy}
      onRestore={run(() => useStore.getState().restoreVaultFolder())}
      onLocate={run(() => useStore.getState().locateVaultFolder())}
      onSwitch={() => {
        const st = useStore.getState();
        if (st.session) st.requestAccountSettings("vaults");
        else st.requestSettings("vaults");
      }}
    />
  );
}

/**
 * A missing vault folder inside the vaults root was recreated and is syncing
 * down (2026-10-09): say so, and offer the original folder instead. Fades
 * after NOTICE_FADE_MS like every informational notice.
 */
function VaultRootRestoredBanner() {
  const restored = useStore((s) => s.folderAutoRestored);
  const activeOrg = useStore((s) => s.session?.activeOrganizationId ?? null);
  const show = !!restored && restored.orgId === activeOrg;
  const dismiss = () => useStore.getState().dismissFolderAutoRestored();
  const visible = useNoticeSlot("root-restored", show, { onFade: dismiss });
  const locate = async () => {
    try {
      await useStore.getState().locateOriginalVaultFolder();
    } catch (e) {
      toast(folderErrorText(e), "error");
    }
  };
  return (
    <Banner show={visible} role="status">
      <span>{restored ? autoRestoredNoticeText(restored.name) : ""}</span>
      <div className="banner-actions">
        <button className="secondary" onClick={locate}>
          {LOCATE_ORIGINAL}
        </button>
        <button onClick={dismiss}>Dismiss</button>
      </div>
    </Banner>
  );
}

/**
 * Renames, moves or deletes were made while the app was closed (#221). Edits
 * were merged as always; the structure changes were not applied, and this is
 * the one place that says so. Shown once per open.
 */
function ClosedAppChangesBanner() {
  const show = useStore((s) => s.structureNotice.closedAppChanges);
  const dismiss = () => useStore.getState().dismissClosedAppChanges();
  const visible = useNoticeSlot("closed-app-changes", show, { onFade: dismiss });
  return (
    <Banner show={visible} role="status">
      <span>
        Files changed while Baalda was closed. Edits were merged; renames, moves and deletes made
        while closed were not applied. Keep Baalda open when reorganising.
      </span>
      <div className="banner-actions">
        <button onClick={dismiss}>Dismiss</button>
      </div>
    </Banner>
  );
}

/**
 * Celebrates a teammate joining the vault: a soft top banner (auto-fades
 * after a few seconds) plus a one-shot confetti burst over the whole window.
 * The chime is played by the store when the celebration is triggered.
 */
/**
 * The new teammate's avatar drops from the top of the window and lands in the
 * team's avatar stack beside the open note (or by the header buttons when no
 * note is open), with a small bounce, then hands over to the real stack.
 * Decorative only; skipped entirely when the OS asks for reduced motion.
 */
function JoinAvatarDrop({ name }: { name: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [done, setDone] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setDone(true);
      return;
    }
    // The VISIBLE stack: hidden tabs keep their own (zero-sized) copies, and
    // landing on one of those sent the avatar to the top-left corner.
    const visible = (sel: string) =>
      [...document.querySelectorAll<HTMLElement>(sel)].find((e) => {
        const b = e.getBoundingClientRect();
        return b.width > 0 && b.height > 0;
      }) ?? null;
    const avatar = visible(".presence-bar .presence-avatar");
    const target = avatar ?? visible(".header-actions");
    const r = target?.getBoundingClientRect();
    const size = avatar ? Math.round(r!.width) : 36;
    el.style.width = el.style.height = `${size}px`;
    // Land just left of the first avatar, as the newest face in the row.
    const endX = r ? (avatar ? r.left - size * 0.72 : r.left + r.width / 2 - size / 2) : window.innerWidth - 80;
    const endY = r ? r.top + r.height / 2 - size / 2 : 20;
    const startX = window.innerWidth / 2 - size / 2;
    const startY = -80;
    const anim = el.animate(
      [
        { transform: `translate(${startX}px, ${startY}px) scale(2.2) rotate(-12deg)`, opacity: 0 },
        { transform: `translate(${startX}px, ${window.innerHeight * 0.32}px) scale(2.2) rotate(6deg)`, opacity: 1, offset: 0.35 },
        { transform: `translate(${endX}px, ${endY}px) scale(1.15) rotate(0deg)`, opacity: 1, offset: 0.78 },
        { transform: `translate(${endX}px, ${endY - 8}px) scale(1)`, opacity: 1, offset: 0.88 },
        { transform: `translate(${endX}px, ${endY}px) scale(1)`, opacity: 0 },
      ],
      { duration: 2200, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" },
    );
    anim.onfinish = () => setDone(true);
    return () => anim.cancel();
  }, []);
  if (done) return null;
  return (
    <div ref={ref} className="join-avatar-drop" aria-hidden="true">
      <Avatar label={name} />
    </div>
  );
}

function MemberJoinedBanner() {
  const memberJoined = useStore((s) => s.memberJoined);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // Fire confetti whenever a new celebration starts (`at` changes on each join).
  useEffect(() => {
    if (!memberJoined || !canvasRef.current) return;
    const cancel = runConfetti(canvasRef.current);
    return cancel;
  }, [memberJoined?.at]);

  return (
    <>
      {memberJoined && (
        <canvas ref={canvasRef} className="celebrate-confetti" aria-hidden="true" />
      )}
      {memberJoined && <JoinAvatarDrop key={memberJoined.at} name={memberJoined.name} />}
      <Banner show={!!memberJoined} className="celebrate-banner" role="status">
        <span>
          🎉 <strong>{memberJoined?.name}</strong> joined the vault
        </span>
        <div className="banner-actions">
          <button
            className="secondary"
            onClick={() => useStore.getState().dismissMemberJoined()}
          >
            Dismiss
          </button>
        </div>
      </Banner>
    </>
  );
}

/**
 * App-wide "switching vault" overlay. A switch is many round trips (activate
 * org → session → roster → open the folder → re-enable sync → reconcile), and
 * for that stretch the window is a mix of the vault you left and the one you're
 * going to. Rather than a spinner in one corner, cover the whole app with a
 * calm card that names the destination, so nothing half-updated can be read or
 * clicked in the meantime. Sits above every modal (Settings is where most
 * switches start) and below only the update wall.
 *
 * Fades in after a short delay (CSS) so a near-instant local switch never
 * flashes it.
 */
function VaultSwitchOverlay() {
  const switching = useStore((s) => s.switchingVault);
  if (!switching) return null;
  return (
    <div className="vault-switch-overlay" role="status" aria-live="polite">
      <div className="vault-switch-card">
        <Spinner size="md" tone="accent" />
        <div className="vault-switch-text">
          <span className="vault-switch-title">
            Switching to <strong>{switching.name}</strong>
          </span>
          <span className="vault-switch-sub">
            {switching.orgId
              ? "Opening its folder and catching up on sync…"
              : "Opening its folder…"}
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * Shown when a vault is active but has no local folder yet (freshly created
 * or joined). Rather than silently reusing whatever folder is open, ask the
 * user to point this vault at its own folder — or start with an empty one.
 */
function VaultFolderPrompt() {
  const pending = useStore((s) => s.pendingVaultFolder);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!pending) return null;
  // The folder is GONE (#228): same wording and actions as the in-vault banner.
  const missing = pending.reason?.missing === true;
  // macOS refused the Documents folder: explain and offer System Settings.
  const documentsDenied = pending.reason?.documentsDenied === true;

  const run = (fn: () => Promise<void>) => async () => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(folderErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const settingsBtn = (
    <AsyncButton
      key="settings"
      className="wf-btn wf-btn-primary"
      disabled={busy}
      spinnerTone="on-accent"
      onClick={run(() => ipc.openExternal(FILES_AND_FOLDERS_SETTINGS_URL))}
    >
      <span>Open System Settings</span>
    </AsyncButton>
  );
  const retryBtn = (
    <AsyncButton
      key="retry"
      className="wf-btn wf-btn-ghost"
      disabled={busy}
      onClick={run(() => useStore.getState().startEmptyVault())}
    >
      <span>Try again</span>
    </AsyncButton>
  );

  const pickBtn = (
    <AsyncButton
      key="pick"
      className={`wf-btn ${missing ? "wf-btn-ghost" : "wf-btn-primary"}`}
      disabled={busy}
      spinnerTone={missing ? undefined : "on-accent"}
      onClick={run(() => useStore.getState().chooseVaultFolder())}
    >
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 7a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.6.8l.9 1.2a2 2 0 0 0 1.6.8H19a2 2 0 0 1 2 2" />
        <path d="M3 10h16.5a2 2 0 0 1 1.95 2.46l-1.1 5A2 2 0 0 1 18.4 19H5a2 2 0 0 1-2-2z" />
      </svg>
      <span>{missing ? LOCATE_FOLDER : "Open a folder…"}</span>
    </AsyncButton>
  );
  const emptyBtn = (
    <AsyncButton
      key="empty"
      className={`wf-btn ${missing ? "wf-btn-primary" : "wf-btn-ghost"}`}
      disabled={busy}
      spinnerTone={missing ? "on-accent" : undefined}
      onClick={run(() => useStore.getState().startEmptyVault())}
    >
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 5v14M5 12h14" />
      </svg>
      <span>{missing ? RESTORE_HERE : "Start with an empty folder"}</span>
    </AsyncButton>
  );

  return (
    <div className="modal-backdrop vault-folder-backdrop">
      <div className="modal vault-folder-prompt" onClick={(e) => e.stopPropagation()}>
        <button
          className="icon-btn wf-close"
          disabled={busy}
          aria-label="Close"
          onClick={run(() => useStore.getState().cancelVaultFolder())}
        >
          ✕
        </button>
        <div className="wf-badge" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 7a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.6.8l.9 1.2a2 2 0 0 0 1.6.8H19a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
          </svg>
        </div>
        <h2 className="wf-title">
          Set up <strong>{pending.orgName}</strong>
        </h2>
        {/* When there's a reason (folder moved / failed to open) it replaces the
            generic pitch — both at once read as a wall of text. */}
        {pending.reason ? (
          <div className="wf-notice" role="alert">
            <svg className="wf-notice-glyph" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
              <path d="M12 9v4M12 17h.01" />
            </svg>
            <div className="wf-notice-body">
              <p>{pending.reason.text}</p>
              {pending.reason.path && <code>{pending.reason.path}</code>}
            </div>
          </div>
        ) : (
          <p className="wf-desc">
            Choose the local folder this vault syncs to. Each vault keeps its
            own folder, separate from your other vaults.
          </p>
        )}
        <div className="vault-folder-actions">
          {/* Both of these open a vault: a native picker, then a full vault open
              + reconcile. Easily a second or two, so each reports for itself. */}
          {/* A missing folder leads with Restore here, like the banner (#228). */}
          {documentsDenied
            ? [settingsBtn, retryBtn]
            : missing
              ? [emptyBtn, pickBtn]
              : [pickBtn, emptyBtn]}
        </div>
        {documentsDenied && (
          <button
            type="button"
            className="link-btn wf-switch"
            disabled={busy}
            onClick={run(() => useStore.getState().chooseVaultFolder())}
          >
            Choose another folder…
          </button>
        )}
        {missing && (
          <button
            type="button"
            className="link-btn wf-switch"
            disabled={busy}
            onClick={run(() => useStore.getState().cancelVaultFolder())}
          >
            {SWITCH_VAULT}
          </button>
        )}
        {error && <p className="error">{error}</p>}
      </div>
    </div>
  );
}

/**
 * Full-screen REQUIRED-update wall — the FALLBACK path, not the normal one.
 *
 * Updates install themselves: a newer version found at launch or by the poll is
 * downloaded, installed and restarted into silently, and this component never
 * renders. It appears only when the app must move and could not install the
 * update (`failed`): this server refuses this build (`426 client_outdated`, a
 * raised `MIN_CLIENT_VERSION`), or the server says the release is out on every
 * platform (`/health` `desktopRelease.complete`) and it still will not install.
 *
 * A failed install before that is NOT a wall: the build the person
 * has still works and the next check tries again (`lib/updater.ts autoInstall`). The
 * protection against a build too old to sync safely is the server's floor,
 * which waits until every platform's build is out
 * (`server/src/http/client-version.ts`), so nobody is walled in with nothing to
 * update to while a release is still publishing.
 *
 * The version is LATCHED on `failed`, so the wall stays up through a manual
 * retry and its download progress instead of vanishing mid-install and letting
 * a known-stale build back in. A failed background *check* (offline launch, dev
 * build without the updater) never reaches `failed`, so it still walls nothing
 * off. Local edits stay safe throughout — notes are on disk, and
 * `installUpdate` flushes the open note before it touches anything.
 *
 * `launchVersion` is the other way in: the launch gate found an update before
 * sync started (`launchUpdateGate`, #255) and is installing it now, with sync
 * held until the restart. The same card shows the download as "Updating
 * Baalda" — it is not a failure, so there are no retry actions — and goes away
 * if the gate gives up and lets this build open.
 */
function UpdateGate({ launchVersion = null }: { launchVersion?: string | null }) {
  const update = useUpdateState();
  // The version the wall is for. `""` is a wall too: the server refused this
  // build (#251) and no newer release could be found to name.
  const [required, setRequired] = useState<string | null>(null);
  useEffect(() => {
    if (isUpdateBlocking(update) && "version" in update) setRequired(update.version);
  }, [update]);
  // A server `426 client_outdated` refusal: try to update now, wall if not.
  useEffect(() => onClientOutdated(() => void serverRequiresUpdate()), []);

  // `required === ""` is still a wall (server refusal, version unknown).
  if (required === null && launchVersion == null) return null;
  const launching = required === null;

  const version =
    ("version" in update ? update.version : null) ?? required ?? (launchVersion || null);

  // Once the wall is up the only thing left in the window is this card, so a
  // manual retry restarts the moment it can — the quiet-moment wait exists to
  // protect someone who is typing, and nobody is typing behind the wall.
  const retry = async () => {
    // Re-discover then install: the failed attempt may have died at either
    // stage, and checkForUpdate re-arms the pending update.
    if (await checkForUpdate()) await installUpdate({ waitForQuiet: false });
  };

  const working =
    launching ||
    update.phase === "checking" ||
    update.phase === "downloading" ||
    update.phase === "installing" ||
    update.phase === "ready";

  // Escape hatch beside the install CTA: flush the open note, then reboot the
  // webview — same as the reload shortcut. Useful when a wall raised by a
  // half-failed check would otherwise strand the window.
  const reload = async () => {
    try {
      await bridgeManager.currentBridge()?.flushEgest();
    } catch {
      // Best-effort: reload regardless, notes are already on disk.
    }
    window.location.reload();
  };

  return (
    <UpdateGateView
      update={update}
      version={version}
      launching={launching}
      required={required}
      working={working}
      onRetry={retry}
      onDownloadManually={() => void ipc.openExternal(RELEASES_PAGE_URL).catch(() => {})}
      onReload={() => void reload()}
      onContinue={() => setRequired(null)}
    />
  );
}

/**
 * "What's New" — a centered modal shown on the first launch after an update,
 * with that version's handful of points and a one-shot confetti burst. Only
 * that version's: the notes are per-release now, so nobody reads a fresh
 * update's dialog and sees changes they already had. A modal rather
 * than a banner: the old top strip pushed the whole page down, which read as
 * the content jumping. Stays until dismissed (the stash survives a quit), so
 * an update never lands completely unannounced.
 */
/** One loader for the app's life: its memory is what spaces the requests. */
const loadMemberPictures = createMemberPicturesLoader({
  fetch: (orgId) => authManager.api.getMembersOverview(orgId),
});

/**
 * Lays the graph out in the background (lib/graph/prelayout.ts) a few seconds
 * after a vault opens or its notes change, while the graph is closed, so
 * opening it shows the finished shape. Renders nothing.
 */
function GraphPrewarm({ paused }: { paused: boolean }) {
  const vaultPath = useStore((s) => s.vault?.path ?? null);
  const noteCount = useStore((s) => s.titles.length);
  useEffect(() => {
    forgetLayouts();
  }, [vaultPath]);
  useEffect(() => {
    if (!vaultPath || paused || noteCount === 0) return;
    const id = window.setTimeout(() => {
      void prewarmGraphLayout(vaultPath, loadGraphSettings());
    }, GRAPH_PREWARM_DELAY_MS);
    return () => window.clearTimeout(id);
  }, [vaultPath, noteCount, paused]);
  return null;
}
const GRAPH_PREWARM_DELAY_MS = 4000;

/** Folder colours for the change tiles, in order (lib/appearance.ts ITEM_COLORS). */
/**
 * Development only: shows the update card or What's New on request
 * (`components/DevPreview.tsx`). Never part of a release build: only a dev
 * server or a local test build made with VITE_DESIGN_PREVIEW=1 includes it.
 */
const DevPreview = import.meta.env.DEV || import.meta.env.VITE_DESIGN_PREVIEW ? lazy(() => import("./components/DevPreview")) : null;

function WhatsNewModal() {
  const [updated, setUpdated] = useState<{
    version: string;
    notes: { title: string; detail: string }[];
    video: ReleaseVideo | null;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void justUpdatedTo().then((stash) => {
      if (cancelled || !stash) return;
      // A silent release (its notes section left empty) updates without a word.
      if (isSilentRelease(stash.notes, stash.version)) {
        clearJustUpdated();
        return;
      }
      // Only the section for the version we were actually given, and at most
      // five points of it. The body used to be the whole cumulative notes file,
      // so every update opened on twelve bullets from releases already
      // installed; the workflow ships one section now and this is the backstop.
      const section = notesForVersion(stash.notes, stash.version);
      setUpdated({
        version: stash.version,
        notes: releaseNoteItems(section, 5),
        video: releaseNoteVideo(section),
      });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const close = useCallback(() => {
    clearJustUpdated();
    setUpdated(null);
  }, []);

  if (!updated) return null;
  return <WhatsNewDialog version={updated.version} notes={updated.notes} video={updated.video} onClose={close} />;
}

export function SyncIndicator({
  noteOpen,
  attachmentLocalOnly = false,
}: {
  noteOpen: boolean;
  attachmentLocalOnly?: boolean;
}) {
  // Per-note sync status (offline / connecting / synced / read-only) PLUS the
  // vault's bulk-run progress, so a vault that is still uploading 380 of its 500
  // notes says so instead of claiming "Synced · just now" off a live socket.
  // With no note open the pill goes vault-wide: it appears whenever a bulk run
  // has something to report and stays put afterwards ("Synced ✓" — per-note
  // failures are the Health page's), so a fresh hydration is never invisible.
  const status = useStore((s) => s.syncStatus);
  const lastSyncedAt = useStore((s) => s.lastSyncedAt);
  const pending = useStore((s) => s.syncPending);
  const progress = useStore((s) => s.syncProgress);
  const vaultStatus = useStore((s) => s.vaultSyncStatus);
  const bigFiles = useStore((s) => s.bigFiles);
  const rootMissing = useStore((s) => s.structureNotice.rootMissing);
  const syncPause = useStore((s) => s.syncPause);
  const keyLocked = useVaultKeyBlocked();
  // A synced vault's folder stays a synced vault's while its sync starts again
  // (`useSyncedFolder`): never "Local only" between two retries.
  const syncedFolder = useSyncedFolder();
  const online = useOnline();
  // Opened while the server can't be reached: nothing syncs until it answers.
  const authOffline = useStore((s) => s.authOffline && !s.session);
  // The folder is gone (#228) or the shrink brake holds our writes (#252):
  // SyncBadge renders both itself (`syncBadgeHold`), and they outrank the
  // attachment notice and the idle-vault hide below.
  // The open note is one the server refused to create (no access to add it
  // there): it is on this computer only, whatever its socket says (#414).
  const openNoteLocalOnly = useStore((s) => {
    const path = s.openNote?.path;
    if (!s.syncEnabled || !path) return false;
    const key = path.toLowerCase();
    return syncManager.registry
      .heldRefusals()
      .some((f) => f.kind === "note" && f.path.toLowerCase() === key);
  });
  const held =
    syncBadgeHold({ rootMissing, enabled: syncedFolder, pause: syncPause, keyLocked, now: Date.now() }) != null;
  if (!held && (attachmentLocalOnly || (noteOpen && openNoteLocalOnly))) {
    return <SyncBadge status="offline" enabled={false} noteOpen />;
  }
  // No network at all: one steady word. Inside, sync keeps trying (a socket
  // that hasn't noticed yet, a start retrying), and showing each attempt made
  // the pill jump between states every few seconds.
  if (!held && syncedFolder && (!online || authOffline)) {
    return <SyncBadge status="offline" enabled noteOpen={noteOpen} vaultStatus="offline" />;
  }
  // "idle" is the reporter's pre-start value — nothing to report yet.
  if (!held && !noteOpen && !bigFiles && (progress == null || progress.phase === "idle")) return null;
  return (
    <SyncBadge
      status={status}
      enabled={syncedFolder}
      lastSyncedAt={lastSyncedAt}
      pending={pending}
      progress={progress}
      noteOpen={noteOpen}
      vaultStatus={vaultStatus}
      rootMissing={rootMissing}
      pause={syncPause}
      keyLocked={keyLocked}
      bigFiles={bigFiles}
    />
  );
}

/**
 * Sign-in dialog raised by a flow, not by a click. Two flows use it, both
 * arriving as a `baalda://` deep link while the app is signed out:
 *
 *   - "note-link": a shared note. The link is queued in lib/noteLinkFlow and
 *     signing in here opens it automatically.
 *   - "server-link": a server invite (#91). The offered URL is parked in
 *     `pendingServerLink` and the dialog opens on its confirm step, so a
 *     self-hosting team can send one link instead of dictating a URL.
 *   - "invite": a team invitation link; the card names the vault + address.
 *   - "sign-in": a password was reset in the browser and this device's session
 *     went with it; the card opens ready for the new password.
 *
 * Dismissing the dialog abandons whichever was pending (and, for a note link,
 * the vault-landing request it armed) so nothing fires on a later, unrelated
 * sign-in. Mounted in BOTH root branches — a signed-out user can receive a link
 * with or without a folder open.
 */
function PromptedAuthDialog() {
  const authPrompt = useStore((s) => s.authPrompt);
  if (
    authPrompt !== "note-link" &&
    authPrompt !== "server-link" &&
    authPrompt !== "invite" &&
    authPrompt !== "sign-in"
  ) {
    return null;
  }
  return (
    <Suspense fallback={null}>
      <AuthDialog
        // An invitee usually has no account yet — the link is often the first
        // time they hear of us — so the invite card opens on sign-up.
        initialMode={authPrompt === "invite" ? "sign-up" : "sign-in"}
        onSignedIn={() => {
          useStore.getState().setAuthPrompt(null);
          // Signed in from the start pop-up's "Turn this off?": on to the switch.
          if (takeGuidesSettingAfterAuth()) useStore.getState().requestAccountSettings("appearance");
        }}
        onClose={() => {
          requestGuidesSettingAfterAuth(false);
          clearPendingNoteLink();
          requestOpenVault(null);
          requestTurnOnSyncAfterAuth(false);
          useStore.getState().clearServerLink();
          // Dismissing the card declines for now: drop the queued invitation too,
          // or the next unrelated sign-in would surprise-join a vault.
          // Unconditional, because an invitation can be parked behind the
          // "server-link" prompt as well — the invite that offered the server.
          useStore.getState().clearInvitePrompt();
          useStore.getState().setAuthPrompt(null);
        }}
      />
    </Suspense>
  );
}

/**
 * A reload of the window keeps the open tabs (lib/reloadRestore.ts): they are
 * written as the page goes, and opened again once the same vault's tree is
 * back. Only files still on disk come back, and nothing is put over tabs that
 * something else (a link) opened first.
 */
function useReloadRestore() {
  useEffect(() => {
    const save = () => {
      const s = useStore.getState();
      saveForReload({ vault: s.vault?.path ?? null, tabs: s.openTabs, active: s.openNote?.path ?? null });
    };
    window.addEventListener("pagehide", save);
    window.addEventListener("beforeunload", save);
    return () => {
      window.removeEventListener("pagehide", save);
      window.removeEventListener("beforeunload", save);
    };
  }, []);
  const readyVault = useStore((s) => (s.vault && s.tree ? s.vault.path : null));
  useEffect(() => {
    if (!readyVault) return;
    const snap = takeTabs(readyVault);
    if (!snap) return;
    const epoch = useStore.getState().vault?.epoch;
    void (async () => {
      const found = await Promise.all(snap.tabs.map((p) => ipc.noteExists(p, epoch).catch(() => false)));
      const onDisk = new Set(snap.tabs.filter((_, i) => found[i]));
      const st = useStore.getState();
      if (st.vault?.path !== readyVault || st.vault?.epoch !== epoch) return;
      if (st.openTabs.length > 0 || st.openNote) return;
      const { tabs, active } = tabsToRestore(snap, (p) => onDisk.has(p));
      if (tabs.length === 0) return;
      useStore.setState({ openTabs: tabs });
      if (active) await st.openNoteByPath(active);
    })();
  }, [readyVault]);
}

export default function App() {
  // Invitations to other vaults appear live, not on the next reload.
  useLiveInvitations();
  useLiveVaultList();
  useReloadRestore();
  const vault = useStore((s) => s.vault);
  const openNote = useStore((s) => s.openNote);
  const activeVirtual = useStore(
    (s) => s.virtualTabs.find((t) => t.id === s.activeVirtualTab) ?? null,
  );
  const openingNotePath = useStore((s) => s.openingNotePath);
  const switchingVault = useStore((s) => s.switchingVault);
  // Version history is a synced-vault feature: it needs the note's docId on the
  // server. No mapping (local vault, unregistered note) → no history button.
  const versionDocId = useStore((s) => {
    const path = s.openNote?.path;
    return path && s.syncEnabled ? (s.docIdByPath[path] ?? null) : null;
  });
  const rightPanelOpen = useStore((s) => s.rightPanel != null);
  const versionsTabOpen = useStore((s) => s.rightPanel?.tab === "versions");
  const pendingReview = usePendingReviewCount();
  const editorMeasure = useStore((s) => s.editorMeasure);
  // An open preview (image, PDF, video, spreadsheet, code…) isn't a synced
  // note — hide the save/sync chrome. The registry decides, so this cannot
  // disagree with what `FilePreview` actually rendered.
  const isPreview = openNote != null && viewerFor(openNote.path) !== "editor";
  const attachmentLocalOnly = useStore(
    (s) =>
      s.attachmentSyncBlocked &&
      s.openNote != null &&
      routesToAttachmentSync(s.openNote.path),
  );
  // Covers the LAST VAULT'S OPEN and nothing else. It used to cover the whole
  // session restore + sync reconcile too, which is why launch showed "Loading…"
  // for seconds on a big vault: the sidebar was ready long before auth was.
  const [openingLastVault, setOpeningLastVault] = useState(true);
  /** Version the launch gate is installing before sync starts, else null. */
  const [launchUpdating, setLaunchUpdating] = useState<string | null>(null);
  const [graphOpen, setGraphOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [sidebarHidden, setSidebarHidden] = useState(readSidebarHidden);
  const [dashboardHeaderActionsHost, setDashboardHeaderActionsHost] = useState<HTMLDivElement | null>(null);
  const homeAgentPath = useStore((s) => {
    const home = effectiveHomeNote(s);
    if (!home || s.activeVirtualTab || s.openNote?.path !== home.path) return null;
    if (["read-only", "no-access", "deleted"].includes(String(s.docSyncState[home.id]))) return null;
    return lockBlocksCaller(lockScopesByPath(s.tree, s.locks, s.session?.user.id, s.lifts), home.path) ? null : home.path;
  });
  // Home opens normally unless its sidebar navigation action explicitly requests full width.
  const currentHomePath = useStore((s) => {
    const home = effectiveHomeNote(s);
    return home && !s.activeVirtualTab && s.openNote?.path === home.path ? home.path : null;
  });
  const homeVisitKey = useStore(homeSidebarVisitKey);
  const [homeSidebarShown, setHomeSidebarShown] = useState<string | null>(null);
  const [ordinaryHomeHidden, setOrdinaryHomeHidden] = useState(false);
  useLayoutEffect(() => {
    setOrdinaryHomeHidden(false);
    setHomeSidebarShown(null);
  }, [currentHomePath, homeVisitKey]);
  const effectiveSidebarHidden = homeVisitKey ? homeSidebarShown !== homeVisitKey
    : currentHomePath ? ordinaryHomeHidden : sidebarHidden;
  const { width: sidebarWidth, setWidth: setSidebarWidth } = useSidebarWidth();
  // Guards the launch auto-reopen against StrictMode's double-invoke (dev).
  const didAutoReopenRef = useRef(false);
  const memberPicturesSynced = useStore(
    (s) => s.authStatus === "signed-in" && s.syncEnabled && !!s.session?.activeOrganizationId,
  );
  const memberPicturesServer = useStore((s) => s.serverUrl);
  const memberPicturesUser = useStore((s) => s.session?.user.id ?? null);
  const memberPicturesOrg = useStore((s) => s.session?.activeOrganizationId ?? null);
  const memberPicturesVault = useStore((s) => s.vault?.path ?? null);

  // Reveal the window on React's FIRST commit — deliberately not on the tree
  // or on `!booting`. That first commit is the themed shell, so the user gets a
  // correctly coloured window immediately instead of an empty frame while the
  // bundle parses; holding it back until the sidebar has data would hide the
  // app for the whole boot sequence. Effects run before the `booting` early
  // return below, so this fires on the shell.
  useEffect(() => {
    revealWindowOnce();
    prefetchAfterPaint();
  }, []);

  // The history panel is about ONE note; switching notes under it would leave a
  // list of versions that no longer belong to what's in the editor.
  // The Versions tab follows the open note: switch notes and it shows the new
  // note's history (or its empty state for a note the server does not know).
  useEffect(() => {
    if (!versionsTabOpen) return;
    if (versionDocId) void useStore.getState().openVersionPanel(versionDocId);
    else useStore.getState().closeVersionPanel();
  }, [versionsTabOpen, versionDocId]);

  // `baalda://` links, from a teammate's chat window into this app. Mounted for
  // the app's whole life (not gated on a vault being open) because the very
  // first thing a link may have to do is switch vaults.
  useEffect(() => listenForNoteLinks(), []);

  // Teammates' picked characters for presence dots and version rows, loaded
  // once per synced-vault open (and per account or server change) through the
  // members overview Vault Settings already uses. Keyed on plain values only,
  // so a vault-channel reconnect or a refreshed session object does not refetch.
  useEffect(() => {
    loadMemberPictures({
      synced: memberPicturesSynced,
      serverUrl: memberPicturesServer,
      userId: memberPicturesUser,
      orgId: memberPicturesOrg,
    });
  }, [memberPicturesSynced, memberPicturesServer, memberPicturesUser, memberPicturesOrg, memberPicturesVault]);

  // Team skills into this machine's AI tool folders (docs/SKILLS.md §5.4), for
  // every vault the signed-in user belongs to on this server. A server or
  // account switch stops the old run and starts a fresh one.
  const skillsUser = useStore((s) => (s.authStatus === "signed-in" ? s.session?.user.id ?? null : null));
  useEffect(() => {
    if (!skillsUser) return;
    syncManager.setOnSkillsChanged(notifySkillsChanged);
    const stop = startSkillsSync({
      api: authManager.api,
      getServerUrl: () => useStore.getState().serverUrl,
      userId: skillsUser,
    });
    return () => {
      stop();
      forgetCatalogs();
      syncManager.setOnSkillsChanged(undefined);
    };
  }, [skillsUser, memberPicturesServer]);

  // `.context/whoami.md` for local AI tools (#423): who is signed in here and
  // what they may change. It watches the store itself.
  useEffect(() => startAgentInfoWatch(), []);
  // A new `%%Name: comment%%` carries the signed-in person's name (#391).
  useEffect(() => setCommentAuthorSource(() => useStore.getState().session?.user.name ?? null), []);

  // Auto-reopen the last vault on launch, then restore the session (spec 04 §7)
  // and enable sync. Vault first so `enableSyncForVault` (called inside initAuth)
  // sees the loaded tree.
  useEffect(() => {
    // Run exactly once. In dev, StrictMode double-invokes this effect, which
    // otherwise fires two concurrent `openVault` calls that race on the index
    // write lock → "database is locked" → the vault fails to open.
    if (didAutoReopenRef.current) return;
    didAutoReopenRef.current = true;
    (async () => {
      try {
        const last = await ipc.getLastVault();
        if (last) {
          // The index can be briefly write-locked right at startup; retry a few
          // times before giving up so a transient lock doesn't strand the vault.
          let opened: ipc.VaultInfo | null = null;
          for (let attempt = 0; ; attempt++) {
            try {
              opened = await ipc.openVault(last.path);
              break;
            } catch (err) {
              // The command line keeps this folder: asking again won't help.
              if (attempt >= 3 || ipc.isFolderInUse(err)) throw err;
              await new Promise((r) => setTimeout(r, 400));
            }
          }
          // Use the info the OPEN returned, not the pre-open probe: only the
          // former carries the vault epoch this session must pin its writes to
          // (`get_last_vault` reports the epoch from before it opened anything).
          useStore.getState().setVault(opened ?? last);
          // Does this folder belong to a synced vault? One ~60-byte IPC, fired
          // WITHOUT awaiting so it can't delay the paint. It is what tells a
          // click that beats the sync prime whether waiting for a doc-id map is
          // worth it — see `lib/sync/openGate`.
          void ipc
            .peekVaultStamp((opened ?? last).path)
            .then((stamp) => {
              if (useStore.getState().vault?.path !== (opened ?? last).path) return;
              useStore.setState({ openFolderIsSynced: stamp?.organizationId != null });
            })
            .catch(() => {
              /* unreadable: stays null, so the gate keeps waiting for the prime */
            });
          await useStore.getState().refreshTree();
          perf.mark("tree-ready");
          // Not awaited: the index rebuild runs in the background now (#84), and
          // this call parks on its lock until it commits. The tree above needs
          // no index, so the vault is on screen while the rebuild runs; titles
          // land when it finishes (and `index-ready` refreshes them again).
          void useStore.getState().refreshTitles();
        }
      } catch (e) {
        console.error("auto-reopen failed", e);
        // Said, or the vault list shows with no word why the vault isn't open.
        if (ipc.isFolderInUse(e)) toast(String(e).replace(/^Error:\s*/, ""), "error");
      } finally {
        // The tree is in the store; NOTHING below this line may gate the paint.
        setOpeningLastVault(false);
        // The frame AFTER the state flush is the one the user sees.
        requestAnimationFrame(() => perf.mark("tree-painted"));
      }
      // The update decision comes BEFORE the session restore (#255): with an
      // update pending, the old build must not start the sync reconcile at
      // all — that is where the bugs the new build fixed still live. The tree
      // is already painted above; this only holds the network side. A found
      // update installs and restarts right here (the card says "Updating
      // Baalda"); no update, an offline launch or a check slower than
      // LAUNCH_CHECK_TIMEOUT_MS falls straight through. Not in a dev build —
      // see the note on the poll below.
      //
      // Only the session READ overlaps the gate: `authManager.init()` (keychain
      // + one round trip) touches no store state and starts no sync. Landing the
      // session in the store is what arms the reconcile and the membership
      // checks, so that still waits for the gate below.
      const sessionRead = authManager.init();
      // Handled where it is consumed (initAuth); this only keeps an early
      // rejection from surfacing as unhandled while the gate runs.
      sessionRead.catch(() => {});
      // No answer (no internet), or none soon (a bad connection): say Offline
      // and let notes open. The check itself carries on.
      const launchOffline = () => useStore.getState().noteLaunchOffline();
      void sessionRead.then(launchOffline, launchOffline);
      setTimeout(launchOffline, LAUNCH_OFFLINE_AFTER_MS);
      if (!import.meta.env.DEV) {
        await launchUpdateGate({ onUpdating: (v) => setLaunchUpdating(v) });
        setLaunchUpdating(null);
      }
      // Detached, deliberately: the session restore is 3+ HTTP round trips and
      // it ends in the sync reconcile, which on a large vault is minutes of
      // work. Every `set()` inside it is generation-guarded (`authInitGen`), so
      // a sign-in/sign-out the user performs meanwhile still wins.
      void useStore
        .getState()
        .initAuth({ session: sessionRead })
        .catch((e) => console.error("auth init failed", e));
      // Check for updates on a background poll too (the launch check ran
      // above), and install what we find WITHOUT asking: a found release is
      // downloaded and installed silently, then the app restarts itself at the
      // next pause in typing (see lib/quietMoment.ts). Nothing is shown on the
      // way through — the user meets the new version in the What's New modal
      // after the restart. The required-update wall (UpdateGate) is the
      // fallback for when the app must move and cannot update itself.
      //
      // Failures (offline, non-bundled dev build) are swallowed by the updater
      // store — surfaced only in Settings → Updates. App-lifetime interval —
      // never cleared, and the launch guard above keeps it single in dev
      // StrictMode.
      //
      // Not in a dev build: `tauri dev` still has the updater plugin and it
      // polls PRODUCTION's `latest.json`, so the day after any release every
      // dev session would silently download a release bundle and then ask Tauri
      // to relaunch a `cargo run` binary, which quits the app outright.
      if (!import.meta.env.DEV) {
        setInterval(() => void backgroundUpdateCheck(), UPDATE_POLL_MS);
        // The server's release hint (#269) runs the same check early; the
        // poll above stays as the fallback for servers that never send it.
        setUpdateHintHandler((v) => void onServerReleaseHint(v));
        // Failed installs raise "Update required" only once the server says
        // the release is out on every platform (or refuses this build).
        setReleaseCompleteProbe(async (version) => {
          const release = (await authManager.api.getHealth())?.desktopRelease;
          return !!release && release.complete && !isNewerVersion(version, release.version);
        });
      }
    })();
  }, []);

  useEffect(() => {
    const setHome = (event: Event) => {
      const detail = (event as CustomEvent<{ path?: string; scope?: "personal" | "vault" }>).detail;
      if (typeof detail?.path !== "string" || (detail.scope !== undefined && detail.scope !== "personal" && detail.scope !== "vault")) return;
      void useStore.getState().setHome(detail.path, detail.scope).catch((e) => toast(String(e), "error"));
    };
    window.addEventListener("baalda:set-home", setHome);
    return () => window.removeEventListener("baalda:set-home", setHome);
  }, []);

  // An in-note file chip was clicked (`lib/editor/livePreview.ts` →
  // `requestOpenFile`). The editor extensions are store-free on purpose, so the
  // widget asks and the app — which owns the store — opens the pane.
  useEffect(() => onOpenFileRequest((rel) => {
    void useStore.getState().openNoteByPath(rel);
  }), []);

  // A vault folder renamed in Finder may report nothing at all to the watcher
  // (FSEvents follows the path, not the folder), and coming back to the window
  // is the moment the user expects to find out (#221). One cheap disk question;
  // the sync layer latches the answer and raises the reopen banner.
  useEffect(() => {
    const onFocus = () => void syncManager.checkVaultRoot();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  // A vault that doesn't sync applies its own .baaldaignore (#401): written
  // with the defaults when missing. A syncing vault asks the server first,
  // inside the sync session, so this skips any folder stamped for sync.
  const rulesVaultPath = useStore((s) => s.vault?.path ?? null);
  const rulesSyncEnabled = useStore((s) => s.syncEnabled);
  useEffect(() => {
    if (!rulesVaultPath || rulesSyncEnabled) return;
    const t = window.setTimeout(() => void syncManager.applyLocalRulesFile(), 1500);
    return () => window.clearTimeout(t);
  }, [rulesVaultPath, rulesSyncEnabled]);

  // Subscribe to Rust events: tree refresh + open-note reconciliation.
  useEffect(() => {
    let unlistenFile: (() => void) | undefined;
    let unlistenVault: (() => void) | undefined;
    let unlistenLockLost: (() => void) | undefined;
    let unlistenIndex: (() => void) | undefined;
    let unlistenIndexed: (() => void) | undefined;
    // Coalesce sidebar refreshes: a bulk change (e.g. importing a folder) emits
    // many `file-changed` batches in quick succession; refreshing the tree on
    // each one re-renders the whole sidebar repeatedly and flickers hover state.
    // Debounce so a burst settles into a single refresh.
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    // Folders whose listings the pending batches can have changed; null once any
    // batch in the window carried a structural change (then the whole tree is
    // re-listed, as before).
    let pendingFolders: Set<string> | null = new Set();
    // The file changes themselves (last kind per path), for the titles patch.
    let pendingChanges = new Map<string, "modified" | "removed">();
    const scheduleRefresh = (batch: ipc.FileChanged[]) => {
      // Entries whose bytes did not move (#155) change nothing the sidebar, the
      // titles or the backlinks render, so they neither implicate a folder nor
      // arm the timer. An all-unchanged batch — an idle vault under a cloud-sync
      // agent, or Linux's read events — must cost exactly one `filter`.
      const changes = refreshWorthy(batch);
      if (changes.length === 0) return;
      if (pendingFolders) {
        const dirs = implicatedFolders(changes);
        if (dirs) for (const d of dirs) pendingFolders.add(d);
        else pendingFolders = null;
      }
      for (const c of changes) if (c.kind !== "tree") pendingChanges.set(c.path, c.kind);
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        const folders = pendingFolders;
        const fileChanges = [...pendingChanges].map(([path, kind]) => ({ path, kind }));
        pendingFolders = new Set();
        pendingChanges = new Map();
        const store = useStore.getState();
        void store.refreshTree(folders ?? undefined);
        // Titles: patch the named rows for a plain file batch; only a structural
        // change (folder rename/move, which rewrites many paths) re-lists all.
        if (folders) void store.patchTitles(fileChanges);
        else void store.refreshTitles();
        void store.refreshBacklinks();
      }, 120);
    };
    (async () => {
      // Whole batches, not one event per file: the sync layer folds every
      // unmapped/structural item in a batch into a SINGLE registry pull, which it
      // cannot do when the items arrive one at a time.
      unlistenFile = await ipc.onFilesChanged((changes, ignored, rulesFile) => {
        // Paths the vault's sync rules hide: only the delete drain's move
        // pairing reads them (#401).
        if (ignored.length > 0) syncManager.noteIgnoredPaths(ignored);
        // The vault's .baaldaignore: an edit here becomes the vault's rules
        // (owners/admins) or is put back (#401).
        if (rulesFile) syncManager.rulesFileChanged();
        if (changes.length === 0) return;
        const open = useStore.getState().openNote;
        const forSync: ipc.FileChanged[] = [];
        // Two folders changing at once may be a swap: the open note's own read
        // waits for that check like every other note's (see `holdForSwapCheck`).
        syncManager.noteSwapCandidates(changes);
        for (const e of changes) {
          // Binaries are content-synced, not CRDT-bridged: a change to one
          // triggers a debounced two-way blob reconcile and nothing else.
          //
          // The test is the FORMAT, not the folder. It used to be "does this
          // path start with `attachments/`", which was the same question back
          // when the hidden store was the only home a binary had — a `.docx`
          // dropped into a folder fell through to the note path below, where an
          // unmapped file means "register it as a note" (`routesToAttachmentSync`).
          //
          // The PATH goes with it now: a binary that disappears is reported as
          // a `tree` change like any other non-note file, and the blob mirror's
          // diff reads a missing local file as "content the server has and we
          // don't" — i.e. as a download. Deleting a synced PDF therefore
          // brought it straight back. The sync layer's delete queue takes the
          // path, waits out its grace window and asks the disk.
          if (routesToAttachmentSync(e.path)) {
            syncManager.handleAttachmentChanged(e.path);
            continue;
          }
          // Open-note reconciliation runs immediately (per event); the sidebar
          // refresh is coalesced via scheduleRefresh below.
          if (open && e.path === open.path) {
            if (e.kind === "removed") {
              // Never on the raw event: a rename (in-app, Finder, an AI agent,
              // a folder move) also reports the old path as `removed`, and the
              // banner flashed until the move was paired. Ask again once the
              // delete drain's grace window is over, and only if the note still
              // sits on this path and the file is still missing.
              const path = e.path;
              // Sampled now: propagating the delete drops the mapping.
              const docId = useStore.getState().docIdByPath[path] ?? null;
              scheduleOpenNoteRemovedCheck(path, {
                delayMs: DISK_DELETE_GRACE_MS + OPEN_NOTE_REMOVED_SLACK_MS,
                currentPath: () => useStore.getState().openNote?.path ?? null,
                exists: (p) => ipc.noteExists(p, useStore.getState().vault?.epoch),
                setRemoved: () =>
                  useStore
                    .getState()
                    .setNoteRemoved(true, docId !== null && syncManager.wasDeletedForTeam(docId), docId),
              });
            } else {
              // The file is back (a refused delete or move was put back, or
              // the person restored it): the "deleted on disk" banner is wrong now.
              if (useStore.getState().noteRemoved) {
                const back = e.path;
                void ipc
                  .noteExists(back, useStore.getState().vault?.epoch)
                  .then((ok) => {
                    const s = useStore.getState();
                    if (ok && s.noteRemoved && s.openNote?.path === back) s.setNoteRemoved(false);
                  })
                  .catch(() => {});
              }
              // Route the edit into the bridge; it debounces, drops our own echo,
              // and merges genuine external edits live into the open Y.Text.
              //
              // `unchanged` entries go in too, deliberately. This is the one
              // consumer that reconciles the open doc against the FILE rather
              // than against the index, and those two can disagree while the
              // bytes sit still (a cold-applied update, a hydrate that lost a
              // race). It is 150ms-debounced, echo-guarded by `lastWrittenHash`
              // and scoped to the single open note, so the worst an idle vault's
              // read-event storm costs here is one `readNote` — nothing like the
              // tree re-list, title re-read and graph rebuild below.
              if (syncManager.swapHolds(e.path)) {
                const held = e.path;
                // A swap moves the open note to the other folder; then this
                // path is no longer the open note's and nothing is read.
                syncManager.afterSwapCheck(() => {
                  if (useStore.getState().openNote?.path === held) bridgeManager.handleFileChanged(held);
                });
              } else {
                bridgeManager.handleFileChanged(e.path);
              }
            }
            // …and the sync layer sees it either way. Deleting the note you have
            // open must reach the team exactly like deleting a closed one, and
            // the `modified` half of a third-party atomic save is what CANCELS
            // that delete inside its grace window — so skipping these events for
            // the open note is what made an open note behave differently from
            // every other one. The sync layer's own suppressed-doc guard keeps
            // the open note out of the content-push queue.
            forSync.push(e);
            continue;
          }
          // Everything that is NOT the open note goes to the sync layer: an
          // external writer (an AI with the vault folder open, another editor)
          // creating or changing files must reach the server live — not on the
          // next sign-in reconcile, and not only once someone opens the note.
          forSync.push(e);
        }
        if (forSync.length > 0) syncManager.handleLocalFilesChanged(forSync);

        // Refresh tree + titles + backlinks (coalesced for bursts; the tree
        // refresh is targeted at the folders this batch touched — #82).
        scheduleRefresh(changes);
      });
      unlistenVault = await ipc.onVaultOpened((v) => {
        useStore.getState().setVault(v);
      });
      unlistenLockLost = await ipc.onSyncLockLost((holder) => {
        // Two desktop builds on one folder is allowed (sync_lock.rs); only the
        // command line taking the folder stops sync here.
        if (holder.app !== "cli") return;
        console.warn("[lock] the command line keeps this vault's folder now; sync stopped here");
        useStore.getState().stopSyncForOtherApp(holder.host ?? null);
      });
      // Rust finished pulling the words out of these binaries. The sync layer
      // offers them to the server as search fuel (never as content) — already
      // coalesced in Rust, and debounced again there.
      unlistenIndexed = await ipc.onFilesIndexed((paths) => {
        syncManager.handleFilesIndexed(paths);
      });
      // The background index rebuild committed: everything derived from the
      // index catches up. Stale epochs (a vault switched during a long rebuild)
      // are dropped — the open that replaced it gets its own event.
      unlistenIndex = await ipc.onIndexReady((e) => {
        const vault = useStore.getState().vault;
        if (!vault || vault.epoch !== e.epoch) return;
        perf.mark("index-ready");
        if (!e.ok) toast("Couldn't finish indexing this vault. Search and backlinks may be incomplete.", "error");
        void useStore.getState().refreshTitles();
        void useStore.getState().refreshBacklinks();
      });
    })();
    return () => {
      unlistenFile?.();
      unlistenVault?.();
      unlistenLockLost?.();
      unlistenIndex?.();
      unlistenIndexed?.();
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, []);

  // Window commands: ⌘N new note, ⌘W close tab, Ctrl-Tab cycle, ⌘S/⌘G/⌘F, reload.
  useEffect(() => {
    // Timestamp of the last bare "r" press, for the "rr" reload chord below.
    let lastRAt = 0;

    // True when focus is in the editor or any text field, so bare-key chords
    // (like "rr") never fire mid-typing — they only work when just viewing.
    const isTyping = () => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return false;
      const tag = el.tagName;
      return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        el.isContentEditable ||
        el.closest(".cm-editor") != null
      );
    };

    const reloadApp = async () => {
      // Flush pending writes first so no in-flight edit is lost, then reboot the
      // UI (re-opens the vault, re-inits auth, re-establishes sync). The Rust
      // core stays alive across a webview reload.
      try {
        await bridgeManager.currentBridge()?.flushEgest();
      } catch (err) {
        console.error("flush before reload failed", err);
      }
      window.location.reload();
    };

    const onKey = async (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      // ⌘A / Ctrl+A with nothing focused (after a click on the tab strip, the
      // sidebar or empty space) selects the open note, not the whole window.
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === "a") {
        const ae = document.activeElement;
        const inField = ae?.closest("input, textarea, [contenteditable='true'], .cm-editor");
        const host = document.querySelector<HTMLElement>(".editor-pane .cm-editor, .cm-editor");
        const view = !inField && host ? EditorView.findFromDOM(host) : null;
        if (view) {
          e.preventDefault();
          view.focus();
          view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
        }
        return;
      }
      // Copy by keyboard even when no native Edit menu item claims ⌘C first (a
      // menu that has it consumes the key before it gets here). Copy only: a
      // second copy is harmless where the native one also runs, a second cut
      // is not.
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === "c") {
        const sel = window.getSelection();
        const inField = document.activeElement?.closest("input, textarea, .cm-editor");
        if (inField || (sel && !sel.isCollapsed)) document.execCommand("copy");
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "h") {
        e.preventDefault();
        void useStore.getState().openHome().catch((err) => toast(String(err), "error"));
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        // One shared create path with the sidebar's New-note button and the tab
        // strip's `+`: the same `Untitled` / `Untitled N` naming, the same root
        // freeze latch (writing a root file past it would leave the note
        // permanently unsyncable — the server refuses to register it), and the
        // same reveal-into-rename. This used to invent `Untitled ${Date.now()}`.
        void useStore.getState().createNoteIn("");
        return;
      }
      // ⌘W closes the active tab (and clears the editor with the last one).
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "w") {
        e.preventDefault();
        const active = useStore.getState().openNote?.path;
        if (active) useStore.getState().closeTab(active);
        return;
      }
      // Ctrl-Tab / Ctrl-Shift-Tab walk the strip in its visible order (tabs
      // never reorder, so a live read is the right one). Ctrl, not ⌘, on every
      // platform: ⌘-Tab is the macOS app switcher and never reaches the webview.
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === "Tab") {
        e.preventDefault();
        const { openTabs, openNote } = useStore.getState();
        if (openTabs.length < 2) return;
        const i = openNote ? openTabs.indexOf(openNote.path) : -1;
        const step = e.shiftKey ? -1 : 1;
        const next = openTabs[(i + step + openTabs.length) % openTabs.length];
        if (next) void useStore.getState().openNoteByPath(next);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        // The bridge autosaves; ⌘S just flushes any pending debounced write.
        void bridgeManager.currentBridge()?.flushEgest();
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "g") {
        e.preventDefault();
        setGraphOpen((v) => !v);
      }
      if ((e.metaKey || e.ctrlKey) && ["f", "k", "p"].includes(e.key.toLowerCase())) {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
      // ⌘R / Ctrl+R → reload the whole app. On macOS the webview often swallows
      // ⌘R before JS sees it, so the "rr" chord below is the reliable path.
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "r") {
        e.preventDefault();
        lastRAt = 0;
        void reloadApp();
        return;
      }

      // "rr" chord → reload. Press "r" twice within 500ms while NOT typing
      // (i.e. focus is not in the editor or a text field). A single "r" does
      // nothing, so this never gets in the way of normal navigation.
      if (
        e.key.toLowerCase() === "r" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !isTyping()
      ) {
        const now = e.timeStamp;
        if (now - lastRAt < 500) {
          e.preventDefault();
          lastRAt = 0;
          void reloadApp();
        } else {
          lastRAt = now;
        }
        return;
      }
    };
    // macOS runs Edit → Select All itself, before the page sees ⌘A, and selects
    // the document rather than the note. When a selection appears that swallows
    // the whole note while no field has focus, hand it to the editor as its own
    // select-all, so it is highlighted, copyable and editable like one.
    // A selection made with the mouse is the user's own; only one that appears
    // with no pointer involved (Edit → Select All) is taken over.
    let pointerAt = 0;
    const onPointer = () => {
      pointerAt = performance.now();
    };
    const onSelectionChange = () => {
      const sel = document.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      if (performance.now() - pointerAt < 400) return;
      const ae = document.activeElement;
      if (ae && ae !== document.body && ae.closest("input, textarea, .cm-editor, .modal")) return;
      const content = document.querySelector<HTMLElement>(".cm-editor .cm-content");
      if (!content || !sel.containsNode(content, true)) return;
      const view = EditorView.findFromDOM(content.closest(".cm-editor") as HTMLElement);
      if (!view || view.hasFocus) return;
      sel.removeAllRanges();
      view.focus();
      view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
    };
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("pointerdown", onPointer, true);
    document.addEventListener("pointerup", onPointer, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("pointerdown", onPointer, true);
      document.removeEventListener("pointerup", onPointer, true);
    };
  }, []);

  // Only while we still don't know WHICH folder to show. `setVault` lands
  // before `refreshTree` resolves, so the app shell appears the instant the
  // vault is known; keeping the `!vault` conjunct is what stops VaultPicker
  // flashing for the 10–50ms of `getLastVault` + `openVault` on a relaunch.
  if (openingLastVault && !vault) {
    return <div className="booting">Loading…</div>;
  }

  if (!vault) {
    // The folder-prompt rides along here too: switching to a synced vault
    // that has no local folder yet (e.g. clicked from the welcome screen) asks
    // the user to choose/create one before its folder opens.
    return (
      <div className="app-shell">
        <UpdateGate launchVersion={launchUpdating} />
        {/* Reusing `.booting` means the loading→welcome hand-off reads as one
            continuous boot rather than a flash of a second loader. */}
        <Suspense fallback={<div className="booting">Loading…</div>}>
          <VaultPicker />
        </Suspense>
        <VaultFolderPrompt />
        <PromptedAuthDialog />
        <SignupQuestions />
      </div>
    );
  }

  return (
    <div className="app-shell">
      {/* Window-global, above the sidebar+main split: a new release must be
          visible the moment the poll finds it, whatever is on screen. */}
      <UpdateGate launchVersion={launchUpdating} />
      <VaultSwitchOverlay />
      <StartScreen />
      <HomePicker />
      <HomeDashboardDialog />
      <PromptedAuthDialog />
      <SignupQuestions />
      <div
        className={`app${effectiveSidebarHidden ? " sidebar-hidden" : ""}`}
        style={{ "--sidebar-w": `${sidebarWidth}px` } as React.CSSProperties}
      >
        <SidebarToggle
          hidden={effectiveSidebarHidden}
          onToggle={() => {
            if (homeVisitKey) {
              setHomeSidebarShown((shown) => shown === homeVisitKey ? null : homeVisitKey);
            } else if (currentHomePath) {
              setOrdinaryHomeHidden((hidden) => !hidden);
            } else {
              setSidebarHidden((hidden) => {
                const next = !hidden;
                writeSidebarHidden(next);
                return next;
              });
            }
          }}
          searchOpen={searchOpen}
          onSearch={() => setSearchOpen((open) => !open)}
          onGraph={document.documentElement.dataset.platform === "windows" ? () => setGraphOpen(true) : undefined}
        />
        {/* Centered overlay, not a sidebar panel — it searches the whole vault
            and its button lives in the main header. */}
        {searchOpen && <SearchPanel onClose={() => setSearchOpen(false)} />}
        <aside
          className="sidebar"
          id="vault-sidebar"
          aria-hidden={effectiveSidebarHidden}
          inert={effectiveSidebarHidden}
        >
          <SidebarHeader />
          <HomeSection />
          <PinnedSection />
          {/* The tree still lists the OUTGOING vault's files until the folder
              swaps, so a switch fades it and stops taking clicks — opening a note
              from a vault you're leaving would be cancelled by the epoch guard
              anyway, and a row that highlights then does nothing reads as a bug. */}
          <div className={`sidebar-tree-wrap${switchingVault ? " is-switching" : ""}`}>
            <FileTree />
          </div>
          {/* Experimental Skills row: the bottom of the sidebar, just above
              the profile section (outside it, like Home's row). */}
          {SHOW_SKILLS_SHORTCUT && <SkillsShortcut />}
          <div className="sidebar-footer">
            {/* Capability check against `/health`: shown only when the
                server is demonstrably older than this app (never on an
                unreachable one). */}
            <ErrorBoundary label="Backend status">
              <BackendBehindNotice />
            </ErrorBoundary>
            <ErrorBoundary label="Vault note limit">
              <VaultFullCard />
            </ErrorBoundary>
            {/* Boundary so a crash here degrades to a visible fallback instead of
                silently emptying the corner — the identity bar must never just
                vanish. */}
            <ErrorBoundary label="Account">
              <AccountMenu />
            </ErrorBoundary>
          </div>
        </aside>
        {!effectiveSidebarHidden && <SidebarResizer width={sidebarWidth} onWidth={setSidebarWidth} />}
  
        <DashboardHeaderActionsContext.Provider value={dashboardHeaderActionsHost}>
        <main className="main">
          <DashboardAgentRunner key={`${vault.path}:${vault.epoch}`}
            path={homeAgentPath} showLaunchers={homeAgentPath !== null}
            expectedEpoch={vault.epoch} launchTarget={dashboardHeaderActionsHost}
            rightPanelOpen={rightPanelOpen} onOpen={useStore.getState().closeRightPanel} />
          <WhatsNewModal />
          {DevPreview && (
            <Suspense fallback={null}>
              <DevPreview />
            </Suspense>
          )}
          <MessagePopup />
          <SilentBoundary label="Message card">
            <MessageCard />
          </SilentBoundary>
          {/* Sits flush against the top of the window now that there's no system
              title bar above it (`titleBarStyle: "Overlay"`), which is where the
              reclaimed ~28px comes from — and that makes it the strip you'd expect
              to drag the window by. "deep" hands the whole row over as a drag
              region; Tauri exempts the buttons on the right, so they still click. */}
          <header className="main-header" data-tauri-drag-region="deep">
            {/* The tab strip IS the header's title row — the note's one and only
                title. A `.note-title` span used to sit here showing the *indexed*
                title, which for a legacy note whose H1 and filename disagree said
                something different from its own tab. */}
            <TabBar />
            <div ref={setDashboardHeaderActionsHost} id="dashboard-header-actions" className="dashboard-header-actions" />
            {/* The right-hand controls float as one pill over the white row. */}
            <div className="header-actions">
              <GettingStarted />
              <SyncIndicator
                noteOpen={openNote != null && !isPreview}
                attachmentLocalOnly={attachmentLocalOnly}
              />
              {/* Who is talking, vault-wide; the talk button itself is in the
                  right panel's tab strip. */}
              <TalkStatus />
              {/* Same gate as history: a link is a doc_id, so it only exists for a
                  note the server knows about. */}
              {/* Version history straight from the header: the panel's Versions
                  tab for the open note. Same gate as the Versions content. */}
              {versionDocId && !isPreview && (
                <button
                  className={`icon-btn history-btn${versionsTabOpen ? " active" : ""}`}
                  title="Version history"
                  aria-label="Version history"
                  aria-pressed={versionsTabOpen}
                  onClick={() => useStore.getState().toggleVersionsPanel()}
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M3 12a9 9 0 1 0 2.6-6.4" />
                    <path d="M3 4v4h4" />
                    <path d="M12 8v4l3 2" />
                  </svg>
                </button>
              )}
              {versionDocId && !isPreview && <ShareNoteButton docId={versionDocId} />}
              {document.documentElement.dataset.platform !== "windows" && (
                <GraphButton onClick={() => setGraphOpen(true)} />
              )}
              {/* Far right: the Activity / Versions panel (push-to-talk lives in
                  its tab strip). */}
              <button
                className={`icon-btn panel-btn${rightPanelOpen ? " active" : ""}`}
                title={pendingReview > 0 ? `Panel (${pendingReview} to review)` : "Panel"}
                aria-label={pendingReview > 0 ? `Panel, ${pendingReview} changes to review` : "Panel"}
                aria-pressed={rightPanelOpen}
                onClick={() => {
                  if (rightPanelOpen) useStore.getState().closeRightPanel();
                  else useStore.getState().openRightPanel();
                }}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="3" y="4" width="18" height="16" rx="3" />
                  <path d="M15 4v16" />
                </svg>
                <SilentBoundary label="Activity badge">
                  <ActivityBadge />
                </SilentBoundary>
              </button>
            </div>
          </header>
          {/* ONE notice slot (lib/noticeSlot.ts): each of these claims it and
              only the highest-priority claim shows — held delete, then the
              reconcile summary, then the open note's removal, then the rest in
              this order. Informational ones fade after 20 s. */}
          {/* Floats OVER the page below the header (zero-height anchor), so a
              notice never pushes the note down when it appears or pulls it up
              when it fades. */}
          <div className="notice-overlay">
          <div className="notice-overlay-stack">
          <MemberJoinedBanner />
          <HeldDeleteNotice />
          <SilentBoundary label="Reconcile banner">
            <ReconcileBanner />
          </SilentBoundary>
          <NewSignInPrompt />
          <VaultTransferPrompt />
          <NoteRemovedNotice />
          <VaultUnsyncedBanner />
          <MembershipLostBanner />
          <VaultRootMissingBanner />
          <VaultRootRestoredBanner />
          <VaultKeyWaitingNotice />
          <MessageBanner />
          <AccountLapsedNotice />
          <ClosedAppChangesBanner />
          <NotSyncingBanner />
          <SyncPausedBanner />
          <CreateRefusalBanner />
          <RemovedBanner />
          {attachmentLocalOnly && <AttachmentSyncNotice />}
          </div>
          </div>
          <div className="editor-wrap">
            {!activeVirtual && <NoteBreadcrumb />}
            {activeVirtual && <VirtualTabHost tab={activeVirtual} />}
            {/* Stays MOUNTED under a virtual tab (display toggles, the tree does
                not), so the note's live editor is still there for the
                review's current side and for "Replace current note". */}
            <div className="editor-slot" style={{ display: activeVirtual ? "none" : "contents" }}>
            {openNote ? (
              <Suspense
                fallback={
                  // The column the editor will use, not the default one:
                  // without this the bars sat at 88ch and jumped sideways when
                  // the real note landed. (The other half of that match is the
                  // skeleton's own font-size — `--editor-measure` is a `ch`
                  // length, so it resolves against whatever font the element
                  // using it has; see `components/editor.css`.)
                  <div className="editor-column" style={editorMeasureStyle(editorMeasure)}>
                    <EditorSkeleton />
                  </div>
                }
              >
                {/* The editor is the one subtree that binds React to
                    CodeMirror, and a throw anywhere in it used to unmount the
                    WHOLE app to a blank window with no message — the crash that
                    `lib/editor/effectDispatch.ts` describes reached users that
                    way, undiagnosable because release builds carry no logging.
                    `resetKeys` on the note path means switching notes (or
                    reopening this one) clears the fallback and tries again. */}
                <ErrorBoundary label="Editor" resetKeys={[openNote.path]}>
                  <Editor />
                </ErrorBoundary>
              </Suspense>
            ) : openingNotePath ? (
              // First open of the session: there is no `<Editor>` mounted yet to
              // draw its own skeleton, and the registration round trip happens
              // before `openNote` exists — so without this the very first click
              // showed "Select a note" for the whole wait.
              <div className="editor-column" style={editorMeasureStyle(editorMeasure)}>
                <EditorSkeleton />
              </div>
            ) : (
              <EditorEmpty />
            )}
            </div>
          </div>
          <BacklinksPanel />
          {/* Slides in over the editor from the right; anchored to .main. */}
          <SilentBoundary label="Activity host">
            <ActivityHost />
          </SilentBoundary>
          <SilentBoundary label="Right panel">
            <RightPanel />
          </SilentBoundary>
        </main>
        </DashboardHeaderActionsContext.Provider>
  
        {graphOpen && (
          <ErrorBoundary
            label="Graph view"
            resetKeys={[graphOpen]}
            onError={() => setGraphOpen(false)}
          >
            {/* `.graph-view` is the full-window overlay itself, so the screen
                dims the instant the graph is asked for, then fills in. */}
            <Suspense fallback={<div className="graph-view" data-theme="dark" aria-busy="true" />}>
              <GraphView onClose={() => setGraphOpen(false)} />
            </Suspense>
          </ErrorBoundary>
        )}
        <VaultFolderPrompt />
        <VaultKeyPrompts />
        <GraphPrewarm paused={graphOpen} />
        {/* Last child so it layers over everything without a z-index race. */}
        <Toasts />
      </div>
    </div>
  );
}
