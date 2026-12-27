import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import * as ipc from "../lib/ipc";
import { createVaultWithStart, readKnownVaults, readOrgVaults, useStore } from "../store";
import { POPOVER_VAULT_ROWS, recentVaultRows, type VaultRow } from "../lib/vaultRows";
import { ITEM_COLORS, vaultTileColor } from "../lib/appearance";
import {
  NO_COLOR,
  onLocalVaultIconChange,
  readLocalVaultIcon,
  resolveVaultIcon,
} from "../lib/vaultIcon";
import { useLocalFolderClasses, useLocalVaults, useRecentVaults } from "./useVaultLists";
import { visibleFolders } from "../lib/vault/vaultList";
import { MenuIcon } from "./MenuIcon";
import { toast } from "../lib/toast";
import { PeopleLimitNotice, peopleLimitKind } from "./PeopleLimitNotice";

// DiceBear is heavy; the tile paints its initial until the glyph chunk lands.
const VaultIconSvg = lazy(() => import("./VaultIconSvg"));

const MOD_IS_META = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/**
 * The switcher's vaults: the four most recently opened (the open one always
 * among them), SHOWN by name. Recency picks which four; the name order is for
 * the ⌘1…⌘4 shortcuts — by recency the open vault would always be ⌘1 and every
 * number would move on each switch. By name, ⌘2 stays the same vault until a
 * fifth vault is opened and pushes one off the list.
 */
export function useSwitcherRows(): VaultRow[] {
  const signedIn = useStore((s) => s.authStatus === "signed-in" && !!s.session);
  const accountVaults = useStore((s) => s.organizations);
  // Opened while the server can't be reached: the account's vaults that have a
  // folder here are still listed, from the saved list, and open from disk.
  const offline = useStore((s) => s.authOffline && !s.session);
  const organizations = useMemo(() => {
    if (signedIn) return accountVaults;
    if (!offline) return [];
    const folders = readOrgVaults();
    return readKnownVaults().filter((v) => folders[v.id]);
  }, [signedIn, offline, accountVaults]);
  const openPath = useStore((s) => s.vault?.path) ?? null;
  const recents = useRecentVaults();
  const allLocals = useLocalVaults();
  // Owner rule 2026-10-07: only folders never synced to Baalda join the
  // account's own vaults here. A folder stamped for a vault this account is
  // not in (signed out: ANY stamped folder) is hidden, and a folder whose
  // stamp has not settled waits, so no row appears and then vanishes. The
  // open vault always stays, so the user is never stranded. Filtering BEFORE
  // `recentVaultRows` makes the budget and ⌘1…⌘N count visible rows only.
  const { classes } = useLocalFolderClasses(
    allLocals,
    organizations.map((o) => o.id),
  );
  const locals = useMemo(
    () => visibleFolders(allLocals, classes, openPath),
    [allLocals, classes, openPath],
  );
  return useMemo(
    () =>
      recentVaultRows({
        // Signed out there are no vaults in an account, only local folders.
        organizations,
        locals,
        orgVaults: readOrgVaults(),
        openedAt: Object.fromEntries(recents.map((r) => [r.path, r.openedAt])),
        openPath,
        budget: POPOVER_VAULT_ROWS,
      }).sort(
        (a, b) =>
          a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
          a.key.localeCompare(b.key),
      ),
    [organizations, locals, recents, openPath],
  );
}

function switchToVault(row: VaultRow) {
  if (row.current) return;
  // Fire-and-forget on purpose: the switch is long and the menu should not sit
  // open through it. The sidebar header renames itself to this vault at once
  // (`switchingVault`) and spins until the folder has swapped.
  const state = useStore.getState();
  if (row.kind === "synced") {
    // Offline with no session there is no account to switch in: open the folder.
    // Its vault starts syncing when the server answers (`landInLastVault`).
    const folder = state.authOffline && !state.session ? readOrgVaults()[row.orgId] : undefined;
    if (folder) void state.openLocalVault(folder).catch((e) => toast(String(e).replace(/^Error:\s*/, ""), "error"));
    else void state.setActiveOrganization(row.orgId);
  } else void useStore.getState().openLocalVault(row.path);
}

/** ⌘1…⌘4 (Ctrl elsewhere) switch to the vault at that position in the menu. */
export function useVaultShortcuts(rows: readonly VaultRow[]) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = MOD_IS_META ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      // Alt is taken: Mod-Alt-1…6 sets a heading level in the editor.
      if (!mod || e.altKey || e.shiftKey || !/^[1-9]$/.test(e.key)) return;
      const row = rows[Number(e.key) - 1];
      if (!row) return;
      e.preventDefault();
      if (useStore.getState().switchingVault) return;
      switchToVault(row);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [rows]);
}

/**
 * The stored icon value for a switcher identity: the organization's `logo`
 * for a synced vault (`org:<id>`), this device's local setting for a local one
 * (`local:<path>`). Re-renders when either changes.
 */
export function useVaultIconRaw(identity: string): string | null {
  const isOrg = identity.startsWith("org:");
  const orgLogo = useStore((s) =>
    isOrg ? (s.organizations.find((o) => `org:${o.id}` === identity)?.logo ?? null) : null,
  );
  const localPath = identity.startsWith("local:") ? identity.slice("local:".length) : null;
  const [localIcon, setLocalIcon] = useState(() =>
    localPath ? readLocalVaultIcon(localPath) : null,
  );
  useEffect(() => {
    if (!localPath) {
      setLocalIcon(null);
      return;
    }
    const read = () => setLocalIcon(readLocalVaultIcon(localPath));
    read();
    return onLocalVaultIconChange(read);
  }, [localPath]);
  return isOrg ? orgLogo : localIcon;
}

/**
 * A vault's icon: its uploaded image, its chosen preset, or — like a person's
 * character — a default picked from its identity. Keyed on the row's `key` so
 * the header, the menu and settings always paint the same vault the same way.
 */
export function VaultTile({ identity, name }: { identity: string; name: string }) {
  const icon = resolveVaultIcon(identity, useVaultIconRaw(identity));
  if (icon.kind === "image") {
    return (
      <span className="vault-tile image" aria-hidden="true">
        <img src={icon.src} alt="" draggable={false} />
      </span>
    );
  }
  if (icon.color === NO_COLOR) {
    return (
      <span className="vault-tile none" aria-hidden="true">
        <Suspense fallback={Array.from(name.trim())[0]?.toUpperCase() ?? "?"}>
          <VaultIconSvg icon={icon.icon} color={icon.color} />
        </Suspense>
      </span>
    );
  }
  const color = ITEM_COLORS.find((c) => c.id === icon.color) ?? vaultTileColor(identity);
  return (
    <span
      className="vault-tile"
      style={{ "--tile-fill": color.fill, "--tile-ink": color.value } as CSSProperties}
      aria-hidden="true"
    >
      <Suspense fallback={Array.from(name.trim())[0]?.toUpperCase() ?? "?"}>
        <VaultIconSvg icon={icon.icon} color={icon.color} />
      </Suspense>
    </span>
  );
}

function rowSubtitle(row: VaultRow): string {
  if (row.kind === "local") return "Local";
  // A synced vault with no folder here has never been opened on this device.
  return row.openedAt ? "Synced" : "Synced · not on this device yet";
}

/**
 * The vault menu, opened from the vault name at the top of the sidebar — the
 * Slack workspace switcher: one icon card per vault with its shortcut, then
 * creating/joining, then this vault's settings. Account things (profile,
 * invitations, sign-out) stay in the account menu at the foot of the sidebar.
 */
export function VaultSwitcherPopover({
  rows,
  onClose,
  onPointerEnter,
  onPointerLeave,
  onPointerDownCapture,
  onFocusCapture,
}: {
  rows: readonly VaultRow[];
  onClose: () => void;
} & Pick<HTMLAttributes<HTMLDivElement>, "onPointerEnter" | "onPointerLeave" | "onPointerDownCapture" | "onFocusCapture">) {
  const signedIn = useStore((s) => s.authStatus === "signed-in" && !!s.session);
  const activeOrgId = useStore((s) => s.session?.activeOrganizationId ?? null);
  const members = useStore((s) => s.members);
  const pendingInvitations = useStore((s) => s.pendingInvitations);
  const vault = useStore((s) => s.vault);
  const offlineSynced = useStore((s) => s.authOffline && !s.session && s.openFolderIsSynced === true);
  return (
    <div className="vault-popover vault-switcher" role="menu"
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onPointerDownCapture={onPointerDownCapture}
      onFocusCapture={onFocusCapture}
    >
      {rows.map((row, i) => (
        <button
          key={row.key}
          className={`vault-card${row.current ? " current" : ""}`}
          role="menuitemradio"
          aria-checked={row.current}
          title={row.kind === "local" ? row.path : undefined}
          onClick={() => {
            switchToVault(row);
            onClose();
          }}
        >
          <VaultTile identity={row.key} name={row.name} />
          <span className="vault-card-meta">
            <span className="vault-card-name">{row.name}</span>
            <span className="vault-card-sub">{rowSubtitle(row)}</span>
          </span>
          <kbd className="vault-card-kbd">
            {MOD_IS_META ? "⌘" : "Ctrl+"}
            {i + 1}
          </kbd>
        </button>
      ))}

      <div className="menu-sep" />
      <NewVaultItem onDone={onClose} />
      {signedIn && <JoinVaultItem onDone={onClose} />}
      {/* The vault list lives in Account Settings → Vaults. Signed out there is
          no account page; Vault Settings keeps the list for local folders. */}
      {(signedIn || rows.some((r) => r.kind === "local")) && (
        <ActionRow
          icon={
            <>
              <rect x="3" y="3" width="7" height="7" rx="1.5" />
              <rect x="14" y="3" width="7" height="7" rx="1.5" />
              <rect x="3" y="14" width="7" height="7" rx="1.5" />
              <rect x="14" y="14" width="7" height="7" rx="1.5" />
            </>
          }
          label="Manage vaults"
          onClick={() => {
            onClose();
            const st = useStore.getState();
            if (st.session) st.requestAccountSettings("vaults");
            else st.requestSettings("vaults");
          }}
        />
      )}

      {vault && (
        <>
          <div className="menu-sep" />
          <ActionRow
            icon={
              <>
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </>
            }
            label="Vault settings"
            hint={
              offlineSynced
                ? "Offline"
                : !signedIn
                ? "Turn on sync"
                : activeOrgId
                  ? `${members.length} member${members.length === 1 ? "" : "s"}${
                      pendingInvitations.length > 0 ? ` +${pendingInvitations.length}` : ""
                    }`
                  : "Local"
            }
            onClick={() => {
              onClose();
              useStore.getState().requestSettings("general");
            }}
          />
          {/* Close the open vault and return to the welcome screen — the only
              way back to it once any vault is open. */}
          <ActionRow
            icon={
              <>
                <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                <path d="M9 22V12h6v10" />
              </>
            }
            label="Home"
            hint="Close vault"
            onClick={() => {
              useStore.getState().closeLocalVault();
              onClose();
            }}
          />
        </>
      )}
    </div>
  );
}

/** A non-vault row: the account menu's plain icon + label + hint style. */
function ActionRow({
  icon,
  label,
  hint,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  hint?: string;
  onClick: () => void;
}) {
  return (
    <button className="menu-item" onClick={onClick}>
      <MenuIcon>{icon}</MenuIcon>
      <span className="menu-item-label">{label}</span>
      {hint && <span className="menu-hint">{hint}</span>}
    </button>
  );
}

/**
 * "New vault": name it, and it's created under the vaults root.
 *
 * Name-only, matching the welcome screen. Asking which folder was a question
 * with one sensible answer — every vault we create lives under the same root,
 * and a vault's folder is just `slugify(its name)`. Adopting a folder you
 * already have is "Open existing" on the welcome screen, which keeps that
 * folder exactly where it is.
 *
 * Inline rather than a dialog: it's one field, and the menu is already open.
 */
function NewVaultItem({ onDone }: { onDone: () => void }) {
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      const root = await ipc.getVaultsRoot();
      const v = await createVaultWithStart(root, trimmed);
      // `seed`: a just-created vault gets first-run starter content (adopting
      // an existing folder never does).
      await useStore.getState().adoptOpenedVault(v, { seed: true });
      setName("");
      setNaming(false);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!naming) return (
      <ActionRow
        icon={<path d="M12 5v14M5 12h14" />}
        label="New vault"
        onClick={() => setNaming(true)}
      />
    );

  return (
    <>
      <div className="menu-create-org">
        <input
          autoFocus
          placeholder="Vault name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void create();
            if (e.key === "Escape") {
              // Cancel the field, not the whole menu.
              e.stopPropagation();
              setNaming(false);
              setName("");
            }
          }}
        />
        <button className="primary sm" disabled={busy || !name.trim()} onClick={() => void create()}>
          Create
        </button>
      </div>
      {error && <div className="auth-error">{error}</div>}
    </>
  );
}

/** Teammates join with the code shared from Vault settings. */
function JoinVaultItem({ onDone }: { onDone: () => void }) {
  const [joining, setJoining] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [limitCause, setLimitCause] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const join = async () => {
    if (!code.trim()) return;
    setBusy(true);
    setError(null);
    setLimitCause(null);
    try {
      await useStore.getState().joinVault(code);
      setCode("");
      setJoining(false);
      onDone();
    } catch (e) {
      if (peopleLimitKind(e)) setLimitCause(e);
      else setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!joining) return (
      <ActionRow
        icon={<path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18" />}
        label="Join with code"
        onClick={() => setJoining(true)}
      />
    );

  return (
    <>
      <div className="menu-create-org">
        <input
          autoFocus
          placeholder="Join code, e.g. K7MPX2RA"
          value={code}
          spellCheck={false}
          onChange={(e) => setCode(e.target.value.toUpperCase())}
          onKeyDown={(e) => {
            if (e.key === "Enter") void join();
            if (e.key === "Escape") {
              e.stopPropagation();
              setJoining(false);
            }
          }}
        />
        <button className="primary sm" disabled={busy || !code.trim()} onClick={() => void join()}>
          Join
        </button>
      </div>
      {error && <div className="auth-error">{error}</div>}
      {limitCause != null && <PeopleLimitNotice error={limitCause} canManageBilling={false} />}
    </>
  );
}
