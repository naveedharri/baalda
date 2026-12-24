import { noteLimitChipText } from "../lib/vaultFull";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import "./editor.css";
import { convertFileSrc } from "@tauri-apps/api/core";
import { keymap, EditorView } from "@codemirror/view";
import { Compartment, EditorState } from "@codemirror/state";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import { remoteCursors } from "../lib/editor/remoteCursors";
import type { Awareness } from "y-protocols/awareness";
import { createEditorState, lineNumberExtension } from "../lib/editor";
import { foldEffectsFor, parseNoteUiState, persistFolds } from "../lib/editor/folding";
import { propertiesMode as propertiesModeFacet } from "../lib/editor/frontmatter";
import { loadTypes } from "../lib/frontmatter/types";
import { dispatchAfterCommit } from "../lib/editor/effectDispatch";
import { openingCaret } from "../lib/editor/livePreview";
import { wikilinkTitlesChanged } from "../lib/editor/wikilinks";
import { wikilinkClickAction } from "../lib/editor/wikilinkResolve";
import { isExactNotePath } from "../lib/editor/linkTarget";
import { setActiveNote } from "../lib/editor/activeView";
import { bindActiveNote } from "../lib/editor/activeNoteBinding";
import { saveAttachment } from "../lib/attachments";
import { bridgeManager, type NoteBridge } from "../lib/bridge";
import { editorMeasureStyle } from "../lib/editorMeasure";
import { hasBillingLapsedLock, lockBlocksCaller, lockScopesByPath } from "../lib/locks";
import { playPingSound } from "../lib/presence/ping";
import { syncManager } from "../lib/sync/docSession";
import { localOnlyNotice } from "../lib/createGate";
import { plainColor } from "../lib/presence/plainColor";
import { colorForUser, PRESENCE_OFFLINE, statusTone, ringShowsColor } from "../lib/presence/color";
import type { ActivityStatus } from "../lib/prefs";
import { StatusMoment } from "./StatusMoment";
import { isMoment, statusFromWire } from "../lib/prefs";
import { useStore } from "../store";
import * as ipc from "../lib/ipc";
import { FilePreview } from "./FilePreview";
import { viewerFor } from "../lib/formats";
import { relativeAgo } from "./Identity";
import { EditorEmpty, EditorSkeleton } from "./EditorPlaceholders";
import { FaceSvg } from "./Avatar";
import { appCommentFaces } from "./commentFaces";
import { setCommentFaces } from "../lib/editor/comments";
import { agoFromIso, lastEditedTooltip } from "./versionFormat";
import { noteContentReady, shouldShowNoteSkeleton } from "../lib/editor/noteLoading";
import { registerLiveView } from "./liveEditorViews";
import { CheckIcon } from "./CheckIcon";
import { shouldPublishActivity, type PublishedActivity } from "../lib/presenceActivity";

interface Peer {
  id: string;
  name: string;
  color: string;
  /** Their picked character or photo URL, when their build broadcasts it. */
  image?: string;
  /** Their chosen availability status, broadcast via awareness (`user.status`). */
  status?: ActivityStatus;
  /** Line their cursor is on (from the `activity` awareness field), if known. */
  line: number | null;
  /** Timestamp (ms) of their last activity update — powers "last active". */
  lastActive: number | null;
}

/** One person's pings ring at most this often. */
const PING_GAP_MS = 3_000;

interface AwarenessPeerState {
  user?: { id?: string; name?: string; color?: string; status?: ActivityStatus; moment?: string; image?: string };
  activity?: { line?: number; at?: number };
  ping?: { to?: string; name?: string; at?: number };
}

/** Derive the unique peers currently present in a doc from awareness states. */
function readPeers(awareness: Awareness): Peer[] {
  const seen = new Map<string, Peer>();
  awareness.getStates().forEach((state) => {
    const s = state as AwarenessPeerState;
    const u = s.user;
    if (!u?.id) return;
    const prev = seen.get(u.id);
    const line = typeof s.activity?.line === "number" ? s.activity.line : null;
    const at = typeof s.activity?.at === "number" ? s.activity.at : null;
    if (!prev) {
      seen.set(u.id, {
        id: u.id,
        name: u.name ?? "Someone",
        color: plainColor(u.color) ?? colorForUser(u.id),
        ...(typeof u.image === "string" && u.image ? { image: u.image } : {}),
        status: statusFromWire(u.status, u.moment),
        line,
        lastActive: at,
      });
    } else {
      if (prev.line == null && line != null) prev.line = line;
      if (prev.status == null && u.status != null) prev.status = statusFromWire(u.status, u.moment);
      if (prev.image == null && typeof u.image === "string" && u.image) prev.image = u.image;
      if (at != null && (prev.lastActive == null || at > prev.lastActive)) {
        prev.lastActive = at;
      }
    }
  });
  return [...seen.values()];
}

/**
 * Build the image-`src` resolver the editor hands to live preview. Local vault
 * paths (relative to the note, or vault-root when prefixed with `/`) become
 * `asset:` URLs the webview can stream; already-loadable URLs pass through. The
 * vault dir is granted to the asset-protocol scope on open (Rust side).
 */
function makeResolveAsset(vaultPath: string | null, notePath: string) {
  return (src: string): string => {
    if (!src || /^(https?:|data:|blob:|asset:|tauri:|mailto:)/i.test(src)) return src;
    if (!vaultPath) return src;
    const noteDir = notePath.includes("/")
      ? notePath.slice(0, notePath.lastIndexOf("/"))
      : "";
    const rootRelative = src.startsWith("/");
    const segs = rootRelative || !noteDir ? [] : noteDir.split("/");
    for (const part of src.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") segs.pop();
      else segs.push(part);
    }
    const abs = `${vaultPath.replace(/\/$/, "")}/${segs.join("/")}`;
    return convertFileSrc(abs);
  };
}

/** CodeMirror extensions that make the view non-editable (view-only / locked). */
function editableExtensions(readOnly: boolean) {
  return readOnly
    ? [EditorState.readOnly.of(true), EditorView.editable.of(false)]
    : [];
}

/** Max slots in the stacked avatar row before the rest collapse into "+N". */
const MAX_AVATARS = 4;

/**
 * A single presence avatar: the peer's face from the shared avatar rule
 * (`lib/avatarIdentity.ts`: their picture, else the character seeded by their
 * user id, so it matches their account avatar) framed by a ring in their unique presence colour. The
 * colour arrives as `--user-color` so the CSS owns the ring/glow treatment.
 */
function PresenceAvatar({
  peer,
  className,
  online = true,
  index,
}: {
  peer: Peer;
  className?: string;
  /** When false the ring goes neutral gray — the local session isn't live. */
  online?: boolean;
  /** Place in the header stack (0 = front); drives its depth and fan-out. */
  index?: number;
}) {
  // The ring shows the peer's unique colour only when the local session is live
  // AND the peer's own availability reads as present (online/busy). Away/invisible
  // peers — or any peer when we're offline — get the neutral gray ring.
  const tone = statusTone(peer.status);
  const live = online && ringShowsColor(tone);
  return (
    <span className="sm-host" style={index === undefined ? undefined : ({ "--i": index } as CSSProperties)}>
      <FaceSvg
        userId={peer.id}
        name={peer.name}
        image={peer.image}
        className={`presence-avatar tone-${tone}${live ? "" : " offline"}${className ? ` ${className}` : ""}`}
        style={{ "--user-color": live ? peer.color : PRESENCE_OFFLINE } as CSSProperties}
        ariaHidden
      />
      <StatusMoment status={peer.status} size={30} image={peer.image} userId={peer.id} name={peer.name} pop="down" />
    </span>
  );
}

/**
 * "Recent activity" section of the roster popover: who last touched this note
 * (stamped server-side, so it covers teammates and AI writes alike). Lives
 * INSIDE the presence dropdown rather than as its own chrome: presence answers
 * "who is here now", this answers "who was here", and stacking them in one
 * popover keeps history visibly subordinate — smaller, dimmer faces.
 */
function RosterRecent({ notePath, now }: { notePath: string; now: number }) {
  const docId = syncManager.registry.getMapping(notePath)?.docId ?? null;
  const name = useStore((s) => (docId ? (s.noteLastEdited[docId]?.name ?? null) : null));
  const userId = useStore((s) => (docId ? (s.noteLastEdited[docId]?.userId ?? null) : null));
  const at = useStore((s) => (docId ? (s.noteLastEdited[docId]?.at ?? null) : null));
  if (!name || !at) return null;
  return (
    <>
      <div className="peer-roster-title roster-recent-title">Recent activity</div>
      <div className="roster-recent-row" title={lastEditedTooltip(name, at, now)}>
        <FaceSvg userId={userId} name={name} className="roster-recent-avatar" ariaHidden />
        <span className="roster-recent-name">{name}</span>
        <span className="roster-recent-when">edited {agoFromIso(at, now)}</span>
      </div>
    </>
  );
}

/**
 * "Who's in this note" avatar stack (spec 04 §5). Avatars overlap; anything past
 * MAX_AVATARS collapses into a "+N" chip. The roster popover opens on hover/focus
 * of the stack; a click (or keyboard activation) opens it too, for touch and
 * assistive tech — it never toggles shut, so it can't fight the hover state.
 */
function PresenceBar({
  peers,
  open,
  onOpen,
  online = true,
}: {
  peers: Peer[];
  open: boolean;
  onOpen: () => void;
  /** Live sync state — when false, avatar rings show neutral gray. */
  online?: boolean;
}) {
  if (peers.length === 0) return null;
  // Keep the row to at most MAX_AVATARS slots: when there are more, show a few
  // faces and roll the remainder into the "+N" chip (which fills the last slot).
  const shown = peers.length > MAX_AVATARS ? peers.slice(0, MAX_AVATARS - 1) : peers;
  const overflow = peers.length - shown.length;
  const names = peers.map((p) => p.name).join(", ");
  return (
    <button
      type="button"
      className={`presence-bar${open ? " open" : ""}`}
      style={{ "--n": shown.length + (overflow > 0 ? 1 : 0) } as CSSProperties}
      onClick={onOpen}
      aria-label={`${peers.length} here: ${names}`}
      aria-expanded={open}
    >
      {shown.map((p, i) => (
        <PresenceAvatar key={p.id} peer={p} online={online} index={i} />
      ))}
      {overflow > 0 && (
        <span className="presence-avatar presence-overflow" style={{ "--i": shown.length } as CSSProperties}>
          +{overflow}
        </span>
      )}
    </button>
  );
}

/** One row in the roster: avatar + name + status/last-active + optional Ping. */
function PeerRow({
  peer,
  isSelf,
  now,
  onPing,
}: {
  peer: Peer;
  isSelf: boolean;
  now: number;
  onPing: (peer: Peer) => void;
}) {
  const [pinged, setPinged] = useState(false);
  const editing = peer.line != null;
  const tone = statusTone(peer.status);
  // Availability wins over cursor activity: an away/busy teammate reads as
  // away/busy even if their caret is still parked on a line.
  const statusLabel =
    tone === "away" || tone === "offline"
      ? "Away"
      : tone === "busy"
        ? "Busy"
        : editing
          ? `Editing line ${peer.line}`
          : "Viewing";
  return (
    <div className="peer-row">
      <PresenceAvatar peer={peer} className="sm" />
      <div className="peer-row-meta">
        <span className="peer-row-name">
          {peer.name}
          {isSelf && <span className="muted"> (you)</span>}
        </span>
        <span className="peer-row-status">
          <span className={`peer-dot tone-${tone}${editing && tone === "online" ? " active" : ""}`} />
          {statusLabel}
          {peer.lastActive != null && (
            <span className="peer-row-ago"> · {relativeAgo(peer.lastActive, now)}</span>
          )}
        </span>
      </div>
      {!isSelf && (
        <button
          type="button"
          className="peer-ping"
          disabled={pinged}
          title="Send a ping"
          onClick={(e) => {
            e.stopPropagation();
            onPing(peer);
            setPinged(true);
          }}
        >
          {pinged ? <CheckIcon size={12} /> : "Ping"}
        </button>
      )}
    </div>
  );
}

/**
 * Roster popover: the quick list of everyone in the note, each with their live
 * status ring, where they are, and how long since they were last active. Opens
 * on a click of the presence stack; the parent closes it on any outside click.
 */
function PeerRoster({
  peers,
  selfId,
  onPing,
  notePath,
}: {
  peers: Peer[];
  selfId: string | null;
  onPing: (peer: Peer) => void;
  /** When set, the popover ends with the note's "Recent activity" section. */
  notePath?: string | null;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <div className="peer-roster">
      <div className="peer-roster-title">
        {peers.length} {peers.length === 1 ? "person" : "people"} here
      </div>
      {peers.map((p) => (
        <PeerRow
          key={p.id}
          peer={p}
          isSelf={p.id === selfId}
          now={now}
          onPing={onPing}
        />
      ))}
      {notePath && <RosterRecent notePath={notePath} now={now} />}
    </div>
  );
}

/**
 * The note editor. CodeMirror is bound to the note's Y.Text through a
 * `y-codemirror.next` (yCollab) binding. Local keystrokes flow into the CRDT
 * (origin 'editor'); the bridge egests to disk on a debounce; external file
 * edits and remote peers merge live into the same Y.Text. When signed in and the
 * doc is shared, a HocuspocusProvider syncs it to the server and supplies live
 * cursors + presence; a view-only grant makes the editor read-only.
 */
/** View only: one chip at the top of the note, in the page flow so the title
 *  is always clear of it. It names no one (no "<owner> can edit" since
 *  2026-12-01, no Ask button since 2026-11-30). */
function ViewOnlyChip({ reason }: { reason: "view" | "removed" | "lapsed" }) {
  const label = reason === "removed" ? "Access removed" : reason === "lapsed" ? "Read only" : "View only";
  return (
    <div className="rd-viewonly" role="status">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="5" y="10" width="14" height="10" rx="2" />
        <path d="M8 10V7a4 4 0 0 1 8 0v3" />
      </svg>
      <span className="rd-viewonly-label">{label}</span>
      <span className="rd-viewonly-msg">
        {reason === "removed"
          ? "This local copy is not syncing. Editing is disabled."
          : reason === "lapsed"
            ? "The subscription for this vault ended."
            : "You can read this note, but you can’t edit it."}
      </span>
    </div>
  );
}

/** The open note exists only on this computer: the server refused to add it
 *  (#414). Grey, not amber, and it says how to make it sync. */
function LocalOnlyChip({ code, notePath }: { code: string | null; notePath: string }) {
  const { why, fix } = localOnlyNotice(code, notePath);
  return (
    <div className="rd-viewonly rd-localonly" role="status">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="4" width="18" height="12" rx="2" />
        <path d="M8 20h8M12 16v4" />
      </svg>
      <span className="rd-localonly-text">
        <span className="rd-localonly-line">
          <span className="rd-viewonly-label">Local only · not syncing.</span>{" "}
          <span className="rd-localonly-why">{why}</span>
        </span>
        <span className="rd-localonly-fix">{fix}</span>
      </span>
    </div>
  );
}

/** The open note was refused because the vault is full on the Free plan: a
 *  strip at the top of the note with the way out (Upgrade for the owner,
 *  whom to ask for everyone else). */
function NoteLimitChip() {
  const orgId = useStore((s) => s.session?.activeOrganizationId ?? null);
  const myUserId = useStore((s) => s.session?.user.id ?? null);
  const members = useStore((s) => s.members);
  const limit = useStore((s) => s.billingConfig?.free?.notesPerVault ?? s.billingConfig?.freeLimits?.notesPerVault ?? null);
  const plusPlan = useStore((s) =>
    (s.orgBilling?.accountPlan ?? s.myBilling?.vaults.find((v) => v.orgId === orgId)?.accountPlan) === "plus");
  const mine = members.filter((m) => m.organizationId === orgId);
  const isOwner = mine.find((m) => m.userId === myUserId)?.role === "owner";
  const owner = mine.find((m) => m.role === "owner");
  const ownerName = owner?.user?.name || owner?.user?.email || null;
  return (
    <div className="rd-notelimit" role="status">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="10" />
        <path d="M12 16v-4M12 8h.01" />
      </svg>
      <span className="rd-notelimit-text">
        <span className="rd-notelimit-title">Only on this computer</span>
        <span className="rd-notelimit-why">{noteLimitChipText(isOwner, ownerName)}</span>
      </span>
      {isOwner && (
        <button
          type="button"
          className="vault-full-card-cta rd-notelimit-cta"
          onClick={() => useStore.getState().requestUpgradeDialog({
            // The vault may be on Free (per vault) or Plus (across the account).
            reason: plusPlan
              ? "Your Plus plan's notes are used up. Team has no note limit."
              : limit != null ? `Free includes ${limit.toLocaleString("en-US")} notes per vault. Team has no limit.` : "Team has no note limit.",
          })}
        >
          <span>Get unlimited notes</span>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </button>
      )}
    </div>
  );
}

export function Editor() {
  // Faces before the names in comments (#391): a teammate's picture, an AI tool's logo.
  useEffect(() => setCommentFaces(appCommentFaces), []);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);

  const openNote = useStore((s) => s.openNote);
  // The note the user has CLICKED, which is not yet the open one. `openNoteByPath`
  // registers the note server-side before it sets `openNote`, and that is a
  // network round trip — ~0ms against a local server, hundreds against the
  // managed one. Until this was read here, the editor column ignored the whole
  // window: the click painted nothing, the previous note just sat there, and the
  // loading skeleton only appeared for the (fast, local) half that came after.
  // That is why the loader looked broken in production and fine in dev.
  const openingNotePath = useStore((s) => s.openingNotePath);
  const syncEnabled = useStore((s) => s.syncEnabled);
  const session = useStore((s) => s.session);
  const syncStatus = useStore((s) => s.syncStatus);
  // The vault's Team subscription lapsed: the one read-only reason that names
  // its cause, because the fix is a plan, not an access setting.
  const billingLapsed = useStore((s) => hasBillingLapsedLock(s.locks));
  // A version the user is hovering in the history panel, rendered over the live
  // editor. The live view stays mounted and synced underneath — this is a look,
  // not a mode.
  const versionPreview = useStore((s) => s.versionPreview);
  const noteVersions = useStore((s) => s.noteVersions);
  const notePath = openNote?.path ?? null;
  // The server refused to add this note (no access to add it there, or a
  // frozen root): it is on this computer only. undefined = not refused.
  const localOnlyCode = useStore((s) => {
    if (!s.syncEnabled || !notePath) return undefined;
    const key = notePath.toLowerCase();
    const hit = syncManager.registry
      .heldRefusals()
      .find((f) => f.kind === "note" && f.path.toLowerCase() === key);
    return hit ? hit.code : undefined;
  });
  const localOnly = localOnlyCode !== undefined;
  // Refused because the vault is at the Free plan's note limit (2026-12-18).
  const noteLimited = useStore((s) => !!(s.syncEnabled && notePath && syncManager.registry.isNoteLimitRefused(notePath)));

  const [peers, setPeers] = useState<Peer[]>([]);
  const [readOnly, setReadOnly] = useState(false);
  // These carry the path they describe rather than booleans. React renders the
  // new `openNote` before the old effect's cleanup runs; a plain `true` from the
  // previous note therefore briefly claimed the new note was already mounted.
  const [mountedNotePath, setMountedNotePath] = useState<string | null>(null);
  const [readyNotePath, setReadyNotePath] = useState<string | null>(null);
  // True between destroying one note's view and mounting the next one's: the
  // pane is empty because WE emptied it, so the skeleton must appear at once
  // rather than after its first-open grace delay (see `EditorSkeleton`).
  const switchingNoteRef = useRef(false);
  // Editability is held in a Compartment so a lock applied while the note is
  // open can flip the live view read-only without rebuilding it.
  const editableRef = useRef<Compartment | null>(null);
  // The open note's bridge — kept so the syncStatus effect can roll back
  // keystrokes the server rejected (typed before its read-only verdict landed).
  const bridgeRef = useRef<NoteBridge | null>(null);
  // True once the server has confirmed edit access for THIS note session. Gates
  // the rollback above: a live mid-session lock must never undo edits the
  // server already accepted.
  const hadEditAccessRef = useRef(false);
  // The Properties display mode, in a Compartment so the Settings row
  // reconfigures the live view instead of rebuilding it (like `editable`).
  const propsModeRef = useRef<Compartment | null>(null);
  const propertiesMode = useStore((s) => s.propertiesMode);
  // The line-number gutter, also compartmented: flipping the Settings switch
  // must not tear the live view down (and with it the CRDT binding).
  const lineNumbersRef = useRef<Compartment | null>(null);
  const lineNumbers = useStore((s) => s.lineNumbers);
  const editorMeasure = useStore((s) => s.editorMeasure);
  const editorFontSize = useStore((s) => s.editorFontSize);
  const editorFont = useStore((s) => s.editorFont);
  const previewHostRef = useRef<HTMLDivElement | null>(null);

  // Text size, note font and content width change every line's height through
  // CSS alone, which CodeMirror does not observe: its height map went stale, so
  // a click or drag was mapped to the wrong line and selected the wrong
  // paragraph until something else forced a re-measure. Same when a web font
  // finishes loading after the note opened.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const frame = requestAnimationFrame(() => {
      if (viewRef.current === view) view.requestMeasure();
    });
    return () => cancelAnimationFrame(frame);
  }, [editorFontSize, editorFont, editorMeasure, lineNumbers]);
  useEffect(() => {
    let live = true;
    void document.fonts?.ready.then(() => {
      if (live) viewRef.current?.requestMeasure();
    });
    const onLoaded = () => viewRef.current?.requestMeasure();
    document.fonts?.addEventListener?.("loadingdone", onLoaded);
    return () => {
      live = false;
      document.fonts?.removeEventListener?.("loadingdone", onLoaded);
    };
  }, []);
  const [rosterOpen, setRosterOpen] = useState(false);
  // Wraps the presence stack + its roster popover so an outside click can be
  // told apart from a click on the controls themselves.
  const presenceRef = useRef<HTMLDivElement | null>(null);
  // Grace timer for the hover-out close: leaving the stack schedules a close a
  // beat later so gliding across the small gap into the popover (which cancels
  // it) doesn't make the roster flicker shut.
  const rosterCloseTimer = useRef<number | null>(null);
  const [pingFrom, setPingFrom] = useState<string | null>(null);
  const awarenessRef = useRef<Awareness | null>(null);
  // Pings already played, keyed by sender clientId + timestamp.
  const seenPingsRef = useRef<Map<number, { at: number; rang: number }>>(new Map());
  // The registry decides what opens this path. `editor` is the CRDT note
  // family (md/markdown/mdx/txt); everything else — an HTML page, an image, a
  // PDF, a spreadsheet, an unknown type — is `FilePreview`'s business.
  const isNoteEditor = notePath != null && viewerFor(notePath) === "editor";

  // The roster opens on hover/focus of the presence stack (below); these keep it
  // honest for the pointer/keyboard paths too — a press outside closes it, as
  // does Escape. Keyed only on `rosterOpen` (not on the peer list) so the steady
  // stream of awareness updates from other live peers never tears the listeners
  // down and rebuilds them mid-interaction.
  useEffect(() => {
    if (!rosterOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!presenceRef.current?.contains(e.target as Node)) setRosterOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setRosterOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [rosterOpen]);

  // Open now / close-after-a-beat, shared by the hover and focus handlers.
  const openRoster = () => {
    if (rosterCloseTimer.current != null) {
      window.clearTimeout(rosterCloseTimer.current);
      rosterCloseTimer.current = null;
    }
    setRosterOpen(true);
  };
  const scheduleCloseRoster = () => {
    if (rosterCloseTimer.current != null) window.clearTimeout(rosterCloseTimer.current);
    rosterCloseTimer.current = window.setTimeout(() => {
      rosterCloseTimer.current = null;
      setRosterOpen(false);
    }, 140);
  };
  useEffect(
    () => () => {
      if (rosterCloseTimer.current != null) window.clearTimeout(rosterCloseTimer.current);
    },
    [],
  );

  useEffect(() => {
    // Same test as the render branch below: only the `editor` family has a
    // CRDT doc behind it, so nothing else opens a bridge or a provider.
    if (!hostRef.current || notePath == null || viewerFor(notePath) !== "editor") return;
    const docId = useStore.getState().openNote?.id ?? null;
    if (docId == null) return; // wait until the note's doc_id (meta) is known
    const myUserId = useStore.getState().session?.user.id ?? null;

    let cancelled = false;
    let view: EditorView | null = null;
    let awareness: Awareness | null = null;
    let onAwarenessChange: (() => void) | null = null;
    let onInitialContent: (() => void) | null = null;
    let unsubscribeTitles: (() => void) | null = null;
    let unregisterLiveView: (() => void) | null = null;
    let cancelTitlesDispatch: (() => void) | null = null;
    // The editor pane is empty until CodeMirror is constructed below, and
    // getting there means opening the bridge, hydrating the CRDT from SQLite
    // and — for a synced note — waiting out the provider's first sync. On a
    // cold note that is a blank white sheet for long enough to look broken.
    setMountedNotePath(null);
    setReadyNotePath(null);

    const navigate = async (target: string, orWeb?: string) => {
      try {
        // A link to a note that does not exist does nothing — it is greyed out
        // in the editor, and a click never creates a note at the vault root.
        const action = wikilinkClickAction(await ipc.resolveWikilink(target));
        // A link that is also a web address opens the note only at its exact
        // path (never one found by name elsewhere), else the site.
        if (orWeb && (action.kind !== "open" || !isExactNotePath(target, action.path))) {
          await ipc.openExternal(orWeb);
          return;
        }
        if (action.kind === "open") {
          await useStore.getState().openNoteByPath(action.path);
        } else {
          console.debug("wiki-link has no target", target);
        }
      } catch (err) {
        console.error("wiki-link navigation failed", err);
      }
    };

    (async () => {
      // Open the bridge; defer the disk-seed when this doc will sync so the
      // server's canonical state is pulled first (spec 03 §5 ordering).
      const willSync = syncManager.willSync(notePath);
      // The fold state is fetched ALONGSIDE the bridge, never after it: it has
      // to be in hand by the time the view is constructed, so the folds can be
      // applied in the same tick and no unfolded frame ever paints.
      const uiEpoch = useStore.getState().vault?.epoch;
      const storedUiStateP = ipc.getNoteUiState(docId, uiEpoch).catch(() => null);
      // One writer per doc: the background feed stops delivering this doc and
      // any bridge the background store holds for it is flushed and retired
      // BEFORE ours opens (#200).
      if (willSync) await syncManager.prepareOpen(notePath);
      if (cancelled) return;
      const [bridge, storedUiState] = await Promise.all([
        bridgeManager.openNote(notePath, docId, { seedFromFile: !willSync }),
        storedUiStateP,
      ]);
      if (cancelled || !hostRef.current) return;

      const opened = await syncManager.openDoc(bridge, notePath);
      if (cancelled || !hostRef.current) {
        return;
      }
      awareness = opened.awareness;
      awarenessRef.current = awareness;
      bridgeRef.current = bridge;
      hadEditAccessRef.current = false;
      // Locks come FIRST: `opened.readOnly` is optimistic (the server's token
      // verdict arrives an HTTP round trip later), so anything we already know
      // locally — a "locked" share on this note or an ancestor folder — makes
      // the very first frame read-only. The verdict then confirms it
      // ("read-only" status) or relaxes it ("synced" → editable).
      const st = useStore.getState();
      const lockedLocally =
        syncEnabled &&
        lockBlocksCaller(
          lockScopesByPath(st.tree, st.locks, st.session?.user.id, st.lifts),
          notePath,
        );
      const ro = opened.readOnly || opened.status === "no-access" || lockedLocally;
      setReadOnly(ro);
      const editable = new Compartment();
      editableRef.current = editable;
      const propsMode = new Compartment();
      propsModeRef.current = propsMode;
      const lineNumberCompartment = new Compartment();
      lineNumbersRef.current = lineNumberCompartment;
      // Vault-wide inputs for the Properties panel. Loaded in the background:
      // the panel renders from inferred types until they arrive.
      const epoch = useStore.getState().vault?.epoch;
      void loadTypes(epoch);
      let propertyKeys: string[] = [];
      const propertyValues = new Map<string, string[]>();
      /** What this editor last told the others about where the cursor is. */
      let publishedActivity: PublishedActivity | null = null;
      void ipc
        .listPropertyKeys(epoch)
        .then((rows) => {
          propertyKeys = rows.map((r) => r.key);
        })
        .catch(() => {});

      const state = createEditorState({
        doc: bridge.text.toString(),
        collab: true,
        header: {
          path: notePath,
          mode: useStore.getState().propertiesMode,
          modeCompartment: propsMode,
          // The inline title commits a RENAME, never a CRDT edit. `Exact`, not
          // `renameNoteFile`: a name a person just typed must be refused on a
          // collision, not silently turned into "Name 1".
          renameTo: async (nextPath) => {
            try {
              await useStore.getState().renameNoteFileExact(notePath, nextPath);
              return null;
            } catch (e) {
              console.error("rename from inline title failed", e);
              return "That name couldn't be saved.";
            }
          },
          noteExists: (p) => ipc.noteExists(p, useStore.getState().vault?.epoch),
          getPropertyKeys: () => propertyKeys,
          getPropertyValues: (key) => {
            const cached = propertyValues.get(key);
            if (cached) return cached;
            propertyValues.set(key, []);
            void ipc
              .listPropertyValues(key, useStore.getState().vault?.epoch)
              .then((values) => propertyValues.set(key, values))
              .catch(() => {});
            return [];
          },
        },
        getTitles: () => useStore.getState().titles,
        getTags: () => useStore.getState().tags,
        lineNumbers: {
          on: useStore.getState().lineNumbers,
          compartment: lineNumberCompartment,
        },
        onNavigate: (t, orWeb) => void navigate(t, orWeb),
        resolveAsset: makeResolveAsset(
          useStore.getState().vault?.path ?? null,
          notePath
        ),
        saveAttachment: (bytes, ext) => saveAttachment(bytes, ext, epoch),
        copyAttachments: { notePath, read: path => ipc.readBinaryFile(path, epoch) },
        extraExtensions: [
          yCollab(bridge.text, awareness, { undoManager: bridge.undoManager }),
          // Our own animated carets + always-on name flags, over yCollab's
          // selection highlight (its inline caret is hidden in editor.css).
          remoteCursors(bridge.text, awareness),
          keymap.of(yUndoManagerKeymap),
          // Publish "editing line N" so peers can see where everyone is.
          EditorView.updateListener.of((u) => {
            if (!u.selectionSet && !u.docChanged && !u.focusChanged) return;
            const line = u.state.doc.lineAt(u.state.selection.main.head).number;
            const now = Date.now();
            // Not on every keystroke: see lib/presenceActivity.ts.
            if (!shouldPublishActivity(publishedActivity, line, now)) return;
            publishedActivity = { line, at: now };
            awareness?.setLocalStateField("activity", publishedActivity);
          }),
          // View-only grants / locks: the editor cannot be typed into (spec
          // 04 §4). Compartmented so a live lock change can reconfigure it.
          editable.of(editableExtensions(ro)),
          // Remember which sections were folded. Debounced well clear of the
          // bridge's 150/300 ms timings — this writes to `index.sqlite`, never
          // to the `.md`.
          persistFolds((json) => {
            void ipc
              .setNoteUiState(docId, json, useStore.getState().vault?.epoch)
              .catch(() => {});
          }),
        ],
      });

      // A note created by ⌘N / the sidebar's + wants the cursor in its TITLE,
      // not the body — read before the view exists, because the title widget
      // consumes the flag as it mounts inside the constructor below.
      const titleWantsFocus = useStore.getState().pendingTitleFocus === notePath;
      view = new EditorView({ state, parent: hostRef.current });
      // Restore the folds SYNCHRONOUSLY, in the tick the view is created. A
      // `useEffect` or a rAF would be one painted frame too late, and the note
      // would visibly collapse in front of the reader every time it opened.
      const foldEffects = foldEffectsFor(view.state, parseNoteUiState(storedUiState));
      if (foldEffects.length) view.dispatch({ effects: foldEffects });
      viewRef.current = view;
      unregisterLiveView = registerLiveView(notePath, view);
      switchingNoteRef.current = false;
      // A note created, renamed or removed can flip a `[[link]]` between
      // resolved and greyed out, so repaint the links when the title list moves.
      // Deferred like every other dispatch into this view: a store update can
      // land in the middle of a CodeMirror update (see effectDispatch.ts).
      const titlesView = view;
      unsubscribeTitles = useStore.subscribe((s, prev) => {
        if (s.titles === prev.titles) return;
        cancelTitlesDispatch?.();
        cancelTitlesDispatch = dispatchAfterCommit(
          titlesView,
          { effects: wikilinkTitlesChanged.of(null) },
          { isLive: () => !cancelled && viewRef.current === titlesView },
        );
      });
      setMountedNotePath(notePath);

      // Start the caret in the visible body, never on what the header hides
      // (the duplicate first H1, a Properties panel's YAML): focus would
      // otherwise reveal that line, and peers would see our caret off the page.
      const caretView = view;
      const parkCaret = () => {
        if (cancelled || viewRef.current !== caretView) return;
        const pos = openingCaret(caretView.state);
        if (pos != null) caretView.dispatch({ selection: { anchor: pos } });
      };
      parkCaret();
      let revealed = false;
      const reveal = () => {
        if (cancelled) return;
        // A cold note's text arrives after mount, mapped around the caret at 0.
        // Once, and deferred: this can run from inside a Y.Text observer.
        if (!readyAtMount && !revealed) queueMicrotask(parkCaret);
        revealed = true;
        setReadyNotePath(notePath);
      };
      const readyAtMount = noteContentReady({
        textLength: bridge.text.length,
        hasSync: opened.sync != null,
        syncStatus: opened.status,
      });
      if (readyAtMount) {
        reveal();
      } else {
        // A cold synced note mounts against an empty Y.Text and receives its
        // content during the provider handshake. Keep the skeleton over that
        // half-hydrated editor (whose filename title already exists) until
        // either content arrives or the handshake settles with a truly empty
        // note. The timeout inside `whenSynced` preserves offline-first access.
        const stopWatchingInitialContent = () => {
          if (!onInitialContent) return;
          bridge.text.unobserve(onInitialContent);
          onInitialContent = null;
        };
        onInitialContent = () => {
          if (bridge.text.length === 0) return;
          stopWatchingInitialContent();
          reveal();
        };
        bridge.text.observe(onInitialContent);
        void opened.sync!
          .whenSynced(5000)
          .catch(() => {})
          .then(() => {
            stopWatchingInitialContent();
            reveal();
          });
      }
      setActiveNote(bindActiveNote(view)); // let out-of-tree drops embed into this note
      if (!ro && !titleWantsFocus) view.focus();

      // Live "who's here" avatar row + incoming pings addressed to this user.
      onAwarenessChange = () => {
        if (cancelled || !awareness) return;
        setPeers(readPeers(awareness));
        if (!myUserId) return;
        awareness.getStates().forEach((state, clientId) => {
          if (clientId === awareness!.clientID) return;
          const ping = (state as AwarenessPeerState).ping;
          if (!ping?.at || ping.to !== myUserId) return;
          // Only fresh pings ring — stale awareness replays stay silent — and
          // one person's never more often than the button lets anyone send.
          const now = Date.now();
          const last = seenPingsRef.current.get(clientId);
          if (last?.at === ping.at || now - ping.at > 10_000) return;
          if (last && now - last.rang < PING_GAP_MS) return;
          seenPingsRef.current.set(clientId, { at: ping.at, rang: now });
          if (useStore.getState().mentionSound) playPingSound();
          setPingFrom((state as AwarenessPeerState).user?.name ?? ping.name ?? "Someone");
          window.setTimeout(() => setPingFrom(null), 4000);
        });
      };
      awareness.on("change", onAwarenessChange);
      onAwarenessChange();
    })();

    return () => {
      cancelled = true;
      unsubscribeTitles?.();
      cancelTitlesDispatch?.();
      if (onInitialContent) bridgeRef.current?.text.unobserve(onInitialContent);
      if (onAwarenessChange && awareness) awareness.off("change", onAwarenessChange);
      setActiveNote(null);
      // Order matters: the ref is read by the render that clears the mounted
      // path, so it must be written first.
      if (view) switchingNoteRef.current = true;
      setMountedNotePath(null);
      setReadyNotePath(null);
      unregisterLiveView?.();
      if (view) view.destroy();
      viewRef.current = null;
      editableRef.current = null;
      propsModeRef.current = null;
      lineNumbersRef.current = null;
      bridgeRef.current = null;
      hadEditAccessRef.current = false;
      awarenessRef.current = null;
      seenPingsRef.current.clear();
      setPeers([]);
      setReadOnly(false);
      setRosterOpen(false);
      setPingFrom(null);
      // Tear down the network session, then flush + close the bridge. The
      // bridge's close only starts on a later microtask (it is queued), so the
      // provider is still destroyed first; handing its promise to the session
      // keeps the background feed off this doc until the final egest and
      // persist have landed (#200).
      const closing = bridgeManager.closeCurrent();
      syncManager.closeCurrent(closing);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notePath, syncEnabled]);

  // Live lock/grant changes on the OPEN note. When someone locks it "for
  // everyone," the server force-closes our socket; DocSync re-mints a read-only
  // token on reconnect and the status flips to "read-only" here — no reopen
  // needed. Also refresh the lock list so the tree badge appears for us too.
  useEffect(() => {
    // Only the OPEN note's grant is being reported here, and between one note's
    // teardown and the next note's `openDoc` there is no open note at all:
    // `syncManager.closeCurrent()` nulls its own status and re-emits, so the
    // badge falls back to the VAULT CHANNEL's — normally "synced". Acting on
    // that phantom "synced" set `hadEditAccessRef` on a note that never had
    // edit access (killing the pre-verdict rollback below for the rest of the
    // session) and flipped `readOnly` false, which is the reconfigure storm the
    // locked→locked switch used to crash on. The bridge ref is the liveness
    // signal: the cleanup clears it before `closeCurrent`, and the open path
    // sets it before any status can arrive.
    if (!bridgeRef.current) return;
    if (syncStatus === "read-only" || syncStatus === "no-access") {
      setReadOnly(true);
      if (syncStatus === "read-only") void useStore.getState().refreshLocks();
      // Anything typed before this verdict arrived was already rejected by the
      // server (it drops updates from read-only connections), so those
      // keystrokes exist only in the local doc — a silent fork that would
      // egest to the .md file and diverge forever. Roll them back. Guarded by
      // hadEditAccessRef: once "synced" confirmed edit access this session,
      // a later lock must not undo edits the server accepted.
      if (!hadEditAccessRef.current) {
        const um = bridgeRef.current?.undoManager;
        if (um) while (um.undoStack.length > 0) um.undo();
      }
    } else if (syncStatus === "synced" && !syncManager.openDocReadOnly) {
      // Unlocked / edit grant restored — become editable again. The open
      // note's own grant must agree: "synced" is the APP's status, and a
      // view-only note's reconnect must never read as an edit grant.
      hadEditAccessRef.current = true;
      setReadOnly(false);
    }
  }, [syncStatus]);

  // Push the Properties display mode into the live view when it changes.
  // Every reconfigure below goes through `dispatchAfterCommit`: a synchronous
  // `view.dispatch` from a passive effect can be re-entered inside a CodeMirror
  // update (see `lib/editor/effectDispatch.ts`) and throws.
  useEffect(() => {
    const view = viewRef.current;
    const compartment = propsModeRef.current;
    if (!view || !compartment) return;
    return dispatchAfterCommit(
      view,
      { effects: compartment.reconfigure(propertiesModeFacet.of(propertiesMode)) },
      { isLive: () => viewRef.current === view },
    );
  }, [propertiesMode]);

  // Push the line-number gutter setting into the live view.
  useEffect(() => {
    const view = viewRef.current;
    const compartment = lineNumbersRef.current;
    if (!view || !compartment) return;
    return dispatchAfterCommit(
      view,
      { effects: compartment.reconfigure(lineNumberExtension(lineNumbers)) },
      { isLive: () => viewRef.current === view },
    );
  }, [lineNumbers]);

  // Push the current read-only state into the live CodeMirror view.
  useEffect(() => {
    const view = viewRef.current;
    const editable = editableRef.current;
    if (!view || !editable) return;
    return dispatchAfterCommit(
      view,
      { effects: editable.reconfigure(editableExtensions(readOnly)) },
      {
        isLive: () => viewRef.current === view,
        then: (v) => {
          if (!readOnly) v.focus();
        },
      },
    );
  }, [readOnly]);

  // Hover preview of a past version: a SECOND, throwaway CodeMirror over the
  // host. It is deliberately not the live view reconfigured — that view is bound
  // to the Y.Text, and pushing old text through it would be an edit, i.e. the
  // exact "replace state backwards" mistake the revert path exists to avoid.
  // This one is read-only, unbound, and destroyed the moment the pointer leaves.
  const previewVersionId = versionPreview?.versionId ?? null;
  const previewContent = versionPreview?.content ?? null;
  useEffect(() => {
    if (previewContent == null || !previewHostRef.current || notePath == null) return;
    const state = createEditorState({
      doc: previewContent,
      collab: false,
      getTitles: () => useStore.getState().titles,
      onNavigate: () => {},
      resolveAsset: makeResolveAsset(
        useStore.getState().vault?.path ?? null,
        notePath,
      ),
      extraExtensions: [EditorState.readOnly.of(true), EditorView.editable.of(false)],
    });
    const view = new EditorView({ state, parent: previewHostRef.current });
    return () => view.destroy();
  }, [previewVersionId, previewContent, notePath]);

  // App only mounts this component with a note open; the guard is here so the
  // branches below can treat `notePath` as a string.
  if (notePath == null) {
    return <EditorEmpty />;
  }

  // Everything that is not a CRDT note — an HTML page, an image, a PDF, a
  // CSV, a docx, an unknown type — routes through the viewer registry.
  if (!isNoteEditor) {
    return <FilePreview path={notePath} />;
  }

  const myId = session?.user.id ?? null;

  const sendPing = (peer: Peer) => {
    const me = useStore.getState().session?.user;
    const awareness = awarenessRef.current;
    const ping = { to: peer.id, name: me?.name || me?.email || "Someone", at: Date.now() };
    // Invisible people have no state here: the ping goes out by itself.
    if (awareness && awareness.getLocalState() === null) {
      awareness.setLocalState({ ping });
      awareness.setLocalState(null);
      return;
    }
    awareness?.setLocalStateField("ping", ping);
  };

  const showToolbar = peers.length > 0;
  // A different note is on its way in. Reopening the SAME path (a tab click) is
  // not "opening another" — the path-scoped mounted state covers that one.
  const isOpeningAnother = openingNotePath != null && openingNotePath !== notePath;
  const showSkeleton = shouldShowNoteSkeleton({
    requestedPath: notePath,
    mountedPath: mountedNotePath,
    readyPath: readyNotePath,
    openingAnother: isOpeningAnother,
  });
  // "from 2h ago" for the pill. The panel holds the metadata; the preview state
  // carries only the id + text, so look the timestamp back up here.
  const previewedAt =
    previewVersionId != null
      ? (noteVersions?.find((v) => v.id === previewVersionId)?.createdAt ?? null)
      : null;

  return (
    <div className="editor-column" style={editorMeasureStyle(editorMeasure)}>
      {(readOnly || showToolbar || localOnly || noteLimited) && (
        <div className="editor-topbar">
          {noteLimited ? (
            <NoteLimitChip />
          ) : localOnly && notePath ? (
            <LocalOnlyChip code={localOnlyCode ?? null} notePath={notePath} />
          ) : readOnly && (
            <ViewOnlyChip
              reason={syncStatus === "no-access" ? "removed" : billingLapsed ? "lapsed" : "view"}
            />
          )}
          {showToolbar && (
            <div className="editor-toolbar">
              <div
                className="presence-controls"
                ref={presenceRef}
                // Redesign preview: when someone here has a status moment, hover
                // plays it and the roster (with Ping) opens on click. Otherwise
                // hover opens the roster as before.
                onMouseEnter={() => { if (!peers.some((p) => isMoment(p.status))) openRoster(); }}
                onMouseLeave={scheduleCloseRoster}
                onFocus={openRoster}
                onBlur={(e) => {
                  // Ignore focus moving between the stack and a Ping button
                  // inside the controls; only close when it truly leaves.
                  if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                    scheduleCloseRoster();
                  }
                }}
              >
                <PresenceBar
                  peers={peers}
                  open={rosterOpen}
                  onOpen={openRoster}
                  online={
                    syncEnabled &&
                    (syncStatus === "synced" ||
                      syncStatus === "read-only" ||
                      syncStatus === "connecting")
                  }
                />
                {rosterOpen && (
                  <PeerRoster
                    peers={peers}
                    selfId={myId}
                    onPing={sendPing}
                    notePath={notePath}
                  />
                )}
              </div>
              {pingFrom && (
                <span className="ping-toast" role="status">
                  🔔 {pingFrom} pinged you
                </span>
              )}
            </div>
          )}
        </div>
      )}
      {/* The host must stay mounted whether or not the view exists — the effect
          above needs `hostRef.current` to attach CodeMirror to — so the skeleton
          overlays it rather than replacing it. The wrapper is the positioning
          context for the version-preview overlay, which covers the live text
          without unmounting it. */}
      <div className="editor-host-wrap">
        <div className="editor-host" ref={hostRef} />
        {previewContent != null && (
          <div className="version-preview">
            <div className="version-preview-host" ref={previewHostRef} />
            <span className="version-preview-pill" role="status">
              Viewing version from {agoFromIso(previewedAt, Date.now())} (read-only)
            </span>
          </div>
        )}
      </div>
      {/* One continuous loading state, from the click to the first painted line.
          `openingNotePath` covers the registration round trip (the old note is
          still on screen, so the bars fade in over it); the path-scoped mount
          and ready states cover the bridge open, CodeMirror build, and a cold
          note's first server hydration. The same element stays in place, so the
          swap is one animation rather than title → bare pane → text. */}
      {showSkeleton && (
        <EditorSkeleton immediate={switchingNoteRef.current} />
      )}
    </div>
  );
}
