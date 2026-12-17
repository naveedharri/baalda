import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence, useReducedMotion } from "motion/react";
import type { VaultInfo, RecentVault } from "../lib/ipc";
import * as ipc from "../lib/ipc";
import {
  readOrgVaults,
  requestJoinWithCode,
  requestOpenVault,
  useStore,
} from "../store";
import { Wordmark } from "./Logo";
import { Spinner } from "./Spinner";
import { leaveWithGhost } from "../lib/exitMotion";
import { useLocalFolderClasses } from "./useVaultLists";
import { filterRecentsForWelcome } from "../lib/vault/vaultList";

/* Its own handle on the same chunk every other sign-in mount uses — the
   welcome screen must not drag the auth modal in just by rendering. */
const AuthDialog = lazy(() => import("./AuthDialog").then((m) => ({ default: m.AuthDialog })));

/**
 * A row in the welcome-screen list: either a local folder (a recent vault on
 * disk) or a synced *remote* vault (an org). Remote rows carry the org id so a
 * click can reopen + resync them — prompting sign-in first if signed out.
 *
 * A local row additionally knows whether its folder IS some vault's synced
 * folder (`syncedOrgId`, read from the folder's own `.context/config.json`).
 * The localStorage caches that used to be the only classification signal are
 * per-device and easy to lose — which left a synced folder listed as if it
 * were plain local, openable (and editable) with no hint that it syncs.
 */
type PickerEntry =
  | {
      kind: "local";
      key: string;
      name: string;
      path: string;
      openedAt: number;
      syncedOrgId: string | null;
    }
  | { kind: "remote"; key: string; name: string; path: string | null; orgId: string };

/** Is this row a synced vault (as opposed to a local-only folder)? */
function isSyncedEntry(e: PickerEntry): boolean {
  return e.kind === "remote" || e.syncedOrgId !== null;
}

// Springs tuned for small UI: snappy but soft-landing (no rubber-banding).
const SPRING = { type: "spring", stiffness: 300, damping: 24 } as const;
const EASE_OUT = [0.16, 1, 0.3, 1] as const;

/** Splash entrance: the wordmark resolves out of a blur, rising and settling
 *  in ~550ms. Everything else waits, then fades in quietly underneath. */
const logoVariants = {
  hidden: { opacity: 0, y: 20, scale: 0.92, filter: "blur(14px)" },
  show: {
    opacity: 1,
    y: 0,
    scale: 1,
    filter: "blur(0px)",
    transition: { duration: 0.55, ease: EASE_OUT },
  },
};

// Delayed reveal for the actions + hint, after the logo has landed.
const REVEAL_DELAY = 1.1;
const revealTransition = (delay: number) => ({
  delay,
  duration: 0.7,
  ease: EASE_OUT,
});
/** After the first reveal: what comes back when a form closes fades in at
 *  once (2026-11-29: replaying the splash delay left the screen half empty
 *  for a second after Cancel). The short delay lets the form fade out first. */
const RETURN_IN = { delay: 0.1, duration: 0.26, ease: EASE_OUT } as const;
/** Leaving: quicker than arriving, so the swap never stacks two things up. */
const QUICK_OUT = { opacity: 0, transition: { duration: 0.12, ease: "easeOut" as const } };
/** The actions ⇄ form swap: a soft crossfade, no spring (a spring on opacity
 *  overshoots, which read as a flicker). */
const SWAP = { duration: 0.22, ease: EASE_OUT } as const;
const SWAP_OUT = { opacity: 0, y: -4, transition: { duration: 0.12, ease: "easeOut" as const } };

/** Slow ambient drift for one aurora blob; each gets its own phase. */
function auroraDrift(dx: number, dy: number, duration: number) {
  return {
    x: [0, dx, -dx * 0.6, 0],
    y: [0, -dy, dy * 0.5, 0],
    scale: [1, 1.12, 0.94, 1],
    transition: { duration, repeat: Infinity, ease: "easeInOut" as const },
  };
}

/** Compact "time since" label for a recent vault, e.g. "just now", "3h ago". */
function relativeTime(ms: number): string {
  if (!ms) return "";
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 45) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  const mo = Math.floor(day / 30);
  if (mo < 12) return `${mo}mo ago`;
  return `${Math.floor(mo / 12)}y ago`;
}

/** Collapse a home-prefixed path for display: /Users/x/Notes → ~/Notes. */
function tidyPath(path: string): string {
  const m = path.match(/^(\/Users\/[^/]+|\/home\/[^/]+|C:\\Users\\[^\\]+)(.*)$/);
  return m ? "~" + m[2] : path;
}

export function VaultPicker() {
  // Redesign: when the workspace replaces this screen, fade a copy of it out
  // on top instead of cutting straight to the app (lib/exitMotion).
  const pickerRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => () => leaveWithGhost(pickerRef.current), []);
  const authStatus = useStore((s) => s.authStatus);
  // A link-driven prompt (shared note / server invite / team invitation) mounts
  // its OWN AuthDialog from App.tsx, over this same welcome screen. Two stacked
  // sign-in modals is not a hypothetical: an invitation link clicked while the
  // picker's own dialog is open would put one card on top of the other, each
  // with its own idea of what happens after sign-in. The prompted one wins —
  // it is the one that arrived with a reason attached.
  const authPrompt = useStore((s) => s.authPrompt);
  // The live vault list. Signed in, this is the truth; signed out the welcome
  // list shows no synced vaults at all, so the cache is never read here.
  const organizations = useStore((s) => s.organizations);
  // Bumped by a vault delete once its folder is gone (see the recents effect).
  const recentsVersion = useStore((s) => s.recentsVersion);
  // Sign-in succeeded and a vault is being resolved/created. There's no vault
  // yet, so App still renders this screen — and without saying so, a sign-in
  // that is working looks identical to one that silently did nothing.
  const landingVault = useStore((s) => s.landingVault);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recents, setRecents] = useState<RecentVault[]>([]);
  // The list stays unpainted until the first recents read lands AND every
  // folder's stamp has settled, so no row appears and then vanishes.
  const [recentsLoaded, setRecentsLoaded] = useState(false);
  // When a signed-out user clicks a remote vault we open the sign-in modal;
  // the vault to land in afterwards is stashed via requestOpenVault().
  const [signInOpen, setSignInOpen] = useState(false);
  // Why the sign-in modal is up. "open" is the remote-vault-card route (land in
  // that vault); "join" is the join-code route, which comes back HERE for the
  // code instead of landing anywhere.
  const [signInFor, setSignInFor] = useState<"open" | "join">("open");
  // Join-with-code step: true = the code form is showing (we already have a
  // session). null/false = idle.
  const [joining, setJoining] = useState(false);
  const [joinCode, setJoinCode] = useState("");
  const [joinError, setJoinError] = useState<string | null>(null);
  // New-vault flow: null = idle; a string = chosen parent, awaiting a name.
  const [newParent, setNewParent] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  // The naming step was opened for a brand-new account (sign-up), so the vault
  // it creates turns sync on as well: one step, not create-then-"Turn on sync".
  const [syncNewVault, setSyncNewVault] = useState(false);
  const newVaultPrompt = useStore((s) => s.newVaultPrompt);
  // Which recent-vault card is being opened, by its key. A single boolean would
  // only tell the list to grey out; the point is to mark the row you clicked.
  const [opening, setOpening] = useState<string | null>(null);
  // Recents are collapsed to the 3 most recent; "Show all" opens a MODAL with
  // the full list. Expanding in place was tried twice and both ways lost:
  // locked to the collapsed height it looked like the button did nothing
  // (macOS overlay scrollbars are invisible until you scroll), and growing the
  // box reflowed the vertically-centered card, shoving the wordmark and action
  // buttons upward. A modal reveals everything and moves nothing.
  const [showAllVaults, setShowAllVaults] = useState(false);
  const reduceMotion = useReducedMotion();
  // The splash reveal runs once; parts shown again later come back quickly.
  const [introDone, setIntroDone] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setIntroDone(true), (REVEAL_DELAY + 1) * 1000);
    return () => clearTimeout(t);
  }, []);
  const reveal = (delay: number) => (reduceMotion ? undefined : introDone ? RETURN_IN : revealTransition(delay));

  // Surface recently opened vaults as one-tap "reopen" affordances.
  //
  // Re-read whenever the vault set changes, NOT just on mount. Deleting your
  // last vaults leaves this screen mounted the whole time (App renders it as
  // soon as `vault` goes null), so a mount-only load left the deleted vaults
  // listed until the app was reloaded — the deletion looked like it hadn't
  // worked. `organizations` and `authStatus` are the store's account-level
  // signals; both change on delete, sign-out and server switch.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const list = await ipc.getRecentVaults();
        if (alive) setRecents(list);
      } catch {
        /* no recents — ignore */
      }
      if (alive) setRecentsLoaded(true);
    })();
    return () => {
      alive = false;
    };
  }, [organizations, authStatus, recentsVersion]);

  // Each folder's class from its own `.context/config.json` stamp (shared
  // with the Vaults tab and the switcher, session-cached per path):
  // `member` = stamped for a vault this account is in, `foreign` = stamped
  // for a vault it cannot see, `local` = no stamp. The localStorage caches
  // are per-device and easy to lose, so the stamp is what tags a row.
  // Signed out there are no member vaults, so every stamped folder is foreign.
  const signedIn = authStatus === "signed-in";
  const memberOrgIds = useMemo(
    () => (signedIn ? organizations.map((o) => o.id) : []),
    [signedIn, organizations],
  );
  const {
    classes: folderClasses,
    resolved: foldersResolved,
    stampedOrgIds,
  } = useLocalFolderClasses(recents, memberOrgIds);

  // If this screen goes away mid-join (a vault opened by some other route),
  // the landing suppression must not outlive it. A *successful* join disarms
  // it in the store before switching in, so this only catches abandonment.
  useEffect(() => () => requestJoinWithCode(false), []);

  async function openVault(vault: VaultInfo | null, opts?: { seed?: boolean }) {
    if (!vault) return;
    // Rust already opened it (these are the picker/create commands), so the store
    // retires the previous vault's sync and reloads view state from the new one.
    await useStore.getState().adoptOpenedVault(vault, opts);
  }

  // "Open by path": a typed/pasted absolute path, for what the native picker
  // cannot select — notably a drive root (a bare `D:\` or a mounted volume).
  // The OS folder dialog only offers folders *inside* a drive, so the only way
  // to make the drive itself the vault is to say so in text (#75).
  const [pathOpen, setPathOpen] = useState(false);
  const [manualPath, setManualPath] = useState("");
  // Its own error, not the card's shared one: the form is a modal, and an
  // error rendered on the card underneath would sit behind the backdrop.
  const [pathError, setPathError] = useState<string | null>(null);
  function closePathOpen() {
    setPathOpen(false);
    setPathError(null);
  }
  async function openByPath() {
    const path = manualPath.trim();
    if (!path) return;
    setBusy(true);
    setPathError(null);
    try {
      // `openLocalVault`, not `adoptOpenedVault`: WE control this open, so the
      // store can tear down any active vault sync before Rust swaps the slot.
      await useStore.getState().openLocalVault(path);
    } catch (e) {
      setPathError(String(e));
    } finally {
      setBusy(false);
    }
  }

  // "Open existing": native folder picker → open the chosen vault.
  async function pickExisting() {
    setBusy(true);
    setError(null);
    try {
      const vault = await ipc.pickVault();
      await openVault(vault);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  // "New vault": ask for a name, nothing else.
  //
  // It used to open a folder picker first, which was a question with one
  // sensible answer — every vault we create lives under the vaults root
  // anyway, so choosing its parent was ceremony. Adopting a folder you already
  // have is what "Open existing" is for, and that one keeps the folder exactly
  // where you picked it.
  async function startNewVault(opts?: { sync?: boolean }) {
    setError(null);
    try {
      setNewParent(await ipc.getVaultsRoot());
      setNewName("");
      setSyncNewVault(opts?.sync === true);
    } catch (e) {
      setError(String(e));
    }
  }

  // Sign-up just made an account with no vault: go straight to naming it.
  useEffect(() => {
    if (!newVaultPrompt) return;
    useStore.getState().clearNewVaultPrompt();
    if (newParent === null && !joining) void startNewVault({ sync: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newVaultPrompt]);

  // "New vault" step 2: create <vaults root>/<name> and open it.
  async function confirmNewVault() {
    if (!newParent || !newName.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const vault = await ipc.createVault(newParent, newName.trim());
      // Creating a vault is the one flow that seeds starter content; "Open
      // existing" above adopts the picked folder untouched.
      await openVault(vault, { seed: true });
      // A new account's first vault syncs as it is made. A refusal (plan limit,
      // offline) is reported by `turnOnSyncNow` and leaves the vault local.
      const st = useStore.getState();
      if (syncNewVault && st.authStatus === "signed-in") await st.turnOnSyncNow(newName.trim());
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  function cancelNewVault() {
    setNewParent(null);
    setNewName("");
    setSyncNewVault(false);
    setError(null);
  }

  // "Join a team": redeem a code a teammate shared, without first inventing a
  // vault of your own.
  //
  // The code alone can't do anything — joining is a server action, so it needs
  // an account. Signed out, we therefore run sign-up/sign-in first and come back
  // here for the code. `requestJoinWithCode` is what keeps that round trip from
  // ending somewhere else: it suppresses the post-auth landing, which would
  // otherwise hand a brand-new account an auto-created "My Vault" and drop the
  // user into it. That was the whole detour this replaces — create a vault you
  // didn't want, then hunt for the code box in Vault settings.
  function startJoin() {
    setError(null);
    setJoinError(null);
    setJoinCode("");
    requestJoinWithCode(true);
    if (authStatus === "signed-in") {
      setJoining(true);
    } else {
      setSignInFor("join");
      setSignInOpen(true);
    }
  }

  function cancelJoin() {
    requestJoinWithCode(false);
    setJoining(false);
    setJoinCode("");
    setJoinError(null);
    // Backing out AFTER the sign-up this route required would otherwise leave a
    // signed-in account holding nothing at all — the one state this screen has
    // no good answer for, since its three buttons all assume you still have a
    // choice to make. So run the landing the sign-in skipped, which makes the
    // first vault. Only for an empty account: someone who already has vaults
    // sees them listed right here, and yanking them into one they didn't click
    // would be its own surprise.
    const s = useStore.getState();
    if (s.authStatus === "signed-in" && s.organizations.length === 0) {
      void s.landAfterAuth();
    }
  }

  async function confirmJoin() {
    const code = joinCode.trim();
    if (!code) return;
    setBusy(true);
    setJoinError(null);
    try {
      // On success the store switches into the joined vault, which binds it a
      // folder and unmounts this screen — so there's nothing to do here after.
      await useStore.getState().joinVault(code);
    } catch (e) {
      setJoinError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function reopenLocal(path: string) {
    setBusy(true);
    setError(null);
    try {
      await useStore.getState().openLocalVault(path);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  // Open a vault row. Local-only folders open in place. A synced vault —
  // whether a cached remote row or a local folder whose own config says it
  // syncs — needs a session: if we still have one, switch straight to it
  // (opening its folder + resyncing); if we're signed out — or signed in as an
  // account that can't see it — remember it and prompt sign-in;
  // landInLastVault opens it once the right session lands. Opening
  // a synced folder *without* a session would edit it silently offline under a
  // "local" label; the escape hatch for deliberate offline work is "Open
  // existing", not a click that looks like any other.
  async function openEntry(e: PickerEntry) {
    setOpening(e.key);
    try {
      if (e.kind === "local" && !e.syncedOrgId) {
        await reopenLocal(e.path);
        return;
      }
      const orgId = e.kind === "remote" ? e.orgId : (e.syncedOrgId as string);
      if (authStatus === "signed-in") {
        setBusy(true);
        setError(null);
        try {
          if (!organizations.some((o) => o.id === orgId)) {
            // A stamped folder whose vault this account can't see. Switching
            // would 403, and adopting it would duplicate another account's
            // vault. Hand over to the right account instead of dead-ending:
            // drop this session and offer sign-in with the vault stashed, so
            // the post-auth landing opens exactly it. (The dialog needs the
            // sign-out — it dismisses itself while a session exists.)
            setError(
              `"${e.name}" was synced under a different account. Sign in with that account to open it.`,
            );
            await useStore.getState().signOut();
            requestOpenVault(orgId);
            setSignInFor("open");
            setSignInOpen(true);
            return;
          }
          await useStore.getState().setActiveOrganization(orgId);
        } catch (err) {
          setError(String(err));
        } finally {
          setBusy(false);
        }
      } else {
        requestOpenVault(orgId);
        setSignInFor("open");
        setSignInOpen(true);
      }
    } finally {
      setOpening(null);
    }
  }

  async function forget(path: string) {
    setRecents((rs) => rs.filter((r) => r.path !== path));
    try {
      await ipc.removeRecentVault(path);
    } catch {
      /* best-effort; UI already updated */
    }
  }

  const naming = newParent !== null;
  // A step that owns the screen is showing (naming a new vault, entering a join
  // code, or the post-sign-in landing) — hide the recents/hint/sign-in behind
  // it. Offering "New vault" while we are already making one is how you end up
  // with two.
  const inFlow = naming || joining || landingVault;

  // Merge synced (remote) vaults with local recents into one list (owner
  // decision 2026-10-07). Signed in: this account's vaults first (from the
  // store's live list, never the cache, which would resurrect a vault deleted
  // moments ago), then the recent folders `filterRecentsForWelcome` keeps —
  // member and local ones; folders bound to another account are hidden.
  // Signed out: ONLY local folders. No synced vault is listed at all, not even
  // with a "sign in to open" hint; the sign-in line below the list covers it.
  // A remote row's folder comes from the org→folder map, healed by the
  // folders' own stamps when the map is missing; recents backing a remote row
  // are folded into it (by path) so nothing shows twice.
  const entries = useMemo<PickerEntry[]>(() => {
    const visible = filterRecentsForWelcome(recents, folderClasses, signedIn);
    const known = signedIn ? organizations.map((o) => ({ id: o.id, name: o.name })) : [];
    const orgVaults = readOrgVaults();
    // Fallback folder per org from the folders' own stamps — recents are
    // newest-first, so the first stamped match wins (the one most recently
    // opened, i.e. the copy the user actually uses).
    const stampedPathByOrg: Record<string, string> = {};
    for (const r of visible) {
      const org = folderClasses.get(r.path) === "member" ? stampedOrgIds.get(r.path) : undefined;
      if (org && !(org in stampedPathByOrg)) stampedPathByOrg[org] = r.path;
    }
    const remote: PickerEntry[] = known.map((w) => {
      // A binding to a folder stamped for another account is not this vault's
      // folder (the stamp outranks the binding).
      const bound = orgVaults[w.id];
      const boundOk = bound && folderClasses.get(bound) !== "foreign";
      return {
        kind: "remote",
        key: `org:${w.id}`,
        name: w.name,
        path: (boundOk ? bound : undefined) ?? stampedPathByOrg[w.id] ?? null,
        orgId: w.id,
      };
    });
    const consumed = new Set(remote.map((r) => r.path).filter(Boolean));
    const local: PickerEntry[] = visible
      .filter((r) => !consumed.has(r.path))
      .map((r) => ({
        kind: "local",
        key: r.path,
        name: r.name,
        path: r.path,
        openedAt: r.openedAt,
        syncedOrgId:
          folderClasses.get(r.path) === "member" ? (stampedOrgIds.get(r.path) ?? null) : null,
      }));
    return [...remote, ...local];
  }, [recents, folderClasses, stampedOrgIds, organizations, signedIn]);
  // Flash-free: paint nothing until the recents read and every stamp settled.
  const listReady = recentsLoaded && foldersResolved;

  // Show the 3 most recent by default; the rest live in the "Show all" modal.
  const RECENT_LIMIT = 3;
  const shownRecents = entries.slice(0, RECENT_LIMIT);
  const hiddenRecents = entries.length - RECENT_LIMIT;

  // One vault row (used by both the inline recents and the "Show all" modal).
  // Every row carries a truthful state tag (docs' vault states): "Remote" =
  // synced, no local folder here yet; "Synced" = synced with a folder on this
  // device; "Local" = a plain folder that syncs nowhere. The tag comes from
  // the folder's own config stamp, not just the localStorage caches,
  // so signing out can't demote a synced vault to an untagged "recent".
  const renderEntry = (e: PickerEntry) => {
    const synced = isSyncedEntry(e);
    const tag = e.kind === "remote" && !e.path ? "Remote" : synced ? "Synced" : "Local";
    return (
      <div
        className={`recent-card${e.kind === "local" ? " removable" : ""}${
          opening === e.key ? " is-opening" : ""
        }`}
        key={e.key}
      >
        <button
          className="recent-open"
          disabled={busy}
          aria-busy={opening === e.key || undefined}
          onClick={() => void openEntry(e)}
          title={e.path ?? e.name}
        >
          <span className="recent-name">{e.name}</span>
          {/* The card the user clicked reports for itself. A single shared `busy`
              flag only greyed every row out, which says "the list is disabled"
              rather than "this one is opening" — and opening a vault is seconds
              of work. */}
          {opening === e.key ? (
            <Spinner size="xs" tone="accent" className="recent-badge" />
          ) : (
            <span className="recent-meta recent-badge">
              {e.kind === "local" && e.openedAt > 0 && (
                <span className="recent-time">{relativeTime(e.openedAt)}</span>
              )}
              <span className={`ws-badge ${synced ? "synced" : "local"}`}>{tag}</span>
            </span>
          )}
          <span className="recent-path">
            {opening === e.key
              ? "Opening…"
              : e.path
                ? tidyPath(e.path)
                : "Not on this device yet"}
          </span>
        </button>
        {/* The remove × overlays the row's top-right corner on hover (the tag
            fades out while it shows) instead of sitting in the flow — in flow
            it reserved a column on local rows only, pushing their tag out of
            line with the synced rows'. */}
        {e.kind === "local" && (
          <button
            className="recent-remove"
            aria-label={`Remove ${e.name} from recents`}
            title="Remove from recents"
            disabled={busy}
            onClick={() => forget(e.path)}
          >
            ×
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="vault-picker" ref={pickerRef}>
      {/* The main app is draggable by its two header rows; this screen has no
          chrome of its own, so without a strip here the window couldn't be
          moved at all before a vault is open. */}
      <div className="titlebar-drag" data-tauri-drag-region />
      {/* Ambient aurora — three blurred color fields drifting very slowly. */}
      {!reduceMotion && (
        <div className="aurora" aria-hidden="true">
          <motion.span className="aurora-blob a1" animate={auroraDrift(60, 40, 26)} />
          <motion.span className="aurora-blob a2" animate={auroraDrift(-50, 55, 32)} />
          <motion.span className="aurora-blob a3" animate={auroraDrift(45, -35, 38)} />
        </div>
      )}

      <div className="vault-picker-card">
        <motion.h1
          className="product-name"
          variants={logoVariants}
          initial={reduceMotion ? false : "hidden"}
          animate="show"
          whileHover={reduceMotion ? undefined : { scale: 1.02 }}
          transition={SPRING}
        >
          <Wordmark />
          <span className="ob-eyebrow">Team second brain</span>
        </motion.h1>

        <motion.div
          className="vault-actions"
          initial={reduceMotion ? false : { opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={reduceMotion ? undefined : revealTransition(REVEAL_DELAY)}
        >
          <AnimatePresence mode="wait" initial={false}>
            {landingVault ? (
              // ---- Signed in, opening (or creating) their vault. This screen
              //      is still up only because there is no vault yet; say so,
              //      or a working sign-in is indistinguishable from one that
              //      dropped the user straight back here. ----
              <motion.div
                key="landing"
                className="picker-landing"
                initial={reduceMotion ? false : { opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : SWAP_OUT}
                transition={SWAP}
              >
                <Spinner size="sm" tone="accent" />
                <p className="picker-landing-label" role="status">
                  Opening your vault…
                </p>
              </motion.div>
            ) : joining ? (
              // ---- Join step: the account exists (we forced sign-in first if
              //      it didn't), so all that's left is the code. Redeeming it
              //      switches straight into the team's vault — no vault of your
              //      own required, which is the entire point of this route. ----
              <motion.form
                key="joining"
                className="new-vault-form"
                initial={reduceMotion ? false : { opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : SWAP_OUT}
                transition={SWAP}
                onSubmit={(e) => {
                  e.preventDefault();
                  void confirmJoin();
                }}
              >
                <label className="new-vault-label">Enter your team's join code</label>
                {/* eslint-disable-next-line jsx-a11y/no-autofocus */}
                <input
                  className="new-vault-input join-code-input"
                  autoFocus
                  value={joinCode}
                  disabled={busy}
                  // Codes are generated uppercase; typing them lowercase is not
                  // a mistake worth an error message.
                  onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") cancelJoin();
                  }}
                  placeholder="K7MPX2RA"
                  spellCheck={false}
                  autoComplete="off"
                />
                <p className="new-vault-loc">
                  Ask a teammate for it. It is in Vault settings → People and access.
                </p>
                {joinError && <p className="error join-error">{joinError}</p>}
                <div className="new-vault-buttons">
                  <button
                    type="button"
                    className="ghost-pill"
                    disabled={busy}
                    onClick={cancelJoin}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className={`primary sm${busy ? " is-busy" : ""}`}
                    disabled={busy || !joinCode.trim()}
                    aria-busy={busy || undefined}
                  >
                    {/* Joining is a round trip plus a full vault switch — folder,
                        registry reconcile, first pull. Seconds, not a blink. */}
                    <span className="async-btn-label">
                      {busy ? "Joining…" : "Join vault"}
                    </span>
                    {busy && <Spinner size="xs" tone="on-accent" />}
                  </button>
                </div>
              </motion.form>
            ) : naming ? (
              // ---- Naming step: only reached via "Create inside" an existing
              //      vault, where a nested vault does need its own folder name.
              //      The normal "New vault" flow skips this — the picked folder
              //      is the vault. ----
              <motion.form
                key="naming"
                className="new-vault-form"
                initial={reduceMotion ? false : { opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : SWAP_OUT}
                transition={SWAP}
                onSubmit={(e) => {
                  e.preventDefault();
                  void confirmNewVault();
                }}
              >
                <label className="new-vault-label">Name your vault</label>
                {/* eslint-disable-next-line jsx-a11y/no-autofocus */}
                <input
                  className="new-vault-input"
                  autoFocus
                  value={newName}
                  disabled={busy}
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") cancelNewVault();
                  }}
                  placeholder="Untitled Vault"
                  spellCheck={false}
                />
                <p className="new-vault-loc" title={newParent ?? undefined}>
                  in <code>{tidyPath(newParent ?? "")}</code>
                  {syncNewVault && ", synced to your account"}
                </p>
                <div className="new-vault-buttons">
                  <button
                    type="button"
                    className="ghost-pill"
                    disabled={busy}
                    onClick={cancelNewVault}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className={`primary sm${busy ? " is-busy" : ""}`}
                    disabled={busy || !newName.trim()}
                    aria-busy={busy || undefined}
                  >
                    {/* Creating a vault writes the folder, opens it, and seeds
                        ~20 starter notes — comfortably past the point where a
                        static label reads as a stuck button. */}
                    <span className="async-btn-label">
                      {busy ? "Creating…" : "Create vault"}
                    </span>
                    {busy && <Spinner size="xs" tone="on-accent" />}
                  </button>
                </div>
              </motion.form>
            ) : (
              // ---- Default: two primary actions ----
              <motion.div
                key="actions"
                className="vault-primary-actions"
                initial={reduceMotion ? false : { opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={reduceMotion ? undefined : SWAP_OUT}
                transition={SWAP}
              >
                <motion.button
                  className="primary hero"
                  disabled={busy}
                  onClick={() => void startNewVault()}
                  whileHover={reduceMotion ? undefined : { scale: 1.04, y: -1 }}
                  whileTap={reduceMotion ? undefined : { scale: 0.96 }}
                  transition={SPRING}
                >
                  New vault
                </motion.button>
                <motion.button
                  className={`ghost-pill lg${busy && !opening ? " is-busy" : ""}`}
                  disabled={busy}
                  aria-busy={(busy && !opening) || undefined}
                  onClick={pickExisting}
                  whileHover={reduceMotion ? undefined : { scale: 1.03, y: -1 }}
                  whileTap={reduceMotion ? undefined : { scale: 0.97 }}
                  transition={SPRING}
                >
                  {/* A recent card opening shows its own spinner; this button
                      only reports a folder it picked itself. */}
                  <span className="async-btn-label">
                    {busy && !opening ? "Opening…" : "Open existing"}
                  </span>
                  {busy && !opening && <Spinner size="xs" tone="neutral" />}
                </motion.button>
                {/*
                  Third peer action: create / open / JOIN. It sits up here with
                  the other two rather than down in the quiet register with the
                  sign-in link, because for the person it's aimed at — a
                  teammate who was handed a code — it IS the primary action.
                  Reaching a team used to mean making a vault you didn't want
                  and then finding the code box in Vault settings, which reads
                  as "this app is for solo notes, and teams are a setting".
                */}
                <motion.button
                  className="ghost-pill lg"
                  disabled={busy}
                  onClick={startJoin}
                  whileHover={reduceMotion ? undefined : { scale: 1.03, y: -1 }}
                  whileTap={reduceMotion ? undefined : { scale: 0.97 }}
                  transition={SPRING}
                >
                  Join vault
                </motion.button>
              </motion.div>
            )}
          </AnimatePresence>
        </motion.div>

        {error && <p className="error">{error}</p>}

        <AnimatePresence>
        {!inFlow && listReady && entries.length > 0 && (
          <motion.div
            key="recents"
            className="recent-list"
            exit={reduceMotion ? undefined : QUICK_OUT}
            initial={reduceMotion ? false : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={reveal(REVEAL_DELAY + 0.15)}
          >
            <p className="recent-heading">Recent vaults</p>
            <div className="recent-scroll">{shownRecents.map(renderEntry)}</div>
            {hiddenRecents > 0 && (
              <button
                className="recent-more"
                disabled={busy}
                onClick={() => setShowAllVaults(true)}
              >
                {`Show all (${entries.length})`}
              </button>
            )}
          </motion.div>
        )}

        {!inFlow && (
          <motion.p
            key="hint"
            className="hint"
            exit={reduceMotion ? undefined : QUICK_OUT}
            initial={reduceMotion ? false : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={reveal(REVEAL_DELAY + 0.3)}
          >
            A vault is any folder of <code>.md</code> files.{" "}
            <button
              type="button"
              className="linkish"
              disabled={busy}
              aria-expanded={pathOpen}
              onClick={() => setPathOpen((v) => !v)}
            >
              Open by path
            </button>
          </motion.p>
        )}

        {/*
          Sign-in lives with the hint text, under the primary actions, because
          that is where someone looks after deciding the two buttons above
          aren't what they came for.

          Before this existed the ONLY route to an account from this screen was
          clicking a "Remote" vault card — and those come from a locally-cached
          org list, so a fresh install had none and therefore no route at all.
          Signing in meant first creating a local vault you didn't want, purely
          to reach the sidebar menu: exactly backwards for a teammate whose
          whole reason for opening the app is to join a shared vault.

          A quiet link rather than a third button beside "New vault" / "Open
          existing": an account is optional in a local-first app and shouldn't
          compete with the primary choice.
        */}
        {!inFlow && authStatus !== "signed-in" && (
          <motion.p
            key="signin"
            className="hint picker-signin"
            exit={reduceMotion ? undefined : QUICK_OUT}
            initial={reduceMotion ? false : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={reveal(REVEAL_DELAY + 0.36)}
          >
            Have an account?{" "}
            <button
              type="button"
              className="linkish"
              // "unknown" is the pre-restore state — the session is still being
              // read from the keychain, so offering sign-in would flash a
              // control that's about to become unnecessary.
              disabled={busy || authStatus === "unknown"}
              onClick={() => {
                setSignInFor("open");
                setSignInOpen(true);
              }}
            >
              Sign in
            </button>{" "}
            to sync and collaborate.
          </motion.p>
        )}
        </AnimatePresence>
      </div>

      {/* Every vault in one scrollable list, grouped by what they ARE: synced
          vaults (they live on the server; a session opens them) versus plain
          local folders that exist only on this device. One flat list read as
          "everything here is on this device", which is exactly wrong for the
          synced half. A modal on purpose: revealing the list in place reflowed
          the centered card (see the showAllVaults comment above). Rows are the
          same recent-cards as the inline list, so opening/removing behaves
          identically. */}
      {/* "Open by path" — the escape hatch for what the native folder dialog
          can't select (a drive root as the vault, #75). A modal like "Show all":
          revealing a form in place reflowed the centered card. */}
      {pathOpen && (
        <div className="modal-backdrop" onClick={closePathOpen}>
          <div
            className="modal open-by-path-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <span>Open by path</span>
              <button className="icon-btn" aria-label="Close" onClick={closePathOpen}>
                ✕
              </button>
            </div>
            <form
              className="open-by-path"
              onSubmit={(e) => {
                e.preventDefault();
                void openByPath();
              }}
            >
              <p className="open-by-path-hint">
                Type the full path of a folder of <code>.md</code> files. This
                also works for a drive root or mounted volume the folder picker
                can't select, like <code>D:\</code> or <code>/Volumes/Notes</code>.
              </p>
              {/* eslint-disable-next-line jsx-a11y/no-autofocus */}
              <input
                autoFocus
                value={manualPath}
                disabled={busy}
                onChange={(e) => setManualPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") closePathOpen();
                }}
                placeholder="Folder path"
                spellCheck={false}
                autoComplete="off"
              />
              {pathError && <div className="auth-error">{pathError}</div>}
              <div className="open-by-path-actions">
                <button
                  type="button"
                  className="ghost-pill"
                  disabled={busy}
                  onClick={closePathOpen}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className={`primary${busy ? " is-busy" : ""}`}
                  disabled={busy || !manualPath.trim()}
                  aria-busy={busy || undefined}
                >
                  <span className="async-btn-label">{busy ? "Opening…" : "Open"}</span>
                  {busy && <Spinner size="xs" tone="on-accent" />}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {showAllVaults && (
        <div className="modal-backdrop" onClick={() => setShowAllVaults(false)}>
          <div
            className="modal vault-list-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <span>
                All vaults <span className="muted">({entries.length})</span>
              </span>
              <button
                className="icon-btn"
                aria-label="Close"
                onClick={() => setShowAllVaults(false)}
              >
                ✕
              </button>
            </div>
            <div className="vault-list-scroll">
              {entries.some(isSyncedEntry) && (
                <>
                  <p className="vault-list-section">Synced vaults</p>
                  {entries.filter(isSyncedEntry).map(renderEntry)}
                </>
              )}
              {entries.some((e) => !isSyncedEntry(e)) && (
                <>
                  <p className="vault-list-section">On this device only</p>
                  {entries.filter((e) => !isSyncedEntry(e)).map(renderEntry)}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {signInOpen && !authPrompt && (
        <Suspense fallback={null}>
          <AuthDialog
            // Someone arriving with a join code most likely has no account yet.
            initialMode={signInFor === "join" ? "sign-up" : "sign-in"}
            context={signInFor === "join" ? { kind: "join" } : undefined}
            // Success: for the "open" route, keep the pending open target — the
            // store's post-sign-in landing opens exactly that vault, so just
            // dismiss. For the "join" route the landing was suppressed on
            // purpose, and this screen is still up: show the code step.
            onSignedIn={() => {
              setSignInOpen(false);
              if (signInFor === "join") setJoining(true);
            }}
            // Cancel: drop whichever intent sent us here, so a later sign-in from
            // elsewhere doesn't surprise-open a vault or strand itself waiting on
            // a code that is never coming.
            onClose={() => {
              if (signInFor === "join") cancelJoin();
              else requestOpenVault(null);
              setSignInOpen(false);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
