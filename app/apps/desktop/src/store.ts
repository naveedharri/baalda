// UI view-state only. The filesystem is never the store's truth — Rust owns
// disk, and the file↔CRDT bridge owns the open note's buffer, echo suppression,
// and autosave. Phase 2/3 adds auth, vault (org), and sync view-state; the
// heavy lifting lives in lib/auth, lib/sync — the store just mirrors it for React.

import { setSelfAvatarImage } from "./lib/avatarIdentity";
import { create } from "zustand";
import * as ipc from "./lib/ipc";
import { DOCUMENTS_BLOCKED_TEXT, isDocumentsDenied } from "./lib/vault/folderErrors";
import { bridgeManager } from "./lib/bridge";
import { resetVaultKeySessions } from "./lib/vaultKeys/session";
import {
  onVaultKeyBlockChange,
  VAULT_KEY_PAUSE_REASON,
  vaultKeysEarlyChannel,
  vaultKeysGate,
  vaultKeysMembershipEnded,
  vaultKeysPasswordUnlock,
  rememberInviteSecret,
  claimInviteSecret,
  offerJoinSecret,
  joinCodeSecret,
} from "./lib/vaultKeys/runtime";
import { loadRememberedPassword } from "./lib/rememberedPassword";
import { allowLaunchUnlock, runLaunchUnlock } from "./lib/vaultKeys/launchUnlock";
import { clearVaultKeyCache } from "./lib/vaultKeys/store";
import {
  colorsAdopted,
  markColorsAdopted,
  readItemColors,
  writeItemColors,
} from "./lib/appearance";
import { hasBillingLapsedLock, lockBlocksCaller, lockScopesByPath } from "./lib/locks";
import { canChangeOwnAccess, createBlockReason } from "./lib/createGate";
import { readItemOrder, renameInOrder, writeItemOrder, type ItemOrder } from "./lib/ordering";
import { loadedFolderPaths, mergeChildren, nodeAt, setChildrenAt } from "./lib/tree/lazyTree";
import { applyTitlePatch } from "./lib/tree/titles";
import {
  ApiError,
  SERVER_CHANGED_MESSAGE,
  type BillingConfig,
  type Invitation,
  type InvitationPreview,
  type Member,
  type MyBilling,
  type NoteLastEdited,
  type NoteVersion,
  type OrgBilling,
  type Organization,
  type SessionInfo,
  type Share,
  type SocialProvider,
  type CheckpointSchedule,
  type VaultCheckpoint,
  type UnsyncResult,
  type VaultDeleteResult,
  type VaultRevertResult,
  vaultOrgId,
  vaultRootFrozen,
} from "./lib/api";
import { authManager } from "./lib/auth/authManager";
import { forgetServerRequirement } from "./lib/updater";
import {
  effectiveAppearance,
  APPEARANCE_DEFAULTS,
  APPEARANCE_KEYS,
  withAppearance,
  type AppearanceKey,
  type AppearanceSettings,
  type VaultAppearanceSettings,
} from "./lib/appearanceSettings";
import { readPersonalPins, readPersonalHome, writePersonalPins, writePersonalHome, renamePinnedFolders, togglePinned, effectiveHomeNote, shouldFollowSharedHome, type PinnedItem } from "./lib/pins";
import { applyEffectiveTheme, type ThemeMode } from "./lib/theme";
import type { BigFileCounts } from "./lib/sync/attachments";
import { syncManager } from "./lib/sync/docSession";
import { enableRetryDelayMs } from "./lib/sync/enableRetry";
import { pauseSkillsSync } from "./lib/skills/syncHost";
import { vaultScopes } from "./lib/sync/vaultScope";
import { reconcileReport } from "./lib/sync/reconcileReport";
import { vaultVisibility, type VaultVisibility } from "./lib/sync/vaultVisibility";
import { resetMembersAccessCaches } from "./lib/membersAccessCaches";
import type { SyncStatus } from "./lib/sync/syncManager";
import type { DocSyncState, SyncProgress } from "./lib/sync/vaultScope";
import type { VaultPeer } from "./lib/sync/vaultSyncEngine";
import type { StructureNotice, VoiceSpeaker } from "./lib/sync/docSession";
import type { SyncPause } from "./lib/sync/syncPause";
import type { OAuthConsentLink } from "./lib/oauthConsentLink";
import { MicPermissionError } from "./lib/voice/capture";
import * as perf from "./lib/perf";
import { createWithUniqueSlug, slugifyName } from "./lib/orgSlug";
import { readLocalVaultIcon, resolveVaultIcon, serializeVaultIcon } from "./lib/vaultIcon";
import {
  type ActivityStatus,
  type EditorMeasure,
  readActivityStatus,
  readActivityStatusUntil,
  readAppearanceOverrides,
  writeAppearanceOverrides,
  readAutomaticItemColors,
  readMentionSound,
  defaultContentWidth,
  readEditorMeasure,
  readEditorFontSize,
  writeEditorFontSize,
  applyEditorFontSize,
  readEditorFont,
  writeEditorFont,
  applyEditorFont,
  type EditorFont,
  readLineNumbers,
  readHomeSectionHidden,
  writeHomeSectionHidden,
  readPropertiesMode,
  readTreeSort,
  readFolderSorts,
  writeFolderSorts,
  writeActivityStatus,
  writeAutomaticItemColors,
  writeMentionSound,
  writeEditorMeasure,
  writeLineNumbers,
  writePropertiesMode,
  writeTreeSort,
} from "./lib/prefs";
import type { PropertiesMode } from "./lib/editor/frontmatter";
import { renameInFolderSorts, type FolderSorts, type TreeSort } from "./lib/tree/sort";
import type { AccountSettingsTab, SettingsTab } from "./lib/settingsTabs";
import type { BackendStatus } from "./lib/serverFeatures";
import { announceInvited, forgetGettingStarted, markMadeHere, startGuidesOff } from "./lib/gettingStarted";
import { profileUpdateBody } from "./lib/profileAvatar";
import { isNewAccount } from "./lib/signupQuestions";
import { seedWelcomeContent, setStartChoiceHandler, vaultIsEmpty, WELCOME_NOTE_PATH } from "./lib/vault/seed";
import {
  bindingsOn,
  forgetFolderServer,
  otherServerOf,
  recordFolderServer,
  recordOlderFolders,
  vaultListsHere,
} from "./lib/vault/folderServer";
import { planLanding } from "./lib/vault/landing";
import { foreignFolderMessage, planTurnOnSync } from "./lib/vault/turnOnSync";
import { planUnsyncStamp } from "./lib/vault/unsyncPlan";
import {
  checkFailure,
  chunk,
  forgetMembership,
  frameTargetsMe,
  knownMemberships,
  LEDGER_KEY,
  markMembershipCheckUnsupported,
  membershipCheckUnsupported,
  membershipLostNotice,
  orgIdsToCheck,
  rememberMemberships,
  removalsFromCheck,
  type MembershipLossReason,
} from "./lib/vault/membershipLost";
import { forgetTeamAccessCache } from "./lib/teamAccessCache";
import { planOpen } from "./lib/sync/openGate";
import { IPC_CONCURRENCY, runPool } from "./lib/sync/pool";
import { rediscoverVaultFolder } from "./lib/vault/rediscover";
import { nextVaultList } from "./lib/vaultListLive";
import {
  MISSING_FOLDER_SETTLE_MS,
  planMissingFolder,
  reboundToastText,
} from "./lib/vault/missingFolder";
import { playJoinChime } from "./lib/celebrate/celebrate";
import { dismissToast, toast } from "./lib/toast";
import { renameRefusedMessage } from "./lib/renameGate";
import { classifyLimitError, limitFromError, vaultLimitReason } from "./lib/billing";
import { isEditorNote } from "./lib/notePath";
import { isNoteExt } from "./lib/formats";
import { parseNoteLink } from "./lib/shareLink";
import { parseInviteDeepLink } from "./lib/inviteLink";
import type { AccountLinkKind } from "./lib/accountLink";
import { normalizeServerUrl } from "./lib/auth/serverChoice";
import { readLastTab, writeLastTab, type RightPanelTab } from "./components/rightPanelTab";
import { forgetPersisted } from "./components/reviewModel";
import {
  neighbourAfterClose,
  upsertTab,
  type VirtualTab,
} from "./components/virtualTabs";
import {
  acceptInviteFailureMessage,
  clearPendingInvite,
  INVITE_GONE_MESSAGE,
  peekPendingInvite,
  queueInvite,
  takePendingInvite,
} from "./lib/inviteFlow";
import {
  clearPendingNoteLink,
  hasPendingNoteLink,
  keepWaitingForDoc,
  openNoteFailureMessage,
  peekPendingNoteLink,
  queueNoteLink,
  takePendingNoteLink,
} from "./lib/noteLinkFlow";

/** Notes already toasted about a failed sync registration — one sticky
 *  explanation per note is enough; the retry is automatic. */
const registerFailureToasted = new Set<string>();

/** One access change the Activity feed lists (session-only). */
export type AccessEvent =
  | { kind: "removed"; at: number; vaultId: string | null; docId: string; path: string; self?: boolean }
  | { kind: "granted"; at: number; vaultId: string | null; count: number; paths?: string[] };
const ACCESS_EVENTS_MAX = 200;

export interface OpenNote {
  path: string;
  /** doc_id from the index — the stable Yjs document id for this note. */
  id: string | null;
  /**
   * The INDEXED title (frontmatter `title:` → first H1 → stem, from Rust
   * `parse.rs derive_title`), snapshotted at open. Never a display label: the
   * UI shows the file name through `lib/notePath.ts noteLabel`, which is what
   * stopped the header, the tab and the sidebar from disagreeing. This field
   * exists only to hand `registry.registerNote` the server-side registry title.
   */
  title: string;
}

export type AuthStatus = "unknown" | "signed-out" | "signed-in";

/**
 * A vault was made active but has no local folder yet. The UI prompts the
 * user to choose one (or start empty) rather than silently reusing whatever
 * folder happened to be open.
 */
export interface PendingVaultFolder {
  orgId: string;
  orgName: string;
  /** Where to switch back to if the user cancels (null if there's nowhere). */
  previousOrgId: string | null;
  /** Why the prompt appeared, when it wasn't a plain "new vault needs a folder"
   *  (e.g. the vault's bound folder exists but failed to open). The folder path
   *  is kept separate so the UI can typeset it on its own line. */
  reason?: {
    text: string;
    path: string | null;
    /** The vault's folder is GONE (not merely failed to open): the prompt then
     *  offers Restore here / Locate folder…, like the in-vault banner (#228). */
    missing?: boolean;
    /** macOS refused Baalda the Documents folder, so the default vaults root
     *  couldn't be created: the prompt offers Open System Settings / Try again
     *  and only a secondary "Choose another folder…". */
    documentsDenied?: boolean;
  } | null;
  /** The vault was JUST created, so the folder it lands in may receive
   *  first-run starter content if empty. Never set for existing vaults. */
  seedIfEmpty?: boolean;
}

/** What `inviteMember` reports back to the Members tab. */
export interface InviteResult {
  invitation: Invitation;
  /** True when the server accepted the email for delivery. */
  emailed: boolean;
  /** Why it wasn't emailed, when the server tried and failed. Null when this
   *  server simply doesn't send email (then the link is the delivery). */
  emailError: string | null;
}

interface AppStore {
  vault: ipc.VaultInfo | null;
  tree: ipc.TreeNode | null;
  openNote: OpenNote | null;
  /** Paths of the files held open as tabs, in the order they were opened —
   *  a tab never moves once it exists, so the strip stays a stable map of where
   *  things are and only the highlight travels. The ACTIVE tab is
   *  `openNote.path`; this list is only which tabs exist, so the two never
   *  disagree about what's on screen. Session-only, vault-scoped. */
  openTabs: string[];
  /** Non-note tabs (recovery copy, trash preview, review). See
   *  `components/virtualTabs.ts`. Session-only, vault-scoped. */
  virtualTabs: VirtualTab[];
  /** The virtual tab on screen, or null when the note editor is. Opening a note
   *  clears it; `openNote` is never touched by a virtual tab. */
  activeVirtualTab: string | null;
  openVirtualTab: (tab: VirtualTab) => void;
  activateVirtualTab: (id: string | null) => void;
  closeVirtualTab: (id: string) => void;
  /** True when the open note's file was deleted out from under us. */
  noteRemoved: boolean;
  /**
   * Was that note SYNCED when its file vanished — i.e. is the disk delete being
   * propagated to the team (see `SyncManager.drainDiskDeletes`)?
   *
   * Latched by `setNoteRemoved` rather than read live, because propagating the
   * delete drops the note's `docIdByPath` entry: a live read would re-word the
   * banner a couple of seconds after it appeared.
   */
  noteRemovedSynced: boolean;
  /** The doc id the open note had when its file vanished (null when unsynced). */
  noteRemovedDocId: string | null;
  /**
   * Set when the note that was open left because of a TEAMMATE (or an AI) and we
   * applied that locally. `deleted`: they deleted it, and `trashedTo` is the
   * trash-relative path the local copy was moved to, so the UI can say where it
   * went. `revoked`: our access was taken away — the file is removed outright
   * (no local copy is kept; the server still has it) and `trashedTo` is `null`.
   * Distinct from `noteRemoved`, which means "the file vanished from under us"
   * (a Finder delete) and offers no recovery hint.
   */
  noteRemovedByTeammate: { reason: "deleted" | "revoked"; trashedTo: string | null } | null;
  /**
   * Access changes this session, newest last, for the Activity feed. Fed by the
   * sync layer's `onNoteRemoved(reason: "revoked")`. Session-only, never persisted,
   * tagged with the server vault id so the feed shows only the open vault's. Capped at ACCESS_EVENTS_MAX.
   */
  accessEvents: AccessEvent[];
  /**
   * What the sync layer says about the vault's STRUCTURE while it is open
   * (#221, `SyncManager.structureNotice`): the vault folder vanished, a live
   * bulk delete is waiting for an answer, or renames/moves/deletes were made
   * while the app was closed. Mirrored for the banners; the sync layer owns it.
   */
  structureNotice: StructureNotice;
  /**
   * A missing vault folder inside the vaults root was recreated automatically
   * (2026-10-09) — drives the informational "restored it" notice, whose one
   * action locates the original folder instead.
   */
  folderAutoRestored: { orgId: string; name: string; path: string } | null;
  dismissFolderAutoRestored: () => void;
  /** The notice's "Locate the original instead…": bind a folder the user picks. */
  locateOriginalVaultFolder: () => Promise<void>;
  /**
   * Mirror the sync layer's notice. The moment the vault folder goes missing
   * (#228) the open tabs close: every one of them names a file that is gone.
   */
  applyStructureNotice: (notice: StructureNotice) => void;
  /** Release the held bulk delete so the pull restores the notes ("Restore now", Dismiss or fade). */
  releaseBulkDelete: (how: "restore" | "dismiss") => Promise<void>;
  /** Hide the closed-app change notice for this open. */
  dismissClosedAppChanges: () => void;
  /** Follow an inbound rename: re-point the open note (and its descendants). */
  followNoteRename: (from: string, to: string) => void;
  /** Several notes moved AT ONCE (a folder swap: each takes another's path),
   *  applied as one permutation; one by one, a same-named pair re-pointed the
   *  open note there and back. */
  followNoteRenames: (moves: ReadonlyArray<{ docId: string; from: string; to: string }>) => void;
  /**
   * Rename/move a note's file and carry everything that hangs off the path
   * with it: server registry (doc_id preserved), sidebar order, open tabs and
   * the open note. Picks a free name (`Name 1`, `Name 2`, …) when `newPath` is
   * taken. Resolves to the path actually used, or null if none was free.
   */
  renameNoteFile: (oldPath: string, newPath: string) => Promise<string | null>;
  /**
   * The same rename WITHOUT the dedup loop: the caller's name is used or the
   * call throws. That is the right shape for a name a person just typed — the
   * inline title reports "a note called X already exists" and keeps focus,
   * where silently landing them on `X 1` would be a lie. `renameNoteFile` is
   * this plus the dedup, so there is one rename implementation, not two.
   */
  renameNoteFileExact: (oldPath: string, newPath: string) => Promise<boolean>;
  backlinks: ipc.Backlink[];
  titles: ipc.NoteTitle[];
  /** Every `#tag` in the vault, most-used first — the editor's `#` completion
   *  source. Refreshed alongside `titles`, from the same index. */
  tags: ipc.TagCount[];

  // ---- Auth / vault / sync ----
  authStatus: AuthStatus;
  session: SessionInfo | null;
  serverUrl: string;
  authError: string | null;
  /** Signed out only because the server could not be reached at launch: a
   *  saved login is kept and retried (`scheduleAuthRetry`). */
  authOffline: boolean;
  /** Ask the server about the saved login again now (network back, window focused). */
  retryAuth: () => void;
  /**
   * The launch has a saved login the server hasn't confirmed: it can't be
   * reached, or is slow to answer. Shows the account as offline and releases
   * the note-open gate (each click used to wait on it, as long as the check
   * took). `authStatus` stays "unknown" and no sync starts; `initAuth` decides.
   */
  noteLaunchOffline: () => void;
  /**
   * A flow needs the sign-in dialog on screen NOW. Three of them:
   *   - "note-link": a shared link arrived while signed out, and the link is
   *     queued to open right after the sign-in succeeds;
   *   - "server-link": a `baalda://connect` invite arrived, offering a server
   *     to point this device at (see `pendingServerLink`);
   *   - "invite": a team invitation arrived while signed out, and the dialog
   *     says which vault and which address it is for (see `invitePrompt`);
   *   - "sign-in": a password was just reset in the browser (`baalda://signin`),
   *     this device's session died with it, and the card opens ready for the
   *     new password.
   * App.tsx mounts AuthDialog off this in both root branches; dismissing the
   * dialog clears the queued link / offered server / queued invite too.
   */
  authPrompt: "note-link" | "server-link" | "invite" | "sign-in" | null;
  setAuthPrompt: (prompt: "note-link" | "server-link" | "invite" | "sign-in" | null) => void;
  /**
   * The invitation the sign-in dialog is currently about, when one arrived
   * while signed out.
   *
   * Store state (unlike the queued invite in `inviteFlow`) because this is
   * exactly what the dialog RENDERS: the vault name, who invited them, and the
   * address the invitation was sent to — without which the card is an
   * unexplained password prompt raised by a link click.
   */
  invitePrompt: InvitationPreview | null;
  clearInvitePrompt: () => void;
  /**
   * The invitation a link brought to someone already signed in, waiting for
   * their Join click (`InviteConfirmHost`). A link is untrusted input: anyone
   * can invite an address and send the link dressed up as something else.
   */
  inviteConfirm: InvitationPreview | null;
  /** "Join": accepts it. "Not now": the invitation stays in their list. */
  answerInviteConfirm: (join: boolean) => Promise<void>;
  /** A folder of this vault was used with another server: use it here (`FolderServerHost`)? */
  folderServerAsk: { name: string; path: string; from: string; to: string } | null;
  answerFolderServerAsk: (use: boolean) => void;
  /**
   * A server URL an invite link is offering, awaiting the user's explicit yes.
   *
   * Parked here rather than applied on arrival because a deep link is untrusted
   * input and this particular value decides where a password gets posted — so
   * nothing calls `setServerUrl` until someone clicks Connect.
   */
  pendingServerLink: string | null;
  /** Park an inbound connect link and raise the auth dialog on its confirm step. */
  promptServerLink: (serverUrl: string) => void;
  /** Drop the offer (declined, or already adopted) without closing the dialog. */
  clearServerLink: () => void;
  /**
   * A sign-in has landed but we're still resolving which vault to open (and
   * possibly creating it, its folder, and its starter notes — a few seconds).
   * Until it clears there is no vault, so `App` still renders the welcome
   * screen; the picker reads this to say so rather than looking like the
   * sign-in did nothing.
   */
  landingVault: boolean;
  /**
   * A brand-new account (sign-up) landed with no vault at all. The welcome
   * screen reads this to open its "Name your vault" step at once, instead of
   * leaving the person to find "New vault", and clears it when it does.
   */
  newVaultPrompt: boolean;
  clearNewVaultPrompt: () => void;
  /** A just-created vault is empty and waits on "How do you want to start?"
   *  (components/onboarding/StartScreen). Set from `seedWelcomeContent`. */
  startChoice: boolean;
  setStartChoice: (open: boolean) => void;
  /** A new account was just made: ask the two sign up questions
   *  (components/onboarding/SignupQuestions). Not when joining a vault. */
  signupQuestions: boolean;
  setSignupQuestions: (open: boolean) => void;
  /** `turnOnSyncNow` is running, so every "Turn on sync" button can say so. */
  turningOnSync: boolean;
  /**
   * A vault switch is in flight, with the vault we're heading TO. Set before the
   * first await of `setActiveOrganization` and cleared when it settles, so the
   * chrome can rename itself to the destination immediately instead of showing
   * the outgoing vault until the folder finally swaps.
   */
  /** A vault switch in flight: who we're going to, for the chrome to name at
   *  once. `orgId` is null for a switch to a plain local folder. */
  switchingVault: { orgId: string | null; name: string } | null;
  /**
   * The note path currently being opened, if the open hasn't landed yet. Opening
   * a note in a synced vault registers it server-side first (`openNoteByPath`),
   * so a click can sit for a moment with nothing on screen acknowledging it.
   */
  openingNotePath: string | null;
  /**
   * Is the OPEN FOLDER stamped for a synced vault, per its own
   * `.context/config.json`? Filled in by a cheap `peekVaultStamp` fired during
   * the boot (never awaited), and null until that lands or after a vault swap.
   *
   * Read by the open gate (`lib/sync/openGate`): the boot paints before sync has
   * primed, so a note clicked in that window needs to know whether waiting for
   * a doc-id map is worth it — see `planOpen`.
   */
  openFolderIsSynced: boolean | null;
  organizations: Organization[];
  members: Member[];
  pendingInvitations: Invitation[];
  /**
   * The open folder is stamped for a vault the SERVER says no longer exists —
   * its owner made it local only (or deleted it). Set only by
   * `checkUnsyncedVaultStamp`, and only on a 404: a folder we merely can't reach
   * stays silent. Drives `VaultUnsyncedBanner`, which is the one way out of the
   * `blocked-foreign` dead end (the stamp names an org that can never come back,
   * so "Turn on sync" would refuse this folder forever).
   */
  vaultUnsynced: { organizationId: string; path: string } | null;
  userInvitations: Invitation[];
  syncEnabled: boolean;
  syncStatus: SyncStatus;
  /** Vault channel connectivity, independent of the open note’s permissions. */
  vaultSyncStatus: SyncStatus;
  /** What the last registry pull said about this user's view of the vault
   *  (readable count, hidden content, root create). Mirror of
   *  `lib/sync/vaultVisibility`; drives `lib/emptyVaultState`. */
  vaultVisibility: VaultVisibility | null;
  /** When the current doc last flushed all changes to the server — drives
   *  "Synced · just now". Bumped on every server ack, not just initial sync. */
  lastSyncedAt: number | null;
  /** True while the open note has local edits not yet acked by the server
   *  (drives the "Saving…" badge state). */
  syncPending: boolean;
  /** The server's shrink burst brake is pausing OUR writes in this vault
   *  (#252): "Sync paused" on the pill, Health and a banner. Null otherwise. */
  syncPause: SyncPause | null;
  /** The command line took this open vault's folder (`stopSyncForOtherApp`):
   *  sync stays off for that opening (its `epoch`); reopening the vault asks again. */
  syncTakenBy: { epoch: number; host: string | null } | null;
  /** The `since` of the pause whose banner was dismissed (the pill and Health
   *  keep saying it until it lifts). */
  syncPauseDismissed: number | null;
  dismissSyncPause: () => void;
  /**
   * Counted progress of the current vault's sync run; null when none is running.
   * Belongs to ONE vault — dropped on every vault switch (see
   * `vaultScopedSyncReset`), because a half-finished count from the vault we
   * left would read as progress on the vault we landed in.
   */
  syncProgress: SyncProgress | null;
  /**
   * Identity of the most recent bulk run that ENDED in failure — bumped once per
   * fresh transition into the `error` phase, never while a run is moving.
   *
   * What makes the note-limit banner dismissible per failure rather than per
   * app launch: the banner remembers the token it was dismissed for, so the next
   * failing run is a different number and raises it again. Vault-scoped like
   * `syncProgress` (a failure in the vault you left is not news here).
   */
  failedRunToken: number;
  /**
   * The vault channel has reached `synced` — its `ready` arrived — at least once
   * since this vault was opened. Sticky across reconnects (a later drop does not
   * un-say what the server already answered); reset on every vault switch.
   *
   * The pivot of the one "synced" rule (`TreeSyncInput.serverSettled`): after
   * `ready`, a mapped note with no reported transition was not named by the
   * server and is not in the run, so it counts as synced.
   */
  vaultReadySeen: boolean;
  /**
   * Per-doc sync state for the sidebar badge, keyed by **docId, never by path**
   * (paths change on rename and collide across vaults). Dropped on every vault
   * switch alongside `syncProgress`.
   */
  docSyncState: Record<string, DocSyncState>;
  /**
   * Per-FILE sync state for the sidebar badge, keyed by **vault-relative path**.
   *
   * The counterpart of `docSyncState` for everything that syncs as a blob
   * rather than as a CRDT note — a `.pdf`, a `.docx`, an `.mp4`. Keyed by path
   * and not by docId on purpose: a blob's identity is its bytes, and its
   * server `files` row can be refused outright, so a path is the only key both
   * sides always have. Published whole by the attachment mirror
   * (`AttachmentSync.onFileStates`), so a deleted file simply stops appearing.
   * Dropped on every vault switch alongside `docSyncState`.
   */
  fileSyncState: Record<string, DocSyncState>;
  /** How the open vault's line of big files stands; null = none. */
  bigFiles: BigFileCounts | null;
  /** True only after this vault's server explicitly refuses attachment sync. */
  attachmentSyncBlocked: boolean;
  /**
   * Vault-relative note path → that note's **server docId**, mirroring the
   * registry's map for the open vault (empty when sync is off).
   *
   * This is a path *index over* docId identity, never a substitute for it: the
   * sidebar knows its rows by path while every sync fact (`docSyncState`) is
   * keyed by docId, so something has to bridge the two, and the registry is the
   * only thing that can. Dropped on every vault switch — two vaults both have a
   * `Welcome.md`.
   */
  docIdByPath: Record<string, string>;
  /** Locks (read-only overlays) in the synced vault — drives tree badges. */
  locks: Share[];
  /**
   * Private overlays (`denied` shares) in the synced vault.
   *
   * Split from `locks` deliberately: they arrive on the same request but mean
   * something different, and rendering one as the other would padlock a folder
   * that isn't read-only. Org-principal rows are "this item is not shared with
   * the team"; user-principal rows are "this person is blocked".
   */
  denies: Share[];
  /** The vault whose lock overlay `locks`/`denies`/`lifts` hold, once the
   *  server answered (null before: empty arrays then mean "not known"). */
  locksVaultId: string | null;
  /**
   * `edit` rows that LIFT the whole-vault Read-only posture for this user — an
   * item shared with the team, or a personal grant — in the synced vault.
   *
   * A third bucket rather than a flag on `locks`, because every consumer of
   * `locks` treats its rows as locks: the row menu's Unlock, the bulk unlock
   * and the Access panel's lock map would all read an `edit` row as a padlock
   * to remove. They are grants, they only ever arrive under a Read-only
   * posture, and the one thing that wants them is the tree badge — which uses
   * them to subtract a lifted subtree from the vault-wide seed.
   */
  lifts: Share[];
  /**
   * Who last edited each note's CONTENT, keyed by **docId** (never by path, and
   * dropped on every vault switch — two vaults both have a `Welcome.md`).
   * Refreshed by the registry pull; empty when sync is off.
   */
  noteLastEdited: Record<string, NoteLastEdited>;
  /** The note whose version panel is open (docId), or null when it's closed. */
  versionPanelDocId: string | null;
  /** The open panel's versions, newest first. `null` = still loading. */
  noteVersions: NoteVersion[] | null;
  /** The version being hovered/previewed in the editor overlay (read-only). */
  versionPreview: { versionId: number; content: string } | null;
  /** The active vault's checkpoints, newest first. `null` = unknown (not synced,
   *  or not fetched yet). */
  checkpoints: VaultCheckpoint[] | null;
  /** The active vault's checkpoint cadence; `null` = unknown or an older
   *  server (daily automatic checkpoints, unlimited manual ones). */
  checkpointSchedule: CheckpointSchedule | null;
  /** Live "who's viewing what" roster (teammates only) — drives the sidebar
   *  presence dots on notes/folders. Empty when sync is off or disconnected. */
  vaultPresence: VaultPeer[];
  /** Teammates transmitting right now (push-to-talk). Purely transient — this
   *  is the only record a voice broadcast ever leaves anywhere. */
  voiceSpeakers: VoiceSpeaker[];
  /** True while this user is holding the talk button. */
  broadcasting: boolean;
  /** Set when the mic couldn't be opened, so the UI can say why once. */
  voiceError: string | null;
  /** Per-item accent colors (vault-local preference), path → color id. */
  itemColors: Record<string, string>;
  /** Custom sidebar arrangement (vault-local preference), parent → child order. */
  itemOrder: ItemOrder;
  /** Set when the active vault still needs a local folder chosen. */
  pendingVaultFolder: PendingVaultFolder | null;
  /**
   * True when this vault's ROOT is closed to new folders and notes.
   *
   * A structural latch, not a permission: it applies to everyone (owners
   * included), and only an owner/admin can lift it. Always false on a local
   * vault, which has no server row to hold it.
   */
  rootFrozen: boolean;

  // ---- Billing (subscription) ----
  /** Server billing capability; null until first probed. `enabled === false`
   *  (self-host / older server) means the whole billing UI stays hidden. */
  billingConfig: BillingConfig | null;
  /** The active vault's subscription state + seat usage; null when unknown. */
  orgBilling: OrgBilling | null;
  /** Every vault's plan plus the subscriptions left behind by deleted vaults —
   *  what the Billing tab's Subscriptions list renders. This can't be derived
   *  from `organizations` + `orgBilling`: role is only known for the active
   *  org, and `orgBilling` covers one vault at a time (#109). */
  myBilling: MyBilling | null;

  // ---- Account-level preferences (follow the app, not any vault) ----
  /** The user's chosen activity status; broadcast to teammates via presence. */
  activityStatus: ActivityStatus;
  /** Whether the mention chime plays when someone pings you. */
  mentionSound: boolean;
  /** Add stable personal colours to items without an explicit vault colour. */
  automaticItemColors: boolean;
  /** How the editor draws YAML frontmatter: a Properties panel, nothing, or
   *  plain source. Device-local (Settings → Appearance), not per-vault. */
  propertiesMode: PropertiesMode;
  /** How wide the editor's prose column runs: a measure in `ch`, or "full" for
   *  the whole pane. Device-local (Settings → Appearance). */
  editorMeasure: EditorMeasure;
  /** Note editor text size in px (Settings → Appearance). Device-local. */
  editorFontSize: number;
  /** Personal, device-local note font (lib/prefs.ts EDITOR_FONTS). */
  editorFont: EditorFont;
  /** Show the editor's line-number gutter. Off by default. */
  lineNumbers: boolean;
  homeSectionHidden: boolean;
  setHomeSectionHidden: (hidden: boolean) => void;
  /** This device's personal appearance OVERRIDES (absent key = inherit the
   *  open vault's default). The five editor/colour fields above and
   *  `themeMode` are the EFFECTIVE values derived from these, the open
   *  vault's `vaultAppearance` and the app defaults (`lib/appearance.ts`). */
  appearanceOverrides: AppearanceSettings;
  /** Vault appearance defaults by org id, fetched on vault open and patched
   *  live by the vault channel's `appearance-changed` frame. */
  vaultAppearance: Record<string, VaultAppearanceSettings>;
  personalPins: PinnedItem[];
  personalHomeDocId: string | null;
  homePickerOpen: boolean;
  homeLandingPending: boolean;
  homeNavigationPath: string | null;
  homeActivation: { vaultPath: string; path: string; revision: number; toggleSidebar?: boolean } | null;
  togglePin: (path: string, isDir: boolean, scope?: "personal" | "vault") => Promise<void>;
  setHome: (path: string | null, scope?: "personal" | "vault") => Promise<void>;
  openHome: (pickerIfMissing?: boolean, fullscreen?: boolean) => Promise<boolean>;
  /** The effective theme mode currently painted. */
  themeMode: ThemeMode;
  /** How the sidebar arranges everything the user hasn't arranged by hand.
   *  Layered UNDER `itemOrder`, never replacing it — see `lib/tree/sort`. */
  treeSort: TreeSort;
  /** Per-folder overrides of `treeSort` for the open vault (device-local). */
  folderSorts: FolderSorts;
  /** Set briefly when a teammate joins the vault, to drive the celebration
   *  banner + confetti. `at` changes each time so a repeat join re-triggers it. */
  memberJoined: { name: string; at: number } | null;

  setVault: (v: ipc.VaultInfo | null) => void;
  setItemColor: (path: string, colorId: string | null) => void;
  /** Replace the item-color map with the vault's server-side one (sync pull). */
  applyVaultColors: (colors: Record<string, string>) => void;
  /** Re-read the active vault's `rootFrozen` latch from the server. */
  refreshVaultSettings: () => Promise<void>;
  /** Flip the root-freeze latch (owner/admin; throws on refusal). */
  setRootFrozen: (frozen: boolean) => Promise<void>;
  setItemOrder: (order: ItemOrder) => void;
  setTreeSort: (sort: TreeSort) => void;
  /** Sort one folder's subtree its own way; `null` goes back to the vault sort. */
  setFolderSort: (folderPath: string, sort: TreeSort | null) => void;
  setAutomaticItemColors: (enabled: boolean) => void;
  /**
   * Re-list the sidebar. With `folders`, ONLY those folder listings are re-read
   * (the watcher batch said nothing else changed); without it, the root and
   * every expanded folder are re-listed.
   */
  refreshTree: (folders?: ReadonlySet<string>) => Promise<void>;
  /** Lazily load one folder's immediate children into the sidebar tree. */
  loadChildren: (path: string) => Promise<void>;
  refreshTitles: () => Promise<void>;
  refreshTags: () => Promise<void>;
  /**
   * Bring `titles` current for just the notes a watcher batch named: re-read
   * those rows (one `getNoteMeta` each) and drop the removed ones, instead of
   * re-listing every note in the vault (`refreshTitles`).
   */
  patchTitles: (changes: ReadonlyArray<{ path: string; kind: "modified" | "removed" }>) => Promise<void>;
  /** First-run seeding for a local (not-yet-synced) empty vault. */
  seedLocalVaultIfEmpty: () => Promise<void>;
  /** Open the root Welcome note if it exists and nothing else is open. */
  openWelcomeIfPresent: () => Promise<void>;

  openNoteByPath: (path: string, source?: "home") => Promise<void>;
  /**
   * Create a note at `dir` with an explicit name, open it, and reveal it in the
   * sidebar. The one path every caller shares — the ⌘N handler used to invent
   * `Untitled ${Date.now()}` while the sidebar's New-note button used
   * `Untitled`, `Untitled 1`, … Returns the created path, or null when the root
   * freeze latch refused it. Throws what `ipc.createNote` throws (a taken name
   * included) so `createNoteIn` can walk to the next candidate.
   */
  createNoteAt: (dir: string, name: string) => Promise<string | null>;
  /**
   * `createNoteAt` with the sidebar's `Untitled` / `Untitled N` search, plus
   * the cursor waiting in the new note's inline title. New notes are created
   * EMPTY (Rust `create_note`), and their name IS their title, so that is
   * where naming happens.
   */
  createNoteIn: (dir: string) => Promise<string | null>;
  /**
   * "Show me this path in the sidebar." Bumped by `openNoteByPath` and by
   * `createNoteIn`; consumed by an effect in `FileTree`, which is the only place
   * that holds the arborist handle (lazy children must be listed in ancestor
   * order before the row exists). `token` makes a repeat request for the SAME
   * path re-fire — a reveal is an event, not a state.
   */
  revealRequest: { path: string; edit: boolean; token: number } | null;
  requestReveal: (path: string, opts?: { edit?: boolean }) => void;
  /**
   * "Open Vault Settings on this page." Set by anything that wants to hand the
   * user off to a settings tab — the sync banner and the sync pill both point at
   * Health — and consumed by an effect in `AccountMenu`, which is the only place
   * that owns the settings dialog. `token` makes a repeat request for the SAME
   * tab re-fire, exactly like `revealRequest`: opening settings is an event, not
   * a state.
   */
  settingsRequest: { tab: SettingsTab; section?: string; token: number } | null;
  /** `section` scrolls to (and briefly highlights) `[data-settings-section]` in that tab. */
  requestSettings: (tab: SettingsTab, section?: string) => void;
  /** Bumped to ask the open Settings dialog to close (an action in it opened
   *  something in the editor area behind it). */
  settingsDismissToken: number;
  dismissSettings: () => void;
  /** Open Account Settings on a particular page (for links such as the
   * sidebar colour explanation). Owned and consumed by `AccountMenu`. */
  accountSettingsRequest: { tab: AccountSettingsTab; token: number } | null;
  requestAccountSettings: (tab: AccountSettingsTab) => void;
  /**
   * Which full-screen settings dialog is showing. The two are mutually
   * exclusive: `requestSettings` and `requestAccountSettings` set this in the
   * same update as their request, so opening one always closes the other and
   * every cross-link swaps instead of stacking. Rendered by `AccountMenu`.
   */
  settingsDialog: "vault" | "account" | null;
  /** Close a settings dialog; with `which`, only if that one is showing. */
  closeSettingsDialog: (which?: "vault" | "account") => void;
  /**
   * Open the Upgrade (plan comparison) dialog from any screen. `reason` is one
   * muted line under its heading. Consumed by `UpgradeDialogHost` (main.tsx).
   */
  upgradeDialogRequest: { reason?: string; orgId?: string; token: number } | null;
  requestUpgradeDialog: (opts?: { reason?: string; orgId?: string }) => void;
  clearUpgradeDialogRequest: () => void;
  /**
   * A `baalda://oauth-consent` hand-off: claude.ai / ChatGPT asking to connect
   * to a keyed vault (W3). Parked until the person confirms in
   * `OAuthConsentHost` (main.tsx); a deep link never presents a key on its own.
   */
  oauthConsentLink: OAuthConsentLink | null;
  promptOAuthConsent: (link: OAuthConsentLink) => void;
  clearOAuthConsent: () => void;
  /**
   * Whether the connected server lacks features this app needs (UI mirror
   * only; `lib/serverFeatures.ts`). Null = unknown or not checked yet, which
   * shows nothing. Written by `BackendBehindNotice`'s health poll.
   */
  backendStatus: BackendStatus | null;
  setBackendStatus: (status: BackendStatus | null) => void;
  /**
   * "The next time this note's editor mounts, put the cursor in its inline
   * title." Set by `createNoteIn`, consumed once by `InlineTitle` on mount.
   *
   * A new note is created EMPTY and its name IS its title, so the naming
   * affordance is the title at the top of the note — not the sidebar's rename
   * box, which is where it lived until the title existed. A flag rather than a
   * direct call because the widget mounts several awaits after the create
   * (bridge open → sync open → `new EditorView`).
   */
  pendingTitleFocus: string | null;
  setPendingTitleFocus: (path: string | null) => void;
  /** The path the sidebar just revealed, for a one-shot highlight pulse.
   *  Cleared by a timer in the FileTree; read per-row as a BOOLEAN so a pulse on
   *  one row does not re-render the other 6,000. */
  revealedPath: string | null;
  setRevealedPath: (path: string | null) => void;
  /**
   * Follow a `baalda://note/<orgId>/<docId>` link: switch to that vault if
   * needed, then open the note. Never grants anything — the recipient's own
   * membership and ACL decide whether the note is there to open.
   */
  openNoteLink: (url: string) => Promise<void>;
  /**
   * Follow a `baalda://invite/<id>?server=<url>` link: confirm the server if it
   * names a different one, look the invitation up, then accept it (signed in)
   * or raise the sign-in dialog for it (signed out). Grants nothing on its own
   * — the server re-checks the invitation on accept.
   */
  openInviteLink: (url: string) => Promise<void>;
  refreshBacklinks: () => Promise<void>;
  /** `synced` overrides the latch below with a value sampled earlier (the
   *  deferred open-note removal check samples it when the file vanished). */
  setNoteRemoved: (removed: boolean, synced?: boolean, docId?: string | null) => void;
  closeNote: () => void;
  /** Close one tab. Closing the active one activates its right-hand neighbour
   *  (left-hand when it was last); closing the only tab clears the editor. */
  closeTab: (path: string) => void;
  /** Drop the tabs at (or under — folders) the given deleted paths. */
  pruneTabs: (paths: string[]) => void;
  /** Re-point tabs across a rename/move of a file or a folder subtree. */
  remapTabs: (from: string, to: string) => void;
  /** Close every tab except the given one, which takes (or keeps) the screen. */
  closeOtherTabs: (path: string) => void;
  /** Close every tab after the given one; it takes the screen if the active
   *  tab was among the closed. */
  closeTabsToRight: (path: string) => void;
  /** Close every tab and clear the editor. */
  closeAllTabs: () => void;

  // Auth actions
  /** `session`: an `authManager.init()` already in flight (launch starts it
   *  beside the update gate so the keychain read + session round trip overlap
   *  it); omitted, the restore starts its own. */
  initAuth: (opts?: { session?: Promise<SessionInfo | null> }) => Promise<void>;
  signIn: (email: string, password: string) => Promise<void>;
  /** "Continue with Google / Microsoft": the browser flow, then the same
   *  landing as an email sign-in. */
  signInWithProvider: (provider: SocialProvider) => Promise<void>;
  signUp: (name: string, email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  /**
   * The server has told us our session is gone, mid-run — a 30-day session that
   * lapsed while the app stayed open, or a revocation from another device. Not a
   * user action, so it is deliberately NOT `signOut`: the vault stays open, the
   * editor keeps working, and the #145 banner explains that edits are staying on
   * this device. Called by the sync layer's session guard, which has already
   * re-checked the session with the server.
   */
  handleSessionExpired: () => void;
  /**
   * The account was just deleted (#453), and with it these vaults (the ones
   * only this person used). If one of them is open, it stays open as a local
   * vault: sync stops and its folder's stamp is cleared, so the session
   * landing that follows keeps it. Its notes are never touched.
   */
  keepOpenVaultAfterAccountDeleted: (deletedOrgIds: readonly string[]) => Promise<void>;
  /**
   * Run the post-sign-in landing on demand, for a flow that deliberately
   * suppressed it and then fell through (abandoning "join a team" after the
   * sign-up it required). Same rules as signing in.
   */
  landAfterAuth: () => Promise<void>;
  /**
   * Switch (or reconnect) to `url`. Resolves `true` once this switch landed,
   * `false` when another auth flow took over meanwhile (an invite link's
   * Connect, a sign-in) and cancelled it; throws when it failed, after putting
   * the previous server back.
   */
  setServerUrl: (url: string) => Promise<boolean>;

  // Account profile & preferences
  /** Update display name / avatar (server-backed; refreshes the session). */
  updateProfile: (input: { name?: string; image?: string | null }) => Promise<void>;
  setActivityStatus: (status: ActivityStatus, until?: number | null) => void;
  activityStatusUntil: number | null;
  setMentionSound: (enabled: boolean) => void;
  setPropertiesMode: (mode: PropertiesMode) => void;
  setEditorMeasure: (measure: EditorMeasure) => void;
  setEditorFontSize: (px: number) => void;
  setEditorFont: (font: EditorFont) => void;
  setLineNumbers: (on: boolean) => void;
  /** Set (value) or clear back to "inherit" (undefined) one personal override. */
  setAppearanceOverride: <K extends AppearanceKey>(key: K, value: AppearanceSettings[K] | undefined) => void;
  /** Recompute the effective appearance and paint it (theme, editor font token). */
  applyAppearance: () => void;
  /** Fetch an org's appearance defaults into `vaultAppearance`. Never throws. */
  loadVaultAppearance: (orgId: string) => Promise<void>;
  /** Owner/admin: patch an org's look defaults — applied optimistically.
   *  Rolls back to the previous object if the server refuses. */
  saveVaultAppearance: (orgId: string, settings: VaultAppearanceSettings) => Promise<void>;
  /** A live `appearance-changed` frame (or any server answer) for an org. */
  receiveVaultAppearance: (orgId: string, settings: VaultAppearanceSettings) => void;
  /** Open the mic and start broadcasting to the vault (button pressed). */
  startBroadcast: () => Promise<void>;
  /** Stop broadcasting and release the mic (button released). */
  stopBroadcast: () => Promise<void>;
  /** Dismiss the transient push-to-talk notice. */
  clearVoiceError: () => void;
  /** A teammate joined — show the celebration (banner + confetti + chime). */
  celebrateMemberJoined: (name: string) => void;
  /** Dismiss the join celebration (auto-fires after a few seconds). */
  dismissMemberJoined: () => void;

  // Vault actions
  /**
   * Re-read the vault list, the member roster and both invitation lists.
   *
   * `rosterInBackground` resolves as soon as `organizations` is published and
   * lets the three roster/invitation GETs finish detached. The launch path uses
   * it because the landing's only dependency here is the vault list — see
   * `planLanding`'s membership test — and awaiting the rest put three more
   * round trips in front of every app start.
   */
  refreshVault: (opts?: { rosterInBackground?: boolean }) => Promise<void>;
  createOrganization: (name: string) => Promise<void>;
  /** Promote the currently-open local folder into a synced vault, adopting
   *  the files already in it (no new empty folder). This is "Turn on sync". */
  turnOnSyncForCurrentVault: (name?: string) => Promise<void>;
  /**
   * One-click "Turn on sync" for the open local vault: `turnOnSyncForCurrentVault`
   * plus the feedback the buttons need (a plan limit opens the upgrade dialog,
   * anything else is an error toast). Resolves true once the vault syncs.
   */
  turnOnSyncNow: (name?: string) => Promise<boolean>;
  /** `seedIfEmpty` marks a switch into a vault the user JUST created, the only
   *  case where an empty vault should receive first-run starter content. */
  setActiveOrganization: (
    organizationId: string,
    opts?: { seedIfEmpty?: boolean },
  ) => Promise<void>;
  /** Invite an email to the active vault, then ask the server to email it.
   *  RETURNS the invitation AND whether the email actually went out: a server
   *  that can't send, or a provider that refused, leaves the link as the only
   *  way the invitation ever reaches the person — so the UI must know. */
  /** Invite into the active vault, or into `organizationId` when given (the
   *  Activity feed's Resend names the vault the notice belongs to). */
  inviteMember: (email: string, role: "member" | "admin", organizationId?: string) => Promise<InviteResult>;
  /** Re-send the sign-up confirmation email to the signed-in address. */
  resendVerificationEmail: () => Promise<void>;
  /**
   * A `baalda://verified` / `baalda://signin` hand-off arrived from one of the
   * server's account pages: re-read the session so the app reflects what just
   * happened in the browser (address confirmed / sessions revoked by a reset)
   * without a reload.
   */
  handleAccountLink: (kind: AccountLinkKind) => Promise<void>;
  /**
   * A `baalda://billing/upgraded?org=…` hand-off arrived from the checkout
   * success page: the server has confirmed the payment, so re-read billing and
   * say so. `orgId` is the vault that was upgraded, when the page knew it.
   */
  handleBillingLink: (orgId: string | null) => Promise<void>;
  /** Remove a member from the active vault (owner/admin), then refresh. */
  removeMember: (userId: string) => Promise<void>;
  /** Change a member's role in the active vault (owner/admin), then refresh. */
  updateMemberRole: (userId: string, role: "member" | "admin") => Promise<void>;
  acceptInvitation: (invitationId: string) => Promise<void>;
  /** Re-read only the signed-in user's own pending invitations (live arrival,
   *  window focus, the account menu opening). Cheap: one GET. */
  refreshUserInvitations: () => Promise<void>;
  /** Re-read only the list of vaults this person is in (`lib/vaultListLive.ts`). */
  refreshVaultList: () => Promise<void>;
  /** Drop one invitation that was answered or cancelled elsewhere. */
  dropUserInvitation: (invitationId: string) => void;
  joinVault: (code: string) => Promise<void>;
  /** Detach a vault from THIS device (forget its folder, stop syncing it).
   *  Server data and membership are untouched — it can be re-opened later. */
  removeVaultLocally: (organizationId: string) => Promise<void>;
  /** Leave a vault you don't own: end the membership on the server, then take
   *  the vault off THIS device for good — switcher, recents, and its folder
   *  (moved to the OS Trash, never deleted outright). Owners get the server's
   *  409 and are pointed at Delete instead. */
  leaveVault: (organizationId: string) => Promise<void>;
  /**
   * Membership of a vault this account does not own ended (removed, or left):
   * stop syncing it, close it if open, PERMANENTLY delete its folder here and
   * forget it. Only on a positive server signal; a vault the account still
   * lists (owners always are) is never touched.
   */
  handleMembershipLost: (
    organizationId: string,
    reason: MembershipLossReason,
    /** The folder, when the caller captured it before the binding was forgotten. */
    knownPath?: string | null,
  ) => Promise<void>;
  /** Launch check: ask the server about known vaults no longer listed. */
  checkLostMemberships: () => Promise<void>;
  /** The one-line notice after a membership-loss removal (null = none). */
  membershipLost: { text: string; at: number } | null;
  dismissMembershipLost: () => void;
  /** Permanently delete a vault everywhere (owner only), then detach it.
   *  Hands back the server's report so the caller can say what became of the
   *  vault's subscription — deleting a Team vault stops it at the END of the
   *  period rather than instantly, and that date is the whole message (#111). */
  deleteRemoteVault: (organizationId: string) => Promise<VaultDeleteResult>;
  /**
   * Make a synced vault LOCAL ONLY (owner only): the server destroys everything
   * it holds for the vault, and this device keeps every `.md` file, attachment
   * and `.context/index.sqlite` row exactly where they are — including the CRDT
   * log, so a later re-sync reuses the same doc ids and the history survives.
   *
   * Server first: a refusal (403, 409 `name_mismatch`, 502
   * `subscription_cancel_failed`, offline) must leave this device untouched.
   */
  unsyncVault: (organizationId: string, confirmName: string) => Promise<UnsyncResult>;
  /**
   * Ask the server whether the open folder's stamp names a vault that still
   * exists, and raise (or clear) `vaultUnsynced` accordingly. Cheap: a folder
   * with no stamp, or one stamped for a vault we're a member of, never hits the
   * network.
   */
  checkUnsyncedVaultStamp: () => Promise<void>;
  /** Banner action: accept that the vault is gone and keep this folder as a
   *  plain local vault. Clears the stamp and the binding; touches no file. */
  keepUnsyncedVaultLocal: () => Promise<void>;
  /** Banner action: clear the dead stamp and sync this folder up as a NEW
   *  vault, reusing the doc ids in the local index so history survives. */
  resyncUnsyncedVault: () => Promise<void>;

  /** Open a plain local folder as the current (unsynced) vault — leaving any
   *  synced vault's sync context behind. Used by the switcher's local rows
   *  and "Open a folder…". */
  openLocalVault: (path: string) => Promise<void>;
  /** Forget a local vault from this device's list. The folder and its `.md`
   *  files stay on disk — it can be re-opened later. */
  removeLocalVault: (path: string) => Promise<void>;
  /** Move a local vault's folder (and all its notes) to the OS trash, then
   *  forget it. Destructive — there's no server copy, the on-disk files are the
   *  only copy. */
  deleteLocalVault: (path: string) => Promise<void>;
  /** Detach from the open local folder and drop to the empty/welcome state. */
  closeLocalVault: () => void;
  /** Another app (the command line) took this vault's folder: stop syncing it here. */
  stopSyncForOtherApp: (host: string | null) => void;
  /** Bumped whenever a vault delete changes this device's recents, so every
   *  recents list (welcome screen, Vaults tab) re-reads after the folder is
   *  gone instead of keeping a row read while it still existed. */
  recentsVersion: number;

  // Resolving a vault's local folder (when none is bound yet)
  /** Open `path` as `orgId`'s folder, bind them, paint the tree, and start sync
   *  in the background (never awaited — see the body). `create` gates the mkdir —
   *  only paths that deliberately mint a NEW folder pass true; reopening a
   *  remembered binding must not resurrect a folder the user moved away.
   *  `deferSync` leaves sync to the caller, for the one path that has to
   *  activate the org AFTER opening the folder (`setActiveOrganization`). */
  applyVaultFolder: (
    orgId: string,
    path: string,
    opts?: { create?: boolean; seedIfEmpty?: boolean; deferSync?: boolean },
  ) => Promise<void>;
  /**
   * Adopt a vault Rust has ALREADY opened (the native-picker commands open as
   * part of picking). Retires the previous vault's sync, swaps view state, and
   * reloads the tree. `resync: true` re-enables sync on the new folder for the
   * active vault (the sidebar "Switch" flow). `seed: true` writes first-run
   * starter content when the folder is empty — passed ONLY by the "New vault"
   * flows; opening an existing folder must leave it exactly as picked.
   */
  adoptOpenedVault: (
    info: ipc.VaultInfo,
    opts?: { resync?: boolean; seed?: boolean },
  ) => Promise<void>;
  /** Native-pick a folder for the pending vault. */
  chooseVaultFolder: () => Promise<void>;
  /** Create a fresh empty folder under the managed root for the pending vault. */
  startEmptyVault: () => Promise<void>;
  /** Abandon the pending switch; revert to the previous vault if any. */
  cancelVaultFolder: () => Promise<void>;
  /**
   * The vault's folder is missing (#228) — the banner, the Settings → Vaults
   * row and the Set-up prompt all recover through these two, so there is ONE
   * recovery path. "Restore here" recreates the folder at its old path and
   * syncs everything down (a synced vault only); "Locate folder…" binds the
   * folder the user picks. Both clear the missing state by reopening the vault.
   */
  restoreVaultFolder: () => Promise<void>;
  locateVaultFolder: () => Promise<void>;
  /**
   * The live "root vanished" path: when the open synced vault's folder sat
   * inside the vaults root, rebind a renamed copy or recreate it without
   * asking (`lib/vault/missingFolder.ts`). Leaves the banner up otherwise.
   */
  autoRecoverMissingRoot: () => Promise<void>;
  /**
   * Reset local copy (#228): permanently delete this device's folder of the
   * open synced vault, then run Restore here. Sync stops first; the deliberate
   * absence never raises the folder-missing banner.
   */
  resetLocalVaultCopy: () => Promise<void>;
  /** Notes with changes the server has not confirmed — the reset warning. */
  unsyncedNotePaths: () => string[];

  // Locks (RBAC deny overlay)
  refreshLocks: () => Promise<void>;
  createLock: (
    resourceType: "folder" | "file",
    resourceId: string,
    principalId: string | null,
  ) => Promise<void>;
  removeLock: (shareId: string) => Promise<void>;

  // Versioning (per-note history + vault checkpoints)
  /** Open the history panel for a note and load its versions. */
  openVersionPanel: (docId: string) => Promise<void>;
  closeVersionPanel: () => void;
  /** The right-side panel (Sync / Versions / What's new), or null when closed.
   *  The Versions tab drives `versionPanelDocId` (App.tsx keeps it on the open
   *  note); every other tab, and closing, clears it and its preview. */
  rightPanel: { tab: RightPanelTab } | null;
  /** Open on `tab`, or the last tab used on this device. */
  openRightPanel: (tab?: RightPanelTab) => void;
  closeRightPanel: () => void;
  setRightPanelTab: (tab: RightPanelTab) => void;
  /** The header's Version history button: open the panel on Versions, switch
   *  to it from Activity, or close the panel when Versions is already showing. */
  toggleVersionsPanel: () => void;
  /** Load one version's markdown for the read-only editor overlay. */
  previewVersion: (versionId: number) => Promise<void>;
  clearVersionPreview: () => void;
  /** Restore a version (forward CRDT edit server-side); refreshes the list. */
  revertToVersion: (versionId: number) => Promise<void>;
  refreshCheckpoints: () => Promise<void>;
  /** Take a manual checkpoint of the active vault (owner/admin). */
  createCheckpoint: (label?: string) => Promise<void>;
  deleteCheckpoint: (id: string) => Promise<void>;
  /** Roll the whole vault back to a checkpoint (owner only). */
  revertVaultToCheckpoint: (id: string) => Promise<VaultRevertResult>;

  // Billing
  /** Re-probe server billing capability (on start/sign-in/server change). */
  refreshBillingConfig: () => Promise<void>;
  /** Refresh the active vault's subscription state + seats. */
  refreshOrgBilling: () => Promise<void>;
  /** Refresh every vault's plan + any subscription from a deleted vault. */
  refreshMyBilling: () => Promise<void>;

  // Sync
  setSyncStatus: (status: SyncStatus) => void;
  setSyncPending: (pending: boolean) => void;
  markSynced: () => void;
  /** Publish the current vault's sync progress (null clears it). */
  setSyncProgress: (progress: SyncProgress | null) => void;
  /** Merge per-doc sync states in. Keys are docIds; `null` drops an entry. */
  patchDocSyncState: (patch: Record<string, DocSyncState | null>) => void;
  /** Replace the per-file sync map (keys are paths; `{}` = nothing to draw). */
  setFileSyncState: (states: Record<string, DocSyncState>) => void;
  setAttachmentSyncBlocked: (blocked: boolean) => void;
  /** Replace the path→docId index (the registry mirror; `{}` = nothing synced). */
  setDocIdByPath: (map: Record<string, string>) => void;
  /**
   * `seedIfEmpty` flows to the registry reconcile — true only when enabling
   * sync for a vault the user just created (see `setActiveOrganization`).
   *
   * `background: true` returns as soon as sync has PRIMED (this device's doc-id
   * map is adopted, so mapped notes open safely) and runs the reconcile and its
   * tail detached. The launch and the vault switch pass it; "Turn on sync" must
   * not — it reads `syncEnabled` the moment this resolves, and a brand-new vault
   * has no config to prime from.
   */
  enableSyncForVault: (opts?: {
    seedIfEmpty?: boolean;
    background?: boolean;
  }) => Promise<void>;
}

// Slug derivation for local folder naming reuses the org slug rules.
const slugify = slugifyName;

// Each vault has its own notes, so remember which local folder was last
// used with each vault and swap to it on switch.
const ORG_VAULTS_KEY = "context.orgVaults";

/** Every { orgId → folder } binding on this computer, whichever server it is for. */
function readAllOrgVaults(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(ORG_VAULTS_KEY) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

/**
 * Persisted { orgId → absolute local folder path } binding, one folder per
 * vault, for the server in use: another server naming the same vault id must
 * not get that folder (`lib/vault/folderServer.ts`).
 */
export function readOrgVaults(): Record<string, string> {
  const all = readAllOrgVaults();
  recordOlderFolders(all, () => vaultListsHere(`${KNOWN_VAULTS_KEY}:`, LEDGER_KEY));
  return bindingsOn(authManager.getServerUrl(), all);
}

/**
 * A folder name for a vault that won't collide with a folder already bound to
 * another vault under the managed root, or with one merely sitting there on
 * disk. Deterministic-ish for the MVP.
 *
 * The on-disk half is not belt-and-braces: `openVaultInRoot({ create: true })`
 * is a `create_dir_all`, so it opens a folder that already exists just as
 * happily as it makes a new one. A vault named like a local vault the user
 * already had ("hello") therefore used to ADOPT that folder — binding it to the
 * new vault and uploading its notes into it, while the local vault itself
 * vanished from the switcher. Vault names are allowed to repeat (identity is
 * the doc_ids); their folders are not.
 */
function uniqueFolderSlug(
  name: string,
  bound: Record<string, string>,
  onDisk: readonly string[] = [],
): string {
  const base = slugify(name);
  const basename = (p: string) => (p.split("/").pop() ?? "").toLowerCase();
  const taken = new Set([
    ...Object.values(bound).map(basename),
    ...onDisk.map(basename),
  ]);
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
  }
  return base;
}

/**
 * Absolute path for a vault that has no local folder on this device yet: a free
 * name under the managed vaults root (see `uniqueFolderSlug`). Callers have
 * already exhausted the alternatives — a live binding, then rediscovery of an
 * existing copy — so anything still standing in the way belongs to something
 * else.
 */
export async function freeVaultFolder(name: string): Promise<string> {
  const [root, onDisk] = await Promise.all([
    ipc.getVaultsRoot(),
    ipc.listVaultsRootDirs().catch(() => [] as string[]),
  ]);
  const folder = `${root}/${uniqueFolderSlug(name, readAllOrgVaults(), onDisk)}`;
  // No folder there now: a Getting started list saved under this path is from
  // one deleted outside the app, and must not show in the vault that lands here.
  forgetGettingStarted(folder);
  return folder;
}

function rememberOrgVault(orgId: string, vaultPath: string): void {
  recordFolderServer(vaultPath, authManager.getServerUrl());
  const map = readAllOrgVaults();
  // A local folder backs exactly ONE vault. Claiming it for `orgId` evicts
  // any other vault previously bound to the same folder — this is what
  // keeps every vault showing its own notes (and heals legacy state where
  // several vaults were collapsed onto one folder).
  let changed = false;
  for (const [id, p] of Object.entries(map)) {
    if (id !== orgId && p === vaultPath) {
      delete map[id];
      changed = true;
    }
  }
  if (map[orgId] === vaultPath && !changed) return;
  map[orgId] = vaultPath;
  try {
    localStorage.setItem(ORG_VAULTS_KEY, JSON.stringify(map));
  } catch {
    /* quota/unavailable — mapping is a convenience only */
  }
}

/**
 * Best-effort search for a vault's EXISTING local folder, for when the
 * localStorage binding is missing or its path is gone: peek the recents list
 * and the vaults-root subfolders for a `.context/config.json` that identifies
 * a folder as this vault (matching rules: `lib/vault/rediscover.ts`). This is
 * what lets a vault heal in place after a lost binding instead of getting a
 * duplicate copy materialized under the vaults root.
 */
async function findExistingVaultFolder(orgId: string): Promise<string | null> {
  return (await lookForVaultFolder(orgId)).here;
}

/** `here`: this vault's folder on the server in use. `other`: one used with another server. */
async function lookForVaultFolder(
  orgId: string,
): Promise<{ here: string | null; other: { path: string; server: string } | null }> {
  // Asked beside the look at this computer's folders, not after it.
  const listed = (async () => authManager.api.listVaults())().catch(() => null); // offline: the stamps still work
  const [recents, rootDirs] = await Promise.all([
    ipc
      .getRecentVaults()
      .then((rs) => rs.map((r) => r.path))
      .catch(() => [] as string[]),
    ipc.listVaultsRootDirs().catch(() => [] as string[]),
  ]);
  const bound = readAllOrgVaults()[orgId];
  const paths = [...new Set([...recents, ...rootDirs, ...(bound ? [bound] : [])])];
  const peeked = await Promise.all(
    paths.map(async (path) => ({
      path,
      stamp: await ipc.peekVaultStamp(path).catch(() => null),
    })),
  );
  // The vault's collection ids, so folders whose config predates the
  // `organizationId` stamp (pre-rediscovery installs) are still recognized.
  const collectionIds: ReadonlySet<string> = new Set(
    ((await listed) ?? []).filter((v) => vaultOrgId(v) === orgId).map((v) => v.id),
  );
  const server = authManager.getServerUrl();
  const elsewhere = (c: { path: string; stamp: ipc.VaultStamp | null }) =>
    otherServerOf(c.path, server, c.stamp?.serverUrl);
  const here = rediscoverVaultFolder({
    orgId,
    candidates: peeked.filter((c) => elsewhere(c) === null),
    orgVaults: readOrgVaults(),
    collectionIds,
  });
  const other = here ? undefined : peeked.find((c) => c.stamp?.organizationId === orgId && elsewhere(c) !== null);
  return { here, other: other ? { path: other.path, server: elsewhere(other) as string } : null };
}

/**
 * The vault (org) that `path`'s own `.context/config.json` is stamped for, or
 * null for a never-synced folder. The on-disk dual of `readOrgVaults`: the
 * localStorage binding is per-device and easy to lose, while the stamp travels
 * with the folder — so it's what classifies a folder truthfully after a lost
 * binding, and what unmasks a folder that belongs to a different account.
 */
async function peekStampedOrgId(path: string): Promise<string | null> {
  const stamp = await peekFolderHome(path);
  // Another server's folder is no vault's folder here, whatever id it names.
  return stamp.otherServer ? null : stamp.orgId;
}

/** The vault `path` is stamped for, and its server when that is not the one in use. */
async function peekFolderHome(path: string): Promise<{ orgId: string | null; otherServer: string | null }> {
  const stamp = await ipc.peekVaultStamp(path).catch(() => null);
  const orgId = stamp?.organizationId ?? null;
  return {
    orgId,
    otherServer: orgId ? otherServerOf(path, authManager.getServerUrl(), stamp?.serverUrl) : null,
  };
}

/** The waiting answer to `folderServerAsk`; a new question answers the old one with no. */
let settleFolderServerAsk: ((use: boolean) => void) | null = null;

/** The collection id `path`'s stamp names for `orgId` (else null). */
async function stampedVaultIdFor(path: string | null, orgId: string): Promise<string | null> {
  if (!path) return null;
  const stamp = await ipc.peekVaultStamp(path).catch(() => null);
  return stamp?.organizationId === orgId ? (stamp.serverVaultId ?? null) : null;
}

/**
 * Membership of `orgId` ended or the vault is gone, per a definitive server
 * answer the CALLER already has: forget this device's key for it (never the
 * account key). Never throws; local files are untouched here.
 */
async function forgetVaultKeysForOrg(
  userId: string | null | undefined,
  orgId: string,
  vaultIdHint: string | null,
): Promise<void> {
  if (!userId) return;
  await vaultKeysMembershipEnded({ userId, orgId, vaultIdHint }).catch((e: unknown) =>
    console.warn("[vault-keys] could not forget the vault key", e instanceof Error ? e.message : e),
  );
}

/**
 * Wipe the open folder's sync identity out of `.context/config.json`.
 *
 * **This one call is the whole "make local only" feature.** Skip it and
 * `peekVaultStamp` keeps naming a vault that no longer exists, so
 * `planTurnOnSync` answers `blocked-foreign` (`lib/vault/turnOnSync.ts`) and the
 * folder can never sync again — the documented dead end this feature exists to
 * remove.
 *
 * It deliberately does NOT go through `Registry.writeConfig`, which refuses a
 * config with no `serverVaultId` and would silently keep the old file. What
 * lands is a tombstone — `unsyncedAt` / `unsyncedFrom` — and nothing else:
 * `organizationId`, `serverVaultId`, `docs`, `folders`, `files`, `pushed`,
 * `baseline`, `authored` and `bootstrap` are all gone, which is what makes the
 * folder read as completely unbound. (`VaultSyncConfig` drops unknown keys, so
 * the two that remain are inert everywhere except a support transcript.)
 *
 * Retried once. If it still fails the server copy is already gone, so throwing
 * would only report a failure for work that DID happen; the launch-time
 * `/status` probe and its banner are the recovery net for that folder.
 */
/**
 * Vaults this session has PROVED no longer exist on the server — either we
 * unsynced them ourselves, or `/api/orgs/:id/status` answered 404 for them.
 *
 * Read by `turnOnSyncForCurrentVault` as `planTurnOnSync`'s `stampedOrgGone`:
 * the refusal it lifts is there to stop us adopting a folder that belongs to
 * someone else, and a vault that does not exist belongs to nobody. Only ever
 * filled from a definite server answer — never from a failed request — because
 * the cost of being wrong is uploading a teammate's whole folder into our own
 * account. It survives a failed stamp clear, which is exactly the case where the
 * refusal would otherwise strand the folder.
 */
const vaultsConfirmedGone = new Set<string>();

/**
 * Why the most recent `enableSyncForVault` call refused, when the reason is
 * one a caller should report rather than guess at. Set by the stamp guard
 * (folder stamped for a different vault) and cleared at the start of every
 * call, so `turnOnSyncForCurrentVault` can tell "this folder belongs to
 * another vault" apart from a genuine connection failure.
 */
let lastSyncRefusal: { kind: "stamp-mismatch"; stampedOrgId: string; server: string | null } | { kind: "vault-key" } | null = null;
/** The waiting retry of a first sync that failed for a passing reason (enableRetry.ts). */
let syncEnableRetryTimer: ReturnType<typeof setTimeout> | null = null;
let syncEnableRetryAttempt = 0;
function cancelSyncEnableRetry(): void {
  if (syncEnableRetryTimer) clearTimeout(syncEnableRetryTimer);
  syncEnableRetryTimer = null;
}

async function clearVaultStamp(vault: ipc.VaultInfo, orgId: string): Promise<boolean> {
  const tombstone = JSON.stringify({
    unsyncedAt: new Date().toISOString(),
    unsyncedFrom: orgId,
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await ipc.setVaultConfig(tombstone, vault.epoch);
      return true;
    } catch (e) {
      if (attempt === 1) {
        console.warn("[vault] couldn't clear the sync stamp after unsync", vault.path, e);
      }
    }
  }
  return false;
}

/**
 * Forget every device-local pointer at a deleted vault folder: any vault bound
 * to it in `context.orgVaults` and a last-opened pointer at such a vault, so
 * nothing tries to reopen a path that went to the Trash.
 */
export function forgetVaultPath(path: string): void {
  forgetGettingStarted(path);
  for (const [orgId, p] of Object.entries(readAllOrgVaults())) {
    if (p !== path) continue;
    forgetOrgVault(orgId, path);
    forgetLastVault(orgId);
  }
  forgetFolderServer(path);
}

/**
 * Drop a vault's remembered local folder (used when removing/deleting it).
 * Without `path`, only the binding of the server in use.
 */
function forgetOrgVault(orgId: string, path = readOrgVaults()[orgId]): void {
  const map = readAllOrgVaults();
  if (path === undefined || map[orgId] !== path) return;
  delete map[orgId];
  try {
    localStorage.setItem(ORG_VAULTS_KEY, JSON.stringify(map));
  } catch {
    /* quota/unavailable — mapping is a convenience only */
  }
}

// A locally-cached list of the vaults (orgs) this account belongs to, so the
// signed-out welcome screen can still list your *remote* vaults (with the
// folder to reopen + resync) instead of only local folders. Refreshed on every
// refreshVault and — deliberately — KEPT across sign-out (that's the whole
// point: you can pick a synced vault to sign back into).
// Namespaced by server: vault ids and names belong to ONE instance, so a cache
// shared across servers shows the managed instance's vaults while the app is
// pointed at localhost (offering to open vaults that don't exist there, under
// ids that will never resolve). The un-suffixed key is read once as a fallback
// so an existing install doesn't lose its list on upgrade.
const KNOWN_VAULTS_KEY = "context.knownVaults";
const knownVaultsKey = (serverUrl: string) => `${KNOWN_VAULTS_KEY}:${serverUrl}`;

export interface KnownVault {
  id: string;
  name: string;
}

export function readKnownVaults(serverUrl = authManager.getServerUrl()): KnownVault[] {
  const parse = (raw: string | null): KnownVault[] | null => {
    try {
      const v = JSON.parse(raw ?? "");
      return Array.isArray(v) ? (v as KnownVault[]) : null;
    } catch {
      return null;
    }
  };
  try {
    return (
      parse(localStorage.getItem(knownVaultsKey(serverUrl))) ??
      // Pre-namespacing installs kept one list; adopt it rather than showing an
      // empty welcome screen on the upgrade launch.
      parse(localStorage.getItem(KNOWN_VAULTS_KEY)) ??
      []
    );
  } catch {
    return [];
  }
}

function writeKnownVaults(list: KnownVault[]): void {
  try {
    localStorage.setItem(knownVaultsKey(authManager.getServerUrl()), JSON.stringify(list));
  } catch {
    /* quota/unavailable — the cache is a convenience only */
  }
}

// A vault the user asked to open from the signed-out welcome screen but must
// sign in for first. Consumed by landInLastVault right after auth so we land
// in exactly that vault instead of the session's last-active one.
let pendingOpenOrgId: string | null = null;
export function requestOpenVault(orgId: string | null): void {
  pendingOpenOrgId = orgId;
}
function takePendingOpenVault(): string | null {
  const id = pendingOpenOrgId;
  pendingOpenOrgId = null;
  return id;
}

// A "join a team with a code" flow started from the welcome screen, which runs
// sign-in/sign-up first. While it's armed the post-auth landing must put the
// user NOWHERE: a brand-new account would otherwise be handed an auto-created
// "My Vault" (and an existing account dropped into an old one), unmounting the
// welcome screen and burying the code step the user explicitly asked for. The
// landing is `joinVault` itself — it switches into the vault the code names.
let joiningWithCode = false;
export function requestJoinWithCode(on: boolean): void {
  joiningWithCode = on;
}

// "Turn on sync" pressed while signed out: it raises sign-in first, and the
// sign-in/sign-up flow finishes the job once the account is loaded (the open
// local folder stays put through the landing, so it is the one that syncs).
let turnOnSyncAfterAuth = false;
/** Whether a "Turn on sync" is waiting on this sign-in (AuthDialog names the vault). */
export function isTurnOnSyncAfterAuthRequested(): boolean {
  return turnOnSyncAfterAuth;
}
// The folder it was pressed for: sync turns on only if that folder is still the
// open one once the account is loaded, never for another the landing opened.
let turnOnSyncAfterAuthPath: string | null = null;
export function requestTurnOnSyncAfterAuth(on: boolean, path?: string | null): void {
  turnOnSyncAfterAuth = on;
  turnOnSyncAfterAuthPath = on ? (path ?? null) : null;
}
/** Whether a "Turn on sync" pressed while signed out runs now that they're in. */
export function turnOnAfterAuthDecision(input: {
  requested: boolean;
  requestedPath: string | null;
  joined: boolean;
  openPath: string | null;
  syncEnabled: boolean;
}): boolean {
  if (!input.requested) return false;
  // Signed in by accepting an invitation: they went into that vault instead.
  if (input.joined) return false;
  if (!input.openPath || input.syncEnabled) return false;
  return input.requestedPath !== null && input.openPath === input.requestedPath;
}
async function consumeTurnOnSyncAfterAuth(get: () => AppStore, joined = false): Promise<void> {
  const go = turnOnAfterAuthDecision({
    requested: turnOnSyncAfterAuth,
    requestedPath: turnOnSyncAfterAuthPath,
    joined,
    openPath: get().vault?.path ?? null,
    syncEnabled: get().syncEnabled,
  });
  // Used up either way: never left over for a later sign-in.
  requestTurnOnSyncAfterAuth(false);
  if (go) await get().turnOnSyncNow();
}

// The vault the user was last actually working in (folder + org resolved
// together). The server session carries an `activeOrganizationId`, but it can be
// null (fresh session, 2+ orgs) and it doesn't know which *folder* to open — so
// we persist the last opened vault locally and reopen it on launch instead
// of dumping the user on the picker every time.
const LAST_VAULT_KEY = "context.lastVault";

// A local watcher can report a move as separate removal/addition batches.
// Remember only recently missing identities so tabs can follow the same file
// when the index reports its new path. Synced moves remain registry-owned.
const recentLocalNotePaths = new Map<string, { path: string; at: number }>();
let recentLocalNoteEpoch: number | undefined;
function followLocalIndexedMoves(next: ipc.NoteTitle[]): void {
  const store = useStore.getState();
  const epoch = store.vault?.epoch;
  if (epoch !== recentLocalNoteEpoch || store.syncEnabled) recentLocalNotePaths.clear();
  recentLocalNoteEpoch = epoch;
  if (epoch === undefined || store.syncEnabled) return;
  const now = Date.now();
  for (const [id, remembered] of recentLocalNotePaths) if (now - remembered.at > 30_000) recentLocalNotePaths.delete(id);
  const previous = new Map(store.titles.map((note) => [note.id, note.path]));
  if (store.openNote?.id) previous.set(store.openNote.id, store.openNote.path);
  const present = new Set(next.map((note) => note.id));
  for (const [id, path] of previous) if (!present.has(id) && !recentLocalNotePaths.has(id)) recentLocalNotePaths.set(id, { path, at: now });
  for (const note of next) {
    const from = previous.get(note.id) ?? recentLocalNotePaths.get(note.id)?.path;
    if (from && from !== note.path) useStore.getState().followNoteRename(from, note.path);
    recentLocalNotePaths.delete(note.id);
  }
  while (recentLocalNotePaths.size > 2000) recentLocalNotePaths.delete(recentLocalNotePaths.keys().next().value!);
}

export function readLastVault(): string | null {
  try {
    return localStorage.getItem(LAST_VAULT_KEY);
  } catch {
    return null;
  }
}

function rememberLastVault(orgId: string): void {
  try {
    localStorage.setItem(LAST_VAULT_KEY, orgId);
  } catch {
    /* quota/unavailable — convenience only */
  }
}

function forgetLastVault(orgId?: string): void {
  try {
    // With no id, clear unconditionally; with one, only clear if it still points
    // at the vault being removed (don't clobber a newer pointer).
    if (orgId && readLastVault() !== orgId) return;
    localStorage.removeItem(LAST_VAULT_KEY);
  } catch {
    /* quota/unavailable — convenience only */
  }
}

/**
 * After a session is (re)established, land the user in the vault they were
 * last using — preferring the session's active org, then the last vault we
 * opened on this device — instead of leaving them on whatever local folder
 * happened to be open. Restores only vaults we're still a member of; falls
 * back to syncing the open local vault when there's nothing to restore.
 *
 * The choice itself is `planLanding` (pure, unit-tested in `lib/vault/landing`);
 * this is only its dispatcher. An account with no vaults lands on the welcome
 * screen — it offers "New vault", "Open existing" and "Join a team", so it is a
 * destination rather than a dead end, and the app never invents a vault the
 * user didn't ask for.
 */
/**
 * Which vault a folder recovery (#228) is for. The Set-up prompt wins when it
 * is up — it names the vault being set up — otherwise it is the open vault
 * whose folder the sync layer found missing. `orgId` is null for a local-only
 * vault (nothing to restore from; only Locate folder… applies). `path` is the
 * folder to recreate for Restore here, null when there never was one.
 */
interface FolderRecoveryTarget {
  orgId: string | null;
  orgName: string;
  path: string | null;
  seedIfEmpty?: boolean;
  stillCurrent: () => boolean;
}

/**
 * Decide, after a short settle, what a missing vault folder needs
 * (`planMissingFolder`). The wait lets a Finder rename land so its new folder
 * shows up in the stamp scan; the existence re-check catches a rename-back.
 * Answers `present` when the folder came back by itself.
 */
async function planForMissingFolder(
  orgId: string | null,
  path: string,
): Promise<ReturnType<typeof planMissingFolder> | { kind: "present" }> {
  await new Promise((r) => setTimeout(r, MISSING_FOLDER_SETTLE_MS));
  if (await ipc.folderExists(path).catch(() => false)) return { kind: "present" };
  let root: string | null = null;
  try {
    root = await ipc.getVaultsRoot();
    // A missing (or unreadable) root is not ours to recreate into: ask.
    if (!(await ipc.folderExists(root).catch(() => false))) root = null;
  } catch {
    root = null;
  }
  let found: string | null = null;
  if (orgId) {
    try {
      found = await findExistingVaultFolder(orgId);
    } catch (e) {
      console.warn("[vault] folder rediscovery failed", e);
    }
  }
  return planMissingFolder({ path, root, stampMatches: found, canSync: !!orgId });
}

function folderRecoveryTarget(get: () => AppStore): FolderRecoveryTarget | null {
  const pending = get().pendingVaultFolder;
  if (pending) {
    return {
      orgId: pending.orgId,
      orgName: pending.orgName,
      path: pending.reason?.missing ? (pending.reason.path ?? null) : null,
      seedIfEmpty: pending.seedIfEmpty,
      stillCurrent: () => get().pendingVaultFolder?.orgId === pending.orgId,
    };
  }
  const v = get().vault;
  if (!v || !get().structureNotice.rootMissing) return null;
  const orgId = get().syncEnabled ? (get().session?.activeOrganizationId ?? null) : null;
  return {
    orgId,
    orgName: v.name,
    path: v.path,
    stillCurrent: () => get().vault?.epoch === v.epoch,
  };
}

async function landInLastVault(get: () => AppStore): Promise<void> {
  const openPath = get().vault?.path ?? null;
  const action = planLanding({
    orgIds: get().organizations.map((o) => o.id),
    // Consumed even when the join flow is about to override it: the join
    // supersedes whatever open-request was pending.
    requestedOrgId: takePendingOpenVault(),
    joiningWithCode,
    openPath,
    orgVaults: readOrgVaults(),
    activeOrganizationId: get().session?.activeOrganizationId ?? null,
    rememberedOrgId: readLastVault(),
    // The open folder's own stamp, so a synced folder whose localStorage
    // binding was lost still lands in its vault instead of staying "local".
    stampedOrgId: openPath ? await peekStampedOrgId(openPath) : null,
  });
  // Only the two actions that end with a vault on screen raise the flag, and
  // only while they run: `stay-local`/`nothing` change nothing, so claiming to
  // be "opening your vault" there would hang a spinner forever.
  if (action.kind === "stay-local" || action.kind === "nothing") {
    // Nothing is going to turn sync on for this folder — release the open gate,
    // or the first click after launch would wait for a prime that never comes.
    resolveSyncGate();
    return;
  }
  useStore.setState({ landingVault: true });
  try {
    switch (action.kind) {
      case "enable-sync":
        // Returns at the PRIME, not at the reconcile: this is the launch path,
        // and the reconcile is minutes of work on a large vault.
        await get().enableSyncForVault({ background: true });
        return;
      case "switch":
        await get().setActiveOrganization(action.orgId);
        return;
    }
  } finally {
    useStore.setState({ landingVault: false });
  }
}

/**
 * Open the shared-note link that was parked while sign-in / a folder choice
 * happened. Runs AFTER the landing/Welcome so the link supersedes both; a
 * no-op when nothing is queued.
 */
async function consumeQueuedNoteLink(get: () => AppStore): Promise<void> {
  const url = takePendingNoteLink();
  if (url) await get().openNoteLink(url);
}

/**
 * Accept the team invitation that was parked while sign-in (or a server switch)
 * happened. A no-op when nothing is queued. Signing in on the card that named
 * the invitation is the yes; one that was never shown is asked about instead.
 *
 * The invitation's vault is where the user LANDS — `acceptInvitation` switches
 * into it, binds its folder and turns sync on — so every caller skips the plain
 * `landInLastVault` while an invite is queued. If acceptance fails (the classic
 * case: signed in as the wrong address) the caller falls back to the ordinary
 * landing, because being stranded on the welcome screen with an error is worse
 * than being in some vault with an error.
 */
async function consumeQueuedInvite(
  get: () => AppStore,
  set: (partial: Partial<AppStore>) => void,
): Promise<boolean> {
  const invite = takePendingInvite(authManager.getServerUrl());
  if (!invite) return false;
  if (get().invitePrompt?.id !== invite.invitationId) {
    await askToJoin(invite.invitationId, set);
    return false;
  }
  // The preview may already be in the store (the signed-out prompt fetched it);
  // re-reading it is only for the failure message's "sent to" address, so a
  // failed fetch degrades the copy rather than the flow.
  let inviteEmail = get().invitePrompt?.email ?? null;
  if (!inviteEmail) {
    try {
      inviteEmail = (await authManager.api.previewInvitation(invite.invitationId)).email;
    } catch {
      /* copy-only */
    }
  }
  try {
    await get().acceptInvitation(invite.invitationId);
    return true;
  } catch (e) {
    set({ invitePrompt: null });
    toast(
      acceptInviteFailureMessage(e, {
        inviteEmail,
        sessionEmail: get().session?.user.email ?? null,
      }),
      // `error` is already sticky in `toast` — an accept failure the user
      // blinked past is one they report as "the link did nothing".
      "error",
    );
    return false;
  }
}

/** Show the invitation and wait for Join. One that can't be read or was already
 *  answered says so instead. */
async function askToJoin(invitationId: string, set: (partial: Partial<AppStore>) => void): Promise<void> {
  try {
    const preview = await authManager.api.previewInvitation(invitationId);
    if (preview.status !== "pending") throw new Error(INVITE_GONE_MESSAGE);
    set({ inviteConfirm: preview });
  } catch {
    toast(INVITE_GONE_MESSAGE, "error");
  }
}

/** A link is queued but there's no session: put the sign-in dialog up and say
 *  why (shared by initAuth's signed-out and error endings). */
function promptSignInForQueuedLink(
  set: (partial: Partial<AppStore>) => void,
): void {
  set({ authPrompt: "note-link" });
  toast("Sign in to open this shared note. It will open right after you sign in", "neutral");
}

/**
 * The invite equivalent: an invitation is queued and there is no session, so
 * put the sign-in dialog up WITH the invitation's details.
 *
 * The preview is re-fetched rather than assumed, because this path is reached
 * from `initAuth` — where the link LAUNCHED the app and nothing has looked the
 * invitation up yet. A preview we can't read means an invitation the user
 * can't use, so the queue is dropped and the reason said out loud instead of
 * raising a card about nothing.
 */
async function promptSignInForQueuedInvite(
  set: (partial: Partial<AppStore>) => void,
): Promise<void> {
  const invite = peekPendingInvite(authManager.getServerUrl());
  if (!invite) return;
  try {
    const preview = await authManager.api.previewInvitation(invite.invitationId);
    if (preview.status !== "pending") throw new Error(INVITE_GONE_MESSAGE);
    set({ invitePrompt: preview, authPrompt: "invite" });
  } catch {
    clearPendingInvite();
    set({ invitePrompt: null });
    toast(INVITE_GONE_MESSAGE, "error");
  }
}

/** Auto-dismiss timer for the member-joined celebration (module-scoped so a
 *  repeat join resets it rather than stacking). */
let memberJoinedTimer: ReturnType<typeof setTimeout> | null = null;

/** The in-flight push-to-talk capture, if the button is down. Module scope
 *  rather than store state because it's a live mic handle, not view state. */
let activeBroadcast: { stop: () => Promise<void> } | null = null;

/** Bumped by every `setActiveOrganization`. A call whose captured generation no
 *  longer matches has been superseded by a newer switch and drops its remaining
 *  work rather than racing it to bind a folder / enable sync. */
let orgSwitchGen = 0;
/** A slower overlay response must not undo a newer permission refresh. */
let locksRefreshGen = 0;
/** Raised by every settings read and by this computer's own change, so an older
 *  answer never puts the freeze switch back to what it was. */
let vaultSettingsGen = 0;

/**
 * Bumped by every flow that establishes or drops a session. `initAuth` now runs
 * DETACHED from the launch (the tree paints without waiting for it), so the user
 * can sign out, sign in as someone else or switch servers while the session
 * restore is still in flight — and a restore landing on top of that is a session
 * the user did not ask for. Each of those flows claims the generation before its
 * own awaits, and everything `initAuth` (plus the three refreshers it calls)
 * writes is gated on the generation it captured.
 */
let authInitGen = 0;

/** How long a click will wait for sync to prime before opening anyway. The
 *  prime is local-only (one config read), so this is a belt, not a budget: a bug
 *  must never wedge the user's first click. */
/**
 * Above this many changed notes in one watcher batch, the sidebar's title map is
 * refreshed with ONE `list_note_titles` instead of one `get_note_meta` per path.
 *
 * 200: a per-path patch is cheaper than reading the whole vault's titles for the
 * handful of files an edit or a small move touches, and ruinous for the
 * thousands an import does — each `get_note_meta` takes the Rust index mutex,
 * and the importer's own indexing is holding it.
 */
const PATCH_TITLES_MAX = 200;

const SYNC_GATE_MS = 3000;

/**
 * Resolves when sync has primed for the open vault — or when we learn it never
 * will (signed out, a genuinely local folder, an enable that was refused).
 * Re-armed on every vault open, because the answer belongs to one folder.
 *
 * This exists because the boot no longer waits: the sidebar is clickable before
 * the doc-id map is loaded, and opening a MAPPED note without it seeds the doc
 * from disk before pulling (see `lib/sync/openGate`).
 */
let syncReadyGate = newSyncGate();

function newSyncGate(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** A different folder is opening: nothing is known about ITS sync yet. */
function armSyncGate(): void {
  syncReadyGate = newSyncGate();
}

/** Sync primed — or we now know it isn't coming. Either way, stop waiting. */
function resolveSyncGate(): void {
  syncReadyGate.resolve();
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/**
 * Answer "does THIS folder sync?" for the open gate in `openNoteByPath`. A
 * never-stamped folder has no mapped notes to fork, so its gate opens at once;
 * a stamped one keeps waiting for the prime that `enableSyncForVault` resolves.
 * Without this answer the gate stayed armed with `openFolderIsSynced: null`
 * after every vault switch or creation, and each note open in a local-only
 * folder sat out the full SYNC_GATE_MS belt ("opened … before sync primed").
 *
 * Fire-and-forget; every path that swaps the open folder calls it (`setVault`
 * on a switch, `adoptOpenedVault` for the picker/create flows).
 */
function probeFolderSync(
  get: () => AppStore,
  set: (partial: Partial<AppStore>) => void,
  path: string,
): void {
  void ipc
    .peekVaultStamp(path)
    .then((stamp) => {
      if (get().vault?.path !== path) return; // moved on again
      // A surer path may already have answered (`openVaultInRoot` knows its
      // folder syncs; the launch probe in App.tsx peeks too). Never override an
      // answer, and never release a gate someone else is holding.
      if (get().openFolderIsSynced !== null) return;
      const synced = stamp?.organizationId != null;
      set({ openFolderIsSynced: synced });
      if (!synced) resolveSyncGate();
    })
    .catch(() => {
      /* unreadable: stays null, so the gate keeps waiting for the prime */
    });
}


/**
 * Tear down networked sync for the vault we're leaving. Call this BEFORE any
 * `ipc.openVault*` that swaps the Rust vault slot: Rust holds ONE global vault,
 * so a sync operation still in flight would resolve against the folder we just
 * opened. `disable()` aborts the vault scope, clears every timer it owns, and
 * resets the registry's in-memory maps + serverVaultId.
 */
/**
 * `setServerUrl` could not adopt the new address (the config/keychain write
 * failed, or the new server's session check threw). Put the client back on the
 * previous server and re-hydrate it, so the user is not left signed in with no
 * vault and empty vault lists until a reload.
 */
async function recoverFromFailedServerSwitch(
  get: () => AppStore,
  set: (partial: Partial<AppStore>) => void,
  previousUrl: string,
  wasSyncing: boolean,
): Promise<void> {
  let session = get().session;
  if (normalizeServerUrl(authManager.getServerUrl()) !== normalizeServerUrl(previousUrl)) {
    // The client moved before failing: point it back at the old server.
    try {
      session = await authManager.setServerUrl(previousUrl);
    } catch (err) {
      console.warn("[auth] could not restore the previous server", err);
      session = null;
    }
  }
  set({
    serverUrl: authManager.getServerUrl(),
    session,
    authStatus: session ? "signed-in" : "signed-out",
  });
  if (!session) return;
  try {
    await get().refreshVault();
    if (wasSyncing) await get().enableSyncForVault();
  } catch (err) {
    console.warn("[auth] could not re-hydrate the previous server", err);
  }
}

function leaveVaultSync(): void {
  // Sync turned off on purpose: a first-sync retry still waiting must not turn it back on.
  cancelSyncEnableRetry();
  syncManager.disable();
}

/**
 * Claim the vault that is now open. Rust holds ONE global vault slot, so
 * `info.epoch` is the only unambiguous handle on "the vault this work is for" —
 * pinning IPC to it is what makes a stale write fail instead of silently landing
 * in the wrong folder.
 *
 * Called for EVERY open, including a plain local folder with no sync: two vaults
 * both have a `Welcome.md`, so the open note's debounced egest flushing after a
 * switch would otherwise overwrite the other vault's file at the same path. The
 * bridge picks the epoch up via `currentVaultEpoch()` when it opens a note.
 *
 * `ensure` (not `begin`) because one open signals twice — Rust's `vault-opened`
 * event and the `open_vault` response — and because `syncManager.enable` may
 * already have replaced this scope with an org-bound one worth keeping.
 */
function enterVaultScope(info: ipc.VaultInfo, orgId: string | null): void {
  vaultScopes.ensure({ orgId, vaultPath: info.path, vaultEpoch: info.epoch });
  // Reconcile entries are per vault; re-read them for the one now open.
  reconcileReport.vaultChanged();
}

/**
 * Is `epoch` still the open vault? Every `set()` that happens after an await in
 * a vault/sync path must be guarded on this, or a slow operation for vault A
 * lands its results (tree, titles, syncEnabled) on vault B's view state.
 * `null`/`undefined` means "the caller had no vault", which only matches the
 * still-no-vault case.
 */
function sameVault(get: () => AppStore, epoch: number | null | undefined): boolean {
  return (get().vault?.epoch ?? null) === (epoch ?? null);
}

/**
 * Refuse a create at the vault root while the freeze latch is on, and say why.
 * Client-side purely so the user gets a sentence instead of a failed write — the
 * server enforces the same latch and is the authority. (A note written past it
 * would be permanently unsyncable: the server refuses to register it.)
 */
/**
 * Refuse a create the server would refuse (a frozen root, or a folder this
 * person can only view; see `lib/createGate.ts`), saying why in a toast.
 * Unknown access allows: the server stays the authority.
 */
function createBlocked(get: () => AppStore, dir: string): boolean {
  const reason = createBlockReasonFor(get(), dir);
  if (!reason) return false;
  toast(reason, "error");
  return true;
}

/** {@link createBlockReason} from the store's own view of the vault. */
export function createBlockReasonFor(
  s: Pick<AppStore, "rootFrozen" | "syncEnabled" | "vaultVisibility" | "tree" | "locks" | "lifts" | "session" | "members">,
  dir: string,
): string | null {
  return createBlockReason({
    dir,
    rootFrozen: s.rootFrozen,
    syncEnabled: s.syncEnabled,
    canCreateRoot: s.vaultVisibility?.canCreateRoot ?? null,
    canChangeOwnAccess: canChangeOwnAccess(s.members.find((m) => m.userId === s.session?.user.id)?.role, hasBillingLapsedLock(s.locks)),
    lockedForCaller: (path) =>
      lockBlocksCaller(lockScopesByPath(s.tree, s.locks, s.session?.user.id, s.lifts), path),
  });
}

/**
 * Everything a freshly created note needs after its file exists: the tree and
 * title list catch up, the note opens, and its row is revealed — with the
 * cursor waiting in the note's inline title when the name was auto-picked,
 * since a new note is EMPTY and its name is the first thing to type.
 *
 * Kept out of `createNoteAt` so `createNoteIn`'s name search can retry the
 * *create* alone: if a failure in here counted as "name taken", the retry would
 * leave a second `Untitled` behind.
 */
async function finishNoteCreate(
  get: () => AppStore,
  path: string,
  opts?: { edit?: boolean },
): Promise<string> {
  await get().refreshTree();
  await get().refreshTitles();
  await get().openNoteByPath(path);
  // The new note's name is typed into its INLINE TITLE, not the sidebar's
  // rename box: a note created empty shows its filename at the top of itself,
  // and that is where the cursor belongs. `openNoteByPath` already revealed the
  // row; it just does not go into edit mode any more.
  if (opts?.edit) get().setPendingTitleFocus(path);
  return path;
}

/**
 * Sync view-state that belongs to ONE vault and must never survive a switch.
 * Spread into every `set()` on a vault-change path, right after
 * `leaveVaultSync()` has torn the sync layer down.
 *
 * `syncProgress`, `docSyncState` and `docIdByPath` matter most: `docSyncState` is
 * keyed by docId, so leaking it would badge the new vault's rows with the
 * previous vault's results; `docIdByPath` is keyed by path, which two vaults
 * share outright (both have a `Welcome.md`); and a stale `syncProgress` would
 * report the vault we left as still uploading.
 *
 * The versioning fields are here for exactly the same reason: `noteLastEdited`
 * is docId-keyed, and a version list / checkpoint list belongs to ONE vault —
 * showing the previous vault's history against the new vault's notes would offer
 * a revert that writes the wrong content into the wrong note.
 */
/**
 * Poll the registry for a docId's local path.
 *
 * A shared link can land while the target vault is still reconciling — on a
 * cold start, or right after the switch the link itself triggered. Giving up
 * immediately would make links look broken exactly when they're most likely to
 * be used (someone opening one for the first time).
 */
async function waitForDocPath(
  docId: string,
  opts: { baseMs?: number; capMs?: number; isBusy?: () => boolean } = {},
): Promise<string | null> {
  const { baseMs = 20_000, capMs = 90_000, isBusy = () => false } = opts;
  const start = Date.now();
  for (;;) {
    const path = syncManager.registry.pathForDocId(docId);
    if (path) return path;
    // Past the base window we keep polling only while sync is demonstrably
    // still working (a first pull of a big vault can outlast the base), and
    // never past the cap (rule + table tests in lib/noteLinkFlow).
    if (!keepWaitingForDoc({ elapsedMs: Date.now() - start, baseMs, capMs, busy: isBusy() })) {
      return null;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
}

/**
 * What the app looks like signed out: no account, no synced vaults listed, and
 * (when `closeVault`) the open vault closed so the app returns to the vault
 * picker, which then lists only local vaults. Notes stay on disk.
 */
function signedOutLanding(closeVault: boolean) {
  return {
    session: null,
    authStatus: "signed-out" as const,
    authOffline: false,
    authPrompt: null,
    invitePrompt: null,
    inviteConfirm: null,
    folderServerAsk: null,
    // Ditto an unanswered connect offer: it belongs to the flow that raised
    // it, not to whoever signs in next.
    pendingServerLink: null,
    landingVault: false,
    organizations: [],
    members: [],
    pendingInvitations: [],
    userInvitations: [],
    ...vaultScopedSyncReset(),
    pendingVaultFolder: null,
    billingConfig: null,
    orgBilling: null,
    myBilling: null,
    ...(closeVault
      ? {
          // Close the open vault so the app returns to the VaultPicker "home"
          // screen (choose / reopen a vault) instead of leaving the old vault's
          // files on screen after sign-out.
          vault: null,
          tree: null,
          startChoice: false,
          openNote: null,
          backlinks: [],
          noteRemoved: false,
          noteRemovedSynced: false,
          itemColors: readItemColors(undefined),
          itemOrder: readItemOrder(undefined),
          folderSorts: {},
        }
      : {}),
  };
}

function vaultScopedSyncReset() {
  // A fresh object each call: handing out one shared `{}`/`[]` would let any
  // future in-place mutation of `docSyncState`/`locks` leak into every later reset.
  return {
    syncEnabled: false,
    syncStatus: "offline" as SyncStatus,
    vaultSyncStatus: "offline" as SyncStatus,
    syncPending: false,
    syncPause: null,
    syncProgress: null,
    failedRunToken: 0,
    vaultReadySeen: false,
    docSyncState: {} as Record<string, DocSyncState>,
    fileSyncState: {} as Record<string, DocSyncState>,
    bigFiles: null as BigFileCounts | null,
    attachmentSyncBlocked: false,
    docIdByPath: {} as Record<string, string>,
    locks: [] as Share[],
    denies: [] as Share[],
    lifts: [] as Share[],
    locksVaultId: null as string | null,
    noteLastEdited: {} as Record<string, NoteLastEdited>,
    versionPanelDocId: null,
    noteVersions: null,
    versionPreview: null,
    checkpoints: null,
    checkpointSchedule: null,
    // A latch belongs to the vault it was read from; a local vault has none.
    rootFrozen: false,
    // Tabs are paths, and paths only mean something inside the vault that
    // minted them — every vault leave/switch spreads this reset.
    openNote: null,
    openingNotePath: null,
    openTabs: [] as string[],
    virtualTabs: [] as VirtualTab[],
    activeVirtualTab: null as string | null,
    // A folder's own stamp says nothing about the next folder.
    openFolderIsSynced: null as boolean | null,
    // Same rule: the "this vault was made local only" verdict belongs to ONE
    // folder, and leaving it up over the next one would accuse a healthy vault.
    vaultUnsynced: null as { organizationId: string; path: string } | null,
  } satisfies Partial<AppStore>;
}

/**
 * This device's half of "make local only", shared by the owner's own unsync and
 * by the banner that meets the SAME fact on another device.
 *
 * Order is load-bearing and matches the design doc:
 *
 *   3. stop the sync layer (`disable()` → `teardown()` already stops the vault
 *      channel, every per-doc provider, the uploader/bootstrap/batch-pusher, the
 *      attachment mirror and presence, and resets the registry — there is no new
 *      teardown code here);
 *   4. clear the stamp — BEFORE forgetting the localStorage binding, so a crash
 *      between the two leaves the more recoverable of the two states;
 *   5. forget the bindings, but never `removeVaultLocally`: that switches away
 *      to another vault, and the whole point is that we stay in this folder;
 *   6. re-read session + vault list so the dead vault disappears from the app;
 *   7. flip to Local in one `set()`, and open the sync gate the way a plain
 *      local folder does (nothing is coming to prime it);
 *   9. repaint.
 *
 * Nothing here touches the disk. No `ipc.deleteVault`, no recents removal:
 * `.md` files, `attachments/`, `.context/index.sqlite` (CRDT log included),
 * `.context/trash/`, `.context/types.json` and the account's keychain entry all
 * survive untouched — which is what makes a later re-sync reuse the same doc ids.
 *
 * `folderPath` is where that vault lives on this device. When it is NOT the
 * folder that is open right now, only the account-level bookkeeping runs: the
 * stamp lives in the OPEN vault's `.context/`, so writing it would tombstone the
 * wrong folder, and disabling sync would stop the vault the user is actually in.
 * That folder heals itself the next time it is opened, via
 * `checkUnsyncedVaultStamp`.
 */
async function unsyncLocalTeardown(
  get: () => AppStore,
  set: (partial: Partial<AppStore>) => void,
  organizationId: string,
  folderPath: string | null,
): Promise<void> {
  const vault = get().vault;
  const isOpenFolder = vault != null && folderPath != null && vault.path === folderPath;
  // Read BEFORE the stamp is cleared below. Every caller holds a definitive
  // answer (the server confirmed the unsync, or `vault_not_found`).
  const keyHint = await stampedVaultIdFor(folderPath, organizationId);

  if (isOpenFolder) {
    leaveVaultSync();
    await clearVaultStamp(vault, organizationId);
  }
  await forgetVaultKeysForOrg(get().session?.user.id, organizationId, keyHint);
  forgetOrgVault(organizationId);
  forgetLastVault(organizationId);
  forgetTeamAccessCache(get().serverUrl, organizationId);

  // The server unpinned the vault from our session (and the org is gone from
  // the account), so pick both up rather than keep asking about a dead vault.
  const refreshed = await authManager.currentSession().catch(() => null);
  if (refreshed) set({ session: refreshed });
  await get()
    .refreshVault()
    .catch((e: unknown) => console.warn("[vault] refresh after unsync failed", e));

  if (!isOpenFolder) return;

  set({
    ...vaultScopedSyncReset(),
    // Not `null`: `vaultScopedSyncReset` means "ask again", and here we KNOW
    // the answer — this folder does not sync, and nothing will make it.
    openFolderIsSynced: false,
    members: [],
    pendingInvitations: [],
    orgBilling: null,
    vaultUnsynced: null,
  });
  // A local folder's open gate opens at once: there is no prime coming to
  // release it, and every note open would otherwise sit out the full belt.
  armSyncGate();
  resolveSyncGate();

  await get().refreshTree();
  await get().refreshTitles();
}

/** Clears a timed status ("Out for a smoke · 30 min") when its time is up. */
let statusClearTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleStatusClear(until: number | null): void {
  if (statusClearTimer) clearTimeout(statusClearTimer);
  statusClearTimer = null;
  if (until === null) return;
  const wait = Math.max(0, until - Date.now());
  // setTimeout caps near 24.8 days; a status never runs that long.
  statusClearTimer = setTimeout(() => {
    if (useStore.getState().activityStatusUntil === until) useStore.getState().setActivityStatus("online", null);
  }, Math.min(wait, 2_000_000_000));
}

// The note font is device-local; publish it before the first editor paints.
applyEditorFont(readEditorFont());

// W3: the first sync pass of a vault waits for a known vault-key state.
syncManager.setVaultKeyGate?.(vaultKeysGate);
syncManager.setEarlyVaultChannelCheck?.(vaultKeysEarlyChannel);

/**
 * The launch could not reach the server to check a saved login
 * (`authManager.waitingForServer`): ask again, 3 s then doubling to 30 s, and
 * at once when the network comes back or the window is focused. A launch
 * before Wi-Fi connected used to stay "Signed out" until the person signed in
 * again, though the token was valid all along. The retry re-runs `initAuth`,
 * whose success path is the ordinary launch landing.
 */
const AUTH_RETRY_FIRST_MS = 3_000;
const AUTH_RETRY_MAX_MS = 30_000;
let authRetryTimer: ReturnType<typeof setTimeout> | null = null;
let authRetryDelay = AUTH_RETRY_FIRST_MS;
let authRetryWired = false;

function clearAuthRetry(reset = false): void {
  if (authRetryTimer) clearTimeout(authRetryTimer);
  authRetryTimer = null;
  if (reset) authRetryDelay = AUTH_RETRY_FIRST_MS;
}

function scheduleAuthRetry(get: () => AppStore): void {
  if (!authRetryWired && typeof window !== "undefined") {
    authRetryWired = true;
    const now = () => get().retryAuth();
    window.addEventListener("online", now);
    window.addEventListener("focus", now);
  }
  clearAuthRetry();
  const delay = authRetryDelay;
  authRetryDelay = Math.min(authRetryDelay * 2, AUTH_RETRY_MAX_MS);
  authRetryTimer = setTimeout(() => {
    authRetryTimer = null;
    get().retryAuth();
  }, delay);
}

/** A launch whose saved login the server hasn't confirmed by now reads as offline. */
export const LAUNCH_OFFLINE_AFTER_MS = 2_000;

/** How long registry-change signals after the first share one refresh. */
export const REGISTRY_REFRESH_GAP_MS = 250;
/**
 * The two SERVER reads a registry change asks for (the vault's settings and its
 * look) go out at once for a first change, then once the changes have been
 * quiet this long, and at least every {@link REGISTRY_SERVER_MAX_WAIT_MS} while
 * they keep coming. Neither changes when notes arrive; a teammate's burst
 * spread over a few seconds asked for both on every sidebar refresh.
 */
export const REGISTRY_SERVER_QUIET_MS = 1_500;
export const REGISTRY_SERVER_MAX_WAIT_MS = 5_000;

export const useStore = create<AppStore>((set, get) => ({
  vault: null,
  syncTakenBy: null,
  tree: null,
  openVirtualTab: (tab) =>
    set((s) => ({ virtualTabs: upsertTab(s.virtualTabs, tab), activeVirtualTab: tab.id, homeActivation: null })),
  activateVirtualTab: (id) => set({ activeVirtualTab: id, homeActivation: null }),
  closeVirtualTab: (id) =>
    set((s) => {
      const next = s.virtualTabs.filter((t) => t.id !== id);
      if (next.length === s.virtualTabs.length) return {};
      // Closing the one on screen falls back to a neighbour, then the note.
      const active =
        s.activeVirtualTab === id ? neighbourAfterClose(s.virtualTabs, id) : s.activeVirtualTab;
      return { virtualTabs: next, activeVirtualTab: active };
    }),
  noteRemoved: false,
  noteRemovedSynced: false,
  noteRemovedDocId: null,
  noteRemovedByTeammate: null,
  accessEvents: [],
  structureNotice: { rootMissing: false, pendingDelete: null, closedAppChanges: false },
  applyStructureNotice: (notice) => {
    const wasMissing = get().structureNotice.rootMissing;
    set({ structureNotice: notice });
    if (notice.rootMissing && !wasMissing) {
      get().closeAllTabs();
      void get()
        .autoRecoverMissingRoot()
        .catch((e) => console.warn("[vault] auto-recovery of the missing folder failed", e));
    }
  },
  folderAutoRestored: null,
  dismissFolderAutoRestored: () => set({ folderAutoRestored: null }),
  locateOriginalVaultFolder: async () => {
    const restored = get().folderAutoRestored;
    if (!restored) return;
    const picked = await ipc.pickFolder();
    if (!picked) return; // cancelled: keep the notice and the restored folder
    // A switch while the picker was open: this vault is no longer the open one.
    if (get().folderAutoRestored?.orgId !== restored.orgId) return;
    // The same bind "Locate folder…" makes, through the same folder refusals.
    // The recreated folder stays on disk: it already holds a synced copy.
    await get().applyVaultFolder(restored.orgId, picked);
    set({ folderAutoRestored: null });
  },

  releaseBulkDelete: async (how) => {
    await syncManager.releaseDeleteDecision(how);
  },
  dismissClosedAppChanges: () => syncManager.dismissClosedChangesNotice(),
  revealRequest: null,
  settingsRequest: null,
  rightPanel: null,
  openRightPanel: (tab) => {
    const t = tab ?? readLastTab();
    writeLastTab(t);
    set({
      rightPanel: { tab: t },
      ...(t === "versions" ? {} : { versionPanelDocId: null, noteVersions: null, versionPreview: null }),
    });
  },
  closeRightPanel: () =>
    set({ rightPanel: null, versionPanelDocId: null, noteVersions: null, versionPreview: null }),
  setRightPanelTab: (tab) => get().openRightPanel(tab),
  toggleVersionsPanel: () => {
    if (get().rightPanel?.tab === "versions") get().closeRightPanel();
    else get().openRightPanel("versions");
  },
  settingsDismissToken: 0,
  dismissSettings: () =>
    set((s) => ({
      settingsDismissToken: s.settingsDismissToken + 1,
      settingsDialog: s.settingsDialog === "vault" ? null : s.settingsDialog,
    })),
  accountSettingsRequest: null,
  settingsDialog: null,
  closeSettingsDialog: (which) =>
    set((s) => (which && s.settingsDialog !== which ? {} : { settingsDialog: null })),
  upgradeDialogRequest: null,
  oauthConsentLink: null,
  promptOAuthConsent: (link) => set({ oauthConsentLink: link }),
  clearOAuthConsent: () => set({ oauthConsentLink: null }),
  backendStatus: null,
  setBackendStatus: (backendStatus) => set({ backendStatus }),
  revealedPath: null,
  backlinks: [],
  titles: [],
  tags: [],

  authStatus: "unknown",
  session: null,
  serverUrl: authManager.getServerUrl(),
  authError: null,
  authOffline: false,
  noteLaunchOffline: () => {
    if (get().authStatus !== "unknown" || get().session) return;
    if (!authManager.waitingForServer && !authManager.checkingSavedLogin) return;
    set({ authOffline: true });
    resolveSyncGate();
  },
  retryAuth: () => {
    // "unknown" = the launch check is still out, and `initAuth` lands it.
    if (!authManager.waitingForServer || get().authStatus !== "signed-out") return;
    clearAuthRetry();
    void get().initAuth();
  },
  authPrompt: null,
  setAuthPrompt: (prompt) => set({ authPrompt: prompt }),
  pendingServerLink: null,
  promptServerLink: (serverUrl) =>
    set({ pendingServerLink: serverUrl, authPrompt: "server-link" }),
  clearServerLink: () => set({ pendingServerLink: null }),
  invitePrompt: null,
  clearInvitePrompt: () => {
    clearPendingInvite();
    set({ invitePrompt: null });
  },
  folderServerAsk: null,
  answerFolderServerAsk: (use) => {
    const settle = settleFolderServerAsk;
    settleFolderServerAsk = null;
    set({ folderServerAsk: null });
    settle?.(use);
  },
  inviteConfirm: null,
  answerInviteConfirm: async (join) => {
    const invite = get().inviteConfirm;
    if (!invite) return;
    if (join) {
      try {
        await get().acceptInvitation(invite.id);
      } catch (e) {
        throw new Error(
          acceptInviteFailureMessage(e, {
            inviteEmail: invite.email,
            sessionEmail: get().session?.user.email ?? null,
          }),
        );
      }
    }
    if (get().inviteConfirm?.id === invite.id) set({ inviteConfirm: null });
  },
  landingVault: false,
  newVaultPrompt: false,
  clearNewVaultPrompt: () => set({ newVaultPrompt: false }),
  startChoice: false,
  setStartChoice: (open) => set({ startChoice: open }),
  signupQuestions: false,
  setSignupQuestions: (open) => set({ signupQuestions: open }),
  turningOnSync: false,
  switchingVault: null,
  organizations: [],
  members: [],
  pendingInvitations: [],
  userInvitations: [],
  vaultVisibility: null,
  ...vaultScopedSyncReset(),
  lastSyncedAt: null,
  syncPauseDismissed: null,
  vaultPresence: [],
  voiceSpeakers: [],
  broadcasting: false,
  voiceError: null,
  itemColors: {},
  itemOrder: {},
  pendingVaultFolder: null,
  rootFrozen: false,
  billingConfig: null,
  orgBilling: null,
  myBilling: null,
  activityStatus: readActivityStatus(),
  activityStatusUntil: readActivityStatusUntil(),
  mentionSound: readMentionSound(),
  automaticItemColors: readAutomaticItemColors(null),
  propertiesMode: readPropertiesMode(),
  editorMeasure: readEditorMeasure(),
  editorFontSize: readEditorFontSize(),
  editorFont: readEditorFont(),
  lineNumbers: readLineNumbers(),
  homeSectionHidden: readHomeSectionHidden(),
  setHomeSectionHidden: (hidden) => {
    writeHomeSectionHidden(hidden);
    const state = get();
    if (hidden && state.vault) writePersonalHome(state.vault.path, null);
    set({ homeSectionHidden: hidden,
      ...(hidden ? { personalHomeDocId: null, homePickerOpen: false,
        homeLandingPending: false, homeNavigationPath: null, homeActivation: null,
        ...(state.homeNavigationPath && state.openingNotePath === state.homeNavigationPath
          ? { openingNotePath: null } : {}),
      } : {}),
    });
  },
  appearanceOverrides: readAppearanceOverrides(null),
  vaultAppearance: {},
  themeMode: "system",
  pendingTitleFocus: null,
  treeSort: readTreeSort(),
  folderSorts: {},
  memberJoined: null,

  personalPins: [],
  personalHomeDocId: null,
  homePickerOpen: false,
  homeLandingPending: false,
  homeNavigationPath: null,
  homeActivation: null,
  togglePin: async (path, isDir, scope = "personal") => {
    const vault = get().vault;
    if (!vault) return;
    const epoch = vault.epoch;
    let docId = isDir ? null : get().titles.find((t) => t.path === path)?.id ?? (await ipc.getNoteMeta(path))?.id;
    if (!sameVault(get, epoch) || (!isDir && !docId)) return;
    if (scope === "vault" && !isDir) {
      const mapping = await syncManager.registry.registerNote(path, null, docId!);
      if (!sameVault(get, epoch)) return;
      if (!mapping) throw new Error("This note has not synced yet. Try again when connected.");
      docId = mapping.docId;
    }
    if (scope === "vault" && isDir) {
      const folderId = await syncManager.registry.registerFolder(path, path.split("/").pop()!);
      if (!sameVault(get, epoch)) return;
      if (!folderId) throw new Error("This folder has not synced yet. Try again when connected.");
    }
    const item: PinnedItem = isDir ? { kind: "folder", path } : { kind: "note", docId: docId! };
    if (scope === "personal") {
      const next = togglePinned(get().personalPins, item);
      writePersonalPins(vault.path, next);
      set({ personalPins: next });
    } else {
      const orgId = get().syncEnabled ? get().session?.activeOrganizationId : null;
      if (!orgId) throw new Error("A synced vault is required");
      const res = await authManager.api.toggleVaultPin(orgId, item);
      get().receiveVaultAppearance(orgId, res.settings);
    }
  },
  setHome: async (path, scope = "personal") => {
    const vault = get().vault;
    if (!vault) return;
    const epoch = vault.epoch;
    let docId = path ? get().titles.find((t) => t.path === path)?.id ?? (await ipc.getNoteMeta(path))?.id : null;
    if (!sameVault(get, epoch) || (path && !docId)) return;
    if (scope === "vault" && path) {
      const mapping = await syncManager.registry.registerNote(path, null, docId!);
      if (!sameVault(get, epoch)) return;
      if (!mapping) throw new Error("This note has not synced yet. Try again when connected.");
      docId = mapping.docId;
      await syncManager.prepareSharedHome(docId, path, epoch);
      if (!sameVault(get, epoch)) return;
    }
    if (scope === "personal") {
      writePersonalHome(vault.path, docId ?? null);
      set({ personalHomeDocId: docId ?? null, homeActivation: null });
    } else {
      const orgId = get().syncEnabled ? get().session?.activeOrganizationId : null;
      if (!orgId) throw new Error("A synced vault is required");
      const res = await authManager.api.patchVaultAppearance(orgId, { homeDocId: docId ?? null });
      if (sameVault(get, epoch) && path) {
        // Choosing the vault Home explicitly also means using it on this device.
        writePersonalHome(vault.path, null);
        set({ personalHomeDocId: null });
      }
      get().receiveVaultAppearance(orgId, res.settings);
    }
    if (path && sameVault(get, epoch)) get().setHomeSectionHidden(false);
  },
  openHome: async (pickerIfMissing = true, fullscreen = false) => {
    if (get().homeSectionHidden) return false;
    const target = effectiveHomeNote(get());
    if (target) {
      const vault = get().vault;
      const revision = (get().homeActivation?.revision ?? 0) + 1;
      set({ homePickerOpen: false });
      await get().openNoteByPath(target.path, "home");
      // Full width is an explicit sidebar Home action, never ordinary navigation.
      // Failed/superseded opens must not change the layout of another note.
      if (fullscreen && !get().homeSectionHidden && vault && get().vault?.path === vault.path && get().vault?.epoch === vault.epoch &&
          get().openNote?.path === target.path && !get().activeVirtualTab && !get().openingNotePath) {
        set({ homeActivation: { vaultPath: vault.path, path: target.path,
          revision } });
      }
      return true;
    }
    if (pickerIfMissing) set({ homePickerOpen: true });
    return false;
  },

  setVault: (v) => {
    // Also fires from Rust's `vault-opened` event, which is the only signal some
    // opens produce — so this is where a local vault gets its scope.
    if (v) enterVaultScope(v, get().session?.activeOrganizationId ?? null);
    // A DIFFERENT folder: whatever we knew about sync belonged to the last one.
    // Only on an actual change — this fires repeatedly for the same vault, and
    // re-arming the gate then would make a click wait for a prime that has
    // already happened.
    const switched = v?.path !== get().vault?.path;
    if (switched) armSyncGate();
    // The last vault's "nothing shared with you" answer is not this one's.
    if (switched) vaultVisibility.publish(null);
    // A vault just created whose start pop-up was decided beforehand: it
    // appears WITH the pop-up, never its page first (see `prepareStartChoice`).
    const startNow = switched && v ? preparedStartFor(v.path) : null;
    if (startNow !== null && v) rememberStartDecision(v.epoch, startNow);
    set({
      ...(startNow ? { startChoice: true } : {}),
      vault: v,
      personalPins: readPersonalPins(v?.path),
      personalHomeDocId: readPersonalHome(v?.path, get().homeSectionHidden),
      homePickerOpen: false,
      ...(switched ? { homeLandingPending: true, homeActivation: null, homeNavigationPath: null } : {}),
      itemColors: readItemColors(v?.path),
      itemOrder: readItemOrder(v?.path),
      folderSorts: readFolderSorts(v?.path),
      ...(switched ? { openFolderIsSynced: null } : {}),
    });
    // Answer "does THIS folder sync?" for the open gate (see `probeFolderSync`).
    if (switched && v) probeFolderSync(get, set, v.path);
  },

  setItemColor: (path, colorId) => {
    const vault = get().vault;
    if (!vault) return;
    const next = { ...get().itemColors };
    if (colorId) next[path] = colorId;
    else delete next[path];
    // Optimistic: paint immediately and mirror to localStorage, then hand the
    // color to the server so every member and device gets it. A synced vault
    // re-publishes the authoritative map on the next pull, which corrects this
    // if the write was refused (a read-only member recoloring, say).
    writeItemColors(vault.path, next);
    set({ itemColors: next });
    void syncManager.setItemColor(path, colorId).catch(() => {
      toast("Couldn't save that color for the team", "error");
    });
  },

  /**
   * Apply the vault's server-side colors. Whole-map replacement — a color a
   * teammate cleared has no row, and merging would keep it here forever.
   *
   * The one exception is the first pull after a vault gains sync: colors set on
   * this machine while it was local are pushed up rather than thrown away.
   */
  applyVaultColors: (colors) => {
    const vault = get().vault;
    if (!vault) return;
    if (!colorsAdopted(vault.path)) {
      markColorsAdopted(vault.path);
      const orphans = Object.entries(get().itemColors).filter(([p]) => !(p in colors));
      if (orphans.length > 0) {
        colors = { ...colors, ...Object.fromEntries(orphans) };
        for (const [p, id] of orphans) {
          void syncManager.setItemColor(p, id).catch(() => {
            /* best-effort adoption — the local mirror still has it */
          });
        }
      }
    }
    writeItemColors(vault.path, colors);
    set({ itemColors: colors });
  },

  setItemOrder: (order) => {
    const vault = get().vault;
    if (!vault) return;
    writeItemOrder(vault.path, order);
    set({ itemOrder: order });
  },

  setTreeSort: (sort) => {
    // Deliberately does NOT touch `itemOrder`: the sort is the layer beneath a
    // hand-made arrangement, so switching it rearranges only what the user
    // never arranged. Unlike the vault-scoped prefs above it needs no open
    // vault — it's a device preference.
    writeTreeSort(sort);
    set({ treeSort: sort });
  },

  setFolderSort: (folderPath, sort) => {
    const vault = get().vault;
    if (!vault || !folderPath) return;
    const next = { ...get().folderSorts };
    if (sort) next[folderPath] = sort;
    else delete next[folderPath];
    writeFolderSorts(vault.path, next);
    set({ folderSorts: next });
  },

  setAutomaticItemColors: (enabled) => {
    writeAutomaticItemColors(get().session?.user.id, enabled);
    get().setAppearanceOverride("autoColors", enabled);
  },

  refreshTree: async (folders) => {
    // Lazy loading: fetch only the vault's top level, not the whole tree.
    // Folders load their children on first expand (see `loadChildren`), so
    // switching a large vault no longer ships/parses the entire node set.
    const vault = get().vault;
    const epoch = vault?.epoch;
    const current = get().tree;
    // Targeted refresh (#82): the watcher told us which files changed, so only
    // their parent folders' listings can differ. Re-list exactly those (and only
    // if they are on screen — a collapsed folder has no listing to refresh),
    // patching them into the tree in place. Every file change used to re-list
    // the root AND every expanded folder, one IPC apiece — a burst of
    // filesystem work per keystroke egest on a big tree.
    if (folders && current) {
      const loaded = new Set(loadedFolderPaths(current));
      const targets = [...folders].filter((dir) => dir === "" || loaded.has(dir));
      if (targets.length === 0) return;
      const listings = await Promise.all(
        targets.map(async (dir) => {
          try {
            return { dir, kids: await ipc.listChildren(dir, epoch) };
          } catch (e) {
            if (ipc.isVaultMismatch(e)) return { dir, kids: null };
            return { dir, kids: null }; // folder gone mid-refresh: leave it, the
            // structural batch that follows re-lists its parent
          }
        }),
      );
      if (!sameVault(get, epoch)) return;
      let next = get().tree; // re-read: another refresh may have landed meanwhile
      if (!next) return;
      for (const { dir, kids } of listings) {
        if (!kids) continue;
        const merged = mergeChildren(nodeAt(next, dir)?.children, kids);
        next = setChildrenAt(next, dir, merged);
      }
      set({ tree: next });
      return;
    }
    // Which folders were already expanded/listed. This refresh runs on every
    // `file-changed` burst and every sync registry pull — i.e. constantly while
    // you work — and rebuilding from the top level alone would drop each of
    // them back to an unloaded placeholder. That is what made the sidebar fold
    // itself up mid-edit: open a folder, click through its notes, and the
    // write-triggered refresh emptied it under you.
    const loaded = loadedFolderPaths(get().tree);
    let children: ipc.TreeNode[];
    try {
      children = await ipc.listChildren("", epoch);
    } catch (e) {
      // These reads are epoch-pinned, so a vault switch mid-read makes Rust
      // REJECT them. That is the guard working, not a failure — and several call
      // sites fire this without awaiting, where a rejection would surface as an
      // unhandled promise rejection instead of being dropped.
      if (ipc.isVaultMismatch(e)) return;
      throw e;
    }
    // A vault switch during the read would otherwise paint the old vault's
    // children under the new vault's name.
    if (!sameVault(get, epoch)) return;
    let next: ipc.TreeNode = {
      id: "",
      name: vault?.name ?? "vault",
      path: "",
      isDir: true,
      children,
      // The root's own listing IS what we just fetched; only its subfolders
      // are still placeholders (Rust marks those `childrenLoaded: false`).
      childrenLoaded: true,
    };

    // Re-list the expanded folders rather than carrying their old children
    // over: this refresh exists to show what changed on disk, and a folder the
    // user is looking at is the one most likely to have changed. A folder that
    // has since been deleted or renamed simply drops out.
    if (loaded.length > 0) {
      const listings = await Promise.all(
        loaded.map(async (path) => {
          try {
            return { path, kids: await ipc.listChildren(path, epoch) };
          } catch {
            return { path, kids: null };
          }
        }),
      );
      if (!sameVault(get, epoch)) return;
      for (const { path, kids } of listings) {
        if (kids) next = setChildrenAt(next, path, kids);
      }
    }

    set({ tree: next });
  },

  loadChildren: async (path) => {
    const epoch = get().vault?.epoch;
    let kids: ipc.TreeNode[];
    try {
      kids = await ipc.listChildren(path, epoch);
    } catch (e) {
      if (ipc.isVaultMismatch(e)) return; // the vault moved on (see refreshTree)
      throw e;
    }
    if (!sameVault(get, epoch)) return;
    set((s) => ({
      tree: s.tree ? setChildrenAt(s.tree, path, kids) : s.tree,
    }));
  },

  refreshTitles: async () => {
    const epoch = get().vault?.epoch;
    let titles: ipc.NoteTitle[];
    try {
      titles = await ipc.listNoteTitles(epoch);
    } catch (e) {
      if (ipc.isVaultMismatch(e)) return; // the vault moved on (see refreshTree)
      throw e;
    }
    if (!sameVault(get, epoch)) return;
    followLocalIndexedMoves(titles);
    set({ titles });
    if (shouldFollowSharedHome(get())) void get().openHome(false).catch((e) => console.warn("[home] update failed", e));
    if (get().homeLandingPending && !get().openNote && !get().openingNotePath && !get().activeVirtualTab) void get().openHome(false).catch((e) => console.warn("[home] landing failed", e));
    // Tags ride along with titles: both are index-derived completion sources
    // refreshed at the same moments (vault open, note create, structural
    // batches), and neither is worth its own trigger. Fire-and-forget so a
    // tag-query hiccup can never fail a title refresh.
    void get().refreshTags();
  },

  refreshTags: async () => {
    const epoch = get().vault?.epoch;
    let tags: ipc.TagCount[];
    try {
      tags = await ipc.listTags(epoch);
    } catch (e) {
      if (ipc.isVaultMismatch(e)) return; // the vault moved on (see refreshTree)
      throw e;
    }
    if (!sameVault(get, epoch)) return;
    set({ tags });
  },

  patchTitles: async (changes) => {
    const epoch = get().vault?.epoch;
    // The whole note family, not just `.md`: `index.rs` indexes all seven
    // extensions, so a renamed `.txt` whose title never reached this patch
    // would leave a stale row in the sidebar's title map until the next full
    // refresh.
    const md = changes.filter((c) => isNoteExt(c.path));
    if (md.length === 0) return;
    // A big batch asks ONCE instead of per file. `get_note_meta` takes the Rust
    // index mutex on every call, and a flat import of thousands of `.md` arrives
    // here as one debounce flush — which used to fire that many concurrent
    // invokes, all contending for the same lock the watcher's own 128-file index
    // chunks are holding. `list_note_titles` is one call, one lock acquire, and
    // above this many paths it is also less data than the patch would have been.
    if (md.length > PATCH_TITLES_MAX) {
      await get().refreshTitles();
      return;
    }
    const removed: string[] = [];
    const updates: ipc.NoteTitle[] = [];
    // Bounded, not an unbounded `Promise.all`: below the threshold above this is
    // still up to 200 lock acquisitions, and eight in flight keeps the bridge
    // busy without starving the indexer that is writing those same rows.
    await runPool(
      md,
      async (c) => {
        if (c.kind === "removed") {
          removed.push(c.path);
          return;
        }
        try {
          const meta = await ipc.getNoteMeta(c.path);
          // Not in the index (yet, or any more): nothing to show for it.
          if (!meta) removed.push(c.path);
          else updates.push({ id: meta.id, path: meta.path, title: meta.title });
        } catch {
          // Leave that row alone; the next full refresh (a structural batch or a
          // vault open) reconciles it.
        }
      },
      { concurrency: IPC_CONCURRENCY, shouldStop: () => !sameVault(get, epoch) },
    );
    if (!sameVault(get, epoch)) return;
    const next = applyTitlePatch(get().titles, updates, removed);
    followLocalIndexedMoves(next);
    if (next !== get().titles) set({ titles: next });
  },

  seedLocalVaultIfEmpty: async () => {
    // First-run welcome content for an empty, local-only vault. Reached ONLY
    // from the "New vault" flows (via `adoptOpenedVault({ seed: true })`) —
    // "Open existing" must leave the picked folder exactly as it is, empty or
    // not. When the new vault is synced, the reconcile seeds instead — so the
    // notes register on the server — hence the syncEnabled guard here.
    if (get().syncEnabled) return;
    const epoch = get().vault?.epoch;
    const tree = get().tree;
    if (!tree || !vaultIsEmpty(tree)) return;
    // Seeding writes ~20 notes; pin them all to this vault so a switch part-way
    // through can't scatter the rest into the folder the user just opened.
    const welcomePath = await seedWelcomeContent(epoch);
    if (!sameVault(get, epoch)) return;
    await get().refreshTree();
    await get().refreshTitles();
    if (!sameVault(get, epoch)) return;
    if (welcomePath) await get().openNoteByPath(welcomePath);
  },

  openWelcomeIfPresent: async () => {
    // Land a freshly signed-in user on the Welcome note — but never yank them
    // away from a note they already have open.
    if (get().openNote) return;
    const epoch = get().vault?.epoch;
    const orgId = get().syncEnabled ? get().session?.activeOrganizationId : null;
    if (orgId) await get().loadVaultAppearance(orgId);
    if (!sameVault(get, epoch) || get().openNote || get().openingNotePath) return;
    if (await get().openHome(false)) return;
    set({ homeLandingPending: false });
    const hasWelcome = get().titles.some((t) => t.path === WELCOME_NOTE_PATH);
    if (hasWelcome) await get().openNoteByPath(WELCOME_NOTE_PATH);
  },

  openNoteByPath: async (path, source) => {
    const epoch = get().vault?.epoch;
    const stillOpening = () => sameVault(get, epoch) && get().openingNotePath === path;
    // A note opened from anywhere takes the editor area back from a virtual tab.
    if (get().activeVirtualTab) set({ activeVirtualTab: null });
    // Name the note being opened before the first await. In a synced vault this
    // function makes a network call (`registerNote`) before `openNote` is set,
    // so the row stays unselected and the editor keeps showing the previous note
    // for the whole round trip — a click that visibly does nothing. The sidebar
    // row and the editor both watch this and acknowledge the click at once.
    set({ openingNotePath: path, homeLandingPending: false, homeActivation: null,
      homeNavigationPath: source === "home" ? path : null,
      ...(source === "home" ? { revealRequest: null } : {}),
    });
    try {
      // The boot paints before sync primes, so this click can land while the
      // registry holds no doc-id map. Opening a MAPPED note then means opening
      // it with no provider and seeding its CRDT from the file — the
      // pull-before-seed reversal that forks a doc (see `openGate`). The click
      // is already acknowledged above, so this wait is invisible; the timeout is
      // a belt (the prime is one local config read, not a round trip).
      if (
        planOpen({
          syncReady: syncManager.isSyncable(),
          folderIsSynced: get().openFolderIsSynced,
          authStatus: get().authStatus,
        }).action === "wait"
      ) {
        await Promise.race([syncReadyGate.promise, sleep(SYNC_GATE_MS)]);
        if (!stillOpening()) return;
        if (!syncManager.isSyncable() && get().authStatus !== "signed-out") {
          // The belt fired. Never expected: the prime is one local file read,
          // and every refusal path releases the gate explicitly. Say so, because
          // the open below is the one that can take the local-only branch.
          console.warn(
            `[sync] opened "${path}" before sync primed (waited ${SYNC_GATE_MS}ms)`,
          );
        }
      }
      const meta = await ipc.getNoteMeta(path);
      if (!stillOpening()) return; // vault switched mid-open — drop it
      const title = meta?.title ?? path.split("/").pop() ?? path;
      // Ensure the note is registered server-side BEFORE the editor opens it, so
      // its doc_id is known and the sync provider connects on first open.
      // The editor family only (md/markdown/mdx/txt). `.html` and `.canvas` are
      // note-family too and `flattenTree` already registers them on the server;
      // they just do not open through the bridge (see `isEditorNote`), so this
      // open-time registration — whose whole job is to have a doc_id before the
      // provider connects — has nothing to do for them.
      if (get().syncEnabled && isEditorNote(path)) {
        try {
          // Pass the local index doc_id so the server adopts the SAME id — the
          // editor's bridge and the sync provider must key the note identically.
          await syncManager.registry.registerNote(path, title, meta?.id);
        } catch (e) {
          console.warn("[sync] registerNote failed", e);
          if (!stillOpening()) return;
          // The note opens regardless (local-first: the text is safe on disk),
          // but it opens UNREGISTERED — no docId, so no provider connects and
          // nothing it says reaches the server. Two things keep that from being
          // silent (#80): the row stays badged unsynced (it has no mapping, and
          // the sidebar counts unmapped notes as unsynced), and the same
          // debounced registry pull a teammate's change triggers is armed here,
          // which registers the note and uploads its content when it runs.
          syncManager.handleRegistryChanged("register-failed");
          // Say so once per note. Skipped while the vault channel itself is down:
          // the connection indicator already reads "Retrying…", and a toast per
          // opened note while offline would only bury it.
          if (get().syncStatus === "synced" && !registerFailureToasted.has(path)) {
            registerFailureToasted.add(path);
            toast(
              `"${title}" couldn't be registered for sync: ${
                e instanceof Error ? e.message : String(e)
              }. It's saved on this device and will be retried.`,
              "error",
            );
          }
        }
        if (!stillOpening()) return;
      }
      // The server refused this path as one this user cannot read. Opening the
      // local bytes would show exactly what the refusal withholds, so don't.
      if (get().syncEnabled && syncManager.registry.isHiddenPath?.(path)) {
        toast(`You don't have access to "${title}".`, "error");
        return;
      }
      set((s) => ({
        openNote: { path, id: meta?.id ?? null, title },
        noteRemoved: false,
        noteRemovedSynced: false,
        // Every open gets (or keeps) a tab, in place: switching tabs re-runs
        // this path, so membership is checked rather than blindly appended, and
        // an existing tab is never moved — the highlight travels, the tabs don't.
        openTabs: s.openTabs.includes(path) ? s.openTabs : [...s.openTabs, path],
      }));
      // Home owns its shortcut; do not expand or scroll to the source file.
      if (source !== "home") get().requestReveal(path);
      // Tell teammates which note we're now viewing (drives their sidebar dots).
      // The announced id must be the SERVER doc_id — see `viewingDocId`. We hand
      // over the PATH rather than a resolved id: opening a note while the
      // post-join reconcile is still running finds no mapping yet, and a value
      // resolved here would be replayed, unchanged, for the whole session (#125).
      // The sync layer re-resolves on every announce and again when the map moves.
      syncManager.setViewing(path, meta?.id ?? null);
      await get().refreshBacklinks();
    } finally {
      // Only the newest open clears it: two quick clicks would otherwise have the
      // first one's completion cancel the second one's indicator.
      if (stillOpening()) set({ openingNotePath: null });
    }
  },

  createNoteAt: async (dir, name) => {
    if (createBlocked(get, dir)) return null;
    return finishNoteCreate(get, await ipc.createNote(dir, name));
  },

  createNoteIn: async (dir) => {
    if (createBlocked(get, dir)) return null;
    for (let i = 0; i < 50; i++) {
      const candidate = i === 0 ? "Untitled" : `Untitled ${i}`;
      let path: string;
      try {
        path = await ipc.createNote(dir, candidate);
      } catch {
        continue; // name taken → try the next one
      }
      return finishNoteCreate(get, path, { edit: true });
    }
    return null;
  },

  setPendingTitleFocus: (path) => set({ pendingTitleFocus: path }),

  requestReveal: (path, opts) => {
    set((s) => ({
      revealRequest: {
        path,
        edit: opts?.edit ?? false,
        token: (s.revealRequest?.token ?? 0) + 1,
      },
    }));
  },

  requestSettings: (tab, section) => {
    // The vault list lives in Account Settings → Vaults (2026-10-07). Signed
    // out there is no account page, so Vault Settings keeps it for local folders.
    if (tab === "vaults" && get().session) {
      get().requestAccountSettings("vaults");
      return;
    }
    set((s) => ({
      settingsRequest: { tab, section, token: (s.settingsRequest?.token ?? 0) + 1 },
      settingsDialog: "vault",
    }));
  },

  requestAccountSettings: (tab) => {
    set((s) => ({
      accountSettingsRequest: {
        tab,
        token: (s.accountSettingsRequest?.token ?? 0) + 1,
      },
      settingsDialog: "account",
    }));
  },

  requestUpgradeDialog: (opts) => {
    set((s) => ({
      upgradeDialogRequest: {
        reason: opts?.reason,
        orgId: opts?.orgId,
        token: (s.upgradeDialogRequest?.token ?? 0) + 1,
      },
    }));
  },

  clearUpgradeDialogRequest: () => set({ upgradeDialogRequest: null }),

  setRevealedPath: (path) => set({ revealedPath: path }),

  openNoteLink: async (url) => {
    const target = parseNoteLink(url);
    if (!target) return;
    const authStatus = get().authStatus;
    if (authStatus !== "signed-in") {
      // Not signed in (or the click LAUNCHED the app and initAuth is still
      // restoring the session — authStatus "unknown"). Queue the link so it
      // opens by itself the moment a session exists, and arm the landing to
      // put us in the link's vault rather than the last-used one.
      queueNoteLink(url);
      requestOpenVault(target.orgId);
      if (authStatus === "signed-out") {
        // Actually signed out: put the sign-in dialog up. "unknown" stays
        // silent — initAuth resolves it either way and consumes the queue.
        set({ authPrompt: "note-link" });
        toast("Sign in to open this shared note. It will open right after you sign in", "neutral");
      }
      return;
    }
    if (!get().organizations.some((o) => o.id === target.orgId)) {
      // The roster can simply be stale — someone shares a link the moment after
      // inviting you, which is the most likely first use of one. Re-read it
      // before refusing.
      await get().refreshVault();
    }
    if (!get().organizations.some((o) => o.id === target.orgId)) {
      // Deliberately the same message whether the vault doesn't exist or the
      // user simply isn't in it — a link must not be a way to probe which
      // vaults exist.
      toast("That note is in a vault you don't have access to", "error");
      return;
    }
    if (get().session?.activeOrganizationId !== target.orgId) {
      await get().setActiveOrganization(target.orgId);
    }
    const pendingFolder = get().pendingVaultFolder;
    if (pendingFolder?.orgId === target.orgId) {
      // The vault has no local folder on this device (the switch just landed
      // on the choose-a-folder prompt, or the landing already had). Waiting
      // here would just time out into a misleading access error — park the
      // link instead; the folder prompt's resolution (applyVaultFolder)
      // consumes it, and dismissing the prompt drops it.
      queueNoteLink(url);
      toast(
        `Choose a folder for “${pendingFolder.orgName}”. The shared note will open once it's set`,
        "neutral",
      );
      return;
    }
    // The path→docId map arrives with the registry pull, which a vault switch
    // has only just started. Wait for the note to show up rather than reporting
    // "not found" during the seconds it takes to reconcile; say what's
    // happening if it takes more than a beat.
    let progressToastId: number | null = null;
    const progressTimer = setTimeout(() => {
      const name =
        get().organizations.find((o) => o.id === target.orgId)?.name ?? "the vault";
      progressToastId = toast(`Opening shared note. Syncing “${name}”…`, "neutral");
    }, 1_000);
    const path = await waitForDocPath(target.docId, {
      isBusy: () => {
        const s = get();
        const phase = s.syncProgress?.phase;
        return (
          s.switchingVault != null ||
          phase === "registering" ||
          phase === "uploading" ||
          phase === "downloading"
        );
      },
    });
    clearTimeout(progressTimer);
    if (progressToastId != null) dismissToast(progressToastId);
    if (!path) {
      toast(
        openNoteFailureMessage({ syncEnabled: get().syncEnabled, syncStatus: get().syncStatus }),
        "error",
      );
      return;
    }
    await get().openNoteByPath(path);
  },

  openInviteLink: async (url) => {
    const link = parseInviteDeepLink(url);
    if (!link) return;
    // B5: the invite secret rides in memory until the vault opens.
    rememberInviteSecret(link.invitationId, link.secret);

    // 1. Wrong server? Park the invite and ask. A deep link must never repoint
    // this device on its own — that value decides where a password gets posted
    // (the same rule `promptServerLink` exists for). `setServerUrl` picks the
    // invite back up when the user clicks Connect.
    const sameServer =
      link.server == null ||
      normalizeServerUrl(link.server) === normalizeServerUrl(get().serverUrl);
    if (!sameServer) {
      queueInvite(link);
      get().promptServerLink(link.server!);
      return;
    }

    // 2. What is this invitation? Public route, so this works signed out — and
    // it is what lets the sign-in card name the vault instead of appearing for
    // no stated reason.
    let preview: InvitationPreview;
    try {
      preview = await authManager.api.previewInvitation(link.invitationId);
    } catch {
      // 404 (unknown id) and any other failure alike: an invitation we cannot
      // read is one the user cannot use, and an unknown id must stay
      // indistinguishable from a consumed one.
      toast(INVITE_GONE_MESSAGE, "error");
      return;
    }
    // 3. Accepted, declined, revoked or expired: the same sentence as an
    // unknown id, because to the person holding the link they are one situation
    // — and distinguishing them would leak whether an id was ever real.
    if (preview.status !== "pending") {
      toast(INVITE_GONE_MESSAGE, "error");
      return;
    }

    const authStatus = get().authStatus;
    if (authStatus === "signed-in") {
      // 4. Ask. Joining puts another vault's files on this computer and shows
      // this person to its members, so a link alone never does it.
      set({ inviteConfirm: preview });
      return;
    }

    queueInvite(link);
    if (authStatus === "signed-out") {
      // 5. Raise the dialog, carrying the preview so the card can say who
      // invited them, to what, and at which address.
      set({ invitePrompt: preview, authPrompt: "invite" });
      return;
    }
    // 6. "unknown" — the click LAUNCHED the app and `initAuth` is still
    // restoring the session. Stay silent: initAuth asks about the queued one on
    // the signed-in path and raises the prompt on the signed-out one, and guessing
    // here would either flash a sign-in card at someone who has a session or
    // accept against a session that doesn't exist yet.
  },

  refreshBacklinks: async () => {
    const note = get().openNote;
    if (!note?.id) {
      set({ backlinks: [] });
      return;
    }
    try {
      const backlinks = await ipc.getBacklinks(note.id);
      set({ backlinks });
    } catch {
      set({ backlinks: [] });
    }
  },

  setNoteRemoved: (removed, synced, docId) =>
    set(() => ({
      noteRemoved: removed,
      // "Removed for the team" only once the server ACCEPTED the delete
      // (`syncManager.wasDeletedForTeam`, then `setDeletedForTeamListener`):
      // a member's delete or move of a teammate's or a view-only note is refused
      // and put back, and the banner used to say it was removed for everyone.
      noteRemovedSynced: removed ? synced === true : false,
      noteRemovedDocId: removed ? (docId ?? null) : null,
    })),

  /**
   * A teammate moved the note we have open; the file has already moved on disk.
   *
   * Changing `openNote.path` re-runs the editor's effect, which reopens the bridge
   * at the new path under the SAME docId — and `NoteBridge.hydrate` reads the
   * persisted CRDT keyed by docId, which the file move never touched, so the
   * content is intact. Cursor position and undo history are lost; for a move
   * someone else initiated that's an acceptable trade for not forking the note.
   */
  renameNoteFile: async (oldPath, newPath) => {
    const epoch = get().vault?.epoch;
    const m = /^(.*?)(\.[^./]+)?$/.exec(newPath);
    const base = m?.[1] ?? newPath;
    const ext = m?.[2] ?? "";
    let target = newPath;
    for (let i = 1; i <= 20 && (await ipc.noteExists(target, epoch)); i++) {
      target = `${base} ${i}${ext}`;
    }
    if (await ipc.noteExists(target, epoch)) return null;
    const ok = await get().renameNoteFileExact(oldPath, target);
    return ok ? target : null;
  },

  renameNoteFileExact: async (oldPath, newPath) => {
    if (oldPath === newPath) return true;
    const epoch = get().vault?.epoch;
    // Epoch-pinned: this spans awaits, so a vault switch mid-rename must be
    // refused by Rust rather than applied to the other vault.
    await ipc.renamePath(oldPath, newPath, epoch);
    // Re-point the open note (and tabs, order, sorts) the moment the disk move
    // lands, BEFORE the server PATCH. The watcher reports the old path as
    // `removed` ~150ms later; with the PATCH still in flight the open note sat
    // on a path that no longer existed and flashed "was removed". A PATCH
    // failure only warns and keeps the disk rename, so the order is free.
    get().setItemOrder(renameInOrder(get().itemOrder, oldPath, newPath));
    {
      const sorts = renameInFolderSorts(get().folderSorts, oldPath, newPath);
      const vault = get().vault;
      if (sorts !== get().folderSorts && vault) {
        writeFolderSorts(vault.path, sorts);
        set({ folderSorts: sorts });
      }
    }
    get().followNoteRename(oldPath, newPath);
    // The registry rename is what keeps `doc_id` stable across the move.
    // Skipping it forks the note into a second server-side note at the new path.
    try {
      const res = await syncManager.registry.moveOnServer(oldPath, newPath);
      if (!res.ok && res.refused && (await syncManager.registry.revertRefusedMove(oldPath, newPath))) {
        // Refused (not the creator, view-only, …): the old name is back on
        // disk, so the open note, tabs and order follow it back too.
        get().setItemOrder(renameInOrder(get().itemOrder, newPath, oldPath));
        get().followNoteRename(newPath, oldPath);
        toast(renameRefusedMessage(oldPath, false, res.code, res.status), "error");
        await get().refreshTree();
        return false;
      }
    } catch (e) {
      console.warn("[sync] renamePath failed", oldPath, e);
    }
    await get().refreshTree();
    await get().refreshTitles();
    return true;
  },

  followNoteRenames: (moves) => {
    if (moves.length === 0) return;
    const to = new Map(moves.map((m) => [m.from, m.to] as const));
    const tabs = get().openTabs;
    const next = tabs.map((p) => to.get(p) ?? p);
    if (next.some((p, i) => p !== tabs[i])) set({ openTabs: next.filter((p, i) => next.indexOf(p) === i) });
    const open = get().openNote;
    if (!open) return;
    // By id: two notes trading paths both name the open note's path once.
    // (A path match only when no move names its id: an index id not yet healed.)
    const mine =
      (open.id ? moves.find((m) => m.docId === open.id && m.from === open.path) : undefined) ??
      (open.id && moves.some((m) => m.docId === open.id) ? undefined : moves.find((m) => m.from === open.path));
    if (mine) set({ openNote: { ...open, path: mine.to }, noteRemoved: false });
  },

  followNoteRename: (from, to) => {
    // Background tabs follow the move too, open note or not — a stale tab path
    // would reopen a file that no longer exists.
    get().remapTabs(from, to);
    const open = get().openNote;
    if (!open) return;
    if (open.path === from) {
      set({ openNote: { ...open, path: to }, noteRemoved: false });
    } else if (open.path.startsWith(from + "/")) {
      // The open note sat inside a folder that moved.
      set({ openNote: { ...open, path: to + open.path.slice(from.length) }, noteRemoved: false });
    }
  },

  closeNote: () => {
    syncManager.setViewing(null);
    set({
      openNote: null,
      backlinks: [],
      noteRemoved: false,
      noteRemovedSynced: false,
      noteRemovedByTeammate: null,
    });
  },

  closeTab: (path) => {
    const { openTabs, openNote } = get();
    const idx = openTabs.indexOf(path);
    const next = idx === -1 ? openTabs : openTabs.filter((p) => p !== path);
    if (idx !== -1) set({ openTabs: next });
    if (openNote?.path !== path) return;
    // The closed tab was on screen: land on the neighbour that slid into its
    // slot (i.e. the tab to its right; the new last one when it WAS last).
    const neighbor = next.length > 0 ? next[Math.min(Math.max(idx, 0), next.length - 1)] : null;
    if (neighbor) void get().openNoteByPath(neighbor);
    else get().closeNote();
  },

  pruneTabs: (paths) => {
    const tabs = get().openTabs;
    const gone = (p: string) => paths.some((d) => p === d || p.startsWith(d + "/"));
    const next = tabs.filter((p) => !gone(p));
    if (next.length !== tabs.length) set({ openTabs: next });
  },

  remapTabs: (from, to) => {
    const vault = get().vault;
    const pins = renamePinnedFolders(get().personalPins, from, to);
    const orgId = get().syncEnabled ? get().session?.activeOrganizationId : null;
    if (orgId) {
      const appearance = get().vaultAppearance[orgId];
      if (appearance?.pinnedItems) get().receiveVaultAppearance(orgId, { ...appearance, pinnedItems: renamePinnedFolders(appearance.pinnedItems, from, to) });
    }
    if (vault && pins.some((p, i) => p !== get().personalPins[i])) {
      writePersonalPins(vault.path, pins);
      set({ personalPins: pins });
    }
    const tabs = get().openTabs;
    const mapped = tabs.map((p) =>
      p === from ? to : p.startsWith(from + "/") ? to + p.slice(from.length) : p,
    );
    // A move onto a path that already has a tab would leave twins — keep the first.
    const seen = new Set<string>();
    const next = mapped.filter((p) => !seen.has(p) && (seen.add(p), true));
    if (next.length !== tabs.length || next.some((p, i) => p !== tabs[i])) {
      set({ openTabs: next });
    }
  },

  closeOtherTabs: (path) => {
    // No membership guard: the strip can offer this on the phantom tab it
    // renders for an open note that vault machinery dropped from the list —
    // "close others" then simply makes that note's tab real and only.
    set({ openTabs: [path] });
    // The survivor takes the screen; leaving a closed tab's note up would break
    // the strip's "active = what's on screen" rule.
    if (get().openNote?.path !== path) void get().openNoteByPath(path);
  },

  closeTabsToRight: (path) => {
    const { openTabs, openNote } = get();
    const idx = openTabs.indexOf(path);
    if (idx === -1 || idx === openTabs.length - 1) return;
    const next = openTabs.slice(0, idx + 1);
    set({ openTabs: next });
    // The active tab was among the closed: the anchor of the close is the
    // nearest survivor, so it takes the screen.
    if (openNote && !next.includes(openNote.path)) void get().openNoteByPath(path);
  },

  closeAllTabs: () => {
    set({ openTabs: [] });
    get().closeNote();
  },

  // ---- Auth ----

  initAuth: async (opts) => {
    syncManager.setStatusListener((status) => get().setSyncStatus(status));
    // The closed-app edits pass (#284) skips padlocked notes, read from the same
    // lock view the editor and sidebar use, fetched fresh (a throw = push nothing).
    syncManager.setReadOnlyPathCheck?.(async () => {
      const vaultId = syncManager.registry.vaultId;
      if (!vaultId) throw new Error("no vault");
      const overlay = await authManager.api.listVaultLocks(vaultId);
      const locks = overlay
        .filter((s) => s.permission === "locked" || s.permission === "readonly")
        .map((s) => (s.permission === "readonly" ? { ...s, permission: "locked" as const } : s));
      const lifts = overlay.filter((s) => s.permission === "edit");
      const state = get();
      // The registry's full id map, not the lazy sidebar tree: a padlock on a
      // folder nobody expanded resolved to no path and the check said "editable".
      const map = lockScopesByPath(
        state.tree,
        locks,
        state.session?.user.id,
        lifts,
        syncManager.registry.idToPathIndex(),
      );
      return (relPath) => lockBlocksCaller(map, relPath);
    });
    syncManager.setSyncPauseListener((pause) => set({ syncPause: pause }));
    syncManager.setVaultStatusListener((status) => {
      set(status === "synced"
        ? { vaultSyncStatus: status, vaultReadySeen: true }
        : { vaultSyncStatus: status === "idle" ? "offline" : status });
      // Home/pins can change while disconnected without any file changing:
      // the store subscription at the foot of this file refetches the vault's
      // look on every change to "synced" (this `set` is what it reacts to). A
      // second fetch from here made every connect ask twice.
    });
    // The server refused our session at token mint and a fresh session check
    // agreed it is gone (`sync/sessionGuard.ts`). Fires at most once per
    // session — this is what makes an expiry mid-run visible NOW instead of at
    // the next launch (#145).
    syncManager.setSessionRejectedListener(() => get().handleSessionExpired());
    syncManager.setActivityListeners({
      onPending: (pending) => get().setSyncPending(pending),
      onFlushed: () => get().markSynced(),
    });
    // A teammate's folder/note change has been pulled into the registry — reflect
    // it in the sidebar tree + title index live.
    // The root-freeze latch rides the same signal the server already sends
    // when it changes, so a teammate flipping it reaches this app live; the
    // look follows folder renames (pinned folders). See REGISTRY_SERVER_QUIET_MS.
    let serverReadTimer: ReturnType<typeof setTimeout> | null = null;
    let serverReadOwedSince = 0;
    let serverReadAt = -Infinity;
    const runServerReads = () => {
      serverReadAt = Date.now();
      serverReadOwedSince = 0;
      void get().refreshVaultSettings();
      const orgId = get().syncEnabled ? get().session?.activeOrganizationId : null;
      if (orgId) void get().loadVaultAppearance(orgId);
    };
    const serverReads = () => {
      const now = Date.now();
      if (!serverReadTimer && now - serverReadAt >= REGISTRY_SERVER_QUIET_MS) {
        runServerReads();
        return;
      }
      if (!serverReadOwedSince) serverReadOwedSince = now;
      if (serverReadTimer) clearTimeout(serverReadTimer);
      const wait = Math.min(REGISTRY_SERVER_QUIET_MS, Math.max(0, serverReadOwedSince + REGISTRY_SERVER_MAX_WAIT_MS - now));
      serverReadTimer = setTimeout(() => {
        serverReadTimer = null;
        runServerReads();
      }, wait);
    };
    const onRegistryChanged = () => {
      void get().refreshTree();
      void get().refreshTitles();
      serverReads();
    };
    // The first signal runs at once; signals in the next REGISTRY_REFRESH_GAP_MS
    // share ONE more run when it ends. A teammate's burst of small notes
    // signals once per note as each file lands: 20 notes were 20 whole
    // sidebar and title reads and 40 requests on every other computer.
    let registryRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    let registryRefreshOwed = false;
    syncManager.setRegistryListener(() => {
      if (registryRefreshTimer) {
        registryRefreshOwed = true;
        return;
      }
      onRegistryChanged();
      const arm = () => {
        registryRefreshTimer = setTimeout(() => {
          registryRefreshTimer = null;
          if (!registryRefreshOwed) return;
          registryRefreshOwed = false;
          onRegistryChanged();
          arm();
        }, REGISTRY_REFRESH_GAP_MS);
      };
      arm();
    });
    // The freeze switch moves no note or folder, so the listener above never
    // fired for it: other computers kept the old setting until a restart.
    syncManager.setVaultSettingsListener?.(() => void get().refreshVaultSettings());
    // A teammate changed shares (lock/unlock, grant/revoke). Fresh lock
    // knowledge is what lets the editor open a just-locked note read-only from
    // its very first frame instead of an HTTP round trip in.
    syncManager.setAclListener(() => {
      void get().refreshLocks();
    });
    syncManager.setDeletedForTeamListener((docId) => {
      const s = get();
      if (s.noteRemoved && s.noteRemovedDocId === docId) set({ noteRemovedSynced: true });
    });
    // A teammate renamed/moved or deleted a note we have on disk, and the registry
    // has just applied that to the file. The open editor's bridge was destroyed
    // before the move, so the view MUST be re-pointed or closed — leaving
    // CodeMirror bound to a destroyed Y.Doc throws on the next keystroke.
    syncManager.setInboundListeners({
      onNotePathChanged: (_docId, from, to) => get().followNoteRename(from, to),
      onNotePathsChanged: (moves) => get().followNoteRenames(moves),
      // Notes that became readable since the previous pull (a grant).
      onAccessGranted: ({ count, paths }) => {
        const ev: AccessEvent = {
          kind: "granted",
          at: Date.now(),
          vaultId: syncManager.registry.vaultId ?? null,
          count,
          paths,
        };
        set({ accessEvents: [...get().accessEvents, ev].slice(-ACCESS_EVENTS_MAX) });
      },
      onNoteRemoved: (docId, path, trashedTo, reason) => {
        if (reason === "revoked") {
          const ev: AccessEvent = {
            kind: "removed",
            at: Date.now(),
            vaultId: syncManager.registry.vaultId ?? null,
            docId,
            path,
            ...(syncManager.registry.isSelfRevocation(docId, path) ? { self: true } : {}),
          };
          set({ accessEvents: [...get().accessEvents, ev].slice(-ACCESS_EVENTS_MAX) });
        }
        get().pruneTabs([path]);
        const open = get().openNote;
        if (open && (open.path === path || open.path.startsWith(path + "/"))) {
          get().closeNote();
          set({ noteRemovedByTeammate: { reason, trashedTo } });
        }
      },
    });
    // The vault's sync rules changed (#401): the sidebar re-lists, and a note
    // they now hide closes (its file stays on disk; it just stops syncing).
    syncManager.setSyncRulesListeners({
      onApplied: () => {
        void get().refreshTree();
        void get().refreshTitles();
        const open = get().openNote;
        if (open && syncManager.registry.isExcludedPath(open.path)) get().closeNote();
      },
      onNoteParked: (_docId, path) => {
        get().pruneTabs([path]);
        if (get().openNote?.path === path) get().closeNote();
      },
    });
    // A teammate joined the vault — refresh the roster live (no reload) and
    // celebrate. Fires for everyone already connected; the joiner celebrates
    // locally in joinVault/acceptInvitation (they connect after the push).
    // This user lost membership of the vault (removed, or left on another
    // device). Only our own userId counts; the action re-checks the org list.
    syncManager.setMemberRemovedListener((change) => {
      if (!frameTargetsMe(change.userId, get().session?.user.id)) return;
      void get()
        .handleMembershipLost(change.orgId, change.reason)
        .catch((e: unknown) => console.warn("[vault] membership-lost cleanup failed", e));
    });
    syncManager.setMemberJoinedListener((name) => {
      void get().refreshVault();
      // Re-announce so the newcomer sees who is already here. Their own first
      // announce asks everyone to reply, but nothing made us speak up if that
      // round was missed, and the roster has no other way to converge.
      syncManager.announcePresence();
      get().celebrateMemberJoined(name);
    });
    // The open vault was renamed or got a new icon on another device (#306):
    // patch it in place; with nothing usable in the frame, re-list.
    // Vault appearance defaults changed on another device: same live path as
    // the vault's name/icon (#306), keyed by the frame's org.
    syncManager.setAppearanceChangedListener((change) => {
      const orgId = change.orgId ?? get().session?.activeOrganizationId ?? null;
      if (orgId) get().receiveVaultAppearance(orgId, change.settings);
    });
    syncManager.setOrgChangedListener((change) => {
      const orgId = get().session?.activeOrganizationId ?? null;
      const hasFields = change.name !== undefined || change.logo !== undefined;
      if (!orgId || !hasFields || !get().organizations.some((o) => o.id === orgId)) {
        void get().refreshVault();
        return;
      }
      set({
        organizations: get().organizations.map((o) =>
          o.id === orgId
            ? {
                ...o,
                ...(change.name !== undefined ? { name: change.name } : {}),
                ...(change.logo !== undefined ? { logo: change.logo } : {}),
              }
            : o,
        ),
      });
    });
    // Live sidebar presence — the vault channel tells us which teammate is
    // viewing which note; mirror the roster into the store for FileTree.
    syncManager.setVaultPresenceListener((peers) => set({ vaultPresence: peers }));
    // Who's talking right now. Nothing is stored — this list empties itself as
    // each transmission finishes playing.
    syncManager.setVoiceListener((speaking) => set({ voiceSpeakers: speaking }));
    // Bulk-sync progress for the open vault. Both of these are already throttled
    // (~10 emissions/second) and batched by `SyncProgressReporter`, so a 500-note
    // run costs ~10 store writes per second rather than one per note.
    syncManager.setSyncProgressListener((progress) => get().setSyncProgress(progress));
    syncManager.setDocStateListener((patch) => get().patchDocSyncState(patch));
    // The same signal for files: the attachment mirror speaks once per pass and
    // once per upload, which is orders of magnitude quieter than the note run.
    syncManager.setFileStateListener((states) => get().setFileSyncState(states));
    // Optional chaining keeps narrow test/legacy manager shims compatible;
    // the production manager always exposes this listener.
    syncManager.setAttachmentEntitlementListener?.((blocked) =>
      get().setAttachmentSyncBlocked(blocked),
    );
    syncManager.setBigFilesListener?.((counts) =>
      set({ bigFiles: counts.up.total + counts.down.total > 0 ? counts : null }),
    );
    // The vault folder moved, a bulk delete is waiting, or the closed-app notice
    // (#221). Optional for the same narrow-shim reason as the line above.
    syncManager.setStructureNoticeListener?.((notice) => get().applyStructureNotice(notice));
    // The path→docId index the sidebar needs to attach a docId-keyed sync state
    // to a path-keyed row. Coalesced by SyncManager on the same ~10/second budget.
    syncManager.setRegistryMapListener((map) => get().setDocIdByPath(map));
    // Who last edited each note, from the same registry pull — drives the
    // "edited by" tag on sidebar rows. Replaced wholesale, never merged: a note
    // can lose its stamp (restored from a checkpoint, access revoked).
    syncManager.setNoteMetaListener((meta) => set({ noteLastEdited: meta }));
    // Folder/note colors, from the same pull — a vault-wide fact, so the whole
    // team sees the arrangement one person set up.
    syncManager.setColorListener((colors) => get().applyVaultColors(colors));
    // This whole restore is detached from the launch, so every `set()` past an
    // await is gated: a sign-out (or a sign-in as someone else) that happens
    // while we are still restoring OWNS the resulting state, and this call must
    // drop its remaining work rather than re-land the old session on top.
    let gen = ++authInitGen;
    const superseded = () => authInitGen !== gen;
    try {
      const session = await (opts?.session ?? authManager.init());
      perf.mark("auth-resolved");
      if (superseded()) return;
      set({ serverUrl: authManager.getServerUrl() });
      if (session) {
        clearAuthRetry(true);
        set({ session, authStatus: "signed-in", authError: null, authOffline: false });
        // Seamless keys F at launch: a remembered password refreshes the
        // account key's password wrap (or unlocks it). Background; never blocks.
        void launchPasswordUnlock(authManager.getServerUrl(), session.user.id, session.user.email);
        // Independent of each other: the vault roster + invitations, and the
        // billing feature flag. Serial, these were two round trips in front of
        // the landing for no reason.
        // The landing needs the vault LIST and nothing else from these two: the
        // member roster, both invitation lists and the billing flag are panel
        // data that no part of getting a vault on screen reads. Awaiting them
        // here is what put four round trips between sign-in and the first byte
        // of sync. `refreshVault` resolves once `organizations` is set.
        await Promise.all([
          get().refreshVault({ rosterInBackground: true }),
          get().refreshBillingConfig(),
        ]);
        if (superseded()) return;
        // An invitation link may have LAUNCHED the app too, and the vault it
        // names is where the user must land — so the ordinary landing is
        // skipped while one is queued (landing elsewhere first would bind a
        // folder and reconcile a vault nobody asked for, then do it again).
        // A FAILED accept falls back to it rather than stranding the user.
        const joined = peekPendingInvite(authManager.getServerUrl()) != null && (await consumeQueuedInvite(get, set));
        // `acceptInvitation` claims the generation itself (it re-reads the
        // session and switches the active vault). That claim is OURS — this
        // restore is what delegated to it — so adopt it instead of reading our
        // own delegate as a supersession and abandoning the rest of the boot.
        gen = authInitGen;
        // Seat usage + plan feed the billing panel only — nothing about getting
        // a vault on screen waits for them. (It reads `billingConfig`, so it has
        // to follow the pair above.)
        void get().refreshOrgBilling();
        if (!joined) await landInLastVault(get);
        if (superseded()) return;
        // A share link may have LAUNCHED the app: its deep-link replay raced
        // this restore while authStatus was still "unknown" and got queued.
        await consumeQueuedNoteLink(get);
      } else {
        if (superseded()) return;
        const offline = authManager.waitingForServer;
        set({ session: null, authStatus: "signed-out", authOffline: offline });
        if (offline) scheduleAuthRetry(get);
        // Signed out: no note will ever get a provider, so nothing is waiting
        // for (see the open gate in `openNoteByPath`).
        resolveSyncGate();
        if (peekPendingInvite(authManager.getServerUrl())) await promptSignInForQueuedInvite(set);
        else if (hasPendingNoteLink()) promptSignInForQueuedLink(set);
      }
    } catch (e) {
      if (superseded()) return;
      const offline = authManager.waitingForServer;
      set({ authStatus: "signed-out", authError: errMsg(e), authOffline: offline });
      if (offline) scheduleAuthRetry(get);
      resolveSyncGate();
      if (peekPendingInvite(authManager.getServerUrl())) await promptSignInForQueuedInvite(set);
      else if (hasPendingNoteLink()) promptSignInForQueuedLink(set);
    }
  },

  signIn: async (email, password) => {
    set({ authError: null });
    // This flow owns the session from here: a detached `initAuth` still
    // restoring the previous one must not land its state on top of ours.
    ++authInitGen;
    const server = authManager.getServerUrl();
    try {
      await authManager.signIn({ email, password });
      const session = await authManager.currentSession();
      if (authManager.getServerUrl() !== server) throw new Error(SERVER_CHANGED_MESSAGE);
      // Seamless keys F: the password unlocks this account's key before any
      // vault opens (so a new computer needs no approval). Bounded; any
      // failure falls back to one-click approval and never blocks sign-in.
      if (session) {
        // A good manual password: launch-time unlock may run again.
        allowLaunchUnlock(server, session.user.id);
        await passwordUnlockBounded(server, session.user.id, password);
        if (authManager.getServerUrl() !== server) throw new Error(SERVER_CHANGED_MESSAGE);
      }
      set({ session, authStatus: session ? "signed-in" : "signed-out", authOffline: false });
      if (session) {
        await get().refreshVault();
        await get().refreshBillingConfig();
        // An invitation waiting on this sign-in owns the landing: its vault is
        // the one the user is joining. Only a failed accept falls through to
        // the ordinary landing (below), so an email mismatch still leaves them
        // somewhere usable with the reason on screen.
        const joined = peekPendingInvite(authManager.getServerUrl()) != null && (await consumeQueuedInvite(get, set));
        if (!joined) {
          // Open the vault they last used, rather than making them pick one — and
          // if the account has none yet, make one. Signing in never dead-ends back
          // on the welcome screen.
          await landInLastVault(get);
        }
        await get().refreshOrgBilling();
        if (!joined) await get().openWelcomeIfPresent();
        // A shared link queued while signed out supersedes Welcome — the
        // landing already switched into its vault via requestOpenVault.
        await consumeQueuedNoteLink(get);
        await consumeTurnOnSyncAfterAuth(get, joined);
      }
    } catch (e) {
      set({ authError: errMsg(e) });
      throw e;
    }
  },

  signInWithProvider: async (provider) => {
    set({ authError: null });
    // This flow owns the session from here: a detached `initAuth` still
    // restoring the previous one must not land its state on top of ours.
    ++authInitGen;
    // Errors (incl. the loopback timeout on an abandoned flow) propagate to the
    // caller, which decides whether to surface them — a cancelled/superseded flow
    // must NOT flash a late error. See AuthDialog.socialSignIn.
    await authManager.signInWithProvider(provider);
    const session = await authManager.currentSession();
    set({ session, authStatus: session ? "signed-in" : "signed-out", authOffline: false });
    if (session) {
      await get().refreshVault();
      await get().refreshBillingConfig();
      // Same as email sign-in: a queued invitation owns the landing, otherwise
      // land in a vault, creating the first one if the account has none.
      const joined = peekPendingInvite(authManager.getServerUrl()) != null && (await consumeQueuedInvite(get, set));
      if (!joined) await landInLastVault(get);
      await get().refreshOrgBilling();
      if (!joined) await get().openWelcomeIfPresent();
      await consumeQueuedNoteLink(get);
      await consumeTurnOnSyncAfterAuth(get, joined);
      // One button signs in and signs up here, so a new account is told by age.
      if (!joined && !joiningWithCode && isNewAccount(session.user.createdAt)) {
        set({ signupQuestions: true });
      }
    }
  },

  signUp: async (name, email, password) => {
    set({ authError: null });
    // This flow owns the session from here: a detached `initAuth` still
    // restoring the previous one must not land its state on top of ours.
    ++authInitGen;
    const server = authManager.getServerUrl();
    try {
      await authManager.signUp({ name, email, password });
      const session = await authManager.currentSession();
      if (authManager.getServerUrl() !== server) throw new Error(SERVER_CHANGED_MESSAGE);
      // As on sign-in: a brand-new account has no account key yet, so this
      // holds the unlock key and the first key run writes the password wrap.
      // Without it a new solo owner's first vault waited unencrypted (the
      // conversion safety rule saw no way back) until a later sign-in.
      if (session) {
        allowLaunchUnlock(server, session.user.id);
        await passwordUnlockBounded(server, session.user.id, password);
        if (authManager.getServerUrl() !== server) throw new Error(SERVER_CHANGED_MESSAGE);
      }
      set({ session, authStatus: session ? "signed-in" : "signed-out", authOffline: false });
      if (session) {
        await get().refreshVault();
        await get().refreshBillingConfig();
        // The commonest invite case by far: the invitee had no account, so they
        // sign UP from the invite card. Accepting is the landing — and it also
        // stops `landInLastVault` from inventing a private "My Vault" first,
        // which is what made joining a team look like starting alone.
        const joined = peekPendingInvite(authManager.getServerUrl()) != null && (await consumeQueuedInvite(get, set));
        if (!joined) {
          // A brand-new account has nothing to restore, so this is what actually
          // creates their first vault and opens it. Sign-up used to skip landing
          // entirely, which is why signing up from the welcome screen returned you
          // to the welcome screen.
          await landInLastVault(get);
        }
        await get().refreshOrgBilling();
        if (!joined) await get().openWelcomeIfPresent();
        await consumeQueuedNoteLink(get);
        await consumeTurnOnSyncAfterAuth(get, joined);
        // A brand-new account with nothing open lands on the welcome screen
        // (the landing never invents a vault). Push it straight to naming its
        // first one; a join-with-code sign-up is waiting for its code instead.
        if (!joined && !joiningWithCode && !get().vault && get().organizations.length === 0) {
          set({ newVaultPrompt: true });
        }
        if (!joined && !joiningWithCode) set({ signupQuestions: true });
        // The dialog closes the instant the session lands, so this is the only
        // place the person hears that a confirmation email went out. Raised
        // AFTER landing, because <Toasts /> only mounts once a vault is open —
        // raised earlier it would tick down unseen. Only when the server can
        // send email at all; otherwise nothing was sent and there is nothing to
        // say.
        const methods = await authManager.api.getAuthMethods();
        if (methods.passwordReset && session.user.emailVerified === false) {
          toast(
            `Account created. We sent a confirmation email to ${session.user.email}. Click its link to confirm your address.`,
            "neutral",
          );
        }
      }
    } catch (e) {
      set({ authError: errMsg(e) });
      throw e;
    }
  },

  signOut: async () => {
    // This flow owns the session from here: a detached `initAuth` still
    // restoring the previous one must not land its state on top of ours.
    ++authInitGen;
    // Flush any debounced local write first so tearing down the view can't drop
    // an in-flight edit (the .md files stay on disk regardless of the account).
    try {
      await bridgeManager.currentBridge()?.flushEgest();
    } catch (err) {
      console.error("flush before sign-out failed", err);
    }
    // Retire the vault scope BEFORE the session goes away, so nothing tries to
    // reconcile/pull with a token that is about to be revoked.
    leaveVaultSync();
    await authManager.signOut();
    // Vault keys belong to the account: drop every in-memory copy.
    resetVaultKeySessions();
    clearVaultKeyCache();
    // A queued shared link belongs to the account that clicked it.
    clearPendingNoteLink();
    // Ditto a queued invitation and the card describing it: an invitation is
    // addressed to ONE email, so carrying it across a sign-out would offer it
    // to whoever signs in next — and get a recipient-mismatch error for it.
    clearPendingInvite();
    set(signedOutLanding(true));
    // Welcome is now the state a reload should restore (same rule as
    // closeLocalVault) — don't let the launch reopen undo the sign-out landing.
    void ipc.clearLastVault().catch(() => {
  /* best-effort — worst case the next launch reopens the vault */
});
  },

  keepOpenVaultAfterAccountDeleted: async (deletedOrgIds) => {
    const vault = get().vault;
    const orgId = get().session?.activeOrganizationId ?? null;
    if (!vault || !orgId || !deletedOrgIds.includes(orgId)) return;
    try {
      await bridgeManager.currentBridge()?.flushEgest();
    } catch (err) {
      console.error("flush before keeping the vault local failed", err);
    }
    leaveVaultSync();
    await clearVaultStamp(vault, orgId);
    forgetOrgVault(orgId);
    forgetLastVault(orgId);
    set({ ...vaultScopedSyncReset(), openFolderIsSynced: false });
  },

  handleSessionExpired: () => {
    // Nothing to drop: already signed out, or a sign-out landed first.
    if (get().authStatus !== "signed-in" && !get().session) return;
    // This flow owns the session from here: a detached `initAuth` still
    // restoring the previous one must not land it back on top of ours.
    const gen = ++authInitGen;
    // Stop minting. Every provider (the open note's, the uploader's, the vault
    // channel's) would otherwise keep retrying a token the server will refuse
    // for as long as the app stays open — the loop guard the guard's own latch
    // cannot supply, because it only silences the REPORT.
    leaveVaultSync();
    console.warn("[auth] server refused the session — signing out locally");
    set({ session: null, authStatus: "signed-out", authOffline: false, syncEnabled: false });
    // No note will ever get a provider now, so nothing may wait on one.
    resolveSyncGate();
    // Then land where a sign-out lands (another computer signed this one out,
    // or the session ended): the vault list keeps only local vaults, and an
    // open synced vault closes (a local one stays open). Its notes stay on
    // disk; an edit still in the editor is written out first.
    const closeVault = get().openFolderIsSynced !== false;
    void (async () => {
      try {
        await bridgeManager.currentBridge()?.flushEgest();
      } catch (err) {
        console.error("flush after the session ended failed", err);
      }
      // A sign-in that started meanwhile owns the state now.
      if (authInitGen !== gen) return;
      resetVaultKeySessions();
      clearVaultKeyCache();
      clearPendingNoteLink();
      clearPendingInvite();
      set(signedOutLanding(closeVault));
      if (closeVault) {
        void ipc.clearLastVault().catch(() => {
          /* best-effort — worst case the next launch reopens the vault */
        });
      }
    })();
  },

  landAfterAuth: async () => {
    // Callers reach here only after disarming whatever suppressed the landing
    // in the first place — otherwise planLanding still answers "nothing".
    await landInLastVault(get);
    await get().openWelcomeIfPresent();
    await consumeQueuedNoteLink(get);
  },

  setServerUrl: async (url) => {
    set({ authError: null });
    // This flow owns the session from here: a detached `initAuth` still
    // restoring the previous one must not land its state on top of ours.
    const gen = ++authInitGen;
    const previousUrl = get().serverUrl;
    const switching = normalizeServerUrl(url) !== normalizeServerUrl(previousUrl);
    // Team skills sync reads the shared API client, which moves to the new
    // server below before App's effect can stop it: hold it first, or a run
    // would plan the new server's manifest against the old server's markers.
    // A switch that lands restarts it for the new server; otherwise resume.
    const resumeSkills = pauseSkillsSync();
    let landed = false;
    try {
      // Persist pending edits before closing the old vault. A failed flush aborts
      // the switch so the editor still owns the unsaved buffer.
      await bridgeManager.currentBridge()?.flushEgest();
      if (authInitGen !== gen) return false;
      const wasSyncing = get().syncEnabled;
      // Stop syncing with the old server before the address changes. The folder
      // itself stays open until the new address is adopted, so a switch that
      // fails (the address could not be saved) falls back to it intact.
      leaveVaultSync();
      set({ syncEnabled: false });
      // Vault keys are per server: drop every in-memory copy before switching.
      resetVaultKeySessions();
      clearVaultKeyCache();
      let session: SessionInfo | null;
      try {
        // Clears the old bearer before exposing the new base URL.
        session = await authManager.setServerUrl(url);
      } catch (e) {
        if (authInitGen === gen) await recoverFromFailedServerSwitch(get, set, previousUrl, wasSyncing);
        throw e;
      }
      if (switching) {
        forgetServerRequirement();
        // The client now talks to the new server: the old folder and its
        // vault/billing state belong to the previous one, even if another flow
        // has taken over the session meanwhile.
        get().closeLocalVault();
        set({
          organizations: [], members: [], pendingInvitations: [], userInvitations: [],
          billingConfig: null, orgBilling: null, myBilling: null,
        });
      }
      if (authInitGen !== gen) return false;
      set({
        serverUrl: authManager.getServerUrl(),
        session,
        authStatus: session ? "signed-in" : "signed-out",
        authOffline: !session && authManager.waitingForServer,
      });
      if (!session && authManager.waitingForServer) scheduleAuthRetry(get);
      if (session) {
        await get().refreshVault();
        await get().refreshBillingConfig();
        await get().refreshOrgBilling();
        // The previous folder belongs to the old server. The vault picker opens
        // a destination vault explicitly instead of reconciling that folder here.
        if (!switching) await get().enableSyncForVault();
        // An invitation link that named THIS server parked itself here waiting
        // for the user's Connect click (`openInviteLink` step 2). The click has
        // landed, so pick it back up — otherwise confirming the server silently
        // drops the invitation that asked for it.
        if (peekPendingInvite(authManager.getServerUrl())) await consumeQueuedInvite(get, set);
      } else {
        cancelSyncEnableRetry();
        syncManager.disable();
        set({ syncEnabled: false, billingConfig: null, orgBilling: null, myBilling: null });
        // Same invitation, no session on the new server: raise the sign-in card
        // for it rather than leaving the queue to be discovered by the next
        // unrelated sign-in.
        if (peekPendingInvite(authManager.getServerUrl())) await promptSignInForQueuedInvite(set);
      }
      landed = true;
      return true;
    } finally {
      if (!(landed && switching)) resumeSkills();
    }
  },

  updateProfile: (patch) => {
    // One save at a time: a picture-only save carries the current name (for
    // older servers, #462), so it is built only after an earlier name save
    // landed and the session was re-read, or it would undo the rename.
    const run = profileSaves.then(async () => {
      await authManager.api.updateUser(profileUpdateBody(patch, get().session?.user.name));
      // Better Auth's update-user returns a status flag, not the user — re-fetch
      // the session so the store (and every avatar/name in the UI) updates.
      const session = await authManager.currentSession();
      set({ session });
    });
    profileSaves = run.catch(() => {});
    return run;
  },

  setActivityStatus: (status, until = null) => {
    writeActivityStatus(status, until);
    set({ activityStatus: status, activityStatusUntil: until });
    scheduleStatusClear(until);
    // Re-broadcast immediately on any live note presence.
    syncManager.setPresenceStatus(status);
  },

  setMentionSound: (enabled) => {
    writeMentionSound(enabled);
    set({ mentionSound: enabled });
  },

  // The personal setters now record an OVERRIDE; the effective field follows
  // through applyAppearance. The legacy per-key writes stay so an older build
  // opened on this device still sees the choice.
  setPropertiesMode: (mode) => {
    writePropertiesMode(mode);
    get().setAppearanceOverride("properties", mode);
  },

  setEditorMeasure: (measure) => {
    writeEditorMeasure(measure);
    get().setAppearanceOverride("contentWidth", measure);
  },
  setEditorFontSize: (px) => {
    writeEditorFontSize(px);
    get().setAppearanceOverride("textSize", px);
  },
  setEditorFont: (font) => {
    writeEditorFont(font);
    applyEditorFont(font);
    set({ editorFont: font });
  },

  setLineNumbers: (on) => {
    writeLineNumbers(on);
    get().setAppearanceOverride("lineNumbers", on);
  },

  setAppearanceOverride: (key, value) => {
    const next = withAppearance(get().appearanceOverrides, key, value);
    writeAppearanceOverrides(next);
    set({ appearanceOverrides: next });
    get().applyAppearance();
  },

  applyAppearance: () => {
    const st = get();
    // Only the OPEN vault's defaults apply: a theme set by a vault you left
    // must not follow you into a local vault or a different team.
    const orgId = st.vault && st.syncEnabled ? (st.session?.activeOrganizationId ?? null) : null;
    const eff = effectiveAppearance(st.appearanceOverrides, orgId ? st.vaultAppearance[orgId] : null, {
      ...APPEARANCE_DEFAULTS,
      contentWidth: defaultContentWidth(),
    });
    applyEditorFontSize(eff.textSize);
    applyEffectiveTheme(eff.theme);
    const patch = {
      themeMode: eff.theme,
      automaticItemColors: eff.autoColors,
      editorMeasure: eff.contentWidth,
      editorFontSize: eff.textSize,
      lineNumbers: eff.lineNumbers,
      propertiesMode: eff.properties,
    };
    if (
      (Object.keys(patch) as Array<keyof typeof patch>).some((k) => st[k] !== patch[k])
    ) {
      set(patch);
    }
  },

  loadVaultAppearance: async (orgId) => {
    const before = get().vaultAppearance[orgId];
    try {
      const res = await authManager.api.getVaultAppearance(orgId);
      // A live frame or local save arriving during this GET owns the cache.
      if (get().vaultAppearance[orgId] === before) get().receiveVaultAppearance(orgId, res.settings);
    } catch {
      // Older server (404) or offline: the vault simply sets nothing we know of.
    }
  },

  saveVaultAppearance: async (orgId, settings) => {
    const prev = get().vaultAppearance[orgId] ?? {};
    const look = Object.fromEntries(APPEARANCE_KEYS.filter((key) => settings[key] !== undefined).map((key) => [key, settings[key]])) as AppearanceSettings;
    settings = { ...prev, ...look };
    get().receiveVaultAppearance(orgId, settings);
    try {
      const res = await authManager.api.patchVaultAppearance(orgId, look);
      // A later local save may have landed meanwhile; only adopt the answer
      // if nothing newer replaced what we sent.
      if (APPEARANCE_KEYS.every((key) => get().vaultAppearance[orgId]?.[key] === settings[key])) {
        get().receiveVaultAppearance(orgId, res.settings);
      }
    } catch (e) {
      const current = get().vaultAppearance[orgId] ?? {};
      if (APPEARANCE_KEYS.every((key) => current[key] === settings[key])) {
        get().receiveVaultAppearance(orgId, { ...current, ...Object.fromEntries(APPEARANCE_KEYS.map((key) => [key, prev[key]])) });
      }
      throw e;
    }
  },

  receiveVaultAppearance: (orgId, settings) => {
    const previous = get().vaultAppearance[orgId];
    const navigationChanged = previous?.homeDocId !== settings.homeDocId ||
      JSON.stringify(previous?.pinnedItems ?? []) !== JSON.stringify(settings.pinnedItems ?? []);
    set({ vaultAppearance: { ...get().vaultAppearance, [orgId]: settings },
      ...(get().vaultAppearance[orgId]?.homeDocId !== settings.homeDocId ? { homeActivation: null } : {}) });
    get().applyAppearance();
    if (get().syncEnabled && get().session?.activeOrganizationId === orgId) {
      // The preference frame may beat the referenced file's materialization.
      // Refresh its normal registry/index path; keep the saved reference until
      // readable content arrives instead of requiring a restart to find it.
      const ids = new Set(get().titles.map((note) => note.id));
      const missingHome = settings.homeDocId && !ids.has(settings.homeDocId);
      const missingPin = settings.pinnedItems?.some((pin) => pin.kind === "note"
        ? !ids.has(pin.docId) : !get().tree || !nodeAt(get().tree!, pin.path));
      if (navigationChanged && (missingHome || missingPin)) {
        syncManager.handleRegistryChanged("shared-navigation");
        void get().refreshTitles().catch((e) => console.warn("[home] index refresh failed", e));
        void get().refreshTree().catch((e) => console.warn("[home] tree refresh failed", e));
      }
      if (shouldFollowSharedHome(get())) void get().openHome(false).catch((e) => console.warn("[home] update failed", e));
    }
    if (get().homeLandingPending && !get().openNote && !get().openingNotePath && !get().activeVirtualTab) void get().openHome(false).catch((e) => console.warn("[home] landing failed", e));
  },

  startBroadcast: async () => {
    // Re-entrancy guard: key repeat fires press events continuously while held,
    // and a second capture would open the mic twice and double every chunk.
    if (get().broadcasting || activeBroadcast) return;
    // Deliberately NOT gated on the channel being up. Talking to an empty (or
    // disconnected) vault is a no-op, not an error, and refusing to open the mic
    // would make the button feel broken exactly when someone wants to speak.
    set({ broadcasting: true, voiceError: null });
    try {
      activeBroadcast = await syncManager.startBroadcast();
    } catch (err) {
      activeBroadcast = null;
      set({
        broadcasting: false,
        voiceError:
          err instanceof MicPermissionError && err.denied
            ? "Microphone access is blocked. Enable it in your system settings."
            : "Couldn't open the microphone.",
      });
      return;
    }
    // Released before the mic finished opening — don't leave it live.
    if (!get().broadcasting) await get().stopBroadcast();
  },

  stopBroadcast: async () => {
    const handle = activeBroadcast;
    activeBroadcast = null;
    set({ broadcasting: false });
    if (handle) await handle.stop().catch(() => {});
  },

  clearVoiceError: () => set({ voiceError: null }),

  celebrateMemberJoined: (name) => {
    const who = name?.trim() || "A new teammate";
    set({ memberJoined: { name: who, at: Date.now() } });
    // Reuse the app's sound preference so a muted user stays muted.
    if (get().mentionSound) playJoinChime();
    if (memberJoinedTimer) clearTimeout(memberJoinedTimer);
    memberJoinedTimer = setTimeout(() => {
      memberJoinedTimer = null;
      set({ memberJoined: null });
    }, 6000);
  },

  dismissMemberJoined: () => {
    if (memberJoinedTimer) {
      clearTimeout(memberJoinedTimer);
      memberJoinedTimer = null;
    }
    set({ memberJoined: null });
  },

  // ---- Vault ----

  refreshVault: async (opts) => {
    const { api } = authManager;
    // The session generation this refresh describes: called from `initAuth`
    // (detached, so a sign-out can land under it) as well as from live
    // listeners, where it is simply the current one.
    const gen = authInitGen;
    try {
      const organizations = await api.listOrganizations();
      const session = get().session;
      let activeOrgId = session?.activeOrganizationId ?? null;
      // Auto-activate the sole org so vault creation + sync work out of the box.
      // Genuinely serial (activate, then re-read the session that names it), and
      // it only runs on a device's FIRST sign-in — never on a relaunch.
      if (!activeOrgId && organizations.length === 1) {
        await api.setActiveOrganization(organizations[0].id);
        activeOrgId = organizations[0].id;
        const refreshed = await authManager.currentSession();
        if (authInitGen !== gen) return;
        if (refreshed) set({ session: refreshed });
      }
      if (authInitGen !== gen) return;
      // Publish the vault list the MOMENT we have it, ahead of the roster below.
      // This is the only part of this call the landing waits on, and holding it
      // back until three more GETs returned is what put them in front of every
      // launch. Everything after this point is panel data.
      set({ organizations });
      // Cache the vault list locally so the signed-out welcome screen can
      // still offer them (kept across sign-out; refreshed here while signed in).
      writeKnownVaults(organizations.map((o) => ({ id: o.id, name: o.name })));
      // Remember them as this account's memberships, so the launch check can
      // later ask about one that is gone (removed, or deleted by its owner,
      // while this app was closed). The check itself runs at sign-in, before
      // this list has loaded, so recording it only there recorded nothing.
      const memberId = get().session?.user.id;
      if (memberId) rememberMemberships(get().serverUrl, memberId, organizations.map((o) => o.id));
      // Three independent GETs. Run serially they were three round trips in the
      // launch chain; none of them depends on another's answer.
      const roster = (async () => {
        const roster = activeOrgId
          ? api.listMembers(activeOrgId).catch(() => [] as Member[])
          : Promise.resolve([] as Member[]);
        const [members, pendingInvitations, userInvitations] = await Promise.all([
          roster,
          // Only owners and admins may list a vault's invitations: a plain
          // member's app was refused on every launch.
          roster.then((list) =>
            activeOrgId && list.find((m) => m.userId === memberId)?.role !== "member"
              ? api
                  .listInvitations(activeOrgId)
                  .then((invs) => invs.filter((i) => i.status === "pending"))
                  .catch(() => [] as Invitation[])
              : ([] as Invitation[]),
          ),
          api
            .listUserInvitations()
            .then((invs) => invs.filter((i) => i.status === "pending"))
            .catch(() => [] as Invitation[]),
        ]);
        if (authInitGen !== gen) return;
        set({ members, pendingInvitations, userInvitations });
      })();
      // The launch path does not wait for the roster; every other caller (the
      // members panel, an invite accept) still gets the full refresh it expects.
      if (opts?.rosterInBackground) {
        void roster.catch((e) => console.warn("[vault] roster refresh failed", e));
        return;
      }
      await roster;
    } catch (e) {
      // A failure that belongs to a session the user has since left is not this
      // session's error to show.
      if (authInitGen !== gen) return;
      set({ authError: errMsg(e) });
    }
  },

  createOrganization: async (name) => {
    const org = await createWithUniqueSlug(name, (input) =>
      authManager.api.createOrganization(input),
    );
    // Route through the switch path so a brand-new vault prompts for its
    // own folder instead of adopting whatever folder is currently open.
    // `seedIfEmpty` marks this as vault CREATION — the one flow where an
    // empty folder earns first-run starter content.
    await get().setActiveOrganization(org.id, { seedIfEmpty: true });
  },

  turnOnSyncForCurrentVault: async (name) => {
    const vault = get().vault;
    if (!vault) throw new Error("Open a vault first.");
    const home = await peekFolderHome(vault.path);
    if (home.orgId && home.otherServer) {
      const { orgId } = home;
      if (!get().organizations.some((o) => o.id === orgId)) {
        throw new Error(foreignFolderMessage(orgId, home.otherServer));
      }
      // This server lists the same vault: opening it asks which folder to use.
      await get().setActiveOrganization(orgId);
      return;
    }
    const stampedOrgId = home.orgId;
    // Which vault this folder belongs to (if any) decides what happens — NOT
    // whether the account happens to have an active vault. See `planTurnOnSync`
    // for why: `activeOrganizationId` survives opening a plain local folder, so
    // an account-level test matched from the second vault onward and folded
    // every new folder into the first vault.
    const plan = planTurnOnSync({
      openPath: vault.path,
      activeOrganizationId: get().session?.activeOrganizationId ?? null,
      orgIds: get().organizations.map((o) => o.id),
      orgVaults: readOrgVaults(),
      // The folder's own stamp: heals a lost binding (switch back to the vault
      // this folder already is) and blocks adopting another account's folder.
      stampedOrgId: stampedOrgId,
      // …unless the server has told us that vault is gone, in which case the
      // stamp is a tombstone and refusing would strand the folder forever.
      stampedOrgGone: stampedOrgId != null && vaultsConfirmedGone.has(stampedOrgId),
    });
    if (plan.kind === "blocked-foreign") {
      // Creating a vault here would upload every note in this folder into a
      // fresh vault under the WRONG account — the exact duplication this plan
      // exists to prevent. The dialog surfaces this message as-is. The stamp
      // carries no server URL, so the message covers both "another server" and
      // "another account on this server".
      throw new Error(foreignFolderMessage(plan.orgId));
    }
    if (plan.kind === "retry-active") {
      await get().enableSyncForVault();
      if (!get().syncEnabled) {
        // The stamp guard refused: the folder belongs to another vault, which
        // no amount of reconnecting fixes. Say so instead of blaming the network.
        const refusal = lastSyncRefusal;
        if (refusal?.kind === "stamp-mismatch") {
          throw new Error(foreignFolderMessage(refusal.stampedOrgId, refusal.server));
        }
        // Paused for the vault key (its state not known yet, e.g. the server
        // was briefly unreachable): sync starts by itself once it is, and the
        // sidebar says "Sync paused" meanwhile. Not a failure to report.
        if (refusal?.kind === "vault-key") return;
        throw new Error(
          "Couldn't connect to this vault. Check your connection and try again.",
        );
      }
      return;
    }
    if (plan.kind === "switch") {
      // The folder is another vault's. Activating that vault re-opens this same
      // folder and syncs it, which is what the user asked for; creating a vault
      // here would steal the folder from the one that already owns it.
      await get().setActiveOrganization(plan.orgId);
      return;
    }
    // This binds the folder you're ALREADY in, so every step below has to stay
    // about that folder: a vault switch mid-flight would bind the new org to the
    // folder we left and then reconcile the wrong tree into it. Claim the switch
    // generation too, so a concurrent `setActiveOrganization` supersedes us
    // instead of the two fighting over which vault ends up active.
    const epoch = vault.epoch;
    const gen = ++orgSwitchGen;
    const stale = () => orgSwitchGen !== gen || !sameVault(get, epoch);
    // Unlike createOrganization (which prompts for a fresh folder), this binds
    // the folder you're already in and syncs its existing files up. Create the
    // org directly, bind THIS folder, then let enableSyncForVault reconcile the
    // current tree into the new server vault.
    // The icon this folder showed as a LOCAL vault becomes the synced vault's
    // icon — its chosen one, or else its DEFAULT, written out explicitly. A
    // default is derived from the vault's identity, which changes here
    // (`local:<path>` → `org:<id>`), so leaving it implicit swapped the glyph
    // and colour the moment sync turned on.
    const logo = serializeVaultIcon(
      resolveVaultIcon(`local:${vault.path}`, readLocalVaultIcon(vault.path)),
    );
    const org = await createWithUniqueSlug(name?.trim() || vault.name, (input) =>
      authManager.api.createOrganization({ ...input, logo }),
    );
    // Bind the folder the moment the org exists — before the awaits below, each
    // of which can throw or go stale. This used to sit after all four, so a
    // hiccup in that window left an org on the server bound to NOTHING; the
    // next launch then auto-created an empty folder for it under the vaults
    // root while the user's real notes sat unsynced in this one. The binding
    // itself can't go stale: the org was created FOR `vault.path`.
    rememberOrgVault(org.id, vault.path);
    if (stale()) return;
    // Sync starts now. Everything it asks names the vault itself; which vault
    // the server has down as this session's active one only matters to a few
    // settings pages, so that is told to the server beside it.
    const prior = get().session;
    if (prior) set({ session: { ...prior, activeOrganizationId: org.id } });
    rememberLastVault(org.id);
    const activated = authManager.api
      .setActiveOrganization(org.id)
      .then(() => authManager.currentSession())
      .then((confirmed) => {
        if (!stale() && confirmed?.activeOrganizationId === org.id) set({ session: confirmed });
      })
      .catch((e) => console.warn("[vault] couldn't mark the new vault as the open one", e));
    // The vault list and its people are screen data: sync doesn't wait for them.
    const listed = get().refreshVault();
    await get().enableSyncForVault();
    await Promise.all([listed, activated]);
    if (stale()) return;
    await get().refreshOrgBilling();
  },

  turnOnSyncNow: async (name) => {
    if (get().turningOnSync) return false;
    set({ turningOnSync: true });
    try {
      await get().turnOnSyncForCurrentVault(name);
      return get().syncEnabled;
    } catch (e) {
      // A plan limit IS the upgrade moment: open the plan comparison with the
      // reason, as the General page does.
      const kind = classifyLimitError(e);
      if (kind) {
        const limit = limitFromError(e);
        get().requestUpgradeDialog({
          reason:
            kind === "vault_limit"
              ? vaultLimitReason(limit ?? get().billingConfig?.freeLimits?.vaultsPerUser ?? 1, get().billingConfig?.plus)
              : undefined,
        });
      } else {
        toast(`Couldn't turn on sync: ${errMsg(e)}`, "error", {
          action: { label: "Retry", run: () => void get().turnOnSyncNow(name) },
        });
      }
      return false;
    } finally {
      set({ turningOnSync: false });
    }
  },

  setActiveOrganization: async (organizationId, opts = {}) => {
    const previousOrgId = get().session?.activeOrganizationId ?? null;
    // Claim the switch. Everything below awaits the network, so a second switch
    // (impatient double-click, or a join/accept-invite firing while this one is in
    // flight) would otherwise race us: two interleaved switches would both reach
    // `applyVaultFolder`, and the loser would re-point the Rust vault slot and
    // re-enable sync for the vault the user is no longer in. Same generation
    // pattern as `BridgeManager.generation`, at vault-switch granularity.
    const gen = ++orgSwitchGen;
    const superseded = () => orgSwitchGen !== gen;

    // Announce the destination BEFORE the first await. A vault already on this
    // device swaps its folder in a few IPCs (the fast path in `switchToOrg`),
    // too quickly for the overlay's fade-in; one without a folder yet is many
    // round trips (activate org → re-read session → roster → billing →
    // rediscover or mint a folder), and until the folder actually swaps, the
    // sidebar still shows the vault you just left. Clicking a vault and watching
    // the old one sit there is indistinguishable from the click not registering,
    // so the chrome reads this and renames itself to the target at once.
    set({
      switchingVault: {
        orgId: organizationId,
        // Fall back to the locally-cached vault list for one we haven't listed
        // yet (straight after a join): a generic label beats a blank one.
        name:
          get().organizations.find((o) => o.id === organizationId)?.name ??
          readKnownVaults().find((v) => v.id === organizationId)?.name ??
          "vault",
      },
    });
    try {
      await switchToOrg();
    } finally {
      // Only the newest switch may lower the flag. A superseded one landing late
      // would otherwise declare the switch that replaced it finished.
      if (!superseded()) set({ switchingVault: null });
    }
    return;

    // The switch itself. Inlined as a closure rather than hoisted out of the
    // store because it reads `get`/`set`/`previousOrgId`/`superseded` throughout;
    // it exists purely so the `finally` above has a single place to hook, given
    // the many early returns below.
    async function switchToOrg(): Promise<void> {
      // Re-assert that the vault we're leaving solely owns its open folder,
      // evicting any other vault still bound to it (this is what heals legacy
      // state where several vaults collapsed onto one folder). Only do this
      // when that vault ACTUALLY owns the open folder — if we're leaving a
      // vault that never got its own folder (still on the pending prompt),
      // the visible folder belongs to a *different* vault, so touching the
      // binding here would wrongly steal it (and break Cancel → previous).
      const currentVaultPath = get().vault?.path ?? null;
      if (
        previousOrgId &&
        currentVaultPath &&
        previousOrgId !== organizationId &&
        readOrgVaults()[previousOrgId] === currentVaultPath
      ) {
        rememberOrgVault(previousOrgId, currentVaultPath);
      }

      // Finish the editor's durable write before changing the vault epoch.
      await bridgeManager.currentBridge()?.flushEgest();
      if (superseded()) return;

      // Stop syncing the vault we're leaving before anything else. Everything
      // below awaits the network, and one branch swaps the Rust vault slot
      // (applyVaultFolder) while the other leaves the old folder on screen with a
      // different org active — in both cases the old vault's registry, engine and
      // debounced pull must already be gone. `enableSyncForVault` re-arms sync for
      // whatever vault we land in.
      leaveVaultSync();
      set(vaultScopedSyncReset());

      // FAST PATH — the vault is already on this device. Each vault owns its
      // own local folder; when that folder is bound and still on disk, open it
      // and paint its tree BEFORE any network round trip. The switch itself is
      // local work (the folder IS the vault); activating the org, refreshing
      // the roster and reconciling sync are what FOLLOW it, not what it waits
      // for. Until this reordering the overlay stayed up through six serial
      // requests plus the whole registry reconcile, so switching to a synced
      // vault took seconds and grew with vault size while a local switch was
      // instant.
      //
      // `deferSync`: sync must not start in there — `enableSyncForVault` reads
      // the org from `session.activeOrganizationId`, which still names the
      // vault we are LEAVING until the two calls below land. (Rust's
      // `vault-opened` event meanwhile scopes the folder to that stale org via
      // `setVault`; nothing reads a scope's org, and `syncManager.enable`
      // re-begins the scope with the right one before any sync work.)
      //
      // A folder that is present but won't open falls through to the SAME
      // prompt as before, but only after the org is active: the prompt's
      // resolution enables sync from the session, so it must name this vault.
      // The server activation runs BESIDE the folder open (#E): every route the
      // sync path uses (vault token, per-doc sync token, registry listings,
      // locks, the vault channel) authorizes by MEMBERSHIP and names the org
      // explicitly; only panel routes (join code, MCP token, a POST /vaults
      // without an org) read the session's active org. Settled here so a
      // rejection is only ever observed by the awaits below.
      const activation = authManager.api.setActiveOrganization(organizationId);
      activation.catch(() => {});
      const bound = readOrgVaults()[organizationId];
      const boundOk = !!bound && (await ipc.folderExists(bound).catch(() => false));
      if (superseded()) return;
      let openError: unknown = null;
      if (boundOk) {
        try {
          await get().applyVaultFolder(organizationId, bound, { deferSync: true });
        } catch (e) {
          openError = e ?? new Error("open failed");
        }
        if (superseded()) return;
        // The folder is open and the tree is painted: the switch is done as far
        // as the user can tell. Lower the overlay now, not after the network
        // tail (the `finally` above then has nothing left to do).
        if (openError === null) set({ switchingVault: null });
      }

      if (boundOk && openError === null) {
        // The folder is open: start its sync now instead of after two serial
        // round trips (activate, re-read the session). `enableSyncForVault`
        // reads the org from the session, so name the new org on the local
        // session first; the server's answer replaces it below.
        const prior = get().session;
        if (prior && prior.activeOrganizationId !== organizationId) {
          set({ session: { ...prior, activeOrganizationId: organizationId } });
        }
        void get()
          .enableSyncForVault({ background: true })
          .catch((e) => console.warn("[sync] enable after switch failed", e));
        await activation;
        if (superseded()) return;
        const confirmed = await authManager.currentSession();
        if (superseded()) return;
        set({ session: confirmed });
        // Roster + seat usage feed the members and billing panels, not the tree,
        // and the reconcile is the part that scales with the vault: none of them
        // is worth making the user wait for. Each swallows its own errors and
        // gates its state writes on this still being the open vault.
        void get().refreshVault();
        void get().refreshOrgBilling();
        return;
      }

      await activation;
      if (superseded()) return;
      // Named on the local session, as above; the server's copy follows.
      const here = get().session;
      if (here) set({ session: { ...here, activeOrganizationId: organizationId } });
      const confirming = authManager.currentSession().then((confirmed) => {
        if (!superseded() && confirmed) set({ session: confirmed });
      });
      if (here) confirming.catch((e) => console.warn("[vault] couldn't re-read the session", e));
      else await confirming;
      if (superseded()) return;

      // Only the vault's name is needed below. People, invitations and plan are
      // for the panels: waiting for them kept the old vault on screen.
      if (get().organizations.some((o) => o.id === organizationId)) void get().refreshVault();
      else await get().refreshVault({ rosterInBackground: true });
      if (superseded()) return;
      void get().refreshOrgBilling();

      // No local folder opened above. Do NOT reuse the folder that's currently
      // open — rediscover this vault's existing folder, or mint one.
      const org = get().organizations.find((o) => o.id === organizationId);
      const orgName = org?.name ?? "New vault";
      const askForFolder = (reason: PendingVaultFolder["reason"]) => {
        set({
          syncEnabled: false,
          pendingVaultFolder: {
            orgId: organizationId,
            orgName,
            previousOrgId: previousOrgId === organizationId ? null : previousOrgId,
            reason,
            seedIfEmpty: opts.seedIfEmpty,
          },
        });
      };

      if (boundOk) {
        // The folder is present but wouldn't open (locked index, permissions,
        // transient I/O). This used to fall through to the auto-folder path,
        // which minted a full duplicate copy of the vault under the vaults
        // root AND re-pointed the binding at it — a hiccup made permanent.
        // Ask instead; the binding stays on the user's real folder.
        console.warn("[vault] bound folder failed to open", openError);
        askForFolder({
          text: `This vault's folder couldn't be opened: ${
            openError instanceof Error ? openError.message : String(openError)
          }`,
          path: bound,
        });
        return;
      }

      // No binding, or the bound path is gone (folder moved/renamed in Finder,
      // cleared webview storage, another device). Before minting a folder, look
      // for an existing local copy of this vault, so it heals in place instead
      // of getting a duplicate materialized under the vaults root.
      let found: string | null = null;
      try {
        const looked = await lookForVaultFolder(organizationId);
        if (superseded()) return;
        found = looked.here;
        if (looked.other && !bound) {
          const { path, server } = looked.other;
          set({ switchingVault: null });
          const use = await new Promise<boolean>((resolve) => {
            settleFolderServerAsk?.(false);
            settleFolderServerAsk = resolve;
            set({ folderServerAsk: { name: orgName, path, from: server, to: authManager.getServerUrl() } });
          });
          if (superseded()) return;
          if (use) {
            rememberOrgVault(organizationId, path);
            found = path;
          }
        }
      } catch (e) {
        console.warn("[vault] folder rediscovery failed", e);
      }
      if (superseded()) return;
      if (found) {
        try {
          await get().applyVaultFolder(organizationId, found);
          return;
        } catch (e) {
          // Same reasoning as the bound branch: this folder IS the vault's
          // local copy, so creating a twin next to it is never the answer.
          console.warn("[vault] rediscovered folder failed to open", e);
          if (superseded()) return;
          askForFolder({
            text: `This vault's folder couldn't be opened: ${e instanceof Error ? e.message : String(e)}`,
            path: found,
          });
          return;
        }
      }

      // A binding existed, its folder is gone, and nothing else on this machine
      // matched: the user moved or renamed the folder while the app couldn't
      // watch it (its new path has never been opened, so rediscovery can't see
      // it). Minting a fresh folder here would materialize a full copy of the
      // vault while the user's real notes sit in the moved folder — the exact
      // surprise-duplicate this flow used to produce. Ask for the new location.
      if (bound) {
        // Inside the vaults root the folder is ours to manage: rebind a renamed
        // copy or recreate it and sync down, and say so (2026-10-09). Outside
        // the root (an unmounted drive looks exactly like a delete) we ask.
        const plan = await planForMissingFolder(organizationId, bound);
        if (superseded()) return;
        if (plan.kind === "present" || plan.kind === "rebind") {
          const target = plan.kind === "rebind" ? plan.path : bound;
          try {
            await get().applyVaultFolder(organizationId, target);
            if (plan.kind === "rebind") toast(reboundToastText(orgName, target));
            return;
          } catch (e) {
            console.warn("[vault] rebinding the vault folder failed", e);
            if (superseded()) return;
          }
        } else if (plan.kind === "recreate") {
          try {
            await get().applyVaultFolder(organizationId, bound, {
              create: true,
              seedIfEmpty: opts.seedIfEmpty,
            });
            set({ folderAutoRestored: { orgId: organizationId, name: orgName, path: bound } });
            return;
          } catch (e) {
            console.warn("[vault] auto-restoring the vault folder failed; asking", e);
            if (superseded()) return;
            if (isDocumentsDenied(e)) {
              askForFolder({ text: DOCUMENTS_BLOCKED_TEXT, path: null, documentsDenied: true });
              return;
            }
          }
        }
        askForFolder({
          text: "This vault's folder is missing. It was moved, renamed or deleted.",
          path: bound,
          missing: true,
        });
        return;
      }

      // Genuinely nothing local — this device has never had a folder for the
      // vault. Give it one automatically and go straight in, rather than
      // stopping on a "choose a folder" prompt.
      //
      // The prompt was a roadblock in the one flow that most needs to be
      // frictionless: a teammate signing in for the first time doesn't yet have
      // an opinion about which directory their shared vault lives in — they just
      // want to be in it. A folder under the vaults root, named after the vault,
      // is the answer they'd have picked anyway, and relocating it later is one
      // item in the vault switcher menu.
      //
      // The prompt survives as the FALLBACK: if we can't create a folder (a bad
      // vaults root, permissions), asking beats failing silently.
      try {
        const folder = await freeVaultFolder(orgName);
        if (superseded()) return;
        await get().applyVaultFolder(organizationId, folder, {
          create: true,
          seedIfEmpty: opts.seedIfEmpty,
        });
        return;
      } catch (e) {
        console.warn("[vault] auto folder failed; asking instead", e);
        if (superseded()) return;
        // Documents blocked by macOS privacy: explain it rather than invite
        // "any folder" (a user once picked their home folder from here).
        if (isDocumentsDenied(e)) {
          askForFolder({ text: DOCUMENTS_BLOCKED_TEXT, path: null, documentsDenied: true });
          return;
        }
      }
      askForFolder(null);
    }
  },

  inviteMember: async (email, role, organizationId) => {
    const orgId = organizationId ?? get().session?.activeOrganizationId ?? undefined;
    const invitation = await authManager.api.inviteMember({
      email,
      role,
      organizationId: orgId,
    });
    // Creating the row sends nothing by itself — the explicit send is what
    // lets us say "emailed" only when the provider actually took the message,
    // and show the link instead when it didn't.
    let emailed = false;
    let emailError: string | null = null;
    const methods = await authManager.api.getAuthMethods();
    if (methods.invitationEmail) {
      try {
        await authManager.api.sendInvitationEmail(invitation.id);
        emailed = true;
      } catch (e) {
        const body = e instanceof ApiError && e.body && typeof e.body === "object" ? (e.body as { message?: unknown }) : null;
        emailError =
          (typeof body?.message === "string" && body.message) ||
          (e instanceof Error ? e.message : String(e));
      }
    }
    await get().refreshVault();
    // Getting started ticks "Invite a teammate" on this, in that vault's folder.
    announceInvited(orgId);
    // Returned, not just refreshed into `pendingInvitations`: the caller needs
    // THIS invitation's id to build its link, and the roster list is keyed by
    // email with no promise about which row is the one just created.
    return { invitation, emailed, emailError };
  },

  resendVerificationEmail: async () => {
    const email = get().session?.user.email;
    if (!email) throw new Error("Not signed in");
    await authManager.api.sendVerificationEmail(email);
  },

  handleAccountLink: async (kind) => {
    if (kind === "verified") {
      // The browser just flipped `emailVerified`; re-read the session so the
      // account screen (and anything else keyed on it) updates in place.
      if (get().authStatus !== "signed-in") {
        toast("Email confirmed. Sign in to continue.", "neutral");
        return;
      }
      const session = await authManager.currentSession();
      if (session) set({ session });
      toast("Email confirmed. Thanks!", "success");
      return;
    }
    // "signin": a password reset in the browser revoked every session for that
    // account, this device's included. Re-check rather than assume — the reset
    // may have been for a different account than the one signed in here.
    // Only the server's own "no such session" signs this computer out: with no
    // answer (offline, a busy server) nobody knows, and it stays as it is.
    const verdict = await authManager.revalidateSession();
    if (verdict === "valid" || (verdict === "unreachable" && get().authStatus === "signed-in")) {
      toast("Password updated.", "success");
      return;
    }
    if (get().authStatus === "signed-in") await get().signOut();
    set({ authPrompt: "sign-in" });
    toast("Password updated. Sign in with your new password.", "success");
  },

  handleBillingLink: async (orgId) => {
    if (get().authStatus !== "signed-in") {
      toast("Payment received. Sign in to see your Team plan.", "neutral");
      return;
    }
    // Ask the server to re-read the live subscription from the provider once
    // (a webhook may not have landed yet); a failure or an old server is fine.
    await authManager.api.getBillingAccount({ refresh: true }).catch(() => undefined);
    // Both readers of the fact: the active vault's badge/limits and the
    // Subscriptions list. The Upgrade dialog, if it is still open, watches
    // these and flips to its success screen on its own.
    await Promise.all([get().refreshOrgBilling(), get().refreshMyBilling()]);
    // Notes held back here for the note limit can go now.
    syncManager.retryNoteLimitHolds();
    const active = get().session?.activeOrganizationId ?? null;
    const target = orgId ?? active;
    const row = target ? get().myBilling?.vaults.find((v) => v.orgId === target) : undefined;
    const isPro =
      row?.plan === "pro" ||
      (target !== null && target === active && get().orgBilling?.status === "active");
    if (isPro) {
      const name = row?.name;
      toast(
        name ? `${name} is now on Team.` : "You are now on Team.",
        "success",
      );
      return;
    }
    // Paid, but the confirmation hasn't landed yet (provider still processing,
    // or a webhook on its way). Polling in the Upgrade dialog and the next
    // Billing visit pick it up; say so rather than nothing.
    toast("Payment received. Your subscription will show up in a moment.", "neutral");
  },

  removeMember: async (userId) => {
    const activeOrgId = get().session?.activeOrganizationId;
    if (!activeOrgId) throw new Error("No active vault");
    await authManager.api.removeMember(activeOrgId, userId);
    await get().refreshVault();
  },

  updateMemberRole: async (userId, role) => {
    const activeOrgId = get().session?.activeOrganizationId;
    if (!activeOrgId) throw new Error("No active vault");
    await authManager.api.updateMemberRole(activeOrgId, userId, role);
    await get().refreshVault();
  },

  refreshUserInvitations: async () => {
    if (!get().session) return;
    const gen = authInitGen;
    try {
      const invs = await authManager.api.listUserInvitations();
      // A sign-out or account switch while the GET was out: not ours to set.
      if (authInitGen !== gen || !get().session) return;
      set({ userInvitations: invs.filter((i) => i.status === "pending") });
    } catch (e) {
      console.warn("[invitations] refresh failed", e);
    }
  },

  refreshVaultList: async () => {
    if (!get().session) return;
    const gen = authInitGen;
    try {
      // A list that changed while the read was out (left or made a vault here)
      // is newer than the answer: ask again instead of bringing the old one back.
      for (let tries = 0; tries < 3; tries++) {
        const shown = get().organizations;
        const listed = await authManager.api.listOrganizations();
        const session = get().session;
        if (authInitGen !== gen || !session) return;
        if (get().organizations !== shown) continue;
        const next = nextVaultList(shown, listed, session.activeOrganizationId ?? null);
        if (next === shown) return;
        set({ organizations: next });
        writeKnownVaults(next.map((o) => ({ id: o.id, name: o.name })));
        rememberMemberships(get().serverUrl, session.user.id, next.map((o) => o.id));
        return;
      }
    } catch (e) {
      console.warn("[vaults] list refresh failed", e);
    }
  },

  dropUserInvitation: (invitationId) => {
    const cur = get().userInvitations;
    if (cur.some((i) => i.id === invitationId)) {
      set({ userInvitations: cur.filter((i) => i.id !== invitationId) });
    }
  },

  acceptInvitation: async (invitationId) => {
    // This flow owns the session from here: a detached `initAuth` still
    // restoring the previous one must not land its state on top of ours.
    ++authInitGen;
    const inv = get().userInvitations.find((i) => i.id === invitationId);
    await authManager.api.acceptInvitation(invitationId);
    // Make the joined vault active through the switch path so it gets its
    // own folder and turns sync on. Accepting an invitation IS asking to work
    // in that vault — landing anywhere else is a bug.
    //
    // `inv` is the client's cached invitation list, which can be stale or
    // missing the row entirely (accepted from another surface, refreshed
    // mid-flight). It used to fall through to a plain roster refresh, which
    // left the user a member of a vault they were never switched into and with
    // sync still off — the exact state whose only visible remedy creates a NEW
    // vault. So when the cache can't say, ask the server which orgs we are now
    // in and switch to the one we didn't have before.
    let orgId = inv?.organizationId ?? null;
    if (!orgId) {
      const before = new Set(get().organizations.map((o) => o.id));
      const session = await authManager.currentSession();
      set({ session });
      await get().refreshVault();
      orgId =
        get().organizations.find((o) => !before.has(o.id))?.id ??
        session?.activeOrganizationId ??
        null;
    }
    if (orgId) {
      // B4: the invite's secret (if the link carried one) unlocks this vault's
      // key as soon as it opens; claimed before the switch so the gate sees it.
      claimInviteSecret(invitationId, orgId);
      await get().setActiveOrganization(orgId);
    }
    // The invite card is spent — leaving it up would offer to accept an
    // invitation that no longer exists. Only the CARD: the queue is cleared by
    // whoever consumed it, so an invitation parked for a different flow (a
    // pending server switch) is not eaten by an unrelated accept.
    set({ invitePrompt: null });
    // The joiner celebrates locally too (they connect after the server push).
    const me = get().session?.user;
    get().celebrateMemberJoined(me?.name || me?.email || "You");
  },

  joinVault: async (code) => {
    // This flow owns the session from here: a detached `initAuth` still
    // restoring the previous one must not land its state on top of ours.
    ++authInitGen;
    // C: `<code>-<J>` goes to the server as typed (it reads the part before
    // the first `-`); J stays in memory until the vault opens.
    const joined = await authManager.api.joinVault(code.trim());
    offerJoinSecret(joined.organizationId, joinCodeSecret(code));
    // The code was good, so the welcome screen's join flow is over: disarm the
    // landing suppression before switching in (it's module state, and leaving it
    // armed would silently strand the NEXT sign-in on the welcome screen).
    requestJoinWithCode(false);
    await get().setActiveOrganization(joined.organizationId);
    // The joiner sees the celebration too (their vault channel connects after
    // the server broadcast, so they'd otherwise miss the live push).
    if (!joined.alreadyMember) {
      const me = get().session?.user;
      get().celebrateMemberJoined(me?.name || me?.email || "You");
    }
  },

  removeVaultLocally: async (organizationId) => {
    // The review queue is saved under the folder path, so a later join into
    // the same folder would replay this membership's rows (#295). End it here,
    // and clear the live report while this vault is still the open one.
    const removedPath = readOrgVaults()[organizationId] ?? null;
    if (removedPath) forgetPersisted(removedPath);
    if (removedPath) reconcileReport.clear(removedPath);
    if (get().session?.activeOrganizationId === organizationId) reconcileReport.clear();
    // Forget this vault's local folder so it won't auto-open here again.
    forgetOrgVault(organizationId);
    forgetLastVault(organizationId);
    // If we're removing the vault that's currently open, move off it: swap
    // to another vault if one exists, otherwise close the vault and stop
    // syncing (the vault itself stays on the server — this device just
    // detaches from it).
    if (get().session?.activeOrganizationId === organizationId) {
      const next = get().organizations.find((o) => o.id !== organizationId);
      if (next) {
        await get().setActiveOrganization(next.id);
      } else {
        leaveVaultSync();
        get().closeNote();
        set({
          vault: null,
          ...vaultScopedSyncReset(),
          pendingVaultFolder: null,
        });
        // Same rule as closeLocalVault: welcome is now the state to restore.
        void ipc.clearLastVault().catch(() => {
  /* best-effort — worst case the next launch reopens the vault */
});
      }
    }
    await get().refreshVault();
  },

  leaveVault: async (organizationId) => {
    // Where this vault lives here, captured BEFORE the detach forgets it.
    const path = readOrgVaults()[organizationId] ?? null;
    // Server first: an owner's 409 (or being offline) must leave this device
    // exactly as it was. Once this returns, the membership is gone everywhere.
    await authManager.api.leaveVault(organizationId);
    // The server confirmed: the membership is gone. Run the membership-loss
    // cleanup — stop syncing, close it if open, and PERMANENTLY delete its
    // folder here (owner decision 2026-10-09: no Trash, no recovery copy).
    await get().handleMembershipLost(organizationId, "left", path);
  },

  handleMembershipLost: async (organizationId, reason, knownPath) => {
    const name =
      get().organizations.find((o) => o.id === organizationId)?.name ?? null;
    let path: string | null = knownPath ?? readOrgVaults()[organizationId] ?? null;
    // This server's word is about its own folders only.
    if (path && (await peekFolderHome(path)).otherServer) path = null;
    // Re-list first: a vault the account still lists is a live membership
    // (owners always are), and a stale or replayed frame must not delete it.
    const refreshed = await authManager.currentSession().catch(() => null);
    if (refreshed) set({ session: refreshed });
    await get()
      .refreshVault()
      .catch((e: unknown) => console.warn("[vault] refresh before membership cleanup failed", e));
    if (get().organizations.some((o) => o.id === organizationId)) return;
    // Read before the folder (and its stamp) is deleted below.
    const keyHint = await stampedVaultIdFor(path, organizationId);

    const vault = get().vault;
    const isOpen =
      (vault != null && path != null && vault.path === path) ||
      get().session?.activeOrganizationId === organizationId;
    if (isOpen) {
      // Same order as "make local only": stop the sync layer first, then
      // close every tab and the vault itself before the folder goes.
      leaveVaultSync();
      get().closeAllTabs();
      get().closeNote();
      set({ vault: null, ...vaultScopedSyncReset(), pendingVaultFolder: null });
      void ipc.clearLastVault().catch(() => {
        /* best-effort — the folder is about to be gone anyway */
      });
    }
    if (path) {
      forgetPersisted(path);
      reconcileReport.clear(path);
    }
    forgetOrgVault(organizationId);
    forgetLastVault(organizationId);
    forgetTeamAccessCache(get().serverUrl, organizationId);
    const userId = get().session?.user.id;
    if (userId) forgetMembership(get().serverUrl, userId, organizationId);
    // The membership is confirmed gone (re-listed above): this device's key for
    // the vault goes too. Wraps are deleted server-side; the account key stays.
    await forgetVaultKeysForOrg(userId, organizationId, keyHint);

    let kept = 0;
    if (path) {
      // Rust refuses links, roots, the home and vaults folders, and any folder
      // whose own stamp names a different vault. Permanent: no Trash, and the
      // CRDT store under `.context/` goes with it. Only files the vault never
      // registered and could not sync (a local checkout's own files) stay (#401).
      // Also drops it from recents.
      kept = await ipc.deleteDepartedVault(path, organizationId).then(
        (n) => (typeof n === "number" ? n : 0),
        (e: unknown) => {
          console.warn("[vault] membership ended but the folder could not be deleted", path, e);
          return 0;
        },
      );
    }

    if (isOpen) {
      const next = get().organizations[0];
      if (next) {
        await get()
          .setActiveOrganization(next.id)
          .catch((e: unknown) => console.warn("[vault] switch after membership loss failed", e));
      }
    }
    const text = membershipLostNotice(name ?? path?.split(/[\\/]/).filter(Boolean).pop() ?? "", reason, kept > 0 ? path : null);
    // The notice slot lives in the editor column; with no vault open (welcome
    // screen) the same line goes out as a toast instead, never both.
    if (get().vault) set({ membershipLost: { text, at: Date.now() } });
    else toast(text, "neutral");
  },

  checkLostMemberships: async () => {
    const serverUrl = get().serverUrl;
    const userId = get().session?.user.id;
    if (!userId || get().authStatus !== "signed-in") return;
    if (membershipCheckUnsupported(serverUrl)) return;
    const listed = get().organizations.map((o) => o.id);
    rememberMemberships(serverUrl, userId, listed);
    const asked = orgIdsToCheck({
      ledger: knownMemberships(serverUrl, userId),
      bound: readOrgVaults(),
      listed,
    });
    for (const ids of chunk(asked)) {
      let body: unknown;
      try {
        body = await authManager.api.membershipCheck(ids);
      } catch (e) {
        const status = e instanceof ApiError ? e.status : null;
        if (checkFailure(status) === "unsupported") markMembershipCheckUnsupported(serverUrl);
        return;
      }
      for (const orgId of removalsFromCheck(ids, body)) {
        await get().handleMembershipLost(orgId, "removed");
      }
    }
  },

  membershipLost: null,
  recentsVersion: 0,
  dismissMembershipLost: () => set({ membershipLost: null }),

  deleteRemoteVault: async (organizationId) => {
    // Permanent, server-side, owner-only. 403s here if the caller isn't owner.
    // A vault on Team is cancelled at the provider FIRST, so a 502 here means
    // nothing was deleted — which is also why the result is handed back rather
    // than swallowed: only the caller can tell the user when the paid period
    // ends and that it can still be moved to another vault until then (#111).
    const result = await authManager.api.deleteRemoteVault(organizationId);
    // This device's folder, captured BEFORE the teardown forgets the binding.
    const folderPath = readOrgVaults()[organizationId] ?? null;
    // The vault is gone for everyone (server confirmed): forget its key here.
    await forgetVaultKeysForOrg(
      get().session?.user.id,
      organizationId,
      await stampedVaultIdFor(folderPath, organizationId),
    );
    // Then tear down the same local state as a device-level removal.
    await get().removeVaultLocally(organizationId);
    // The vault is gone for everyone, so this device's copy goes to the Trash
    // too (owner decision 2026-10-09; recoverable, `.context` included). The
    // server delete already counts: a trash failure only says so.
    if (folderPath) {
      if (get().vault?.path === folderPath) get().closeLocalVault();
      try {
        await ipc.deleteVault(folderPath);
      } catch (e) {
        toast(e instanceof Error ? e.message : String(e), "error");
      }
      forgetVaultPath(folderPath);
      set((s) => ({ recentsVersion: s.recentsVersion + 1 }));
    }
    return result;
  },

  unsyncVault: async (organizationId, confirmName) => {
    // 1. Server first. Anything thrown here — 403, a 409 `name_mismatch`, the
    //    502 a refusing billing provider produces, or simply being offline —
    //    propagates with NOTHING changed on this device, the same rule
    //    `leaveVault` states. Only once this returns is the server copy gone.
    const result = await authManager.api.unsyncVault(organizationId, confirmName);
    // It is gone, and we watched it go: the stamp on its folder is a tombstone
    // from here on, even if the clear below fails.
    vaultsConfirmedGone.add(organizationId);
    // 2. Where this vault lives here, captured BEFORE the binding is forgotten.
    const folderPath = readOrgVaults()[organizationId] ?? null;
    const label =
      get().organizations.find((o) => o.id === organizationId)?.name ?? "This vault";
    // Whether this is the folder on screen decides what the user still has to
    // do, so read it BEFORE the teardown moves the state underneath.
    const wasOpenFolder = folderPath != null && get().vault?.path === folderPath;
    await unsyncLocalTeardown(get, set, organizationId, folderPath);
    const folder = folderPath ? (folderPath.split("/").pop() ?? folderPath) : null;
    // Neutral, not success: nothing was gained, and the one thing the user needs
    // to hear is WHERE their notes still are.
    //
    // A folder that is NOT open keeps its stamp by design (`unsyncLocalTeardown`
    // only clears the open one), and heals on its next open via
    // `checkUnsyncedVaultStamp`. Say so, or the user is left thinking the job is
    // finished while that folder still needs one more action before it can sync
    // again.
    toast(
      folder
        ? wasOpenFolder
          ? `${label} is local only now. Your files are still in ${folder}.`
          : `${label} is local only now. Your files are still in ${folder}. Open that folder to keep it local or turn sync back on.`
        : `${label} is local only now. Your files were not touched.`,
      "neutral",
    );
    return result;
  },

  checkUnsyncedVaultStamp: async () => {
    const vault = get().vault;
    if (!vault) return;
    // Signed out we have no way to ask, and no right to conclude anything.
    if (get().authStatus !== "signed-in") return;
    const stampedOrgId = await peekStampedOrgId(vault.path);
    // The cheap half: a folder with no stamp, or one stamped for a vault we are
    // plainly a member of, is answered locally and never touches the network.
    // `"unknown"` here is a placeholder — the local branches don't read it, so
    // anything but `unknown` is a final answer. That includes a stamp MISMATCH
    // (this profile binds the folder to another vault we're in): the 404 such a
    // stamp gets from this server proves nothing, and the turn-on-sync refusal
    // already says what's wrong.
    const boundOrgId =
      Object.entries(readOrgVaults()).find(([, p]) => p === vault.path)?.[0] ?? null;
    if (
      planUnsyncStamp({
        stampedOrgId,
        knownOrgIds: get().organizations.map((o) => o.id),
        statusAnswer: "unknown",
        boundOrgId,
      }) !== "unknown"
    ) {
      if (get().vaultUnsynced) set({ vaultUnsynced: null });
      return;
    }
    const stamped = stampedOrgId as string;
    // Never throws: an unreachable server answers `unknown`, which stays silent.
    const status = await authManager.api.getOrgStatus(stamped);
    // A vault switch while we asked: the answer is about the folder we left.
    if (get().vault?.path !== vault.path) return;
    const verdict = planUnsyncStamp({
      stampedOrgId: stamped,
      knownOrgIds: get().organizations.map((o) => o.id),
      statusAnswer: status.kind,
      boundOrgId,
    });
    if (verdict === "local-only") vaultsConfirmedGone.add(stamped);
    set({
      vaultUnsynced:
        verdict === "local-only" ? { organizationId: stamped, path: vault.path } : null,
    });
  },

  keepUnsyncedVaultLocal: async () => {
    const pending = get().vaultUnsynced;
    if (!pending) return;
    // The server side already happened (somewhere else, or by the owner). All
    // that is left is this device's half of the teardown — and it touches no
    // file: the folder stays open, the notes stay put, the index survives.
    await unsyncLocalTeardown(get, set, pending.organizationId, pending.path);
    toast("This vault is a local folder now. Your files were not touched.", "neutral");
  },

  resyncUnsyncedVault: async () => {
    const pending = get().vaultUnsynced;
    if (!pending) return;
    // Clear the dead stamp FIRST: with it in place `planTurnOnSync` answers
    // `blocked-foreign` and refuses. Cleared, the folder belongs to nobody and
    // turns into a brand-new vault — reusing the doc ids already in
    // `.context/index.sqlite`, so every note keeps its identity and history.
    await unsyncLocalTeardown(get, set, pending.organizationId, pending.path);
    await get().turnOnSyncForCurrentVault();
  },

  // ---- Vault folder resolution ----

  adoptOpenedVault: async (info, opts = {}) => {
    // For the picker paths (`pick_vault`, `create_vault`): Rust opens the vault
    // as part of picking it, so we can't tear down first. The vault epoch is what
    // saves us — it changed the instant Rust swapped, so every in-flight write
    // from the previous vault is already being refused. Retire the scope here so
    // the in-memory half (registry maps, timers, engine) goes with it.
    leaveVaultSync();
    enterVaultScope(
      info,
      opts.resync ? (get().session?.activeOrganizationId ?? null) : null,
    );
    get().closeNote();
    // A different folder is on screen: whatever the open gate knew belonged to
    // the last one. Re-arm it, forget the old answer, and ask again — this path
    // bypasses `setVault`'s switch detection (Rust already swapped the vault),
    // so without this a new local vault kept the previous vault's answer and
    // every note open waited out the sync gate.
    armSyncGate();
    // Opened while the server can't be reached: no sync is coming to wait for.
    if (get().authOffline && !get().session) resolveSyncGate();
    // Decided before the folder was made (`createVaultWithStart`), so the new
    // vault appears with its start pop-up, never its empty page first. With no
    // answer ready it is asked once the vault is open, as before.
    const decided = opts.seed && !opts.resync ? preparedStartFor(info.path) : null;
    const offerStart = decided === true;
    if (decided !== null) rememberStartDecision(info.epoch, decided);
    set({
      ...(offerStart ? { startChoice: true } : {}),
      vault: info,
      personalPins: readPersonalPins(info.path),
      personalHomeDocId: readPersonalHome(info.path, get().homeSectionHidden),
      homePickerOpen: false,
      homeLandingPending: true,
      homeNavigationPath: null,
      ...vaultScopedSyncReset(),
      openFolderIsSynced: null,
      itemColors: readItemColors(info.path),
      itemOrder: readItemOrder(info.path),
      pendingVaultFolder: null,
    });
    probeFolderSync(get, set, info.path);
    await get().refreshTree();
    await get().refreshTitles();
    if (!sameVault(get, info.epoch)) return;
    if (opts.resync && get().session?.activeOrganizationId) {
      await get().enableSyncForVault();
    } else if (opts.seed) {
      // Not empty after all: the pop-up is only for an empty vault.
      const tree = get().tree;
      if (offerStart && tree && !vaultIsEmpty(tree)) get().setStartChoice(false);
      // Give a brand-new empty folder its first-run welcome content. Only the
      // "New vault" flows pass `seed` — a folder the user picked via "Open
      // existing" is theirs as-is, even when it's empty.
      await get().seedLocalVaultIfEmpty();
    }
  },

  openLocalVault: async (path) => {
    // A local vault is a plain folder that isn't syncing to an org. Opening
    // one tears down any active vault sync (we're no longer in that org's
    // folder) and leaves sync off until the user explicitly turns it on.
    //
    // ORDER IS LOAD-BEARING: sync must be torn down BEFORE the Rust vault slot
    // is swapped. With the old ordering, the surviving 250ms registry-pull timer
    // fired after `openVault` and pulled with THIS org's serverVaultId against
    // the NEW folder's tree — creating one vault's structure on the other's
    // server rows and merging their doc maps.
    // Prefer this entry point over `adoptOpenedVault` wherever the caller controls
    // the open, precisely because it can tear down first; `adoptOpenedVault` exists
    // for the picker commands, which open the vault themselves as part of picking.
    // Announce the switch to the chrome (header rename + app-wide overlay) the
    // same way an org switch does — but only when there IS a vault to switch
    // from; a first open from the picker has its own busy state.
    const isSwitch = get().vault != null;
    if (isSwitch) {
      const name = path.split(/[\\/]/).filter(Boolean).pop() ?? "vault";
      set({ switchingVault: { orgId: null, name } });
    }
    try {
      leaveVaultSync();
      await get().adoptOpenedVault(await ipc.openVault(path));
    } finally {
      // Clear only our own claim: an org switch that started meanwhile owns
      // the flag now.
      if (isSwitch && get().switchingVault?.orgId === null) {
        set({ switchingVault: null });
      }
    }
  },

  removeLocalVault: async (path) => {
    // Forget it from this device's recents; the folder and its files stay on
    // disk. If it's the one open now, close it and drop to the empty state —
    // there's no server copy to fall back to, so we don't auto-switch elsewhere.
    await ipc.removeRecentVault(path);
    if (!get().syncEnabled && get().vault?.path === path) {
      get().closeLocalVault();
    }
  },

  deleteLocalVault: async (path) => {
    // Tear down open state FIRST if this is the current folder, so nothing keeps
    // reading from it while it's moved to the trash. Whatever the sync state:
    // a signed-in session with a local folder open used to skip this, so the
    // app kept (and later tried to reopen) a folder that was in the Trash.
    if (get().vault?.path === path) {
      get().closeLocalVault();
    }
    // Move the folder (and all its notes) to the OS trash; this also forgets it
    // from recents and drops a `current` link to it. Destructive — the UI gates
    // it behind the confirm dialog.
    try {
      await ipc.deleteVault(path);
    } finally {
      // Re-read recents either way: the welcome screen mounted when the vault
      // closed above and read them while the folder still existed.
      set((s) => ({ recentsVersion: s.recentsVersion + 1 }));
    }
    forgetVaultPath(path);
  },

  stopSyncForOtherApp: (host) => {
    // Two apps syncing one folder would each send the other's writes as their
    // own. The notes stay open and editable: whatever is written here now
    // reaches the team through the app that holds the folder. The not-syncing
    // strip says so until the vault is opened again.
    const vault = get().vault;
    if (!vault) return;
    leaveVaultSync();
    set({ syncEnabled: false, syncTakenBy: { epoch: vault.epoch, host } });
  },

  closeLocalVault: () => {
    // Detach from the open local folder and drop to the welcome/empty state.
    leaveVaultSync();
    get().closeNote();
    armSyncGate();
    set({
      vault: null,
      ...vaultScopedSyncReset(),
      pendingVaultFolder: null,
    });
    // The welcome screen is now the state to restore: without this, a reload
    // auto-reopens the folder the user just closed (App.tsx's launch reopen
    // reads `last_vault`, which still pointed here).
    void ipc.clearLastVault().catch(() => {
  /* best-effort — worst case the next launch reopens the vault */
});
  },

  applyVaultFolder: async (orgId, path, opts) => {
    // Same ordering rule as openLocalVault: retire the previous vault's sync
    // (scope, timers, registry maps) before Rust points at the new folder.
    leaveVaultSync();
    const v = await ipc.openVaultInRoot(path, { create: opts?.create ?? false });
    enterVaultScope(v, orgId);
    get().closeNote();
    // A new folder is opening: re-arm the open gate for it (the enable below
    // resolves it at the prime). This is a vault the SESSION names, so its
    // folder does sync — say so, rather than making the first click wait for a
    // peek this path already knows the answer to.
    armSyncGate();
    set({
      vault: v,
      personalPins: readPersonalPins(v.path),
      personalHomeDocId: readPersonalHome(v.path, get().homeSectionHidden),
      homePickerOpen: false,
      homeLandingPending: true,
      homeNavigationPath: null,
      ...vaultScopedSyncReset(),
      openFolderIsSynced: true,
      itemColors: readItemColors(v.path),
      itemOrder: readItemOrder(v.path),
      pendingVaultFolder: null,
    });
    rememberOrgVault(orgId, v.path);
    rememberLastVault(orgId);
    // Start sync BEFORE the tree reads, but never WAIT for it.
    //
    // Starting first: the two tree awaits were the window in which another
    // vault switch (or a `vault-opened` event, or StrictMode's double-open in
    // dev) could make this call stale and skip sync entirely, leaving a freshly
    // joined vault sitting there not syncing. `enableSyncForVault` re-checks the
    // epoch internally, so the staleness check still guards the call itself.
    //
    // Not waiting: this used to be awaited, so the sidebar kept showing the
    // vault being LEFT until the whole registry reconcile had finished — a full
    // walk of the vault plus several server listings, i.e. seconds that grew
    // with vault size — while a local vault switched instantly. The folder on
    // disk IS the vault; the tree below is a top-level directory listing that
    // needs nothing from the server. Every state write the reconcile makes is
    // epoch-gated, and it re-reads the tree itself to surface the notes it
    // materialized, so nothing here depends on it finishing. (A note opened
    // before it lands is re-attached by the editor when `syncEnabled` flips.)
    //
    // `deferSync`: `enableSyncForVault` reads the org from the SESSION, so the
    // caller that opens the folder before activating the org must start sync
    // itself once the session names the new vault.
    if (!opts?.deferSync && sameVault(get, v.epoch)) {
      void get()
        .enableSyncForVault({ seedIfEmpty: opts?.seedIfEmpty })
        .catch((e) => console.warn("[sync] enable failed", e));
    }
    await get().refreshTree();
    // Titles wait on the index lock, which the background rebuild holds; the
    // `index-ready` event refreshes them again once it commits, so the switch
    // must not sit behind the rebuild (launch already voids this the same way).
    void get()
      .refreshTitles()
      .catch((e) => console.warn("[vault] title refresh failed", e));
    // A shared link parked on the choose-a-folder prompt resumes here, now
    // that the vault has a folder and its pull has started. Guarded by orgId
    // so a link queued for some OTHER flow isn't eaten by an unrelated bind.
    const queued = peekPendingNoteLink();
    if (queued && parseNoteLink(queued)?.orgId === orgId) {
      await consumeQueuedNoteLink(get);
    }
  },

  // The Set-up prompt's two buttons ARE the #228 recovery pair: with a prompt
  // up, `folderRecoveryTarget` names its vault, so there is one code path.
  chooseVaultFolder: () => get().locateVaultFolder(),

  startEmptyVault: () => get().restoreVaultFolder(),

  restoreVaultFolder: async () => {
    const target = folderRecoveryTarget(get);
    if (!target) return;
    if (!target.orgId) throw new Error("This vault isn't synced, so there is nothing to restore it from.");
    // A missing folder comes back where it was; a vault that never had one
    // ("Start with an empty folder") gets a fresh folder under the vaults root.
    const folder = target.path ?? (await freeVaultFolder(target.orgName));
    // A switch during that read would replace the prompt; binding a folder for the
    // superseded vault would point the Rust slot at the wrong folder.
    if (!target.stillCurrent()) return;
    await get().applyVaultFolder(target.orgId, folder, {
      create: true,
      seedIfEmpty: target.seedIfEmpty,
    });
  },

  locateVaultFolder: async () => {
    const target = folderRecoveryTarget(get);
    if (!target) return;
    const picked = await ipc.pickFolder();
    if (!picked) return; // cancelled the native dialog — keep the prompt up
    // The native picker is the longest await in the app (the user browsing their
    // filesystem), so the prompt can be superseded or dismissed while it is open.
    // Binding this folder then would point the Rust vault slot at it on behalf of
    // a vault that is no longer the one being resolved.
    if (!target.stillCurrent()) return;
    // Deliberately no `seedIfEmpty` passthrough: the user native-picked an
    // EXISTING folder of their own, and a picked folder is adopted exactly as
    // it is (same rule as "Open existing") — even for a just-created vault.
    if (target.orgId) await get().applyVaultFolder(target.orgId, picked);
    else await get().openLocalVault(picked);
  },

  autoRecoverMissingRoot: async () => {
    const v = get().vault;
    const orgId = get().syncEnabled ? (get().session?.activeOrganizationId ?? null) : null;
    // A local-only vault has nothing to sync down: the banner stays.
    if (!v || !orgId) return;
    const still = () =>
      get().vault?.epoch === v.epoch && get().structureNotice.rootMissing && !get().pendingVaultFolder;
    const plan = await planForMissingFolder(orgId, v.path);
    if (!still()) return;
    if (plan.kind === "rebind") {
      await get().applyVaultFolder(orgId, plan.path);
      toast(reboundToastText(v.name, plan.path));
      return;
    }
    if (plan.kind !== "recreate") return; // ask: the banner's choice stands
    try {
      await get().restoreVaultFolder();
    } catch (e) {
      // The banner is still up with its two choices; nothing else to do.
      console.warn("[vault] auto-restore failed; leaving the banner", e);
      return;
    }
    set({ folderAutoRestored: { orgId, name: v.name, path: v.path } });
  },

  resetLocalVaultCopy: async () => {
    const v = get().vault;
    const orgId = get().session?.activeOrganizationId ?? null;
    if (!v || !get().syncEnabled || !orgId) {
      throw new Error("Only a synced vault can be reset. A local vault has no other copy.");
    }
    // Every tab names a file about to be deleted.
    get().closeAllTabs();
    await syncManager.withDeliberateRootChange(async () => {
      // Stop sync before the folder goes: nothing may push, pull or drain
      // against it, and Rust stops the watcher before it deletes.
      leaveVaultSync();
      await ipc.resetVaultLocalCopy(v.path, v.epoch);
      // …then exactly Restore here: the same folder, recreated, synced down.
      await get().applyVaultFolder(orgId, v.path, { create: true });
    });
  },

  unsyncedNotePaths: () => syncManager.unsyncedNotePaths?.() ?? [],

  cancelVaultFolder: async () => {
    const pending = get().pendingVaultFolder;
    clearPendingNoteLink();
    set({ pendingVaultFolder: null });
    if (pending?.previousOrgId) {
      await get().setActiveOrganization(pending.previousOrgId);
    }
  },

  // ---- Vault settings ----

  refreshVaultSettings: async () => {
    const generation = ++vaultSettingsGen;
    const vaultId = syncManager.registry.vaultId;
    if (!vaultId || !get().syncEnabled) {
      set({ rootFrozen: false });
      return;
    }
    const epoch = get().vault?.epoch;
    try {
      const vaults = await authManager.api.listVaults();
      // Same staleness guard as `refreshLocks`: a late answer must not describe
      // the vault we already left.
      if (generation !== vaultSettingsGen || !sameVault(get, epoch) || syncManager.registry.vaultId !== vaultId) return;
      const mine = vaults.find((v) => v.id === vaultId);
      set({ rootFrozen: mine ? vaultRootFrozen(mine) : false });
    } catch {
      // No answer says nothing about the switch: keep what is known. (An older
      // server answers without the field, which reads as not frozen above.)
    }
  },

  setRootFrozen: async (frozen) => {
    const vaultId = syncManager.registry.vaultId;
    if (!vaultId) throw new Error("This vault isn't synced yet.");
    const { rootFrozen } = await authManager.api.updateVaultSettings(vaultId, {
      rootFrozen: frozen,
    });
    vaultSettingsGen++;
    if (syncManager.registry.vaultId === vaultId) set({ rootFrozen });
  },

  // ---- Locks ----

  refreshLocks: async () => {
    const generation = ++locksRefreshGen;
    const vaultId = syncManager.registry.vaultId;
    if (!vaultId || !get().syncEnabled) {
      set({ locks: [], denies: [], lifts: [], locksVaultId: null });
      return;
    }
    const epoch = get().vault?.epoch;
    try {
      const overlay = await authManager.api.listVaultLocks(vaultId);
      // Locks are per-vault; publishing another vault's set would badge the
      // wrong rows in the sidebar.
      if (generation !== locksRefreshGen || !sameVault(get, epoch) || syncManager.registry.vaultId !== vaultId) return;
      // The endpoint returns THREE kinds of row on one response. They MUST stay
      // apart here: everything downstream of `locks` (badges, tooltips, the
      // read-only cap, the row menu's Unlock) assumes every row is a lock. A
      // Private row rendered as a lock would padlock a folder that isn't
      // read-only at all, and an `edit` lift rendered as one would offer Unlock
      // on a grant — which would revoke it.
      //
      // Split on `permission`, not on absence, so a kind this build has never
      // heard of lands in none of the three rather than in the wrong one.
      set({
        locks: overlay
          .filter((s) => s.permission === "locked" || s.permission === "readonly")
          .map((s) => (s.permission === "readonly" ? { ...s, permission: "locked" as const } : s)),
        denies: overlay.filter((s) => s.permission === "denied"),
        lifts: overlay.filter((s) => s.permission === "edit"),
        locksVaultId: vaultId,
      });
    } catch (e) {
      console.warn("[locks] refresh failed", e);
      // A failed read is not evidence that every restriction was removed.
      // Keep the last confirmed overlay until a successful refresh replaces it.
    }
  },

  createLock: async (resourceType, resourceId, principalId) => {
    await authManager.api.createShare({
      resourceType,
      resourceId,
      permission: "locked",
      ...(principalId
        ? { principalType: "user" as const, principalId }
        : { principalType: "org" as const }),
    });
    await get().refreshLocks();
  },

  removeLock: async (shareId) => {
    await authManager.api.revokeShare(shareId);
    await get().refreshLocks();
  },

  // ---- Versioning ----

  openVersionPanel: async (docId) => {
    // Clear first so the panel never shows the previous note's history while the
    // new one loads (they are the same shape, so a stale list looks plausible).
    set({ versionPanelDocId: docId, noteVersions: null, versionPreview: null });
    if (!get().syncEnabled) {
      // Versions live on the server; a local vault has none. The panel says so.
      set({ noteVersions: [] });
      return;
    }
    try {
      const versions = await authManager.api.listNoteVersions(docId);
      // A different note (or no note) is open now — that panel owns the state.
      if (get().versionPanelDocId !== docId) return;
      set({ noteVersions: versions });
    } catch (e) {
      console.warn("[versions] list failed", e);
      if (get().versionPanelDocId !== docId) return;
      set({ noteVersions: [] });
    }
  },

  closeVersionPanel: () =>
    set({ versionPanelDocId: null, noteVersions: null, versionPreview: null }),

  previewVersion: async (versionId) => {
    const docId = get().versionPanelDocId;
    if (!docId) return;
    try {
      const version = await authManager.api.getNoteVersion(docId, versionId);
      // Hover previews race each other constantly; only the newest hover may
      // paint, and only while its own panel is still open.
      if (get().versionPanelDocId !== docId) return;
      set({ versionPreview: { versionId, content: version.content } });
    } catch (e) {
      console.warn("[versions] preview failed", e);
      if (get().versionPreview?.versionId === versionId) set({ versionPreview: null });
    }
  },

  clearVersionPreview: () => set({ versionPreview: null }),

  revertToVersion: async (versionId) => {
    const docId = get().versionPanelDocId;
    if (!docId) throw new Error("No note is open.");
    // Leave the read-only overlay before the write lands, so the editor the user
    // is looking at is the live one that's about to change.
    set({ versionPreview: null });
    await authManager.api.revertNoteToVersion(docId, versionId);
    // The revert usually captures a pre-revert version of its own, so the list
    // the user is looking at is already out of date.
    try {
      const versions = await authManager.api.listNoteVersions(docId);
      if (get().versionPanelDocId !== docId) return;
      set({ noteVersions: versions });
    } catch (e) {
      console.warn("[versions] refresh after revert failed", e);
    }
  },

  refreshCheckpoints: async () => {
    const vaultId = syncManager.registry.vaultId;
    if (!vaultId || !get().syncEnabled) {
      // `null`, not `[]`: a local vault has no checkpoints to *have*, which the
      // tab renders as a sync gate rather than "no checkpoints yet".
      set({ checkpoints: null, checkpointSchedule: null });
      return;
    }
    try {
      const { checkpoints, schedule } = await authManager.api.listCheckpoints(vaultId);
      // Checkpoints are per-vault; publishing another vault's set would offer a
      // revert that rewrites the wrong notes.
      if (syncManager.registry.vaultId !== vaultId) return;
      set({ checkpoints, checkpointSchedule: schedule });
    } catch (e) {
      console.warn("[checkpoints] refresh failed", e);
      if (syncManager.registry.vaultId !== vaultId) return;
      set({ checkpoints: [], checkpointSchedule: null });
    }
  },

  createCheckpoint: async (label) => {
    const vaultId = requireSyncedVaultId(get);
    await authManager.api.createCheckpoint(vaultId, label?.trim() || undefined);
    await get().refreshCheckpoints();
  },

  deleteCheckpoint: async (id) => {
    const vaultId = requireSyncedVaultId(get);
    await authManager.api.deleteCheckpoint(vaultId, id);
    await get().refreshCheckpoints();
  },

  revertVaultToCheckpoint: async (id) => {
    const vaultId = requireSyncedVaultId(get);
    const result = await authManager.api.revertToCheckpoint(vaultId, id);
    // The revert took a pre-revert checkpoint, so the list has grown.
    await get().refreshCheckpoints();
    // Structure changed server-side (notes restored, re-pathed, tombstoned). The
    // server broadcasts `registry-changed` to everyone including us, but pulling
    // here means the vault we just reverted converges on this device without
    // waiting for that round trip.
    syncManager.handleRegistryChanged("revert");
    return result;
  },

  // ---- Billing ----

  refreshBillingConfig: async () => {
    // Gated like every other detached-restore write: a config fetched for the
    // account we just signed out of must not survive into the next one.
    const gen = authInitGen;
    // getBillingConfig never throws — it returns { enabled: false } on any
    // failure (older/self-hosted server), so the billing UI simply stays hidden.
    const billingConfig = await authManager.api.getBillingConfig();
    if (authInitGen !== gen) return;
    set({ billingConfig });
  },

  refreshOrgBilling: async () => {
    const gen = authInitGen;
    const orgId = get().session?.activeOrganizationId;
    if (!orgId || !get().billingConfig?.enabled) {
      set({ orgBilling: null });
      return;
    }
    try {
      const orgBilling = await authManager.api.getOrgBilling(orgId);
      if (authInitGen !== gen) return;
      set({ orgBilling });
    } catch (e) {
      console.warn("[billing] refresh failed", e);
      if (authInitGen !== gen) return;
      set({ orgBilling: null });
    }
  },

  refreshMyBilling: async () => {
    // Account-wide, so it needs a session rather than an active vault — the
    // Billing tab is reachable from a local vault now. Failures are swallowed
    // like refreshOrgBilling's: the list simply doesn't render, it never takes
    // the settings page down with it.
    if (!get().session || !get().billingConfig?.enabled) {
      set({ myBilling: null });
      return;
    }
    try {
      const activeOrgId = get().session?.activeOrganizationId ?? null;
      const wasPro = !!get().myBilling?.vaults.some(
        (vault) => vault.orgId === activeOrgId && vault.plan === "pro",
      );
      const myBilling = await authManager.api.getMyBilling();
      set({ myBilling });
      const isPro = !!myBilling.vaults.some(
        (vault) => vault.orgId === activeOrgId && vault.plan === "pro",
      );
      // An attachment-plan refusal is memoised after the first 402 so watcher
      // retries cannot loop. Only a confirmed Free -> Team transition clears
      // that refusal and schedules a fresh attachment comparison.
      if (!wasPro && isPro) syncManager.recheckAttachmentEntitlement();
      else syncManager.checkAttachmentEntitlement?.();
    } catch (e) {
      console.warn("[billing] mine refresh failed", e);
      set({ myBilling: null });
    }
  },

  // ---- Sync ----

  setSyncStatus: (status) => {
    if (get().syncStatus !== status) console.info(`[sync] badge status ${get().syncStatus} → ${status}`);
    return set(
      status === "synced"
        ? { syncStatus: status, lastSyncedAt: Date.now() }
        : // Leaving "synced" (new doc connecting, offline, error…) clears any
          // stale "Saving…" — pending only makes sense while connected.
          { syncStatus: status, syncPending: false },
    );
  },

  setSyncPending: (pending) => set({ syncPending: pending }),

  // A server ack of all pending changes: this is the real "synced just now".
  markSynced: () => set({ lastSyncedAt: Date.now(), syncPending: false }),
  dismissSyncPause: () => set((s) => ({ syncPauseDismissed: s.syncPause?.since ?? null })),

  setSyncProgress: (progress) => {
    const prev = get().syncProgress;
    if (prev?.phase !== progress?.phase) {
      console.info(
        `[sync] badge progress ${prev?.phase ?? "null"} → ${progress?.phase ?? "null"} ${JSON.stringify(progress ?? null).slice(0, 160)}`,
      );
    }
    // A FRESH arrival at `error` is a new failed run, and the only thing that
    // may un-dismiss the note-limit banner. Later emissions of the same phase
    // (the reporter re-flushes while failures trickle in) must not, or a
    // dismissed banner would pop back up as the counter moved.
    if (prev?.phase !== "error" && progress?.phase === "error") {
      set((s) => ({ failedRunToken: s.failedRunToken + 1 }));
    }
    return set({ syncProgress: progress });
  },

  // Merged rather than replaced: per-doc transitions arrive one (or a batch) at a
  // time over a long run, so a writer never has to hold the whole map. Keys are
  // docIds; a `null` value drops the entry (the doc is no longer tracked).
  patchDocSyncState: (patch) =>
    set((s) => {
      const next = { ...s.docSyncState };
      for (const [docId, state] of Object.entries(patch)) {
        if (state === null) delete next[docId];
        else next[docId] = state;
      }
      return { docSyncState: next };
    }),

  // Replaced, not merged, for the same reason `setDocIdByPath` is: the mirror
  // publishes the whole local binary set each pass, so a merge would keep dots
  // for files that have since been deleted, renamed, or left with the vault.
  setFileSyncState: (states) => set({ fileSyncState: states }),
  setAttachmentSyncBlocked: (blocked) => set({ attachmentSyncBlocked: blocked }),

  // Replaced, not merged: the registry publishes the whole index for the open
  // vault, so a merge would keep rows for notes it has stopped mapping (deleted,
  // renamed, or belonging to the vault we just left).
  setDocIdByPath: (map) => set({ docIdByPath: map }),

  enableSyncForVault: async (opts = {}) => {
    lastSyncRefusal = null;
    // Any enable supersedes a retry still waiting (enableRetry.ts).
    cancelSyncEnableRetry();
    const { session, vault } = get();
    // Every refusal below is an ANSWER — sync is not coming for this folder — so
    // each one releases the open gate rather than leaving the first click to
    // time out against it.
    if (!session || !vault) {
      set({ syncEnabled: false });
      resolveSyncGate();
      return;
    }
    // The command line keeps this folder now: nothing here turns sync back on
    // until the vault is opened again (a new epoch).
    if (get().syncTakenBy?.epoch === vault.epoch) {
      set({ syncEnabled: false });
      resolveSyncGate();
      return;
    }
    const orgId = session.activeOrganizationId;
    if (!orgId) {
      set({ syncEnabled: false });
      resolveSyncGate();
      return;
    }
    // The vault this call is FOR. `reconcile` can take many seconds on a large
    // vault, and the user can switch vaults during it — every `set()` past an
    // await below is gated on this still being the open vault. Without the gate,
    // a finished reconcile for vault A flipped `syncEnabled` back on while vault
    // B was on screen, with the vault engine started for A's server ids.
    const epoch = vault.epoch;
    const stale = () => !sameVault(get, epoch) || get().session?.activeOrganizationId !== orgId;

    // Backstop for every enable path: a folder stamped for a DIFFERENT vault
    // must never be reconciled into this one. The registry discards a foreign
    // `serverVaultId` (registry.ts step 1a) and then backfills the whole tree
    // into a collection of the active org — i.e. it would silently duplicate
    // another vault's (possibly another account's) notes here. The planners
    // (`planTurnOnSync`, `planLanding`) already avoid routing such folders
    // this way; this guard covers every remaining caller.
    const { orgId: stamped, otherServer } = await peekFolderHome(vault.path);
    if (stale()) return;
    if (stamped && (stamped !== orgId || otherServer)) {
      lastSyncRefusal = { kind: "stamp-mismatch", stampedOrgId: stamped, server: otherServer };
      set({ syncEnabled: false });
      resolveSyncGate();
      console.warn(
        `[sync] not enabled: folder is stamped for vault ${stamped}${otherServer ? " on another server" : ""}, not active vault ${orgId}`,
      );
      return;
    }

    // The prime half of `enable`, as a promise `background` callers can return
    // on. Resolved by `onPrimed` below, and by the `finally` regardless — a
    // refused or thrown enable must never leave a caller waiting.
    let resolvePrimed = () => {};
    const primed = new Promise<void>((r) => {
      resolvePrimed = r;
    });

    const tail = (async () => {
      // No tree is passed: `store.tree` is the sidebar's LAZY tree (top level
      // only, unexpanded folders hold an empty `children` placeholder), and
      // reconcile needs every note in the vault. It reads the full tree itself.
      const result = await syncManager.enable(
        session,
        {
          orgId,
          name: vault.name,
          path: vault.path,
          epoch,
          seedIfEmpty: opts.seedIfEmpty,
        },
        {
          onPrimed: () => {
            if (stale()) return;
            // The vault DOES sync and this device knows its doc ids. Say so
            // now: the badge stops reading "Local", and a click on a mapped
            // note gets a provider instead of seeding from disk. The folder is
            // bound first: whatever reacts to `syncEnabled` (Getting started)
            // asks which folder the vault opens with.
            rememberOrgVault(orgId, vault.path);
            rememberLastVault(orgId);
            set({ syncEnabled: true });
            syncManager.setPresenceStatus(get().activityStatus);
            perf.mark("sync-primed");
            resolveSyncGate();
            resolvePrimed();
          },
        },
      );
      // `syncManager.enable` already dropped its own work if the scope went stale;
      // this guard keeps the STORE from claiming sync is on for the wrong vault.
      if (stale()) return;
      // A newer enable for this same vault replaced this one while it waited
      // on the server: that one owns the state, the gate and any retry.
      if (!result.ok && result.superseded) return;
      // This folder is now the one this vault opens with (bound before the
      // store says so, as above).
      if (result.ok) {
        rememberOrgVault(orgId, vault.path);
        rememberLastVault(orgId);
      }
      set({ syncEnabled: result.ok });
      // Either outcome is an answer: nothing is left for a waiting open to
      // gain by waiting longer.
      resolveSyncGate();
      if (result.ok) {
        syncEnableRetryAttempt = 0;
        perf.mark("sync-enabled");
        // Broadcast the user's current activity status on this session's presence.
        syncManager.setPresenceStatus(get().activityStatus);
        // Reconcile may have materialized server-only notes onto disk; refresh so
        // the sidebar reflects the full vault, not just what was already local.
        // Independent reads (disk tree, index titles, server locks, server
        // settings): run them together instead of four serial round trips.
        // Each one re-checks its own vault epoch before writing state.
        await Promise.all([
          get().refreshTree(),
          get().refreshTitles(),
          get().refreshLocks(),
          get().refreshVaultSettings(),
        ]);
        if (stale()) return;
        // A brand-new vault was just seeded with welcome content — greet the
        // user with the welcome note if nothing else is open.
        // Not when the start pop-up took the vault instead: nothing is written yet.
        if (result.seeded && !get().openNote && get().titles.some((t) => t.path === WELCOME_NOTE_PATH)) {
          await get().openNoteByPath(WELCOME_NOTE_PATH);
        }
      } else {
        set({ locks: [] });
        if (result.reason) console.warn("[sync] not enabled:", result.reason);
        // A passing failure of the first reconcile ("server busy", a server
        // restarting, a timeout): run the whole enable again by itself, as the
        // vault-key pause does, instead of leaving sync off until a restart. A
        // retry never seeds: welcome content is for the first, user-made enable.
        if (result.retryable) {
          const wait = enableRetryDelayMs(syncEnableRetryAttempt++);
          console.warn(`[sync] will try again in ${Math.round(wait / 1000)} s`);
          cancelSyncEnableRetry(); // two overlapping enables never leave two timers
          syncEnableRetryTimer = setTimeout(() => {
            syncEnableRetryTimer = null;
            if (stale() || get().syncEnabled) return;
            void get()
              .enableSyncForVault({ background: opts.background })
              .catch((e) => console.warn("[sync] enable retry failed", e));
          }, wait);
        }
        // W3: paused for the vault key. Nothing on disk was touched; run the
        // whole enable again once the key state is known and safe.
        if (result.reason === VAULT_KEY_PAUSE_REASON) {
          lastSyncRefusal = { kind: "vault-key" };
          const off = onVaultKeyBlockChange((_vaultId, blocked) => {
            if (blocked) return;
            off();
            if (!stale()) void get().enableSyncForVault(opts);
          });
        }
      }
    })().finally(resolvePrimed);

    if (opts.background) {
      // The launch and the vault switch: the vault is usable at the prime, and
      // the reconcile (plus its tree/titles/locks/settings tail) has no
      // business in front of the user.
      void tail.catch((e) => console.warn("[sync] background enable failed", e));
      await primed;
      return;
    }
    await tail;
  },
}));

/**
 * The server note-collection id for the open vault, for the checkpoint calls
 * that cannot be a no-op. Throws (rather than returning null) because every
 * caller is a user-initiated write whose failure must be visible.
 */
function requireSyncedVaultId(get: () => AppStore): string {
  const vaultId = syncManager.registry.vaultId;
  if (!vaultId || !get().syncEnabled) {
    throw new Error("Turn on sync for this vault to use checkpoints.");
  }
  return vaultId;
}

/** Password unlock of the account key, capped so sign-in never waits long. */
const PASSWORD_UNLOCK_WAIT_MS = 8_000;
async function passwordUnlockBounded(server: string, userId: string, password: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  await Promise.race([
    vaultKeysPasswordUnlock(server, userId, password),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, PASSWORD_UNLOCK_WAIT_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);
}

async function launchPasswordUnlock(serverUrl: string, userId: string, email: string | null | undefined): Promise<void> {
  if (!email) return;
  // A stale remembered password is tried once, never on every launch (each
  // try counts in the sign-in throttle); see lib/vaultKeys/launchUnlock.ts.
  await runLaunchUnlock({
    server: serverUrl,
    userId,
    loadPassword: () => loadRememberedPassword(serverUrl, email),
    unlock: (password) => vaultKeysPasswordUnlock(serverUrl, userId, password),
  });
}

/** Profile saves, one after another (see updateProfile). */
let profileSaves: Promise<void> = Promise.resolve();

function errMsg(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}

// ---- dev only: never hot-swap this module in half ---------------------------
//
// The same reason `lib/sync/docSession.ts` ends this way: `useStore` is a module
// singleton and the manager→store wiring happens once per page load inside
// `initAuth`. An HMR round that re-executes this file hands the app a brand-new
// store (no vault, no session) that nothing re-initialises. Reload instead;
// stripped from production builds.
if (import.meta.hot) {
  import.meta.hot.accept(() => {
    window.location.reload();
  });
}

// The signed-in user's picture feeds the shared avatar rule: the directory (so
// every surface that knows only their id draws the account bar's face) and the
// presence payload (so teammates see the picked character too). A change is
// re-published on any live presence at once.
{
  let lastImage: string | null | undefined;
  const publishSelfAvatar = (session: AppStore["session"]) => {
    const image = session?.user.image ?? null;
    setSelfAvatarImage(session?.user.id, image);
    if (image === lastImage) return;
    const first = lastImage === undefined;
    lastImage = image;
    if (!first && session) syncManager.setPresenceStatus(useStore.getState().activityStatus);
  };
  publishSelfAvatar(useStore.getState().session);
  useStore.subscribe((s, prev) => {
    if (s.session !== prev.session) publishSelfAvatar(s.session);
  });
}

// The editor text size is a CSS token on :root, so it must be published once at
// startup (after restart) as well as on every change.
applyEditorFontSize(useStore.getState().editorFontSize);

// Vault appearance: recompute the effective look whenever the open vault (or
// its org) changes, and fetch that org's defaults once per open. A switch to a
// local vault or another team drops the previous vault's theme immediately.
useStore.getState().applyAppearance();
useStore.subscribe((state, prev) => {
  const org = (st: typeof state) =>
    st.vault && st.syncEnabled ? (st.session?.activeOrganizationId ?? null) : null;
  const now = org(state);
  const before = org(prev);
  if (now !== before || state.vault !== prev.vault) {
    state.applyAppearance();
    if (now && (now !== before || state.vault?.path !== prev.vault?.path)) {
      void state.loadVaultAppearance(now);
    }
  } else if (
    now &&
    state.vaultSyncStatus === "synced" &&
    prev.vaultSyncStatus !== "synced"
  ) {
    // Appearance is not in the channel's `ready`: refetch on every (re)connect
    // so a frame missed while disconnected cannot leave a stale look.
    void state.loadVaultAppearance(now);
  }
  // The account-scoped legacy auto-colour key needs the user id: migrate with
  // it the first time a session appears on a device that never migrated.
  if (state.session?.user.id !== prev.session?.user.id && state.session?.user.id) {
    const overrides = readAppearanceOverrides(state.session.user.id);
    if (JSON.stringify(overrides) !== JSON.stringify(state.appearanceOverrides)) {
      useStore.setState({ appearanceOverrides: overrides });
      state.applyAppearance();
    }
  }
});

// The Members and access caches are paint-only but keyed per server, not per
// account: sign-out, a different account or a different server forgets them
// so one account's roster never paints for another (#307).
useStore.subscribe((state, prev) => {
  if (
    state.serverUrl !== prev.serverUrl ||
    (prev.session != null && state.session == null) ||
    (state.session?.user.id ?? null) !== (prev.session?.user.id ?? null)
  ) {
    resetMembersAccessCaches();
  }
});

// Registry pull → store mirror (see `lib/sync/vaultVisibility`).
vaultVisibility.subscribe((v) => useStore.setState({ vaultVisibility: v }));

// A timed status set before a restart still clears on time.
scheduleStatusClear(useStore.getState().activityStatusUntil);

/** The start pop-up was gone through on this computer (a record only: every
 *  new vault asks again since 2026-12-19). */
export const ONBOARDING_SEEN_KEY = "baalda.onboardingSeen";

// Per account: another account signing in here must not inherit the mark.
const markOwedKey = () => `context.onboarding.markOwed.${useStore.getState().session?.user.id ?? ""}`;
function sendSeenMark(): void {
  const key = markOwedKey();
  void authManager.api.markOnboardingSeen().then(
    () => { try { localStorage.removeItem(key); } catch { /* blocked */ } },
    () => { try { localStorage.setItem(key, "1"); } catch { /* blocked */ } },
  );
}

/** It was gone through (a way chosen, or the pop-up closed): recorded for the
 *  account and on this computer. Nothing reads it to hide the pop-up any more:
 *  each new vault asks how to start. */
export function rememberOnboardingSeen(): void {
  try {
    localStorage.setItem(ONBOARDING_SEEN_KEY, "1");
  } catch {
    /* storage blocked: the account mark still holds */
  }
  if (useStore.getState().authStatus === "signed-in") sendSeenMark();
}


let startDecision: { epoch: ipc.VaultEpoch; offer: boolean } | null = null;
/** The answer for a vault just opened, so seeding doesn't ask the account again. */
export function rememberStartDecision(epoch: ipc.VaultEpoch, offer: boolean): void {
  startDecision = { epoch, offer };
}

/**
 * Asked BEFORE a new vault's folder is made: Rust opens it as part of creating
 * it and announces it at once (`vault-opened` → `setVault`), so a decision
 * taken afterwards let its page show first, the pop-up a moment later. The
 * answer is used by the first vault opened in the next 15 s (path from
 * `createVault`).
 */
let pendingStart: { offer: boolean; at: number; path: string | null } | null = null;
const PENDING_START_MS = 15_000;
export async function prepareStartChoice(_parent: string, _name: string): Promise<void> {
  // Every vault made here asks how to start (decided 2026-12-19), unless the
  // person switched that help off in Account Settings.
  pendingStart = { offer: !startGuidesOff(), at: Date.now(), path: null };
}
/**
 * Make a new vault's folder (Rust opens it as it makes it) with its start
 * pop-up decided first. A failed create leaves nothing prepared, or the next
 * vault opened (an existing folder) could claim it.
 */
export async function createVaultWithStart(parent: string, name: string): Promise<ipc.VaultInfo> {
  await prepareStartChoice(parent, name);
  try {
    const made = await ipc.createVault(parent, name);
    // Always a folder that didn't exist: anything saved here under its path is
    // from an earlier vault there, deleted outside the app (a finished or hidden
    // list, a way already picked), and would leave this one without its list.
    forgetGettingStarted(made.path);
    // New, whatever it holds once seeded: never offered the list for vaults
    // used before it existed.
    markMadeHere(made.path);
    return made;
  } catch (e) {
    pendingStart = null;
    throw e;
  }
}
/** The answer prepared for this vault, if any (the first vault opened claims it). */
function preparedStartFor(path: string): boolean | null {
  const p = pendingStart;
  if (!p || Date.now() - p.at > PENDING_START_MS) return null;
  if (p.path === null) p.path = path;
  return p.path === path ? p.offer : null;
}

/**
 * A new, empty vault: show "How do you want to start?" (then Getting started).
 * Every vault made here gets it, signed in or out, whatever other vaults the
 * person has (decided 2026-12-19; it was once per account). True when it is
 * shown; false seeds the starter notes straight away (lib/vault/seed.ts).
 */
export async function offerStartChoice(): Promise<boolean> {
  const epoch = useStore.getState().vault?.epoch;
  // Help switched off: nothing to go through, so the vault starts with the
  // starter notes (false = seed them now), never empty.
  if (startGuidesOff()) {
    startDecision = null;
    return false;
  }
  // Decided as the vault opened (and shown with it, when offered).
  if (startDecision && epoch !== undefined && startDecision.epoch === epoch) {
    const offered = startDecision.offer;
    startDecision = null;
    return offered;
  }
  if (!sameVault(useStore.getState, epoch)) return true;
  useStore.getState().setStartChoice(true);
  return true;
}

setStartChoiceHandler(offerStartChoice);
