// SPDX-License-Identifier: Apache-2.0
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { sharePrincipalType, shareResourceId, shareResourceType, type BulkAccessResource, type HeldPerson, type MemberOverview, type TeamAccessMode } from "../lib/api";
import { HeldBackDialog } from "./HeldBackDialog";
import { authManager } from "../lib/auth/authManager";
import {
  BOARD_COLUMNS,
  orderByRecent,
  notAppliedMessage,
  columnRows,
  firstName,
  moveMessage,
  neighbourMode,
  ownModes,
  topLevelRows,
  accessWriteFailureMessage,
  revertModes,
  BULK_WRITE_TIMEOUT_MS,
  expandableKeys,
  visibleBoardRows,
  type BoardRow,
  type SummaryMode,
} from "../lib/accessBoard";
import { createAccessSummaryBatcher } from "../lib/accessSummaryBatch";
import { ACCESS_MAP_REREAD_MAX, patchCachedAccessModes } from "../lib/accessBoardLoad";
import { useAccessMap, type AccessMap } from "./useAccessMap";
import { accessResourceType, ancestorPaths, entriesFromServer, rowsFromEntries, type AccessRow } from "../lib/accessTree";
import { needsAccessConfirm, reduceAccessCopy,
  accessChangeFor, type ReduceScope } from "../lib/membersAccess";
import { markSelfAccessChange } from "../lib/sync/selfAccessChanges";
import { ConfirmDialog } from "./ConfirmDialog";
import { iconForPath } from "./FileTree";
import { MenuSelect } from "./MenuSelect";
import { BoardPendingRows, BoardSkeleton } from "./MemberProfileSkeletons";
import { toast } from "../lib/toast";
import { buildOrgRowsByPath } from "../lib/accessMode";
import { itemLockRows, resourceIdsByPath } from "../lib/locks";
import { useStore } from "../store";

/** A column's mark: a pencil for Can edit, an eye for Can view, a crossed-out
 *  eye for No access, drawn in the column's ink on
 *  its own tint. */
function ColumnGlyph({ mode }: { mode: TeamAccessMode }) {
  return (
    <span className="access-board-column-glyph" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        {mode === "open" ? (
          <>
            <path d="M12 20h9" />
            <path d="M16.4 3.6a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
          </>
        ) : mode === "readonly" ? (
          <>
            <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
            <circle cx="12" cy="12" r="3" />
          </>
        ) : (
          <>
            <path d="M10.7 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-2.2 3.2" />
            <path d="M6.6 6.6A17.4 17.4 0 0 0 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6" />
            <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
            <path d="m3 3 18 18" />
          </>
        )}
      </svg>
    </span>
  );
}

const LOCKED_TITLE = "Read-only for everyone. Moving it to Can edit asks first.";

/** One batcher for the board: a render's reads go out as one request. */
const summaries = createAccessSummaryBatcher({
  many: (orgId, groups, userIds) => authManager.api.resolveAccessSummaries(orgId, groups, userIds),
  one: async (orgId, resources, userIds) => (await authManager.api.resolveAccessSummary(orgId, resources, userIds)).mode,
});

/** A row with no summary this long after queueing counts as failed. */
const BOARD_SUMMARY_TIMEOUT_MS = 5000;
/** Pixels a press must travel before it becomes a drag (FileTree uses the same). */
const DRAG_THRESHOLD = 4;
/** How long the landing (slide-in, ring pulse, tint fade) and leaving animations run, plus slack. */
const LAND_MS = 1500;
/** First-visit drag hint: once per device, after the rows have loaded. */
export const DRAG_HINT_KEY = "context.accessBoard.dragHintShown";
export const DRAG_HINT_DELAY_MS = 1200;
const DRAG_HINT_MS = 1800;

const resourceOf = (row: { kind: AccessRow["kind"]; id: string }): BulkAccessResource => ({
  resourceType: accessResourceType(row.kind),
  resourceId: row.id,
});

type EverythingChoice = TeamAccessMode | "reset";

interface Confirm {
  title: string;
  button: string;
  outcome: string;
  change?: ReturnType<typeof accessChangeFor>;
  danger: boolean;
  apply: () => Promise<void>;
}

export interface MemberAccessBoardProps {
  orgId: string;
  /** The note collection whose folders and notes are listed. */
  vaultId: string;
  member: MemberOverview;
  /** The member is the signed-in user. */
  isSelf: boolean;
  /** False: the columns still show, but nothing can be moved. */
  canSetAccess: boolean;
  /** Everyone's vault-wide level; null when the vault was never shared or is unknown. */
  everyoneMode: TeamAccessMode | null;
  /** This person's own vault-wide level ("custom" when it varies; null unknown). */
  personVaultMode: TeamAccessMode | "custom" | null;
  /** One folder or note was written. */
  onItemWritten: () => void;
  /** A vault-wide change (Set everything to, Reset). */
  onChanged: () => Promise<void>;
  /** The host already shows a vault-wide control: skip "Set everything to". */
  hideSetEverything?: boolean;
  /** No "Reset to groups only" in Set everything to (a new agent has nothing to reset). */
  hideReset?: boolean;
  /** The dialog around it says how to use it (New access group). */
  hideIntro?: boolean;
  /** Extra controls at the end of the header (the profile's List/Board switch). */
  headExtra?: React.ReactNode;
  /** The Access tab's shared load (tree + modes). Absent: the board loads its own. */
  accessMap?: AccessMap;
  /**
   * An access GROUP's board instead of a person's (migration 097). Its rows
   * are what the group's own grants give (its deepest row decides, so No access
   * under a grant from above writes a group No access row), writes use the group audience, and every
   * re-read is one reload of the group's map. `member` is then only a label.
   */
  group?: { id: string; name: string; grants: readonly GroupGrantLite[]; includesMe: boolean };
  /** A group board's names for its members (the held-back dialog). */
  nameOf?: (userId: string) => string;
  /** A person's profile picture for the held-back dialog (null: their drawn avatar). */
  imageOf?: (userId: string) => string | null;
  /**
   * Where this person's access comes from (2026-11-27): settings just for them
   * (Personal Access) or their groups (Group Access). Null hides the switch:
   * a group's board, or a server without `personal-access`.
   */
  accessSource?: "personal" | "group" | null;
  /** They have some setting just for them (vault or item): offer Reset to Group Access. */
  hasPersonal?: boolean;
  /** Are they in any access group? False hides Reset to Group Access: with no
   *  group the reset would take everything away (2026-11-29); a column's
   *  Remove all says that plainly. Null/undefined = unknown (shown). */
  inGroups?: boolean | null;
}

/** The part of a group grant the board needs (see `GroupGrant` in lib/api). */
export interface GroupGrantLite {
  resourceType: "vault" | "folder" | "file";
  permission: "edit" | "view" | "denied";
  path: string | null;
}

/** Confirm copy for taking away what a group gives (never anyone's own access).
 *  A group that opens the whole vault (the converted "Everyone") is, for most
 *  people, their only way in: then it says plainly what leaves their computers. */
export function groupRemoveCopy(group: string, where: string, opensWholeVault = false, includesMe = false): { title: string; button: string; outcome: string } {
  // `where` is "everywhere" or "on <name>". Plain words (2026-11-29): no
  // "settings", "server" or "sync"; say what people lose and that it comes back.
  const what = where === "everywhere" ? "everything" : where.replace(/^on /, "");
  const people = includesMe ? `People in ${group}, you too,` : `People in ${group}`;
  return {
    title: where === "everywhere" ? `Take away everything ${group} can open?` : `Take ${what} away from ${group}?`,
    button: "Remove",
    outcome: opensWholeVault
      ? `${group} is how most people get into this vault. ${people} lose ${what} unless they have it another way. It leaves their computers, but nothing is deleted. You can give it back any time.`
      : `${people} won't get ${what} from this group anymore. Anyone who has it another way keeps it.`,
  };
}

const opensWholeVault = (grants: readonly GroupGrantLite[]) =>
  grants.some((g) => g.resourceType === "vault" && g.permission !== "denied");

/** Board moves confirm briefly: about 2 s, then gone (2026-11-30). */
const QUICK = { ttl: 1800 };

/** "Design can now edit Specs." / "Design no longer gives access to Specs." */
export function groupMoveMessage(group: string, what: string, mode: TeamAccessMode): string {
  if (mode === "open") return `${group} can now edit ${what}.`;
  if (mode === "readonly") return `${group} can now view ${what}.`;
  return `${group} no longer gives access to ${what}.`;
}

/**
 * One person's access as a board: three columns, each listing the folders and
 * notes at that level, with the ancestors that lead to them greyed out. A row
 * moves by drag and drop or by its arrows; every move is ONE bulk write for
 * that resource scoped to this person, broad changes ask first, and a toast
 * says what changed.
 */
export function MemberAccessBoard({
  orgId,
  vaultId,
  member,
  isSelf,
  canSetAccess,
  everyoneMode,
  personVaultMode,
  onItemWritten,
  onChanged,
  hideSetEverything = false,
  hideReset = false,
  hideIntro = false,
  headExtra,
  accessMap,
  group, nameOf, imageOf, accessSource = null, hasPersonal = false, inGroups = null }: MemberAccessBoardProps) {
  /** Whose map this is: a person's user id, or `group:<id>`. */
  const subject = group ? `group:${group.id}` : member.userId;
  /** A write here changes the signed-in user's own access. */
  const selfAffected = group ? group.includesMe : isSelf;
  // The Access tab shares one load with the List; standalone, load our own.
  const ownMap = useAccessMap(vaultId, subject, !accessMap);
  const map = accessMap ?? ownMap;
  const serverTree = map.tree;
  const [summaryModes, setSummaryModes] = useState<ReadonlyMap<string, SummaryMode>>(() => new Map());
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  // Seed from the shared load during render, so the first frame with a tree
  // already carries every mode (no climbing counts, no summary reads).
  const [seededSeq, setSeededSeq] = useState(0);
  if (map.seq !== seededSeq) {
    setSeededSeq(map.seq);
    if (map.modes) {
      setSummaryModes(new Map(map.modes));
      setFailed(new Set());
    }
  }
  // Keep the session's cached map in step with every optimistic update,
  // revert and re-read, so a revisit never paints a level already moved (#307).
  useEffect(() => {
    if (vaultId && serverTree && summaryModes.size > 0) {
      patchCachedAccessModes(authManager.getServerUrl(), vaultId, subject, summaryModes);
    }
  }, [summaryModes, serverTree, vaultId, subject]);
  const inflight = useRef(new Set<string>());
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [held, setHeld] = useState<{ list: HeldPerson[]; resolve: (choice: HeldPerson[] | null) => void } | null>(null);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [overColumn, setOverColumn] = useState<TeamAccessMode | null>(null);
  /** Armed press: becomes a drag once it travels DRAG_THRESHOLD. */
  const probe = useRef<{
    key: string; x: number; y: number; dx: number; dy: number; width: number;
    pointerId: number; source: HTMLElement;
  } | null>(null);
  const boardRef = useRef<HTMLDivElement | null>(null);
  /** Each column's horizontal band, measured once when a drag starts. */
  const bands = useRef<Array<{ mode: TeamAccessMode; left: number; right: number }>>([]);
  const boardTop = useRef(0);
  const dragging = useRef<string | null>(null);
  const overRef = useRef<TeamAccessMode | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  /** The row that just moved (plays the land animation) and the gap it left. */
  const [landing, setLanding] = useState<{ key: string; token: number } | null>(null);
  /** Rows moved during this board session, newest first: they float to the
   *  top of their level in the tree. Never persisted. */
  const [recent, setRecent] = useState<readonly string[]>([]);
  const [leaving, setLeaving] = useState<{ mode: TeamAccessMode; index: number; token: number } | null>(null);
  const motionSeq = useRef(0);
  /** Folders opened on the board, by row key. Everything starts collapsed:
   *  a large vault would otherwise draw every row of every folder. */
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => { setExpanded(new Set()); }, [subject, vaultId]);
  const toggleExpanded = useCallback((key: string) => setExpanded((prev) => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  }), []);

  useEffect(() => { if (map.error) setError(map.error); }, [map.error]);

  const entries = useMemo(() => (serverTree ? entriesFromServer(serverTree) : []), [serverTree]);
  // Every folder open: the board shows the whole tree.
  const allRows = useMemo(
    () => rowsFromEntries(entries, new Set(entries.filter((e) => e.kind === "folder").map((e) => e.path))),
    [entries],
  );
  const rowByKey = useMemo(() => new Map(allRows.map((r) => [r.key, r])), [allRows]);
  // Team-wide locks ("Lock for everyone"): an org `locked`/`readonly` row on the
  // item or an ancestor caps EVERYONE at view, so Can edit can never apply.
  // Same data and rule as the List view's "View (locked)".
  const storeLocks = useStore((s) => s.locks);
  const storeTree = useStore((s) => s.tree);
  const teamLocked = useMemo(() => {
    const orgRows = buildOrgRowsByPath(entries, resourceIdsByPath(storeTree), null, itemLockRows(storeLocks ?? []), []);
    const capped = (p: string) => {
      const set = orgRows.get(p);
      return !!set && (set.has("locked") || set.has("readonly"));
    };
    if (orgRows.size === 0) return new Set<string>();
    return new Set(allRows.filter((r) => capped(r.path) || ancestorPaths(r.path).some(capped)).map((r) => r.key));
  }, [entries, allRows, storeLocks, storeTree]);
  // A mixed folder with no answered children sits at the person's own
  // vault-wide level, else Everyone's.
  // A vault still on an older Default access (Can edit / Can view everything):
  // a reset there falls back to that team level, not to groups only.
  const legacyDefault = everyoneMode === "open" || everyoneMode === "readonly";
  /** The Personal Access / Group Access switch replaces "Reset to groups only". */
  const showSource = !group && !legacyDefault && accessSource !== null;
  // Shown at once after a write here, before the member list re-reads.
  const [personalNow, setPersonalNow] = useState(hasPersonal);
  useEffect(() => setPersonalNow(hasPersonal), [hasPersonal]);
  const fallback: TeamAccessMode = personVaultMode && personVaultMode !== "custom" ? personVaultMode : everyoneMode ?? "private";
  const own = useMemo(() => ownModes(allRows, summaryModes, fallback), [allRows, summaryModes, fallback]);
  const columns = useMemo(
    () => BOARD_COLUMNS.map((c) => {
      const rows = columnRows(allRows, own, c.mode);
      let count = 0;
      for (const r of rows) if (!r.grey) count++;
      return { ...c, rows, count, display: orderByRecent(rows, recent) };
    }),
    [allRows, own, recent],
  );
  // What each column draws: one linear pass per column, redone on a toggle.
  const views = useMemo(() => columns.map((c) => visibleBoardRows(c.display, expanded)), [columns, expanded]);

  /**
   * Answers are buffered and applied in ONE state update per microtask: a
   * batch of 200 rows resolves together, and applying each answer on its own
   * copied the whole map (and rebuilt the whole board model) once per row —
   * quadratic on a vault of thousands of rows.
   */
  const answers = useRef<{ modes: Map<string, SummaryMode>; failed: Set<string>; scheduled: boolean }>({
    modes: new Map(), failed: new Set(), scheduled: false,
  });
  const flushAnswers = () => {
    const buf = answers.current;
    buf.scheduled = false;
    if (!live.current) return;
    const modes = buf.modes;
    const failedKeys = buf.failed;
    buf.modes = new Map();
    buf.failed = new Set();
    if (modes.size > 0) {
      setSummaryModes((prev) => {
        const next = new Map(prev);
        for (const [k, m] of modes) next.set(k, m);
        return next;
      });
    }
    setFailed((prev) => {
      let next: Set<string> | null = null;
      for (const k of failedKeys) {
        if (modes.has(k) || prev.has(k)) continue;
        (next ??= new Set(prev)).add(k);
      }
      for (const k of modes.keys()) {
        if (!(next ?? prev).has(k)) continue;
        (next ??= new Set(prev)).delete(k);
      }
      return next ?? prev;
    });
  };
  const queueAnswer = (key: string, mode: SummaryMode | null) => {
    const buf = answers.current;
    if (mode === null) buf.failed.add(key);
    else { buf.modes.set(key, mode); buf.failed.delete(key); }
    if (buf.scheduled) return;
    buf.scheduled = true;
    queueMicrotask(flushAnswers);
  };

  const readModes = (targets: readonly AccessRow[]) => {
    // A group has no per-row summary route and its map is always complete:
    // writes re-read through `rereadOrReload` (one reload), never from here,
    // so the rows-without-an-answer effect can never start a reload loop.
    if (group) return;
    for (const row of targets) {
      if (inflight.current.has(row.key)) continue;
      inflight.current.add(row.key);
      const markFailed = () => {
        if (!live.current) return;
        queueAnswer(row.key, null);
      };
      const timer = window.setTimeout(markFailed, BOARD_SUMMARY_TIMEOUT_MS);
      summaries
        .read(orgId, resourceOf(row), [member.userId], () => !live.current)
        .then((m) => {
          if (!live.current) return;
          queueAnswer(row.key, m);
        })
        .catch(markFailed)
        .finally(() => {
          window.clearTimeout(timer);
          inflight.current.delete(row.key);
        });
    }
  };

  useEffect(() => {
    readModes(allRows.filter((row) => !summaryModes.has(row.key)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allRows]);

  // Back online: re-read every row that failed or never answered, so the
  // board shows the server's truth rather than what it guessed while offline.
  useEffect(() => {
    const retry = () => {
      const stale = allRows.filter((row) => failed.has(row.key) || !summaryModes.has(row.key));
      if (stale.length === 0) return;
      if (map.complete && stale.length > ACCESS_MAP_REREAD_MAX) void map.reload();
      else readModes(stale);
    };
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allRows, failed, summaryModes, map.complete, map.reload]);

  /** Up to 200 rows: re-read them. More: one reload of the whole map (when the server has it). */
  const rereadOrReload = (targets: readonly AccessRow[]) => {
    if (group) {
      if (targets.length > 0) void map.reload();
      return;
    }
    if (map.complete && targets.length > ACCESS_MAP_REREAD_MAX) void map.reload();
    else readModes(targets);
  };

  const who = group ? group.name : firstName(member);
  const fullName = group ? group.name : member.name || member.email || member.userId;

  /**
   * One bulk write for this person. `null` explicitly targets the vault;
   * an empty item selection must never become a vault-wide permission change.
   * Optimistic: the written rows and their subtrees read `mode` at once, then
   * those plus their ancestors are re-read. Reverts on failure.
   */
  const write = async (selection: readonly AccessRow[] | null, mode: TeamAccessMode, except?: string): Promise<boolean> => {
    if (selection?.length === 0) return false;
    const vaultWide = selection === null;
    const rows = selection ?? [];
    const resources = vaultWide ? [{ resourceType: "vault" as const, resourceId: orgId }] : rows.map(resourceOf);
    // Ask first (2026-11-27): a setting just for a person decides for them, so
    // a group change doesn't reach them. Keep (default) or Let the group decide.
    let letDecide: HeldPerson[] = [];
    // Both directions (2026-11-28): a move to No access asks people whose own setting sits there.
    if (group) {
      const list = await authManager.api.groupHeld(orgId, group.id, { access: { resources, mode } }).catch(() => [] as HeldPerson[]);
      if (!live.current) return false;
      if (list.length) {
        const choice = await new Promise<HeldPerson[] | null>((resolve) => setHeld({ list, resolve }));
        setHeld(null);
        if (choice === null || !live.current) return false;
        letDecide = choice;
      }
    }
    // A row is affected when it, or one of its ancestors, was written: one
    // set lookup per path level instead of scanning every written row.
    const written = new Set(rows.map((w) => w.path));
    const affected = vaultWide
      ? allRows
      : allRows.filter((r) => written.has(r.path) || ancestorPaths(r.path).some((a) => written.has(a)));
    const affectedKeys = new Set(affected.map((r) => r.key));
    const ancestors = new Set(rows.flatMap((r) => ancestorPaths(r.path)));
    const before = summaryModes;
    setBusy(true);
    setError(null);
    setSummaryModes((prev) => {
      const next = new Map(prev);
      for (const r of affected) next.set(r.key, mode);
      return next;
    });
    try {
      if (selfAffected) markSelfAccessChange(resources.map((r) => r.resourceId));
      await authManager.api.setBulkAccess(orgId, {
        resources,
        audience: group ? { type: "group", groupId: group.id } : { type: "users", userIds: [member.userId] },
        mode,
      }, { timeoutMs: BULK_WRITE_TIMEOUT_MS });
      if (group && letDecide.length) {
        const results = await authManager.api.groupLetDecide(orgId, group.id, letDecide.map((h) => ({
          userId: h.userId, resourceType: h.resourceType, resourceId: h.resourceId,
        })));
        const people = new Set(results.filter((r) => r.action !== "skipped").map((r) => r.userId)).size;
        if (people) toast(`${group.name}'s access now applies to ${people === 1 ? "1 more person" : `${people} more people`} there.`, "success", QUICK);
      }
      // A person's write is a setting just for them: offer Reset to Group Access.
      if (!group) setPersonalNow(true);
      if (!live.current) return true;
      rereadOrReload(allRows.filter((r) => r.key !== except && (affectedKeys.has(r.key) || ancestors.has(r.path))));
      if (vaultWide) await onChanged();
      else onItemWritten();
      return true;
    } catch (cause) {
      if (live.current) {
        // Put the moved rows back, then ask the server what is true: the
        // write is atomic, but a lost answer can hide one that DID commit.
        setSummaryModes((prev) => revertModes(prev, before, affected.map((r) => r.key)));
        toast(accessWriteFailureMessage(cause), "error");
        rereadOrReload(allRows.filter((r) => affectedKeys.has(r.key) || ancestors.has(r.path)));
      }
      return false;
    } finally {
      if (live.current) setBusy(false);
    }
  };

  /** Ask before taking access away; widening runs at once. */
  const guarded = (from: TeamAccessMode | "custom" | null, to: TeamAccessMode, scope: ReduceScope, run: () => Promise<void>) => {
    if (group) {
      // A group only adds: lowering it takes away only what the group gave.
      if (to !== "private") return void run();
      setConfirm({ ...groupRemoveCopy(group.name, "everywhere", opensWholeVault(group.grants), group.includesMe), danger: true, apply: run });
      return;
    }
    if (to === "open" || !needsAccessConfirm(from, to)) return void run();
    setConfirm({ ...reduceAccessCopy(scope, to), danger: to === "private", apply: run, change: accessChangeFor(scope, from, to) });
  };

  /** Play the move: the row lands in its new column, its old slot closes. */
  const animateMove = (row: AccessRow, from: TeamAccessMode) => {
    motionSeq.current += 1;
    const token = motionSeq.current;
    const source = views[columns.findIndex((c) => c.mode === from)] ?? [];
    const index = source.findIndex((v) => !v.item.grey && v.item.row.key === row.key);
    setLanding({ key: row.key, token });
    setRecent((prev) => [row.key, ...prev.filter((k) => k !== row.key)]);
    setLeaving(index >= 0 ? { mode: from, index, token } : null);
    window.setTimeout(() => {
      if (!live.current) return;
      setLanding((l) => (l?.token === token ? null : l));
      setLeaving((l) => (l?.token === token ? null : l));
    }, LAND_MS);
  };

  /**
   * Move one row to `to`: arrows and drops both land here. Applied at once,
   * even when lowering: one row is cheap to move back, and a toast says what changed.
   * Except No access on a group's board, which leaves every member's computer: that asks first.
   */
  const move = (row: AccessRow, to: TeamAccessMode) => {
    if (!canSetAccess || busy) return;
    const fromOwn = own.get(row.key);
    if (!fromOwn || fromOwn === to) return;
    // On a group's board any row can move: within one group the deepest of its
    // rows decides, so Can view or No access inside a folder (or vault) the
    // group can edit writes a group row there (migration 100) that limits only
    // this group, never anyone's own access or other groups.
    // A folder move includes its contents. Check their Everyone caps too,
    // including ancestor locks, before claiming a per-person write can lift them.
    const paths = new Map(allRows.map((r) => [`${accessResourceType(r.kind)}:${r.id}`, r.path]));
    const blockers = to === "open" ? itemLockRows(storeLocks).filter((lock) => {
      if (sharePrincipalType(lock) !== "org" || !["locked", "readonly"].includes(lock.permission)) return false;
      const path = paths.get(`${shareResourceType(lock)}:${shareResourceId(lock)}`);
      return path !== undefined && (path === row.path || row.path.startsWith(path + "/") ||
        (row.kind === "folder" && path.startsWith(row.path + "/")));
    }) : [];
    const run = async () => {
      if (blockers.length) {
        setBusy(true);
        try {
          for (const lock of blockers) await useStore.getState().removeLock(lock.id);
        } catch (cause) {
          toast(accessWriteFailureMessage(cause), "error");
          rereadOrReload(allRows);
          return;
        } finally { if (live.current) setBusy(false); }
        if (!live.current) return;
      }
      animateMove(row, fromOwn);
      const written = await write([row], to, row.key);
      // An ancestor unlock can also change siblings outside the moved subtree.
      if (blockers.length) rereadOrReload(allRows.filter((r) => r.key !== row.key));
      if (!written) return;
      // Say it worked only once the server agrees: re-read this row directly
      // (not through readModes, whose in-flight dedupe could hand back an
      // answer from before the write) and let the board show the truth.
      if (group) {
        // The write's own reload already re-read the group's map.
        toast(groupMoveMessage(group.name, row.name, to), "success", QUICK);
        return;
      }
      let actual: SummaryMode;
      try {
        actual = await summaries.read(orgId, resourceOf(row), [member.userId], () => !live.current);
      } catch {
        if (live.current) toast(`Saved, but couldn't check ${row.name} yet.`, "neutral");
        return;
      }
      if (!live.current) return;
      setSummaryModes((prev) => new Map(prev).set(row.key, actual));
      if (actual === to) toast(moveMessage(who, isSelf, row.name, to), "success", QUICK);
      else toast(notAppliedMessage(row.name, actual), "error");
    };
    if (blockers.length) {
      setConfirm({
        title: "Turn off read-only for everyone?",
        button: "Turn off read-only",
        outcome: `${row.name} is read-only for everyone right now. Turning that off lets ${isSelf ? "you" : who} edit it, and anyone else who is allowed to.`,
        danger: false,
        apply: run,
      });
    } else if (group && to === "private") {
      // One row is one person's on their own board, but on a group's board it
      // leaves every member's computer: ask first, saying so.
      setConfirm({ ...groupRemoveCopy(group.name, `on ${row.name}`, opensWholeVault(group.grants), group.includesMe), danger: true, apply: run });
    } else void run();
  };

  const setEverything = (choice: EverythingChoice) => {
    if (!canSetAccess || busy) return;
    if (choice === "reset" && group) {
      guarded("custom", "private", { kind: "person", name: fullName, self: false }, async () => {
        await write(null, "private");
      });
      return;
    }
    if (choice === "reset" && showSource) {
      setConfirm({
        title: isSelf ? "Go back to group access?" : `Put ${who} back on group access?`,
        button: "Reset",
        outcome: isSelf
          ? "What was set just for you is cleared. You'll get only what your groups give. Anything else leaves your computer, but nothing is deleted."
          : "What you set just for them is cleared. They'll get only what their groups give. Anything else leaves their computer, but nothing is deleted.",
        danger: true,
        apply: resetToDefault,
      });
      return;
    }
    if (choice === "reset") {
      setConfirm({
        title: legacyDefault
          ? (isSelf ? "Reset your access to the vault default?" : `Reset ${who}'s access to the vault default?`)
          : (isSelf ? "Reset your access to groups only?" : `Reset ${who}'s access to groups only?`),
        button: "Reset",
        outcome: legacyDefault
          ? (isSelf ? "What was set just for you is cleared. You get what every member gets." : "What you set just for them is cleared. They get what every member gets.")
          : (isSelf ? "What was set just for you is cleared. You keep what your groups give." : "What you set just for them is cleared. They keep what their groups give."),
        danger: false,
        apply: resetToDefault,
      });
      return;
    }
    guarded(personVaultMode, choice, { kind: "person", name: fullName, self: isSelf }, async () => {
      await write(null, choice);
    });
  };

  /** Back to groups only: one request deletes this person's own rows. */
  const resetToDefault = async () => {
    setBusy(true);
    setError(null);
    try {
      if (isSelf) markSelfAccessChange([orgId, ...entries.map((e) => e.id)]);
      await authManager.api.resetMemberAccess(orgId, member.userId);
      if (!live.current) return;
      if (map.complete) await map.reload();
      else {
        setSummaryModes(new Map());
        readModes(allRows);
      }
      await onChanged();
      if (live.current) setPersonalNow(false);
      if (showSource && live.current) toast(isSelf ? "You're back on Group Access." : `${who} is back on Group Access.`, "success", QUICK);
    } catch (cause) {
      if (live.current) toast(accessWriteFailureMessage(cause), "error");
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const addAll = (mode: TeamAccessMode) => {
    if (!canSetAccess || busy) return;
    // Personal Access: Add all is the whole level, including what is added
    // later (their own vault row), the job "Set everything to" did (2026-11-27).
    if (showSource && accessSource === "personal") return setEverything(mode);
    // A group's board has no "Set everything to" (2026-11-28): Add all is the
    // whole vault, including what is added later, and on No access the group
    // stops giving anything.
    if (group) return setEverything(mode === "private" ? "reset" : mode);
    // Snapshot existing item roots. Folder writes include their descendants,
    // just like moving those rows individually; the vault default is untouched.
    const roots = topLevelRows(allRows.map((row) => ({ row, grey: false, indent: 0 })));
    if (roots.length === 0) return;
    const apply = async () => {
      if (await write(roots, mode)) toast("Updated access to existing items.");
    };
    if (mode === "private") {
      setConfirm({
        title: "Move everything to No access?",
        button: "Remove access",
        outcome: `${isSelf ? "You" : who} will lose access to everything that's here now. Things added later aren't affected.`,
        danger: true,
        apply,
      });
    } else void apply();
  };

  const removeAll = (column: readonly BoardRow[]) => {
    if (!canSetAccess || busy) return;
    const tops = topLevelRows(column);
    if (tops.length === 0) return;
    const count = tops.length;
    setConfirm({
      title: group
        ? `Stop sharing ${count === 1 ? tops[0].name : `${count} items`} with ${group.name}?`
        : `Move ${count} ${count === 1 ? "item" : "items"} to No access?`,
      button: group ? "Stop sharing" : "Remove access",
      outcome: group
        ? groupRemoveCopy(group.name, count === 1 ? `on ${tops[0].name}` : `on these ${count} items`, opensWholeVault(group.grants), group.includesMe).outcome
        : reduceAccessCopy({ kind: "person", name: fullName, self: isSelf }, "private").outcome,
      danger: true,
      apply: async () => {
        if (!(await write(tops, "private"))) return;
        const what = count === 1 ? tops[0].name : `${count} items`;
        toast(group ? groupMoveMessage(group.name, what, "private") : moveMessage(who, isSelf, what, "private"), "success", QUICK);
      },
    });
  };

  const locked = !canSetAccess || busy;

  /**
   * Pointer-driven drag, the same approach as the sidebar tree: Tauri's
   * `dragDropEnabled` (needed for dropping files from Finder) swallows HTML5
   * drag events in the webview, so `draggable` rows never start a drag there.
   * A press arms a probe; past DRAG_THRESHOLD a ghost follows the pointer
   * (moved by hand, no re-render per pixel) and the column under it, found
   * through elementFromPoint, is the drop target — the whole column, header
   * and empty placeholder included.
   */
  const beginProbe = (row: AccessRow, e: React.PointerEvent<HTMLElement>) => {
    if (locked || e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    const box = e.currentTarget.getBoundingClientRect();
    probe.current = {
      key: row.key, x: e.clientX, y: e.clientY, dx: e.clientX - box.left, dy: e.clientY - box.top, width: box.width,
      pointerId: e.pointerId, source: e.currentTarget,
    };
  };

  const placeGhost = (x: number, y: number) => {
    const p = probe.current;
    const ghost = ghostRef.current;
    if (!p || !ghost) return;
    ghost.style.width = `${p.width}px`;
    ghost.style.transform = `translate3d(${x - p.dx}px, ${y - p.dy}px, 0)`;
  };

  /** Measure the column bands: the drop target is the whole column, not the card. */
  const measureBands = () => {
    const board = boardRef.current;
    boardTop.current = board?.getBoundingClientRect().top ?? 0;
    bands.current = [...(board?.querySelectorAll<HTMLElement>(".access-board-column") ?? [])].flatMap((el) => {
      const mode = el.dataset.mode;
      if (mode !== "open" && mode !== "readonly" && mode !== "private") return [];
      const r = el.getBoundingClientRect();
      return r.width > 0 ? [{ mode, left: r.left, right: r.right }] : [];
    });
  };

  /**
   * The column whose horizontal band holds `x`, anywhere from the board's top
   * down to the bottom of the viewport — so the empty space under a short
   * column still targets it. elementFromPoint is the fallback (gaps, no layout).
   */
  const columnAt = (x: number, y: number): TeamAccessMode | null => {
    if (y >= boardTop.current - 8) {
      const band = bands.current.find((b) => x >= b.left && x <= b.right);
      if (band) return band.mode;
    }
    const hit = typeof document.elementFromPoint === "function" ? document.elementFromPoint(x, y) : null;
    const col = hit instanceof Element ? hit.closest<HTMLElement>(".access-board-column") : null;
    const mode = col?.dataset.mode;
    return mode === "open" || mode === "readonly" || mode === "private" ? mode : null;
  };

  const moveRef = useRef(move);
  moveRef.current = move;
  const beginProbeRef = useRef(beginProbe);
  beginProbeRef.current = beginProbe;
  /** Stable for every row, so a memoised row re-renders only when its own props change. */
  const onRowArrow = useCallback((row: AccessRow, from: TeamAccessMode, step: -1 | 1) => {
    const to = neighbourMode(from, step);
    if (to) moveRef.current(row, to);
  }, []);
  const onRowPointerDown = useCallback((row: AccessRow, e: React.PointerEvent<HTMLElement>) => {
    beginProbeRef.current(row, e);
  }, []);
  const rowByKeyRef = useRef(rowByKey);
  rowByKeyRef.current = rowByKey;
  const lockedRef = useRef(locked);
  lockedRef.current = locked;

  useEffect(() => {
    const clear = () => {
      const p = probe.current;
      if (p) {
        try { if (p.source.hasPointerCapture?.(p.pointerId)) p.source.releasePointerCapture(p.pointerId); } catch { /* gone */ }
      }
      probe.current = null;
      dragging.current = null;
      overRef.current = null;
      document.body.classList.remove("access-board-grabbing");
      setDragKey(null);
      setOverColumn(null);
    };
    const onMove = (e: PointerEvent) => {
      const p = probe.current;
      if (!p) return;
      if (!dragging.current) {
        if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < DRAG_THRESHOLD) return;
        if (lockedRef.current) { clear(); return; }
        dragging.current = p.key;
        window.getSelection()?.removeAllRanges();
        try { p.source.setPointerCapture?.(p.pointerId); } catch { /* pointer already gone */ }
        measureBands();
        document.body.classList.add("access-board-grabbing");
        setDragKey(p.key);
      }
      // Ours now: no text selection rides along with the drag.
      e.preventDefault();
      placeGhost(e.clientX, e.clientY);
      const over = columnAt(e.clientX, e.clientY);
      if (over !== overRef.current) {
        overRef.current = over;
        setOverColumn(over);
      }
    };
    const onUp = (e: PointerEvent) => {
      const key = dragging.current;
      const over = key ? columnAt(e.clientX, e.clientY) ?? overRef.current : null;
      clear();
      if (!key) return;
      // A press that travelled is not a click on whatever it ended over.
      const swallow = (ev: MouseEvent) => { ev.stopPropagation(); ev.preventDefault(); };
      window.addEventListener("click", swallow, true);
      window.setTimeout(() => window.removeEventListener("click", swallow, true), 0);
      const row = rowByKeyRef.current.get(key);
      if (row && over) moveRef.current(row, over);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && dragging.current) clear();
    };
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", clear);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", clear);
      window.removeEventListener("keydown", onKey);
      document.body.classList.remove("access-board-grabbing");
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The ghost mounts with the drag; put it under the pointer before paint.
  useLayoutEffect(() => {
    if (dragKey && probe.current) placeGhost(probe.current.x, probe.current.y);
  }, [dragKey]);

  const { loading, failedCount } = useMemo(() => {
    let pending = false;
    let failures = 0;
    for (const r of allRows) {
      const answered = summaryModes.has(r.key);
      if (!answered && !failed.has(r.key)) pending = true;
      else if (!answered) failures++;
    }
    return { loading: serverTree !== null && pending, failedCount: failures };
  }, [serverTree, allRows, summaryModes, failed]);
  const dragRow = dragKey ? rowByKey.get(dragKey) : undefined;

  // Bring a landed row into view (its column may be scrolled, or the pinned
  // group may sit above the fold).
  useEffect(() => {
    if (!landing) return;
    const el = [...(boardRef.current?.querySelectorAll<HTMLElement>(".access-board-row[data-row-key]") ?? [])]
      .find((r) => r.dataset.rowKey === landing.key);
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    el?.scrollIntoView?.({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
  }, [landing, own]);

  /**
   * The one-time "these rows move" nudge: a real movable row lifts, slides
   * toward its neighbour column and settles back, the neighbour tinting while
   * it holds. CSS only (driven by `data-hint` and a column class) — no write,
   * no state beyond the hint itself, and any press cancels it.
   */
  const [hint, setHint] = useState<{ key: string; dir: "left" | "right"; target: TeamAccessMode } | null>(null);
  const hintArmed = useRef(false);
  const ready = serverTree !== null && !loading && allRows.length > 0 && canSetAccess;
  useEffect(() => {
    if (!ready || hintArmed.current) return;
    hintArmed.current = true;
    try {
      if (window.localStorage.getItem(DRAG_HINT_KEY)) return;
    } catch {
      return;
    }
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    let stop: number | undefined;
    const start = window.setTimeout(() => {
      if (!live.current || dragging.current || probe.current) return;
      for (let i = 0; i < columns.length; i++) {
        const first = columns[i].rows.find((r) => !r.grey);
        if (!first) continue;
        const step = i < columns.length - 1 ? 1 : -1;
        setHint({ key: first.row.key, dir: step > 0 ? "right" : "left", target: columns[i + step].mode });
        try { window.localStorage.setItem(DRAG_HINT_KEY, "1"); } catch { /* best effort */ }
        stop = window.setTimeout(() => { if (live.current) setHint(null); }, DRAG_HINT_MS);
        return;
      }
    }, DRAG_HINT_DELAY_MS);
    return () => {
      window.clearTimeout(start);
      if (stop !== undefined) window.clearTimeout(stop);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);
  useEffect(() => {
    if (!hint) return;
    const cancel = () => setHint(null);
    window.addEventListener("pointerdown", cancel, true);
    return () => window.removeEventListener("pointerdown", cancel, true);
  }, [hint]);

  return (
    <div ref={boardRef} className={`access-board${dragKey ? " is-dragging" : ""}`}>
      <div className="access-board-head">
        {!hideIntro && <p className="access-board-intro"><span className="access-board-intro-drag">Drag</span> rows between columns, or use the arrows. Changes save right away.</p>}
        {showSource && personalNow && inGroups !== false && (
          <button
            type="button"
            className="member-access-pill is-lg access-board-everything"
            disabled={locked || !canSetAccess || busy}
            title={isSelf ? "Clear what was set just for you; your groups decide." : "Clear what you set just for them; their groups decide."}
            onClick={() => setEverything("reset")}
          >
            Reset to Group Access
          </button>
        )}
        {!hideSetEverything && !showSource && !group && <MenuSelect<EverythingChoice | "none">
          value="none"
          options={[
            { value: "open", label: "Can edit", hint: "Every folder and note" },
            { value: "readonly", label: "Can view", hint: "Read only" },
            ...(group
              ? [{ value: "reset" as const, label: "No access", hint: `${who} gives nothing. People keep their own access.` }]
              : [
                  { value: "private" as const, label: "No access", hint: "Hide everything" },
                  ...(showSource || hideReset
                    ? []
                    : legacyDefault
                      ? [{ value: "reset" as const, label: "Reset to vault default", hint: "Back to what every member gets" }]
                      : [{ value: "reset" as const, label: "Reset to groups only", hint: `Clear what was set just for ${isSelf ? "you" : "them"}` }]),
                ]),
          ]}
          triggerContent="Set everything to"
          disabled={locked}
          ariaLabel="Set everything to"
          triggerClassName="member-access-pill is-lg access-board-everything"
          menuClassName="access-menu access-board-everything-menu"
          onSelect={(v) => { if (v !== "none") setEverything(v); }}
        />}
        {headExtra && <span className="access-board-head-extra">{headExtra}</span>}
      </div>
      {error && <div className="auth-error">{error}</div>}
      {!serverTree ? (
        error ? null : <BoardSkeleton />
      ) : (
        <div className="access-board-columns">
          {columns.map((col, i) => {
            const count = col.count;
            const view = views[i];
            const title = col.title;
            const actions: Array<{ value: ColumnAction; label: string; hint: string; danger?: boolean }> = [
              {
                value: "add",
                label: "Add all",
                hint: (showSource && accessSource === "personal") || (group && col.mode !== "private")
                  ? "Everything, including what's added later"
                  : col.mode === "private" && group ? `${group.name} gives nothing anywhere`
                  : col.mode === "private" && showSource ? "Hide everything that's here now, just for them"
                  : showSource || group ? "Share everything that's here now" : "Move everything that's here now",
              },
              { value: "expand", label: "Expand all", hint: "Show what's inside every folder" },
              { value: "collapse", label: "Collapse all", hint: "Show only the top level" },
            ];
            if (col.mode !== "private") {
              actions.push({ value: "remove", label: "Remove all", hint: group ? "Stop sharing everything here" : "Move everything here to No access", danger: true });
            }
            return (
              <section
                key={col.mode}
                className={`access-board-column${overColumn === col.mode ? " is-over" : ""}${hint?.target === col.mode ? " is-hint-target" : ""}`}
                aria-label={title}
                data-mode={col.mode}
              >
                <header className="access-board-column-head">
                  <span className="access-board-column-title">
                    <ColumnGlyph mode={col.mode} />
                    {title} <span className="access-board-count">{count}</span>
                  </span>
                  <MenuSelect<ColumnAction | "none">
                    value="none"
                    // Expand and collapse only change the view, so they stay
                    // offered when moves are not (busy writes are guarded).
                    options={canSetAccess ? actions : actions.filter((a) => a.value === "expand" || a.value === "collapse")}
                    triggerContent={dots}
                    caret={false}
                    ariaLabel={`${title} actions`}
                    triggerClassName="row-more-btn access-board-column-more"
                    menuClassName="access-menu access-board-column-menu"
                    onSelect={(v) => {
                      if (v === "expand") {
                        const keys = expandableKeys(col.display);
                        setExpanded((prev) => new Set([...prev, ...keys]));
                      } else if (v === "collapse") {
                        const keys = new Set(expandableKeys(col.display));
                        setExpanded((prev) => new Set([...prev].filter((k) => !keys.has(k))));
                      } else if (v === "add") addAll(col.mode);
                      else if (v === "remove") removeAll(col.rows);
                    }}
                  />
                </header>
                <ul className="access-board-list" role="list">
                  {/* At the top: a moved row lands first in its level. */}
                  {overColumn === col.mode && dragKey && own.get(dragKey) !== col.mode && (
                    <li className="access-board-drop-line" aria-hidden="true" />
                  )}
                  {view.flatMap(({ item: r, expandable, descendants }, index) => {
                    const out: React.ReactNode[] = [];
                    if (leaving?.mode === col.mode && leaving.index === index) {
                      out.push(<li key={`gap-${leaving.token}`} className="access-board-gap" aria-hidden="true" />);
                    }
                    out.push(
                      <BoardRowItem
                        key={r.row.key}
                        item={r}
                        canLeft={i > 0}
                        teamLocked={teamLocked.has(r.row.key)}
                        canRight={i < BOARD_COLUMNS.length - 1}
                        disabled={locked}
                        dragging={dragKey === r.row.key}
                        landing={landing?.key === r.row.key && !r.grey}
                        hint={hint?.key === r.row.key && !r.grey ? hint.dir : null}
                        expandable={expandable}
                        expanded={expanded.has(r.row.key)}
                        descendants={descendants}
                        mode={col.mode}
                        onToggle={toggleExpanded}
                        onArrow={onRowArrow}
                        onPointerDown={onRowPointerDown}
                      />,
                    );
                    return out;
                  })}
                  {leaving?.mode === col.mode && leaving.index >= view.length && (
                    <li key={`gap-${leaving.token}`} className="access-board-gap" aria-hidden="true" />
                  )}
                  {col.rows.length === 0 && <li className="access-board-empty">Nothing here</li>}
                </ul>
                {i === 0 && loading && <BoardPendingRows />}
              </section>
            );
          })}
        </div>
      )}
      {failedCount > 0 && (
        <p className="access-board-failed muted">
          Couldn't load access for {failedCount} {failedCount === 1 ? "item" : "items"}.
        </p>
      )}
      <p className="access-board-hint">
        Moving a folder moves everything inside it too. Gray folders only show where things are.
      </p>
      {dragRow && (
        <div ref={ghostRef} className="access-board-ghost" aria-hidden="true">
          <span className="access-board-icon">{rowGlyph(dragRow)}</span>
          <span className="access-board-name">{dragRow.name}</span>
        </div>
      )}
      {held && group && (
        <HeldBackDialog
          groupName={group.name}
          held={held.list}
          nameOf={nameOf ?? ((id) => id)}
          imageOf={imageOf}
          placeOf={(type, id) => type === "vault" ? "the whole vault" : allRows.find((r) => resourceOf(r).resourceId === id)?.name ?? null}
          action="Save change"
          onCancel={() => held.resolve(null)}
          onApply={async (chosen) => held.resolve(chosen)}
        />
      )}
      {confirm && (
        <ConfirmDialog
          title={confirm.title}
          change={confirm.change}
          confirmLabel={confirm.button}
          tone={confirm.danger ? "danger" : "accent"}
          onCancel={() => setConfirm(null)}
          onConfirm={async () => { await confirm.apply(); setConfirm(null); }}
        >
          <p className="confirm-note">{confirm.outcome}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

type ColumnAction = "expand" | "collapse" | "add" | "remove";

/**
 * One row. Memoised: every handler it gets is stable and every other prop is a
 * primitive or the row's own BoardRow, so a drag, a column highlight, a landing
 * or a toggle elsewhere re-renders only the rows whose own props changed.
 */
export const BoardRowItem = memo(function BoardRowItem({
  item, canLeft, canRight, disabled, dragging, landing, hint, teamLocked, expandable, expanded, descendants, mode, onToggle,
  onArrow, onPointerDown,
}: {
  item: BoardRow;
  canLeft: boolean;
  canRight: boolean;
  disabled: boolean;
  dragging: boolean;
  /** Just moved here: play the land animation. */
  landing: boolean;
  /** First-visit nudge toward this side, or null. */
  hint: "left" | "right" | null;
  /** Capped at view for everyone by a team lock. */
  teamLocked: boolean;
  /** A folder with rows under it in this column: draw the toggle. */
  expandable: boolean;
  expanded: boolean;
  /** Interactive rows under it in this column. */
  descendants: number;
  /** The column this row sits in (the arrows step from it). */
  mode: TeamAccessMode;
  onToggle: (key: string) => void;
  onArrow: (row: AccessRow, from: TeamAccessMode, step: -1 | 1) => void;
  onPointerDown: (row: AccessRow, e: React.PointerEvent<HTMLElement>) => void;
}) {
  if (import.meta.env?.MODE === "test") boardRowRenders.count++;
  const { row, grey, indent } = item;
  const style = { paddingLeft: `${8 + indent * 16}px` };
  // The List view's twisty: a real button (never a drag handle; beginProbe
  // ignores presses on buttons), or a same-width spacer so names line up.
  const twisty = expandable ? (
    <button
      type="button"
      className={`member-access-twisty${expanded ? " is-open" : ""}`}
      aria-label={expanded ? `Collapse ${row.name}` : `Expand ${row.name}`}
      aria-expanded={expanded}
      onClick={() => onToggle(row.key)}
    >
      {chevron("m9 6 6 6-6 6")}
    </button>
  ) : (
    <span className="member-access-twisty" aria-hidden="true" />
  );
  if (grey) {
    return (
      <li className="access-board-row is-path" style={style} aria-disabled="true" data-path={row.path}>
        {twisty}
        <span className="access-board-icon" aria-hidden="true">{rowGlyph(row)}</span>
        <span className="access-board-name">{row.name}</span>
      </li>
    );
  }
  return (
    <li
      className={`access-board-row${dragging ? " is-dragging" : ""}${landing ? " is-landing" : ""}`}
      style={style}
      data-path={row.path}
      data-movable={disabled ? "false" : "true"}
      data-row-key={row.key}
      data-pulse={landing ? "true" : undefined}
      data-hint={hint ?? undefined}
      onPointerDown={(e) => onPointerDown(row, e)}
    >
      {twisty}
      <span className="access-board-icon" aria-hidden="true">{rowGlyph(row)}</span>
      <span className="access-board-name">{row.name}</span>
      {expandable && !expanded && descendants > 0 && (
        <span className="access-board-count access-board-descendants" title={`${descendants} inside`}>{descendants}</span>
      )}
      {teamLocked && (
        <span className="access-board-lock" title={LOCKED_TITLE} aria-label={LOCKED_TITLE} role="img">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="5" y="11" width="14" height="10" rx="2" />
            <path d="M8 11V7a4 4 0 0 1 8 0v4" />
          </svg>
        </span>
      )}
      <span className="access-board-arrows">
        <button
          type="button"
          className="access-board-arrow"
          aria-label={`Move ${row.name} left`}
          disabled={disabled || !canLeft}
          onClick={() => onArrow(row, mode, -1)}
        >
          {chevron("m15 6-6 6 6 6")}
        </button>
        <button
          type="button"
          className="access-board-arrow"
          aria-label={`Move ${row.name} right`}
          disabled={disabled || !canRight}
          onClick={() => onArrow(row, mode, 1)}
        >
          {chevron("m9 6 6 6-6 6")}
        </button>
      </span>
    </li>
  );
});

/** Test probe: how many times a board row rendered (counted under vitest only). */
export const boardRowRenders = { count: 0 };

const dots = (
  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="3.5" cy="8" r="1.4" fill="currentColor" />
    <circle cx="8" cy="8" r="1.4" fill="currentColor" />
    <circle cx="12.5" cy="8" r="1.4" fill="currentColor" />
  </svg>
);

const chevron = (d: string) => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

const svg = (d: React.ReactNode) => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{d}</svg>
);

function rowGlyph(row: AccessRow): React.ReactNode {
  if (row.kind === "folder") return svg(<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />);
  if (row.kind === "file") return iconForPath(row.path);
  return svg(<><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z" /><path d="M14 3v6h6" /></>);
}
