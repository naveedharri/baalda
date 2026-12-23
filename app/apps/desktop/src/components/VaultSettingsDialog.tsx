/* The vault-settings dialog and its nine tabs — the whole settings surface of
   the app, split out of `AccountMenu.tsx` so it can load on demand. Nothing
   here is on the first screen: the sidebar footer (identity bar + popovers)
   stays eager, and this chunk lands when someone actually opens settings. */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  type BillingUsage,
  type MyBillingAccount,
  type MyBillingVault,
  type UnsyncPreview,
  type VaultCheckpoint,
} from "../lib/api";
import { toast } from "../lib/toast";
import { noteCountLabel } from "./versionFormat";
import { RowActionsMenu } from "./RowActionsMenu";
import { authManager } from "../lib/auth/authManager";
import {
  classifyLimitError,
  formatBytes,
  LEGACY_PRO_BENEFITS,
  legacyFreePlanExplanation,
  type LimitKind,
  limitFromError,
  planPillLabel,
  subscriptionStatusLine,
  transferTargets,
  vaultPlanLine,
  vaultLimitReason,
} from "../lib/billing";
import * as ipc from "../lib/ipc";
import { requestTurnOnSyncAfterAuth, useStore } from "../store";
import { MembersAccessTab, prefetchRoster } from "./MembersAccessTab";
import { AsyncButton } from "./AsyncButton";
import { McpTab } from "./McpTab";
import { ConfirmDialog } from "./ConfirmDialog";
import { useResetLocalCopy } from "./useResetLocalCopy";
// Static, not via ./Face: this module is itself a lazy chunk, so it pays for
// the avatar chunk it is already loading.
import { LimitNudge } from "./LimitNudge";
import { MenuIcon } from "./MenuIcon";
import { SettingsModal } from "./SettingsModal";
import { SettingsCrossLink } from "./SettingsCrossLink";
import { SettingsTip, SettingsTipSlot } from "./SettingsTip";
import { Switch } from "./Switch";
import { ThemeToggle } from "./ThemeToggle";
import { DARK_MODE_ENABLED } from "../lib/theme";
import { AppearanceRows } from "./AppearanceRows";
import {
  APPEARANCE_DEFAULTS,
  vaultAppearanceValues,
  type AppearanceKey,
  type AppearanceSettings,
  type ResolvedAppearance,
} from "../lib/appearanceSettings";
import { formatPrice, perLabel, UpgradeDialog } from "./UpgradeDialog";
import { useLocalFolderClasses, useLocalVaults } from "./useVaultLists";
import { visibleFolders } from "../lib/vault/vaultList";
import { VaultIconSettings } from "./VaultIconSettings";
import { VaultDashboardsTab } from "./VaultDashboardsTab";
import { AccountVaultsTab } from "./AccountVaultsTab";
import { SkillsTab } from "./skills/SkillsTab";
import { VaultKeySection } from "./VaultKeySection";
import { SaveVaultKeyCard } from "./SaveVaultKeyCard";
import { GiveVaultCard } from "./GiveVault";
import { syncManager } from "../lib/sync/docSession";
import { AGENT_SKILLS_ICON_PATH } from "./skills/parts";

// Defined in `lib/settingsTabs.ts` so the store can name a tab without importing
// this component; re-exported here so every existing importer is unchanged.
export type { SettingsTab } from "../lib/settingsTabs";
import type { SettingsTab } from "../lib/settingsTabs";
import { PlanHeader } from "./PlanHeader";

// Sections that only make sense once the vault is synced to an org. On a
// local vault they're shown but locked, with a "Turn on sync" gate.
//
// Billing is deliberately NOT one of them (#109). Someone working in a local
// folder can still own vaults that are billing, and a subscription left behind
// by a DELETED vault has to be reachable from somewhere or the money is
// unrecoverable. Only the per-vault card at the top of that tab needs a synced
// vault, and it says so itself.
const TEAM_TABS = new Set<SettingsTab>([
  "members",
  "mcp",
  "skills",
  "versioning",
]);

/** General tab: name, folder, and sync state (incl. the Turn-on-sync CTA). */
const GENERAL_TAB: { id: SettingsTab; label: string; icon: React.ReactNode } = {
  id: "general",
  label: "General",
  icon: (
    <MenuIcon>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </MenuIcon>
  ),
};

const SETTINGS_TABS: Array<{ id: SettingsTab; label: string; icon: React.ReactNode }> = [
  {
    id: "vaults",
    label: "Vaults",
    icon: (
      <MenuIcon>
        <rect x="3" y="3" width="7" height="7" rx="1.5" />
        <rect x="14" y="3" width="7" height="7" rx="1.5" />
        <rect x="3" y="14" width="7" height="7" rx="1.5" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
      </MenuIcon>
    ),
  },
  {
    id: "members",
    label: "People and access",
    icon: (
      <MenuIcon>
        <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
        <circle cx="9" cy="7" r="4" />
        <path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
      </MenuIcon>
    ),
  },
  { id: "dashboards", label: "Dashboards", icon: <MenuIcon><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></MenuIcon> },
  {
    id: "mcp",
    label: "MCP",
    icon: (
      <MenuIcon>
        <path d="M4 17l6-6-6-6" />
        <path d="M12 19h8" />
      </MenuIcon>
    ),
  },
  {
    id: "skills",
    label: "Agent Skills",
    icon: (
      <MenuIcon>
        <path d={AGENT_SKILLS_ICON_PATH} />
      </MenuIcon>
    ),
  },
  {
    id: "versioning",
    label: "Versioning",
    icon: (
      <MenuIcon>
        <path d="M3 12a9 9 0 1 0 2.6-6.4" />
        <path d="M3 4v4h4" />
        <path d="M12 8v4l3 2" />
      </MenuIcon>
    ),
  },
  {
    id: "import-export",
    label: "Import / Export",
    icon: (
      <MenuIcon>
        <path d="M12 3v10" />
        <path d="m8 9 4 4 4-4" />
        <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
      </MenuIcon>
    ),
  },
  {
    id: "appearance",
    label: "Appearance",
    icon: (
      <MenuIcon>
        <circle cx="12" cy="12" r="10" />
        <path d="M12 2a10 10 0 0 1 0 20 5 5 0 0 1 0-10 5 5 0 0 0 0-10" />
      </MenuIcon>
    ),
  },
];

/** The Billing tab, inserted after Members only when the server has billing on. */
const BILLING_TAB: { id: SettingsTab; label: string; icon: React.ReactNode } = {
  id: "billing",
  label: "Billing",
  icon: (
    <MenuIcon>
      <rect x="2" y="5" width="20" height="14" rx="2" />
      <path d="M2 10h20" />
    </MenuIcon>
  ),
};

/**
 * Vault settings — a centered modal over the app (sharing its shell with
 * Account settings via {@link SettingsModal}): everything about the vault lives
 * here. Members (roster + join code + invites), Permissions (RBAC locks), and
 * Appearance (the vault's appearance defaults).
 */
/** Redesign preview: plain-word names for a few tabs. */
const RD_LABEL: Partial<Record<string, string>> = {
  members: "People and access",
  versioning: "Version history",
  "import-export": "Import and export",
  mcp: "MCP",
};
const rdLabel = (t: { id: string; label: string }) => RD_LABEL[t.id] ?? t.label;

export function VaultSettingsDialog({
  onClose,
  onRequestSignIn,
  initialTab,
  initialSection,
}: {
  onClose: () => void;
  onRequestSignIn?: () => void;
  initialTab?: SettingsTab;
  /** A `[data-settings-section]` in the opening tab to scroll to and highlight. */
  initialSection?: string;
}) {
  const [tipSlot, setTipSlot] = useState<HTMLElement | null>(null);
  const session = useStore((s) => s.session);
  const organizations = useStore((s) => s.organizations);
  const members = useStore((s) => s.members);
  const billingConfig = useStore((s) => s.billingConfig);
  const vault = useStore((s) => s.vault);
  const syncEnabled = useStore((s) => s.syncEnabled);
  const locals = useLocalVaults();

  const visibleTab = (t: SettingsTab): SettingsTab =>
    t === "vaults" && session ? "general" : t;
  const [tab, setTabRaw] = useState<SettingsTab>(visibleTab(initialTab ?? "general"));
  /** Bumped when the active nav item is clicked again, so a tab can return to its first page. */
  const [tabReset, setTabReset] = useState(0);
  const contentRef = useRef<HTMLElement>(null);
  useEffect(() => { if (contentRef.current) contentRef.current.scrollTop = 0; }, [tab, tabReset]);
  useEffect(() => {
    // The section renders a beat after the tab and then fills in (it loads its
    // own state: the key row arrives last), and the dialog is still opening.
    // So wait, up to 4 s, until the section is there AND the page has stopped
    // changing height for 300 ms; scrolling at first sight left it off-screen
    // on some window sizes once the page grew under it (2026-11-29).
    // "invite" is an action (the invite window), not a place on the page.
    if (!initialSection || initialSection === "invite") return;
    const timers: number[] = [];
    let tries = 0;
    let lastHeight = -1;
    let steady = 0;
    const inView = (el: HTMLElement, box: HTMLElement): boolean => {
      const r = el.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      return r.top >= b.top - 1 && r.bottom <= b.bottom + 1;
    };
    const place = (el: HTMLElement, box: HTMLElement, smooth: boolean): void => {
      // Taller than the pane: its top, so the heading shows. Else centred,
      // which for the last section of a page means the bottom of the page.
      const fits = el.getBoundingClientRect().height <= box.clientHeight - 48;
      el.scrollIntoView({ block: fits ? "center" : "start", behavior: smooth ? "smooth" : "auto" });
    };
    const timer = window.setInterval(() => {
      const box = contentRef.current;
      const el = box?.querySelector<HTMLElement>(`[data-settings-section="${CSS.escape(initialSection)}"]`) ?? null;
      tries++;
      if (box && el) {
        const h = box.scrollHeight;
        steady = h === lastHeight ? steady + 1 : 0;
        lastHeight = h;
      }
      if (!(box && el && steady >= 3) && tries < 40) return;
      window.clearInterval(timer);
      if (!box || !el) return;
      place(el, box, true);
      // Once the smooth scroll has landed: still not in view (the page moved
      // again), go there at once; then light it up where the eye now is.
      timers.push(window.setTimeout(() => {
        if (!inView(el, box)) place(el, box, false);
        el.classList.add("settings-section-flash");
        timers.push(window.setTimeout(() => el.classList.remove("settings-section-flash"), 2600));
      }, 450));
    }, 100);
    return () => {
      window.clearInterval(timer);
      for (const t of timers) window.clearTimeout(t);
    };
  }, [initialSection]);
  const setTab = (t: SettingsTab) => setTabRaw(visibleTab(t));
  // MCP's agent tip opens People and access with Add agent already open.
  const [addAgentAsked, setAddAgentAsked] = useState(false);
  // Getting started's "Invite someone" opens it with the invite window already open.
  // (The dialog is rebuilt for every request, so its first value is enough.)
  const [inviteAsked, setInviteAsked] = useState(initialSection === "invite");

  // Esc, click-away, focus and the backdrop all live in `SettingsModal`.
  const activeOrg =
    organizations.find((o) => o.id === session?.activeOrganizationId) ?? null;
  // Is the vault we're looking at actually syncing to an org? A local
  // vault (signed out, or an unsynced local folder) shows a reduced page
  // with the team sections locked behind "Turn on sync".
  const isSynced = syncEnabled && !!activeOrg;
  const billingEnabled = billingConfig?.enabled === true;
  // Team model: the plan lives on the account (Account Settings → Plan &
  // Billing), so this vault's page shows its usage. Same tab id, so a
  // `requestSettings("billing")` deep link still lands here.
  const teamBilling = billingConfig?.model === "team";

  // The vault list lives in Account Settings → Vaults (2026-10-07). Only a
  // signed-out app with local folders keeps it here: it has no account page.
  // Signed out every stamped folder is hidden there (`visibleFolders`), so the
  // tab appears only when an unstamped local folder remains to list.
  const localClasses = useLocalFolderClasses(session ? [] : locals, []);
  const showVaults =
    !session &&
    localClasses.resolved &&
    visibleFolders(locals, localClasses.classes).length > 0;
  const tabs = useMemo(() => {
    const out = [GENERAL_TAB];
    // Appearance holds the vault's defaults for everyone, so a local vault has
    // nothing on it while dark mode (its Theme switch) is off: no empty page.
    const hideAppearance = !isSynced && !DARK_MODE_ENABLED;
    out.push(
      ...SETTINGS_TABS.filter(
        (t) => (showVaults || t.id !== "vaults") && !(hideAppearance && t.id === "appearance"),
      ),
    );
    if (billingEnabled) {
      const idx = out.findIndex((t) => t.id === "dashboards");
      out.splice(
        idx >= 0 ? idx + 1 : out.length,
        0,
        teamBilling ? { ...BILLING_TAB, label: "Usage" } : BILLING_TAB,
      );
    }
    return out;
  }, [showVaults, billingEnabled, teamBilling, isSynced]);

  // Warm the Members tab's roster as the dialog opens (#307); paint only.
  useEffect(() => {
    const orgId = session?.activeOrganizationId ?? null;
    const me = members.find((m) => m.userId === session?.user.id);
    if (!orgId || !me) return;
    prefetchRoster(orgId, me.role === "owner" || me.role === "admin");
  }, [session, members]);

  if (!session && !vault) return null;
  const myMember = members.find((m) => m.userId === session?.user.id);
  const canManage = myMember?.role === "owner" || myMember?.role === "admin";
  // Stricter than `canManage`: making a vault local only destroys the server
  // copy for everyone, so an admin may not do it (the server agrees — 403
  // `owner_only`) and the control simply isn't drawn for them.
  const isOwner = myMember?.role === "owner";
  const activeTab = tabs.find((t) => t.id === tab) ?? tabs[0];
  const lockedTab = TEAM_TABS.has(activeTab.id) && !isSynced;
  // Render what the nav shows: a requested tab that is not offered yet (the
  // signed-out Vaults list before the recents load) paints the first tab.
  const shown = activeTab.id;

  return (
    <SettingsModal
      label={isSynced ? "Vault settings" : "Local vault settings"}
      onClose={onClose}
    >
      <header className="settings-page-header">
        <div className="settings-title">
          <span className="settings-eyebrow">
            {isSynced ? "Vault settings" : "Local vault"}
          </span>
          {/* The session's active org outlives a switch to a local folder, so
              its name only titles the dialog while that vault is the synced one. */}
          <h1>{(isSynced ? activeOrg?.name : null) ?? vault?.name ?? "Vault"}</h1>
        </div>
        <button className="icon-btn" onClick={onClose} aria-label="Close settings" title="Close (Esc)">
          ✕
        </button>
      </header>

      <div className="settings-body">
        <nav className="settings-nav" aria-label="Settings sections">
          {tabs.map((t) => {
            const locked = TEAM_TABS.has(t.id) && !isSynced;
            return (
              <button
                key={t.id}
                type="button"
                className={`menu-item${tab === t.id ? " active" : ""}${locked ? " locked" : ""}`}
                onClick={() => {
                  // Re-clicking the active item resets its sub-pages (#308).
                  if (tab === t.id) setTabReset((n) => n + 1);
                  else setTab(t.id);
                }}
                title={locked ? "Turn on sync to unlock" : undefined}
              >
                {t.icon}
                <span className="menu-item-label">{rdLabel(t)}</span>
                {locked && (
                  <svg
                    className="nav-lock"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <rect x="5" y="11" width="14" height="10" rx="2" />
                    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                  </svg>
                )}
              </button>
            );
          })}
          {session && (
            <SettingsCrossLink
              label="Account settings"
              onOpen={() => useStore.getState().requestAccountSettings("profile")}
            />
          )}
        </nav>

        <div className="settings-main">
          <SettingsTipSlot.Provider value={tipSlot}>
            <section key={shown} ref={contentRef} className="settings-content rd-tab-in" aria-label={activeTab.label}>
              {/* People and access (and Skills) swap the title for a back link
                  while a profile (or a skill) is open. */}
              {!((shown === "members" || shown === "skills" || shown === "mcp" || shown === "vaults") && !lockedTab) && <h2 className="settings-section-title">{rdLabel(activeTab)}</h2>}
              {shown === "general" ? (
                <GeneralTab
                  isSynced={isSynced}
                  canManage={canManage}
                  isOwner={isOwner}
                  activeOrgName={activeOrg?.name ?? null}
                  onRequestSignIn={onRequestSignIn}
                />
              ) : shown === "dashboards" ? (
                <VaultDashboardsTab onClose={onClose} resetToken={tabReset} />
              ) : lockedTab ? (
                <SyncGate label={activeTab.label} onRequestSignIn={onRequestSignIn} />
              ) : shown === "vaults" ? (
                <AccountVaultsTab onRequestSignIn={onRequestSignIn} />
              ) : shown === "members" ? (
                <MembersAccessTab
                  canManage={canManage}
                  onOpenTab={setTab}
                  onCloseSettings={onClose}
                  resetToken={tabReset}
                  startAddAgent={addAgentAsked}
                  onAddAgentStarted={() => setAddAgentAsked(false)}
                  startInvite={inviteAsked}
                  onInviteStarted={() => setInviteAsked(false)}
                  roleKnown={!!myMember}
                />
              ) : shown === "billing" ? (
                <BillingTab canManage={canManage} isSynced={isSynced} />
              ) : shown === "mcp" ? (
                <McpTab
                  manager={canManage}
                  onAddAgent={
                    canManage
                      ? () => {
                          setAddAgentAsked(true);
                          setTab("members");
                        }
                      : undefined
                  }
                />
              ) : shown === "skills" ? (
                <SkillsTab canManage={canManage} resetToken={tabReset} />
              ) : shown === "versioning" ? (
                <VersioningTab canManage={canManage} />
              ) : shown === "import-export" ? (
                <ImportExportTab />
              ) : (
                <AppearanceTab canManage={canManage} isSynced={isSynced} />
              )}
            </section>
          </SettingsTipSlot.Provider>
          <div className="settings-tip-slot" ref={setTipSlot} />
        </div>
      </div>
    </SettingsModal>
  );
}

/**
 * General tab: the identity of the current vault. Its heart is the
 * Turn-on-sync card for a local vault — which adopts the folder you're
 * already in (files and all) rather than making you set up a new one.
 */
function GeneralTab({
  isSynced,
  canManage,
  isOwner,
  activeOrgName,
  onRequestSignIn,
}: {
  isSynced: boolean;
  /** Owner/admin — the only roles that may flip a vault-wide latch. */
  canManage: boolean;
  /** Owner alone — the only role that may destroy the server copy. */
  isOwner: boolean;
  activeOrgName: string | null;
  onRequestSignIn?: () => void;
}) {
  const vault = useStore((s) => s.vault);
  const authStatus = useStore((s) => s.authStatus);
  // The sidebar paints before the session restore finishes, so this page can be
  // open while we still don't know whether anyone is signed in.
  const authPending = authStatus === "unknown";
  const activeOrgId = useStore((s) => s.session?.activeOrganizationId ?? null);
  // Same identity the sidebar switcher keys its icons on.
  const iconIdentity =
    isSynced && activeOrgId ? `org:${activeOrgId}` : vault ? `local:${vault.path}` : null;

  const [name, setName] = useState(vault?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [limitNudge, setLimitNudge] = useState<{ kind: LimitKind; limit: number | null } | null>(
    null,
  );
  const [upgradeOpen, setUpgradeOpen] = useState(false);

  const turnOn = async () => {
    if (authStatus !== "signed-in") {
      // Not signed in yet — launch sign-in right here instead of dead-ending.
      // After sign-in the button becomes "Turn on sync" (the page stays open).
      onRequestSignIn?.();
      return;
    }
    setBusy(true);
    setError(null);
    setLimitNudge(null);
    try {
      await useStore.getState().turnOnSyncForCurrentVault(name.trim() || undefined);
    } catch (e) {
      const kind = classifyLimitError(e);
      if (kind) {
        const limit = limitFromError(e);
        setLimitNudge({ kind, limit });
        // Team model: the refusal IS the upgrade moment, so the plan comparison
        // opens at once; the nudge stays behind it for after a close.
        const st = useStore.getState();
        if (kind === "vault_limit" && st.billingConfig?.model === "team") {
          st.requestUpgradeDialog({
            reason: vaultLimitReason(limit ?? st.billingConfig.freeLimits?.vaultsPerUser ?? 1, st.billingConfig.plus),
          });
        }
      } else {
        const message = e instanceof Error ? e.message : String(e);
        setError(message);
        // The inline line can be scrolled out of view, and the button simply
        // returns to idle — which reads as "nothing happened". A sticky toast is
        // always visible (#85).
        toast(`Couldn't turn on sync: ${message}`, "error");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {/* Only an owner with no other way back sees it; it renders nothing otherwise. */}
      {isSynced && isOwner && syncManager.registry.vaultId && (
        <SaveVaultKeyCard vaultId={syncManager.registry.vaultId} vaultName={activeOrgName ?? "Vault"} />
      )}
      {iconIdentity && (
        <>
          {/* One icon per vault. A synced vault's belongs to the org: members see
              the owner's picker with every action disabled. */}
          <VaultIconSettings
            identity={iconIdentity}
            name={(isSynced ? activeOrgName : null) ?? vault?.name ?? ""}
            canEdit={!isSynced || canManage}
          />
          {/* A synced vault's next row (Freeze vault root) brings its own divider. */}
          {!isSynced && <div className="menu-sep" />}
        </>
      )}
      {!isSynced && (
        <>
          <div className="muted">
            {activeOrgName
              ? "You're viewing a local folder. Turn on sync to keep this vault on your account and across devices."
              : "This vault lives only on this computer. Turn on sync to reach it from other devices, or invite people to it."}
          </div>

          <div className="sync-promo">
            <h3 className="sync-promo-title">Turn on sync &amp; sharing</h3>
            <p className="sync-promo-desc">
              Keeps the notes and folders already here, so there's nothing to re-import.
              Enables live collaboration and lets you invite people. Everyone in the
              vault can edit by default; you choose who sees what.
            </p>
            <div className="row invite-bar">
              <input
                placeholder="Vault name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void turnOn();
                }}
              />
              {/* Disabled while the session restore runs: its answer decides
                  whether this button turns sync on or raises a sign-in card,
                  and pressing it in between would do the wrong one. */}
              <button
                className="primary"
                disabled={busy || authPending}
                onClick={() => void turnOn()}
              >
                {busy
                  ? "…"
                  : authPending
                    ? "Checking your account…"
                    : authStatus === "signed-in"
                      ? "Turn on sync"
                      : "Sign in to turn on"}
              </button>
            </div>
            {!authPending && authStatus !== "signed-in" && (
              <div className="muted">You'll need to sign in first. This button will prompt you.</div>
            )}
            {error && <div className="auth-error">{error}</div>}
            {limitNudge && (
              <LimitNudge
                kind={limitNudge.kind}
                limit={limitNudge.limit}
                onUpgrade={() => setUpgradeOpen(true)}
              />
            )}
          </div>
        </>
      )}

      {isSynced && canManage && <FreezeRootRow canManage={canManage} />}

      <div className="menu-sep" />
      <div className="subhead">Folder on disk</div>
      <div className="join-code-row">
        <code className="vault-root-path" title={vault?.path ?? ""}>
          {vault?.path ?? "—"}
        </code>
      </div>

      {isSynced && isOwner && <UnsyncDangerZone />}

      {/* Security sits last; the card brings its own heading, so nothing shows
          for a vault that is not encrypted. */}
      {isSynced && canManage && (
        <VaultKeySection vaultName={activeOrgName ?? "Vault"} isOwner={isOwner} canManage={canManage} />
      )}

      {upgradeOpen && <UpgradeDialog onClose={() => setUpgradeOpen(false)} />}
    </>
  );
}

/**
 * The mirror of "Turn on sync": take the vault back off the server and keep the
 * folder. Owner-only, at the bottom of the page, behind a type-the-name confirm
 * — the three things that stop a mis-click on the one action in this dialog that
 * destroys other people's access.
 *
 * The counts come from the preview call rather than from anything this device
 * knows: what matters is what the SERVER is about to lose (edit history, version
 * checkpoints, public links, MCP tokens), none of which the local index can see.
 */
function UnsyncDangerZone() {
  const orgId = useStore((s) => s.session?.activeOrganizationId ?? null);
  const orgName = useStore(
    (s) =>
      s.organizations.find((o) => o.id === s.session?.activeOrganizationId)?.name ?? null,
  );
  const vaultPath = useStore((s) => s.vault?.path ?? null);
  const [preview, setPreview] = useState<UnsyncPreview | null>(null);
  const [confirming, setConfirming] = useState(false);
  const reset = useResetLocalCopy();

  useEffect(() => {
    if (!orgId) return;
    let cancelled = false;
    authManager.api
      .getUnsyncPreview(orgId)
      .then((p) => {
        if (!cancelled) setPreview(p);
      })
      // A preview that won't load must not hide the control: the confirm asks
      // again, and the server is the gate either way.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [orgId]);

  if (!orgId || !orgName) return null;
  const folder = vaultPath ? (vaultPath.split("/").pop() ?? vaultPath) : null;

  return (
    <>
      <div className="menu-sep" />
      <div className="subhead">Danger zone</div>
      <GiveVaultCard orgId={orgId} vaultName={orgName} />
      {reset.available && (
        <div className="vault-local-only-card">
          <span className="vault-local-only-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 12a9 9 0 1 0 3-6.7" />
              <path d="M3 4v5h5" />
            </svg>
          </span>
          <div className="vault-local-only-copy">
            <strong>Reset local copy</strong>
            <span className="field-hint">Download a fresh copy to this computer. Nothing changes for others.</span>
          </div>
          <button className="vault-local-only-action" onClick={reset.start}>
            Reset
          </button>
        </div>
      )}
      <div className="vault-local-only-card">
        <span className="vault-local-only-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 3 2.5 20h19L12 3Z" />
            <path d="M12 9v5M12 17h.01" />
          </svg>
        </span>
        <div className="vault-local-only-copy">
          <strong>Make this vault local only</strong>
          <span className="field-hint">
            Stop syncing. The files stay on this computer
            {preview && preview.members > 0
              ? `, and ${preview.members} other ${preview.members === 1 ? "person loses" : "people lose"} access.`
              : "."}
          </span>
        </div>
        <button className="vault-local-only-action" onClick={() => setConfirming(true)}>
          Make local only
        </button>
      </div>
      {reset.dialog}
      {confirming && (
        <UnsyncConfirmDialog
          orgId={orgId}
          orgName={orgName}
          folderName={folder}
          seed={preview}
          onCancel={() => setConfirming(false)}
          onDone={() => setConfirming(false)}
        />
      )}
    </>
  );
}

/** "1 note" / "2 notes", without reaching for a formatting library. */
function plural(n: number): string {
  return n === 1 ? "" : "s";
}

/** Just the host of the server URL — the whole URL is noise inside a sentence. */
function serverHost(serverUrl: string): string {
  try {
    return new URL(serverUrl).host;
  } catch {
    return serverUrl;
  }
}

/**
 * The confirm for "make local only".
 *
 * Wraps the shared `ConfirmDialog` rather than replacing it, and uses its
 * `confirmDisabled` for a type-the-vault-name gate: this is the one action in
 * the app that destroys data for people who are not at the keyboard, so there is
 * deliberately no path from a single click to done.
 *
 * On failure the dialog STAYS OPEN so the server's reason (403 `owner_only`, a
 * 409 `name_mismatch`, the 502 a refusing billing provider produces) has
 * somewhere to show, with a sticky error toast beside it — a destructive path
 * must never look like a success (#85). Nothing was destroyed in that case: the
 * store only touches this device once the server has answered.
 */
export function UnsyncConfirmDialog({
  orgId,
  orgName,
  folderName,
  seed,
  onCancel,
  onDone,
}: {
  orgId: string;
  orgName: string;
  folderName: string | null;
  /** An already-loaded preview, so the page and the dialog don't both count. */
  seed?: UnsyncPreview | null;
  onCancel: () => void;
  onDone: () => void;
}) {
  const serverUrl = useStore((s) => s.serverUrl);
  const [preview, setPreview] = useState<UnsyncPreview | null>(seed ?? null);
  const [loading, setLoading] = useState(!seed);
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");

  useEffect(() => {
    if (seed) return;
    let cancelled = false;
    setLoading(true);
    authManager.api
      .getUnsyncPreview(orgId)
      .then((p) => {
        if (!cancelled) setPreview(p);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [orgId, seed]);

  const run = async () => {
    setError(null);
    try {
      await useStore.getState().unsyncVault(orgId, orgName);
      onDone();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(message);
      toast(`Couldn't make the vault local only: ${message}`, "error");
    }
  };

  const teamBilling = useStore((s) => s.billingConfig?.model === "team");
  // On Team-model servers billing belongs to the owner's account, not the
  // vault, so removing a vault never ends a subscription.
  const sub = teamBilling ? null : (preview?.subscription ?? null);

  return (
    <ConfirmDialog
      title={`Make ${orgName} local only?`}
      confirmLabel="Make local only"
      // The name has to match exactly. The server re-checks it too (409
      // `name_mismatch`), so a slip here can't get past either gate.
      confirmDisabled={loading || typed.trim() !== orgName}
      onCancel={onCancel}
      onConfirm={run}
    >
      <p>
        Your files stay where they are.{" "}
        {folderName ? (
          <>
            <strong>{folderName}</strong> on this device keeps every note and
            attachment as ordinary files.
          </>
        ) : (
          "This device keeps every note and attachment as ordinary files."
        )}
      </p>
      <p>
        <strong>Deleted from {serverHost(serverUrl)}, permanently:</strong>
      </p>
      {loading && !preview ? (
        <p className="muted">Counting what would be deleted…</p>
      ) : preview ? (
        <ul className="confirm-list">
          <li>
            {preview.notes} note{plural(preview.notes)} and {preview.files} file
            {plural(preview.files)}, with all of their edit history
            {preview.checkpoints > 0
              ? ` and ${preview.checkpoints} version checkpoint${plural(preview.checkpoints)}`
              : ""}
          </li>
          {preview.members > 0 && (
            <li>
              {preview.members} teammate{plural(preview.members)} lose access
              immediately; their own local copies are kept
            </li>
          )}
          {preview.publicLinks > 0 && (
            <li>
              {preview.publicLinks} public share link{plural(preview.publicLinks)} stop
              working
            </li>
          )}
          {preview.mcpTokens > 0 && (
            <li>
              {preview.mcpTokens} MCP token{plural(preview.mcpTokens)} stop working, and AI
              clients lose access
            </li>
          )}
        </ul>
      ) : null}
      {sub && (
        <p>
          {sub.currentPeriodEnd
            ? `Pro ends on ${formatDate(sub.currentPeriodEnd)}. Until then you can move the subscription to another vault from Billing.`
            : "Pro ends when the current period does. Until then you can move the subscription to another vault from Billing."}
        </p>
      )}
      <p>This cannot be undone. Teammates cannot get the vault back from us.</p>
      <label className="confirm-type">
        <span>
          Type <strong>{orgName}</strong> to confirm
        </span>
        <input
          autoFocus
          value={typed}
          spellCheck={false}
          placeholder={orgName}
          onChange={(e) => setTyped(e.target.value)}
        />
      </label>
      {error && <div className="auth-error">{error}</div>}
    </ConfirmDialog>
  );
}

/**
 * The "Freeze vault root" latch.
 *
 * A vault's top level is the one place where a stray note or folder is most
 * visible and least recoverable — everyone sees it, and nobody is sure whose it
 * is. Once a team has agreed the top-level shape, this closes it: new notes and
 * folders have to go inside an existing folder.
 *
 * Deliberately applies to EVERYONE, owners and admins included, because the
 * accidental root folder is almost always created by someone who does have
 * permission. Only an owner/admin can lift it; everyone else sees the switch in
 * its real state, disabled, so the rule is visible rather than mysterious.
 */
function FreezeRootRow({ canManage }: { canManage: boolean }) {
  const rootFrozen = useStore((s) => s.rootFrozen);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const flip = async (next: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await useStore.getState().setRootFrozen(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="menu-sep" />
      <label className="menu-row toggle-row freeze-root-row">
        <span className="menu-row-label">
          Freeze vault root
          <span className="field-hint">
            New notes and folders must go inside a folder. Applies to everyone.
          </span>
        </span>
        <Switch
          checked={rootFrozen}
          disabled={!canManage || busy}
          ariaLabel="Freeze vault root"
          title={canManage ? undefined : "Only an owner or admin can change this"}
          onChange={(next) => void flip(next)}
        />
      </label>
      {error && <div className="auth-error">{error}</div>}
    </>
  );
}

/**
 * Locked-section gate shown for a team tab on a local vault. Its button turns
 * sync on in one click and the tab unlocks in place; signed out it raises
 * sign-in first, which turns sync on once the account is loaded.
 */
function SyncGate({ label, onRequestSignIn }: { label: string; onRequestSignIn?: () => void }) {
  const authStatus = useStore((s) => s.authStatus);
  const turningOnSync = useStore((s) => s.turningOnSync);
  const turnOn = () => {
    if (authStatus === "signed-in") {
      void useStore.getState().turnOnSyncNow();
    } else if (onRequestSignIn) {
      requestTurnOnSyncAfterAuth(true, useStore.getState().vault?.path);
      onRequestSignIn();
    }
  };
  return (
    <div className="sync-gate">
      <svg
        className="sync-gate-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="4" y="11" width="16" height="10" rx="2" />
        <path d="M8 11V7a4 4 0 0 1 8 0v4" />
      </svg>
      <h3>{label} unlocks with sync</h3>
      <p className="muted">
        Turn on sync for this vault to invite people, set sharing and
        permissions, and connect AI clients.
      </p>
      <button
        className="primary"
        disabled={turningOnSync || authStatus === "unknown"}
        onClick={turnOn}
      >
        {turningOnSync ? "Turning on sync…" : <>Turn on sync &amp; sharing →</>}
      </button>
    </div>
  );
}

/** One stat tile on the team-mode Usage tab. */
interface UsageTile {
  key: string;
  caption: string;
  value: string;
  sub: string;
  meter?: { used: number; limit: number } | null;
}

/** "1.2 MB" → { value: "1.2", unit: "MB" }; plain bytes read as "bytes". */
function splitBytes(n: number): { value: string; unit: string } {
  const [value, unit] = formatBytes(n).split(" ");
  return { value, unit: unit === "B" ? "bytes" : unit };
}

/**
 * Team model: the active vault's billing card. A user owns exactly one billing
 * account (`billing/accounts.ts`), so the only destination a move can have is
 * the caller's own account: an owner whose vault is billed on a co-owner's
 * account gets "Move to my account". There is no picker because the server
 * accepts no other destination (`POST /billing/orgs/:orgId/move` requires the
 * caller to own both the vault and the destination account).
 */
function TeamVaultBillingCard({
  orgId,
  vaultName,
  isOwner,
  plan,
  vaultAccountId,
  onMoved,
}: {
  orgId: string | null;
  vaultName: string | null;
  isOwner: boolean;
  plan: "free" | "pro" | "plus" | "team";
  vaultAccountId: string | null;
  onMoved: () => Promise<unknown>;
}) {
  // Only an owner can move, so only an owner needs (or lazily creates) their account.
  const [myAccount, setMyAccount] = useState<MyBillingAccount | null>(null);
  const myAccountId = myAccount?.id ?? null;
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [limitNudge, setLimitNudge] = useState<{ kind: LimitKind; limit: number | null } | null>(
    null,
  );

  // This vault's usage, read from the account it is billed on (any member may
  // read it with `orgId`). `undefined` = loading, `null` = unavailable.
  const [usage, setUsage] = useState<BillingUsage | null | undefined>(undefined);

  // Fresh on every mount: the owner's billing account (the same source Plan &
  // Billing reads, so the pill agrees with it) and the `/mine` mirror whose
  // per-vault `accountPlan` covers vaults billed on someone else's account.
  useEffect(() => {
    void useStore.getState().refreshMyBilling();
    if (!isOwner) return;
    let live = true;
    authManager.api
      .getBillingAccount()
      .then((a) => { if (live) setMyAccount(a); })
      .catch(() => {});
    return () => { live = false; };
  }, [isOwner, orgId]);

  useEffect(() => {
    if (!orgId) {
      setUsage(null);
      return;
    }
    let live = true;
    setUsage(undefined);
    authManager.api
      .getBillingUsage({ orgId })
      .then((u) => { if (live) setUsage(u); })
      .catch(() => { if (live) setUsage(null); });
    return () => { live = false; };
  }, [orgId, vaultAccountId]);

  const usageRow = usage?.vaults.find((v) => v.orgId === orgId) ?? null;
  const ownerName = useStore((s) => {
    const owner = s.members.find((m) => m.organizationId === orgId && m.role === "owner");
    return owner?.user?.name || owner?.user?.email || null;
  });
  const planLine = vaultPlanLine({
    account: myAccount,
    vaultAccountId,
    fallbackPlan: plan,
    isOwner,
    ownerName,
    fmtDate: formatDate,
  });

  const elsewhere = isOwner && !!myAccountId && !!vaultAccountId && vaultAccountId !== myAccountId;
  const label = vaultName ?? "this vault";

  const runMove = async () => {
    if (!orgId || !myAccountId) return;
    setError(null);
    setLimitNudge(null);
    try {
      await authManager.api.moveVault(orgId, myAccountId);
      setConfirming(false);
      await onMoved();
      toast(`${vaultName ?? "The vault"} is now on your account.`);
    } catch (e) {
      const body = e instanceof ApiError && e.body && typeof e.body === "object"
        ? (e.body as Record<string, unknown>)
        : null;
      const code = body ? (body.code ?? body.error) : null;
      if (e instanceof ApiError && e.status === 400 && code === "same_account") {
        // Already there (another device moved it): just catch up.
        setConfirming(false);
        await onMoved();
        return;
      }
      if (e instanceof ApiError && e.status === 409 && code === "vault_limit_reached") {
        setConfirming(false);
        setLimitNudge({
          kind: "vault_limit",
          limit: typeof body?.limit === "number" ? body.limit : null,
        });
        return;
      }
      const message = e instanceof Error ? e.message : String(e);
      setError(message);
      toast(`Couldn't move the vault: ${message}`, "error");
    }
  };

  // Tiles: the four counts always; on Free, People carries a meter against the
  // account's ceiling and a Synced vaults tile joins only when a vault limit exists.
  const loading = usage === undefined;
  const syncedVaults = usage ? (usage.totals.vaults ?? usage.vaults.length) : 0;
  const bytes = usageRow ? splitBytes(usageRow.storageBytes) : null;
  const tiles: UsageTile[] = [
    {
      key: "people",
      caption: "People",
      value: loading ? "…" : String(usageRow?.people ?? 0),
      sub:
        usage?.limits.people != null
          ? `of ${usage.limits.people} on this account`
          : (usageRow?.people ?? 0) === 1 ? "person" : "people",
      meter:
        usage?.limits.people != null && usageRow
          ? { used: usageRow.people, limit: usage.limits.people }
          : null,
    },
    {
      key: "notes",
      caption: "Notes",
      value: loading ? "…" : String(usageRow?.notes ?? 0),
      sub: "in this vault",
    },
    {
      key: "attachments",
      caption: "Attachments",
      value: loading ? "…" : (bytes?.value ?? "0"),
      sub: bytes?.unit ?? "bytes",
    },
    {
      key: "files",
      caption: "Files",
      value: loading ? "…" : String(usageRow?.files ?? 0),
      sub: "in this vault",
    },
  ];
  const freeBase = useStore.getState().billingConfig?.free?.syncedVaults ?? null;
  if (usage?.limits.vaults != null) {
    tiles.push({
      key: "vaults",
      caption: "Synced vaults",
      value: String(syncedVaults),
      sub:
        freeBase != null && usage.limits.vaults > freeBase
          ? `of ${usage.limits.vaults} on this account · includes vaults you had before`
          : `of ${usage.limits.vaults} on this account`,
      meter: { used: syncedVaults, limit: usage.limits.vaults },
    });
  }

  return (
    <>
      <div className="billing-card vault-usage">
        <div className={`plan-header${planLine.plan === "Team" ? " is-team" : ""}`}>
          <PlanHeader name={planLine.plan} pill={planLine.status} />
          {planLine.billedOn && <div className="billing-section-note muted">{planLine.billedOn}</div>}
        </div>
        {loading || (usageRow && usage) ? (
          <div className="vault-usage-tiles">
            {tiles.map((t) => {
              const full = !!t.meter && t.meter.limit > 0 && t.meter.used >= t.meter.limit;
              const pct = t.meter && t.meter.limit > 0
                ? Math.min(100, Math.round((t.meter.used / t.meter.limit) * 100))
                : 0;
              return (
                <div key={t.key} className="vault-usage-tile">
                  <span className="vault-usage-caption">{t.caption}</span>
                  <span className="vault-usage-value">{t.value}</span>
                  <span className="vault-usage-sub">{t.sub}</span>
                  {t.meter && !loading && (
                    <div
                      className={`vault-usage-meter${full ? " is-full" : ""}`}
                      role="meter"
                      aria-label={t.caption}
                      aria-valuemin={0}
                      aria-valuemax={t.meter.limit}
                      aria-valuenow={t.meter.used}
                    >
                      <span style={{ width: `${pct}%` }} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="muted">Usage isn't available for this vault right now.</div>
        )}
        <div className="vault-usage-footer is-end">
          <button
            className="secondary billing-action"
            onClick={() => useStore.getState().requestAccountSettings("plan")}
          >
            Open Plan &amp; Billing
          </button>
        </div>
        {elsewhere && (
          <div className="vault-usage-footer">
            <span className="vault-usage-footer-label">
              Bill it on your own account instead.
            </span>
            <button
              className="secondary billing-action"
              onClick={() => {
                setError(null);
                setLimitNudge(null);
                setConfirming(true);
              }}
            >
              Move to my account
            </button>
          </div>
        )}
        {error && <div className="auth-error">{error}</div>}
        {limitNudge && (
          <LimitNudge
            kind={limitNudge.kind}
            limit={limitNudge.limit}
            onUpgrade={() => useStore.getState().requestAccountSettings("plan")}
          />
        )}
        {confirming && (
          <ConfirmDialog
            tone="accent"
            title={`Move ${label} to your account?`}
            confirmLabel="Move to my account"
            onCancel={() => setConfirming(false)}
            onConfirm={runMove}
          >
            <p>
              Its people and limits will count on your account from now on, and it
              stops counting on the account it is on today. Notes, members and access
              stay exactly as they are.
            </p>
          </ConfirmDialog>
        )}
      </div>
    </>
  );
}

/**
 * BillingTab: the current vault's plan and seats, then every subscription the
 * signed-in user can act on (spec 04, #109/#110).
 *
 * Three sections, in the order someone reaching for this page needs them:
 * this vault (what am I on?), all my vaults (what am I paying for?), and
 * subscriptions from deleted vaults (what am I paying for that no longer
 * exists?). Facts are visible to every member; each action is gated to the
 * role the server will actually accept — Upgrade and Manage for owners and
 * admins, Transfer for owners only, because it changes who pays for what.
 *
 * Only the first section needs a synced vault; the other two are account-wide,
 * which is why this tab is no longer in TEAM_TABS.
 */
function BillingTab({ canManage, isSynced }: { canManage: boolean; isSynced: boolean }) {
  const billingConfig = useStore((s) => s.billingConfig);
  const orgBilling = useStore((s) => s.orgBilling);
  const myBilling = useStore((s) => s.myBilling);
  const orgId = useStore((s) => s.session?.activeOrganizationId ?? null);

  // The vault the upgrade dialog should charge: the active one from the card
  // at the top, or any owned free vault picked out of the list below.
  const [upgradeOrg, setUpgradeOrg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A transfer being set up: the source row's Transfer was clicked and the
  // dialog is open. `targetOrgId` is the pick, null until one is made (or the
  // only eligible vault, pre-picked). It moves money between vaults, so the
  // dialog is where both the choice AND the confirmation happen — never a
  // popover that fires on the first click.
  const [transfer, setTransfer] = useState<{
    sourceOrgId: string;
    sourceLabel: string;
    targetOrgId: string | null;
  } | null>(null);
  // An orphaned subscription waiting on a "cancel now" confirmation.
  const [cancelling, setCancelling] = useState<{ orgId: string; label: string } | null>(
    null,
  );

  // Refresh this vault's seats AND the account-wide list whenever the tab opens.
  useEffect(() => {
    void useStore.getState().refreshOrgBilling();
    void useStore.getState().refreshMyBilling();
  }, []);

  const refreshAll = async () => {
    await Promise.all([
      useStore.getState().refreshMyBilling(),
      useStore.getState().refreshOrgBilling(),
    ]);
  };

  /** Open a vault's provider portal in the OS browser (owner/admin). */
  const openPortal = async (portalOrgId: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const { url } = await authManager.api.getBillingPortalUrl(portalOrgId);
      await ipc.openExternal(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // Both confirmed actions leave their dialog OPEN on failure and report into
  // it, rather than closing over an error nobody sees. Neither re-throws — the
  // dialog's own AsyncButton has finished reporting by then.
  const runTransfer = async () => {
    if (!transfer || !transfer.targetOrgId) return;
    const { sourceOrgId, targetOrgId } = transfer;
    const targetName = vaults.find((v) => v.orgId === targetOrgId)?.name ?? "the vault";
    setError(null);
    try {
      await authManager.api.transferSubscription(sourceOrgId, targetOrgId);
      setTransfer(null);
      await refreshAll();
      toast(`Pro moved to ${targetName}.`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(message);
      toast(`Couldn't move the subscription: ${message}`, "error");
    }
  };

  const runCancelNow = async () => {
    if (!cancelling) return;
    const { orgId: target, label } = cancelling;
    setError(null);
    try {
      await authManager.api.cancelSubscription(target, "now");
      setCancelling(null);
      await refreshAll();
      toast(`Subscription for ${label} canceled.`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(message);
      toast(`Couldn't cancel the subscription: ${message}`, "error");
    }
  };

  if (!billingConfig?.enabled) {
    return (
      <div className="muted perm-empty">Billing isn't enabled on this server.</div>
    );
  }

  // Team model: billing lives on the owner's account (Account Settings → Plan &
  // Billing); this tab (labelled Usage) shows the vault's own usage. No per-vault subscription list and no transfer here.
  if (billingConfig.model === "team") {
    const row = myBilling?.vaults.find((v) => v.orgId === orgId) ?? null;
    return (
      <TeamVaultBillingCard
        orgId={orgId}
        vaultName={row?.name ?? null}
        isOwner={row?.role === "owner"}
        plan={row?.accountPlan ?? orgBilling?.accountPlan ?? "free"}
        vaultAccountId={row?.accountId ?? orgBilling?.accountId ?? null}
        onMoved={refreshAll}
      />
    );
  }

  const vaults = myBilling?.vaults ?? [];
  const orphaned = myBilling?.orphaned ?? [];
  const freeLimits = myBilling?.freeLimits ?? null;

  /**
   * The Transfer control for one row. It opens the transfer dialog, where the
   * eligible destinations are laid out with their seats and plan and the move
   * is confirmed in the same place. With exactly one eligible vault it is
   * pre-picked, so the common case is still one click plus a confirm.
   *
   * No eligible vault ⇒ a disabled control that says why, rather than a menu
   * with nothing in it.
   */
  const transferControl = (sourceOrgId: string, sourceLabel: string) => {
    const targets = transferTargets(vaults, sourceOrgId);
    if (targets.length === 0) {
      return (
        <button
          className="link-btn"
          disabled
          title="Nowhere to move it. You need another vault you own that isn't already on Pro."
        >
          Transfer
        </button>
      );
    }
    return (
      <button
        type="button"
        className="link-btn"
        disabled={busy}
        aria-label={`Move ${sourceLabel}'s subscription to another vault`}
        onClick={() => {
          setError(null);
          setTransfer({
            sourceOrgId,
            sourceLabel,
            targetOrgId: targets.length === 1 ? targets[0].orgId : null,
          });
        }}
      >
        Transfer
      </button>
    );
  };

  /**
   * The transfer dialog body: the eligible destinations as selectable cards.
   * Each card carries what the reader weighs when choosing — the vault's
   * seats, and that it is on Free today — instead of a bare name.
   */
  const renderTransferDialog = () => {
    if (!transfer) return null;
    const targets = transferTargets(vaults, transfer.sourceOrgId);
    const target = targets.find((t) => t.orgId === transfer.targetOrgId) ?? null;
    // Owned vaults that are NOT offered, so the list's gaps are explained.
    const skipped = vaults.filter(
      (v) => v.orgId !== transfer.sourceOrgId && v.role === "owner" && !targets.includes(v),
    ).length;
    return (
      <ConfirmDialog
        tone="accent"
        title={`Move Pro from ${transfer.sourceLabel}`}
        confirmLabel={target ? `Move Pro to ${target.name}` : "Move subscription"}
        confirmDisabled={!target}
        onCancel={() => setTransfer(null)}
        onConfirm={runTransfer}
      >
        <p>
          Choose the vault that becomes Pro. It keeps the same billing period and
          price. <strong>{transfer.sourceLabel}</strong> drops to Free. Its members
          and notes stay, but its attachments stop syncing. Every local copy remains
          available on its device.
        </p>
        <div className="transfer-targets" role="radiogroup" aria-label="Destination vault">
          {targets.map((t) => {
            const used = t.seats.members + t.seats.pendingInvitations;
            const selected = t.orgId === transfer.targetOrgId;
            return (
              <button
                key={t.orgId}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`upgrade-plan-card transfer-target${selected ? " selected" : ""}`}
                onClick={() => setTransfer({ ...transfer, targetOrgId: t.orgId })}
              >
                <span className="transfer-target-name">{t.name}</span>
                <span className="transfer-target-meta">
                  {used} of {t.seats.limit ?? "∞"} member{used === 1 ? "" : "s"} · Free
                </span>
              </button>
            );
          })}
        </div>
        {skipped > 0 && (
          <p className="transfer-targets-note">
            Only vaults you own that aren't already on Pro are listed.
          </p>
        )}
        {error && <div className="auth-error">{error}</div>}
      </ConfirmDialog>
    );
  };

  /** Section 1 — the vault currently open. A plain render helper, NOT a nested
   *  component: a component declared in here would remount its whole subtree
   *  on every state change of this page. */
  const renderVaultCard = () => {
    if (!isSynced || !orgId) {
      // A card, not a bare line: this slot holds the Pro/Free card in every
      // other state, and a naked sentence there left the tab starting on
      // nothing and the Subscriptions list looking like the whole page.
      return (
        <div className="billing-card">
          <div className="muted">
            This vault isn't synced, so it has no plan of its own. The vaults on
            your account are listed below.
          </div>
        </div>
      );
    }
    if (!orgBilling) return <div className="muted">Loading…</div>;

    if (orgBilling.plan === "pro") {
      return (
        <div className="billing-card plan-pro">
          <div className="billing-plan-head">
            <span className="billing-plan-name">Pro</span>
            <span className={`billing-status ${orgBilling.status}`}>
              {orgBilling.status === "past_due"
                ? "Past due"
                : orgBilling.status === "canceled"
                  ? "Canceled"
                  : "Active"}
            </span>
          </div>
          <div className="muted">
            Attachment sync is active across devices and with your team.
          </div>
          {orgBilling.currentPeriodEnd && (
            <div className="menu-row">
              <span className="menu-row-label">
                {orgBilling.cancelAtPeriodEnd ? "Access until" : "Renews"}
              </span>
              <span>{formatDate(orgBilling.currentPeriodEnd)}</span>
            </div>
          )}
          {orgBilling.cancelAtPeriodEnd && (
            <div className="limit-nudge">
              <span>
                Your subscription is set to cancel at the end of the current period.
              </span>
            </div>
          )}
          {canManage ? (
            <AsyncButton
              className="secondary billing-action"
              disabled={busy}
              onClick={() => openPortal(orgId)}
            >
              Manage subscription
            </AsyncButton>
          ) : (
            <div className="muted">Ask an owner or admin to manage the subscription.</div>
          )}
        </div>
      );
    }

    const { members, pendingInvitations, limit } = orgBilling.seats;
    const used = members + pendingInvitations;
    return (
      <div className="billing-card">
        <div className="billing-plan-head">
          <span className="billing-plan-name">Free</span>
        </div>
        <div className="menu-row">
          <span className="menu-row-label">Members</span>
          <span>
            {used} of {limit ?? "∞"}
            {limit != null && used >= limit ? " · full" : ""}
          </span>
        </div>
        {pendingInvitations > 0 && (
          <div className="muted">
            Includes {pendingInvitations} pending invitation
            {pendingInvitations === 1 ? "" : "s"}.
          </div>
        )}

        <div className="subhead">Upgrade to Pro unlocks</div>
        <div className="muted">{legacyFreePlanExplanation(billingConfig.freeLimits)}</div>
        <ul className="upgrade-features">
          {LEGACY_PRO_BENEFITS.map((benefit) => (
            <li key={benefit}>{benefit}</li>
          ))}
        </ul>

        {canManage ? (
          <button className="primary billing-action" onClick={() => setUpgradeOrg(orgId)}>
            Upgrade to Pro
          </button>
        ) : (
          <div className="muted">Ask an owner or admin to upgrade this vault.</div>
        )}
      </div>
    );
  };

  /** One row of section 2. */
  const renderVaultRow = (v: MyBillingVault) => {
    const seatsUsed = v.seats.members + v.seats.pendingInvitations;
    // One meta line, not three: renewal + price (already joined by
    // `subscriptionStatusLine`), then seats, then who pays when that isn't the
    // reader. A row is a name and a fact line, so the list scans vertically.
    const meta = [
      subscriptionStatusLine(v, LINE_FORMAT),
      `${seatsUsed} of ${v.seats.limit ?? "∞"} member${seatsUsed === 1 ? "" : "s"}`,
      !v.canManage && v.billingOwner ? `Billed to ${v.billingOwner.name}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <li key={v.orgId} className="billing-sub-row">
        <span className="billing-sub-name">
          <span className="billing-sub-title">
            <span className="billing-sub-vault">{v.name}</span>
            {/* A pill, not muted trailing text: it labels the row the reader
                arrived from, so it has to survive the name's ellipsis. */}
            {v.orgId === orgId && <span className="member-role">Current</span>}
          </span>
          {meta && <span className="billing-sub-meta">{meta}</span>}
        </span>
        {/* Owner is the default for a vault you are billed for, and the row
            already carries Current + plan pills plus up to three actions — so
            the role pill only appears when the role is worth saying. */}
        {v.role !== "owner" && <span className={`member-role ${v.role}`}>{v.role}</span>}
        <span className={`billing-status ${v.status}`}>{planPillLabel(v)}</span>
        <span className="vault-row-actions">
          {v.canManage && v.plan === "free" && (
            <AsyncButton
              className="link-btn"
              disabled={busy}
              onClick={() => setUpgradeOrg(v.orgId)}
            >
              Upgrade
            </AsyncButton>
          )}
          {v.canManage && v.plan === "pro" && (
            <AsyncButton
              className="link-btn"
              disabled={busy}
              onClick={() => openPortal(v.orgId)}
            >
              Manage
            </AsyncButton>
          )}
          {v.canTransfer && transferControl(v.orgId, v.name)}
        </span>
      </li>
    );
  };

  return (
    <>
      {renderVaultCard()}

      {/* ---- 2. Every vault on the account ---- */}
      <div className="subhead">Subscriptions</div>
      {vaults.length === 0 ? (
        <div className="muted perm-empty">
          {myBilling ? "No vaults on this account yet." : "Loading…"}
        </div>
      ) : (
        <ul className="member-list">{vaults.map(renderVaultRow)}</ul>
      )}

      {/* ---- 3. Tombstones: paid time that outlived its vault ---- */}
      {orphaned.length > 0 && (
        <>
          <div className="subhead">From deleted vaults</div>
          <div className="billing-section-note">
            These subscriptions belonged to vaults that were deleted. They still
            bill until they end. Move one to a vault to use the time you've paid
            for, or cancel it now.
          </div>
          <ul className="member-list">
            {orphaned.map((o) => {
              const label = o.orgName ?? "Deleted vault";
              // Same two-line shape as a live vault row: the name leads, and
              // when it was deleted is a fact on the meta line, not a
              // parenthetical that competes with the name for the ellipsis.
              const meta = [
                `Deleted ${formatDate(o.deletedAt)}`,
                subscriptionStatusLine(o, LINE_FORMAT),
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <li key={o.orgId} className="billing-sub-row">
                  <span className="billing-sub-name">
                    <span className="billing-sub-title">
                      <span className="billing-sub-vault">{label}</span>
                    </span>
                    <span className="billing-sub-meta">{meta}</span>
                  </span>
                  <span className={`billing-status ${o.status}`}>
                    {o.status === "past_due" ? "Past due" : "Pro"}
                  </span>
                  <span className="vault-row-actions">
                    {transferControl(o.orgId, label)}
                    <AsyncButton
                      className="link-btn danger"
                      disabled={busy}
                      onClick={() => {
                        setError(null);
                        setCancelling({ orgId: o.orgId, label });
                      }}
                    >
                      Cancel now
                    </AsyncButton>
                    <AsyncButton
                      className="link-btn"
                      disabled={busy}
                      onClick={() => openPortal(o.orgId)}
                    >
                      Manage
                    </AsyncButton>
                  </span>
                </li>
              );
            })}
          </ul>
        </>
      )}

      {/* ---- 4. What the free tier allows ---- */}
      {freeLimits && (
        <div className="menu-row settings-footer-row">
          <span className="menu-row-label">Free vaults</span>
          <span>
            {freeLimits.freeVaultsUsed} of {freeLimits.vaultsPerUser} used
          </span>
        </div>
      )}

      {error && <div className="auth-error">{error}</div>}

      {upgradeOrg && (
        <UpgradeDialog orgId={upgradeOrg} onClose={() => setUpgradeOrg(null)} />
      )}

      {renderTransferDialog()}

      {cancelling && (
        <ConfirmDialog
          title={`Cancel the subscription for ${cancelling.label}?`}
          confirmLabel="Cancel subscription"
          cancelLabel="Keep it"
          onCancel={() => setCancelling(null)}
          onConfirm={runCancelNow}
        >
          <p>
            Billing stops now and the rest of the period is given up. There is no
            vault left to use it on, so nothing else is lost.
          </p>
          <p>
            If you'd rather keep the time you've paid for, move it to another vault
            instead.
          </p>
          {error && <div className="auth-error">{error}</div>}
        </ConfirmDialog>
      )}
    </>
  );
}

/** Compact absolute date for renewal/period-end lines. */
export function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/**
 * How a subscription row writes its date and price. Both formatters already
 * exist — reused here rather than re-implemented so `lib/billing.ts` can stay
 * pure and there is exactly one definition of how we print money.
 */
const LINE_FORMAT = {
  date: formatDate,
  price: (amount: number, currency: string, interval: "month" | "year" | null) =>
    `${formatPrice({ amount, currency })}${interval ? perLabel(interval) : ""}`,
};

/**
 * Versioning: the vault-wide safety net. Lists the vault's checkpoints (max 5 —
 * a daily automatic one plus manual ones, or one manual one a week where the
 * server's `schedule` says so), and lets an owner OR admin take one
 * and roll the whole vault back to it. Per-note history lives in the editor's
 * version panel; this page is for the blast-radius case ("the reorg went wrong,
 * put everything back").
 *
 * Revert used to be owner-only. It is the recovery half of an action admins
 * could already take (create/delete a checkpoint), so a team whose owner was
 * away could take checkpoints and not use them.
 */
function VersioningTab({ canManage }: { canManage: boolean }) {
  const checkpoints = useStore((s) => s.checkpoints);
  const schedule = useStore((s) => s.checkpointSchedule);
  const [label, setLabel] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<VaultCheckpoint | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // No schedule (an older server) means today's cadence: daily + unlimited.
  const auto = schedule?.auto ?? true;
  const nextManualMs = schedule?.nextManualAt ? Date.parse(schedule.nextManualAt) : NaN;
  const manualWaiting = Number.isFinite(nextManualMs) && nextManualMs > now;

  useEffect(() => {
    if (!canManage) return; // only owners and admins may see them
    void useStore.getState().refreshCheckpoints();
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [canManage]);

  const create = async () => {
    setError(null);
    try {
      await useStore.getState().createCheckpoint(label);
      setLabel("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      // A refusal for the weekly window carries the date; re-read the schedule
      // so Create disables until then.
      void useStore.getState().refreshCheckpoints();
    }
  };

  const remove = async (id: string) => {
    setError(null);
    try {
      await useStore.getState().deleteCheckpoint(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const revert = async (cp: VaultCheckpoint) => {
    setError(null);
    try {
      const result = await useStore.getState().revertVaultToCheckpoint(cp.id);
      setConfirming(null);
      toast(
        `Vault reverted: ${result.docsChanged} notes changed, ` +
          `${result.docsRestored} restored, ${result.docsDeleted} removed`,
        "success",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  if (!canManage) {
    return (
      <div className="versioning-tab">
        <p className="versioning-lede">
          Checkpoints save the whole vault. Only the vault's owner and admins can see and use them.
          To go back to an earlier version of one note, open the note and choose Version history.
        </p>
      </div>
    );
  }

  return (
    <div className="versioning-tab">
      <p className="versioning-lede">
        {auto
          ? "A checkpoint saves every note and folder in this vault. One is taken each day " +
            "the vault changes, and the 5 most recent are kept. Reverting rolls back the " +
            "vault for everyone."
          : "A checkpoint saves every note and folder in this vault. You can create one a " +
            "week, and the 5 most recent are kept. Reverting rolls back the vault for everyone."}
      </p>
      {error && <div className="auth-error">{error}</div>}
      <div className="profile-rows versioning-rows">
        {canManage && (
          <div className="profile-row">
            <div className="profile-row-label">
              <span className="profile-row-title">New checkpoint</span>
              <span className="profile-row-hint">Save the vault as it is now, before a big change.</span>
            </div>
            <div className="profile-row-control">
              <form
                className="checkpoint-create"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!manualWaiting) void create();
                }}
              >
                <input
                  type="text"
                  placeholder="Label (optional), e.g. Before the big reorg"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                />
                <AsyncButton className="checkpoint-ink-btn" onClick={create} disabled={manualWaiting}>
                  Create
                </AsyncButton>
              </form>
              {manualWaiting && (
                <div className="muted checkpoint-note">
                  You can create the next one on{" "}
                  {new Date(nextManualMs).toLocaleDateString(undefined, {
                    weekday: "short",
                    day: "numeric",
                    month: "short",
                  })}
                  .
                </div>
              )}
            </div>
          </div>
        )}
        <div className="profile-row profile-row-top">
          <div className="profile-row-label">
            <span className="profile-row-title">Checkpoints</span>
            <span className="profile-row-hint">
              Newest first. Reverting is itself saved as a checkpoint first, so it can be undone.
            </span>
          </div>
          <div className="profile-row-control">
            {checkpoints == null ? (
              <div className="muted perm-empty">Loading…</div>
            ) : checkpoints.length === 0 ? (
              <div className="muted perm-empty">
                {auto ? (
                  <>
                    No checkpoints yet. One is captured automatically within a day of the
                    vault changing{canManage ? ", or create one above" : ""}.
                  </>
                ) : (
                  <>No checkpoints yet{canManage ? ". Create one above" : ""}.</>
                )}
              </div>
            ) : (
              <ul className="checkpoint-cards">
                {checkpoints.map((cp) => (
                  <li key={cp.id} className="checkpoint-card">
                    <span className={`checkpoint-icon${cp.kind === "manual" ? " is-manual" : ""}`} aria-hidden="true">
                      {cp.kind === "manual" ? (
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M12 20h9" />
                          <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
                        </svg>
                      ) : (
                        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <circle cx="12" cy="12" r="9" />
                          <path d="M12 7v5l3 2" />
                        </svg>
                      )}
                    </span>
                    <span className="checkpoint-main">
                      <span className="checkpoint-title">{checkpointName(cp)}</span>
                      <span className="checkpoint-sub">
                        {checkpointWhen(cp.createdAt, now)}
                        {cp.createdByName ? ` · ${cp.createdByName}` : cp.kind === "auto" ? " · automatic" : ""}
                        {" · "}
                        {noteCountLabel(cp.noteCount)}
                      </span>
                    </span>
                    {canManage && (
                      <>
                        <button type="button" className="checkpoint-revert" onClick={() => setConfirming(cp)}>
                          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                            <path d="M3 3v5h5" />
                          </svg>
                          Revert
                        </button>
                        <RowActionsMenu
                          ariaLabel={`Actions for ${checkpointName(cp)}`}
                          actions={[
                            { key: "delete", label: "Delete checkpoint", danger: true, onSelect: () => remove(cp.id) },
                          ]}
                        />
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
      {!canManage && (
        <div className="muted checkpoint-note">
          Only a vault owner or admin can revert to a checkpoint.
        </div>
      )}
      {confirming && (
        <div className="modal-backdrop" onClick={() => setConfirming(null)}>
          <div className="modal checkpoint-confirm" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Revert the entire vault?</h2>
            </div>
            <p className="muted">
              Every note goes back to <strong>{checkpointName(confirming)}</strong> from{" "}
              {checkpointWhen(confirming.createdAt, now)}: content, names and
              folders, for every member, live. Notes created since then are
              moved to trash. Attachments are not reverted. A checkpoint of the
              current state is taken first, so this can be undone.
            </p>
            <div className="banner-actions checkpoint-confirm-actions">
              <button className="secondary" onClick={() => setConfirming(null)}>
                Cancel
              </button>
              <AsyncButton
                className="primary danger"
                spinnerTone="on-accent"
                onClick={() => revert(confirming)}
              >
                Revert vault
              </AsyncButton>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** A checkpoint's name without its time: the label, or what made it. */
function checkpointName(cp: VaultCheckpoint): string {
  return cp.label?.trim() || (cp.kind === "manual" ? "Manual checkpoint" : "Daily checkpoint");
}

/** "Today, 3:02 PM", "Yesterday, 9:00 AM", or "Thu 29 Oct, 9:00 AM". */
function checkpointWhen(iso: string, now: number): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const day = (t: number) => new Date(t).toDateString();
  if (day(d.getTime()) === day(now)) return `Today, ${time}`;
  if (day(d.getTime()) === day(now - 86_400_000)) return `Yesterday, ${time}`;
  const date = d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  return `${date}, ${time}`;
}

function importSummaryText(s: ipc.ImportSummary): string {
  const parts = [`Imported ${s.files} file${s.files === 1 ? "" : "s"}`];
  if (s.skipped > 0) parts.push(`${s.skipped} skipped`);
  return parts.join(" · ") + ".";
}

/**
 * Import / Export — vault-level data operations on the open local vault. Imports
 * land at the vault root; exports copy out to a chosen folder. The same commands
 * back the sidebar ⋮ menu and drag-and-drop, so behavior is identical everywhere.
 */
function ImportExportTab() {
  const [busy, setBusy] = useState<null | "files" | "folder" | "export">(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    await useStore.getState().refreshTree();
    await useStore.getState().refreshTitles();
  }

  async function run(
    kind: "files" | "folder" | "export",
    fn: () => Promise<string | null>,
  ) {
    setBusy(kind);
    setError(null);
    setMsg(null);
    try {
      const result = await fn();
      if (result) setMsg(result);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  const importFiles = () =>
    run("files", async () => {
      // Captured before the native picker — a vault switch while it is open must
      // not redirect the import into the vault the user landed in.
      const epoch = useStore.getState().vault?.epoch;
      const sources = await ipc.pickFiles();
      if (!sources || sources.length === 0) return null;
      const summary = await ipc.importPaths("", sources, epoch);
      await refresh();
      return importSummaryText(summary);
    });

  const importFolder = () =>
    run("folder", async () => {
      const epoch = useStore.getState().vault?.epoch; // before the dialog
      const src = await ipc.pickFolder();
      if (!src) return null;
      const summary = await ipc.importPaths("", [src], epoch);
      await refresh();
      return importSummaryText(summary);
    });

  const exportVault = () =>
    run("export", async () => {
      const epoch = useStore.getState().vault?.epoch; // before the dialog
      const dest = await ipc.pickFolder();
      if (!dest) return null;
      await ipc.exportPath("", dest, epoch);
      return "Exported the vault.";
    });

  return (
    <div className="io-tab">
      <div className="io-list">
        <div className="io-row">
          <span className="io-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5M12 18v-6M9 15l3 3 3-3" /></svg>
          </span>
          <span className="io-text">
            Import files
            <small>Markdown and text become notes; anything else is kept as is.</small>
          </span>
          <button className="ghost-pill" disabled={busy !== null} onClick={() => void importFiles()}>
            {busy === "files" ? "Importing…" : "Choose files…"}
          </button>
        </div>
        <div className="io-row">
          <span className="io-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /><path d="M12 10v6M9 13l3 3 3-3" /></svg>
          </span>
          <span className="io-text">
            Import a folder
            <small>Keeps its folder structure. Existing names are never overwritten.</small>
          </span>
          <button className="ghost-pill" disabled={busy !== null} onClick={() => void importFolder()}>
            {busy === "folder" ? "Importing…" : "Choose folder…"}
          </button>
        </div>
        <div className="io-row">
          <span className="io-icon is-export" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 14v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4M12 15V4M8 8l4-4 4 4" /></svg>
          </span>
          <span className="io-text">
            Export this vault
            <small>Saves a copy of every note and file to a folder on your computer.</small>
          </span>
          <button className="ghost-pill" disabled={busy !== null} onClick={() => void exportVault()}>
            {busy === "export" ? "Exporting…" : "Export…"}
          </button>
        </div>
      </div>
      <SettingsTip>Tip: drag files onto any folder in the sidebar, or right-click it to import there.</SettingsTip>

      {error ? (
        <div className="auth-error">{error}</div>
      ) : (
        msg && <div className="io-result">{msg}</div>
      )}
    </div>
  );
}

function AppearanceTab({ canManage, isSynced }: { canManage: boolean; isSynced: boolean }) {
  const orgId = useStore((s) => s.session?.activeOrganizationId ?? null);
  const settings = useStore((s) => (orgId ? s.vaultAppearance[orgId] : undefined)) ?? EMPTY_APPEARANCE;
  // Sliders fire on every pixel of a drag: apply locally at once, PUT once
  // the thumb rests for 300 ms. Everything else saves on change.
  const pending = useRef<{ timer: number; settings: AppearanceSettings } | null>(null);

  useEffect(() => {
    if (orgId && isSynced) void useStore.getState().loadVaultAppearance(orgId);
  }, [orgId, isSynced]);
  useEffect(() => () => flush(), []); // eslint-disable-line react-hooks/exhaustive-deps

  function save(next: AppearanceSettings) {
    if (!orgId) return;
    useStore.getState().saveVaultAppearance(orgId, next).catch((e: unknown) => {
      // The change was applied optimistically and has just been rolled back:
      // say so, with the server's reason, so a refused save is never silent.
      const body = e instanceof ApiError ? (e.body as { error?: string; key?: string } | undefined) : undefined;
      const reason =
        body?.error === "invalid_appearance"
          ? `the server refused ${body.key ? `"${body.key}"` : "a value"}`
          : e instanceof Error
            ? e.message
            : String(e);
      toast(`Couldn't save the vault's appearance, so it was put back: ${reason}.`, "error");
    });
  }
  function flush() {
    const p = pending.current;
    if (!p) return;
    window.clearTimeout(p.timer);
    pending.current = null;
    save(p.settings);
  }
  // Every save is the whole, concrete object: a key an older row never saved
  // is written as the app default it was already showing.
  const change = <K extends AppearanceKey>(key: K, value: ResolvedAppearance[K]) => {
    if (!orgId) return;
    const next: AppearanceSettings = {
      ...useStore.getState().vaultAppearance[orgId],
      ...vaultAppearanceValues(useStore.getState().vaultAppearance[orgId]),
      [key]: value,
    };
    if (key === "contentWidth" || key === "textSize") {
      useStore.getState().receiveVaultAppearance(orgId, next); // optimistic
      if (pending.current) window.clearTimeout(pending.current.timer);
      pending.current = { settings: next, timer: window.setTimeout(flush, 300) };
      return;
    }
    if (pending.current) window.clearTimeout(pending.current.timer);
    pending.current = null;
    save(next);
  };
  const resetToDefaults = () => {
    if (pending.current) window.clearTimeout(pending.current.timer);
    pending.current = null;
    save({ ...APPEARANCE_DEFAULTS });
  };

  return (
    <>
      {isSynced && orgId ? (
        <>
          <div className="subhead appearance-defaults-head">
            Defaults for everyone in this vault
            {!canManage && <span className="appearance-tag">Set by the vault owner</span>}
            {canManage && (
              <button type="button" className="appearance-reset" onClick={resetToDefaults}>
                Reset to defaults
              </button>
            )}
          </div>
          <div className="muted">
            People can still override these in their own Appearance settings.
          </div>
          <AppearanceRows
            mode="vault"
            values={vaultAppearanceValues(settings)}
            onChange={change}
            readOnly={!canManage}
          />
        </>
      ) : DARK_MODE_ENABLED ? (
        <div className="menu-row">
          <span className="menu-row-label">Theme</span>
          <ThemeToggle />
        </div>
      ) : null}
    </>
  );
}

const EMPTY_APPEARANCE: AppearanceSettings = {};
