import type { DocCrypto } from "../crypto/doc-crypto.js";
import { sealedReferencedPaths, vaultIsKeyed } from "./sealed-refs.js";
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { orgRole, vaultOrg } from "./lookup.js";
import {
  ancestorFolderIds,
  buildAccessContext,
  buildAccessContextFromIndex,
  effectivePermission,
  indexedIsDenied,
  indexedIsLocked,
  isDenied,
  isLocked,
  memberAccessSnapshot,
  memberGroupIds,
  createResolverCache,
  resolveAccessForUser,
  vaultBaseline,
  personalVaultLevel,
  type ResolverCache,
  raiseMarksFor,
} from "./resolver.js";
import { listReadableDocsInVault, readsWholeVault, vaultAccess } from "./vault-docs.js";
import { isAccountReadOnly } from "../billing/lapse.js";
import { REF_WINDOW_CHARS, scheduleRefWindowRefresh } from "../blobs/ref-windows.js";
import { inc } from "../metrics/sync-metrics.js";
import { KeyRequiredError } from "../crypto/transport.js";
import { AWAITING_REMOVAL } from "../blobs/attachment-cleanup.js";

/** The refusal a billing-lapsed vault answers every write with (HTTP 402),
 *  ahead of `no_write_access` / `root_frozen`. */
export const ACCOUNT_READ_ONLY = { code: "account_read_only", status: 402 } as const;

/**
 * Is this vault's billing account lapsed (account-wide read-only)? Route
 * handlers whose gate below answered `false` call this to turn the generic
 * 403 into `ACCOUNT_READ_ONLY` (402); the boolean gates already refuse.
 */
export async function billingReadOnly(
  organizationId: string,
  db: Queryable = defaultPool,
  cache?: ResolverCache,
): Promise<boolean> {
  return isAccountReadOnly(db, organizationId, cache);
}

/** User-facing text of a billing-lapse refusal (HTTP 402 and MCP alike). */
export const ACCOUNT_READ_ONLY_MESSAGE =
  "Your Team subscription ended, so this vault is read-only until it is resumed or reduced to the free limits.";

/** The 402 body a refused write answers with while the account is lapsed. */
export const ACCOUNT_READ_ONLY_BODY = {
  error: "account_read_only",
  code: "account_read_only",
  message: ACCOUNT_READ_ONLY_MESSAGE,
} as const;

/** For a write a gate already refused: is the reason a billing lapse? Never
 *  throws (an unanswered check keeps the ordinary 403). */
export async function refusedForBilling(organizationId: string | null | undefined): Promise<boolean> {
  if (!organizationId) return false;
  try {
    return await billingReadOnly(organizationId);
  } catch (err) {
    console.error("[billing] read-only check failed:", err);
    return false;
  }
}

type Queryable = Pick<pg.Pool, "query">;

/** Escape SQL LIKE metacharacters so a value is matched literally under
 *  `LIKE … ESCAPE '\'`. */
function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Authorization gates for the session-authenticated HTTP registry/blob routes.
 *
 * These exist so the HTTP layer stops authorizing structural mutations on bare
 * vault membership and instead uses the SAME per-doc/per-folder ACL the MCP
 * layer already enforces (`effectivePermission` / `folderWritePermission`).
 * Owner/admin, a note's creator, and edit-share holders keep their access; a
 * plain member with no grant no longer can mutate content they cannot read.
 */

/** May `userId` edit (rename/move/delete) note or file `docId`? Mirrors the
 *  MCP `requireEditableNote` gate: owner/admin, the note's creator, or an
 *  edit share — with a lock capping to view (→ false). */
export async function canEditDoc(
  userId: string,
  docId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  return (await effectivePermission(userId, docId, db)) === "edit";
}

/**
 * May `userId` modify folder `folderId` (rename / re-parent / delete)?
 *
 * Allowed for the vault owner/admin, the folder's creator (mirrors the note
 * creator rule so a member can still manage their own private folders), or a
 * user/team edit share on the folder or any ancestor. A lock on the folder or
 * any ancestor makes it read-only for everyone (owners/admins included),
 * matching `folderWritePermission` in the MCP service.
 *
 * A SEALED vault (the Access panel's Private) withdraws the owner/admin
 * shortcut AND the creator rule, exactly as the resolver does ([[resolver]]
 * `vaultBaseline`) — you cannot restructure what you cannot read, and there
 * authorship no longer lets you read it. A vault that was merely never shared
 * withdraws the role shortcut only, and its folders' creators keep them.
 */
export async function canEditFolder(
  userId: string,
  folderId: string,
  db: Queryable = defaultPool,
  /** Request-scoped memo for the per-vault / per-folder inputs. Never changes
   *  the answer — see `permissions/resolver.ts ResolverCache`. */
  cache?: ResolverCache,
): Promise<boolean> {
  // Rows preloaded for a batch (`ResolverCache.preloadFolders`) replace the
  // SELECTs below one for one; every branch still runs exactly as written.
  const pre = cache?.preloadedFolder(folderId);
  const row = pre
    ? pre.row
    : (
        await db.query<{
          created_by: string | null;
          organization_id: string;
          created_at: Date;
        }>(
          `SELECT f.created_by, v.organization_id, f.created_at
             FROM folders f JOIN vaults v ON v.id = f.vault_id
            WHERE f.id = $1`,
          [folderId],
        )
      ).rows[0];
  if (!row) return false;
  // Billing lapse: nothing is writable, owners included (before every overlay).
  if (await isAccountReadOnly(db, row.organization_id, cache)) return false;

  const role = cache
    ? await cache.role(db, row.organization_id, userId)
    : await orgRole(row.organization_id, userId, db);
  if (role === null) return false; // not a member of the vault

  // Overlays first — they outrank the role below, because what the Access panel
  // sets applies to whoever set it.
  const chain = pre
    ? pre.chain
    : cache
      ? await cache.ancestors(db, folderId)
      : await ancestorFolderIds(db, folderId);
  const denied = (principalType: "user" | "org", principalId: string) =>
    pre
      ? Promise.resolve(indexedIsDenied(pre.index, principalType, principalId, null, chain))
      : isDenied(db, principalType, principalId, null, chain);
  // A "may raise" mark under their own No access is the resolver's to judge.
  const userDenied = await denied("user", userId);
  if (userDenied && (await raiseMarksFor(db, row.organization_id, userId, cache)).length === 0) return false;
  if (pre ? indexedIsLocked(pre.index, userId, null, chain) : await isLocked(db, userId, null, chain)) return false;
  const itemPrivate = await denied("org", row.organization_id);
  const baseline = cache
    ? await cache.baseline(db, row.organization_id)
    : await vaultBaseline(db, row.organization_id);
  const readOnlyVault = baseline === "view";
  const sealedVault = baseline === "sealed";
  const ungrantedVault = baseline === null;
  // A folder that already existed when this person joined is judged by their
  // join snapshot, exactly as reading it is — an admin who joined under a
  // Private default must not restructure a folder they cannot see.
  const snapshot = cache
    ? await cache.snapshot(db, row.organization_id, userId)
    : await memberAccessSnapshot(db, row.organization_id, userId);
  const existingAtJoin = !!snapshot && row.created_at <= snapshot.snapshotAt;
  // A person's own vault level replaces posture, snapshot, role shortcut and
  // authorship for them (resolver `personalVaultLevel`), so the resolver decides.
  const personal = cache
    ? await cache.personal(db, row.organization_id, userId)
    : await personalVaultLevel(db, row.organization_id, userId);

  // An item set Private, a Read-only vault, a sealed vault and a pre-join
  // folder all skip the shortcuts AND the creator rule, and let the share
  // lookup decide — that is how a folder marked Shared still lifts someone out.
  const accessContext = () =>
    pre
      ? buildAccessContextFromIndex(pre.index, "folder", folderId, db, cache)
      : buildAccessContext("folder", folderId, db, cache);
  if (userDenied || personal !== null || itemPrivate || readOnlyVault || sealedVault || existingAtJoin) {
    const ctx = await accessContext();
    if (!ctx) return false;
    return (await resolveAccessForUser(ctx, userId, role, db, cache, pre?.index)).permission === "edit";
  }
  // A never-shared vault skips only the role shortcut; the creator rule below
  // is the private-by-default space, so it has to stay ordered this way round.
  if (!ungrantedVault && (role === "owner" || role === "admin")) return true;
  if (row.created_by && row.created_by === userId) return true;

  // Else: an explicit user/team edit share on the folder or an ancestor.
  const ctx = await accessContext();
  if (!ctx) return false;
  const resolved = await resolveAccessForUser(ctx, userId, role, db, cache, pre?.index);
  return resolved.permission === "edit";
}

/** A blob row as the ACL gates need to see it: where it lives, and whether it
 *  is a tree file with a doc of its own. */
export interface BlobAclRow {
  vault_id?: string | null;
  rel_path: string | null;
  doc_id?: string | null;
}

/**
 * The `files` row a blob's `doc_id` names, if it is really there.
 *
 * `blobs.doc_id` is client-supplied (the desktop registers the file first and
 * then uploads its bytes with the same id), so it can name a row that does not
 * exist yet or one that has since been deleted. Every gate below asks THIS
 * rather than trusting the column: an unresolvable doc_id falls back to the
 * path heuristic, so a half-finished registration degrades to the old
 * behaviour instead of making the bytes unreachable for everyone.
 */
async function fileDoc(
  db: Queryable,
  vaultId: string,
  docId: string,
): Promise<{ folder_id: string | null } | null> {
  const { rows } = await db.query<{ folder_id: string | null }>(
    "SELECT folder_id FROM files WHERE id = $1 AND vault_id = $2",
    [docId, vaultId],
  );
  return rows[0] ?? null;
}

/**
 * May `userId` read attachment blob `relPath` in vault `vaultId`?
 *
 * TWO BRANCHES, and which one applies is decided by the blob's `doc_id`:
 *
 *   · **a tree file** (`doc_id` names a `files` row) — the answer is
 *     `effectivePermission`, the same resolver every note goes through. A
 *     `.xlsx` in a shared folder is readable by exactly the people who can read
 *     a `.md` beside it, and the folder walk, org grants, the sealed posture,
 *     per-user denies and `locked` caps all come along for free. This is what
 *     PR3 exists for: before it, a member shared one folder could open its
 *     notes and not its files.
 *   · **an `attachments/` drop** (no `doc_id`: the hash-named blobs the editor
 *     writes, and everything that predates this) — those have no ACL row of
 *     their own, so access derives from the notes that embed them: a caller
 *     who reads every item sees every blob, including orphaned ones, while
 *     anyone else may fetch one only if some note they can READ references it.
 *     That closes the IDOR where any member could download every attachment,
 *     and it stays best-effort by design — the reference check reads the
 *     indexed note text, so a just-embedded attachment becomes fetchable to
 *     other readers once its note is indexed (attachment sync is already
 *     eventually-consistent).
 *
 * The reference rule has ONE implementation, {@link filterByNoteReference},
 * shared with the list: this is a list of one. It used to be a second,
 * unoptimised copy (`content LIKE '%path%'` over every readable note's full
 * text), which the list's excerpt rewrite (#343) never reached. Since 0.1.113
 * a vault with any Private item or per-person No access has nobody reading the
 * whole vault ({@link readsWholeVault}), owners included, so every download of
 * a drop paid a scan of the vault's text; a path nobody mentions scanned all
 * of it and hit the statement timeout, and the desktops' retries kept it there.
 *
 * It is also asked from the ATTACHMENT's side first, so a download costs the
 * notes that link the blob, not the vault: `blob_refs` (an index the indexer
 * keeps) names the notes linking the path, the resolver says whether this
 * person reads one, and the same text rule confirms it on just those notes.
 * `blob_refs` only ever narrows where to look, never decides: when it names
 * nobody readable, or nothing it names confirms, the full rule runs over the
 * readable set, from reference excerpts. The answer is the text rule's, as
 * before, in every mode.
 */
/**
 * `attachments/` paths on their way out: queued by a purge (`attachment_cleanup`)
 * and used by no live note. The clean-up waits while the vault's index catches
 * up; until it runs, nobody gets them, not even someone who reads every item.
 * Their notes are deleted, and the folder that hid them may be gone too, so
 * read-everything would otherwise hand them to the people they were kept from.
 */
export async function awaitingRemoval(
  db: Queryable,
  vaultId: string,
  relPaths: readonly (string | null)[],
): Promise<Set<string>> {
  const paths = [...new Set(relPaths.filter((p): p is string => !!p).map((p) => p.toLowerCase()))];
  if (paths.length === 0) return new Set();
  const { rows } = await db.query<{ rel_path: string }>(
    `SELECT x.rel_path FROM (SELECT $1::text AS vault_id, p AS rel_path FROM unnest($2::text[]) AS p) x
      WHERE ${AWAITING_REMOVAL("x")}`,
    [vaultId, paths],
  );
  return new Set(rows.map((r) => r.rel_path));
}

export async function canReadAttachment(
  userId: string,
  vaultId: string,
  relPath: string | null,
  docId: string | null = null,
  db: Queryable = defaultPool,
  crypto?: DocCrypto,
): Promise<boolean> {
  if (docId && (await fileDoc(db, vaultId, docId))) {
    return (await effectivePermission(userId, docId, db)) !== "none";
  }
  const access = await vaultAccess(db, userId, vaultId);
  if (!access) return false; // unknown vault or not a member
  // Only someone who reads every item may skip the reference check: a folder
  // deny or a Private join snapshot leaves vault-wide grantees scoped too.
  if (await readsWholeVault(db, userId, vaultId, access)) {
    return !relPath || !(await awaitingRemoval(db, vaultId, [relPath])).has(relPath.toLowerCase());
  }
  if (!relPath) return false; // legacy blob w/o a path — no readable note to tie it to

  const mode = attachmentAclMode();
  // The readable set is the expensive input (a vault-sized query), so it is
  // asked at most once, and only when the notes that link the blob do not
  // settle the answer.
  let readableOnce: Promise<Set<string>> | null = null;
  const readable = (): Promise<Set<string>> => (readableOnce ??= listReadableDocsInVault(userId, vaultId, db));
  const linkers = await readableLinkers(userId, vaultId, relPath, readable, db);
  // The refs rule's answer, exactly: some readable note links the path.
  const viaRefs = linkers.length > 0;
  if (mode === "refs") return viaRefs;

  const blob = [{ rel_path: relPath }];
  let viaText = false;
  if (linkers.length > 0) {
    try {
      viaText = (await filterByNoteReference(vaultId, blob, new Set(linkers), db, crypto)).length > 0;
    } catch (err) {
      // A sealed linker with no key presented: the full pass below reads the
      // plaintext rows first, exactly as before, and refuses the same way.
      if (!(err instanceof KeyRequiredError)) throw err;
    }
  }
  if (!viaText) viaText = (await filterByNoteReference(vaultId, blob, await readable(), db, crypto)).length > 0;
  if (mode === "shadow") {
    recordAclShadow("single", vaultId, userId, 1, viaText && !viaRefs ? 1 : 0, !viaText && viaRefs ? 1 : 0);
  }
  return viaText;
}

/** Above this many linking notes, one readable-set intersection beats a
 *  resolve per note (a logo embedded everywhere). */
const LINKERS_RESOLVED_ONE_BY_ONE = 16;

/**
 * The live notes `blob_refs` says link `relPath` (stored lowercased, see
 * `blobs/refs.ts`) that `userId` can read. A few notes are resolved one by one
 * with the same resolver the readable set mirrors (no vault-sized query); a
 * blob linked from many is intersected with the readable set instead.
 */
async function readableLinkers(
  userId: string,
  vaultId: string,
  relPath: string,
  readable: () => Promise<Set<string>>,
  db: Queryable,
): Promise<string[]> {
  const { rows } = await db.query<{ doc_id: string }>(
    `SELECT r.doc_id FROM blob_refs r
       JOIN notes n ON n.id = r.doc_id AND n.vault_id = r.vault_id AND n.deleted_at IS NULL
      WHERE r.vault_id = $1 AND r.rel_path = $2
      LIMIT $3`,
    [vaultId, relPath.toLowerCase(), LINKERS_RESOLVED_ONE_BY_ONE + 1],
  );
  if (rows.length === 0) return [];
  if (rows.length > LINKERS_RESOLVED_ONE_BY_ONE) {
    const ids = await readable();
    return [...(await referencingDocs(vaultId, relPath, ids, db))];
  }
  const cache = createResolverCache();
  const out: string[] = [];
  for (const { doc_id } of rows) {
    if ((await effectivePermission(userId, doc_id, db, cache)) !== "none") out.push(doc_id);
  }
  return out;
}

/** The readable docs `blob_refs` says link `relPath`. */
async function referencingDocs(
  vaultId: string,
  relPath: string,
  readable: Set<string>,
  db: Queryable,
): Promise<Set<string>> {
  if (readable.size === 0) return new Set();
  const { rows } = await db.query<{ doc_id: string }>(
    `SELECT doc_id FROM blob_refs
      WHERE vault_id = $1 AND rel_path = $2 AND doc_id = ANY($3::text[])`,
    [vaultId, relPath.toLowerCase(), [...readable]],
  );
  return new Set(rows.map((r) => r.doc_id));
}

/**
 * How a scoped member's `attachments/` read is decided (W3).
 *
 *   · `text`   — the reference test reads note text (`note_index.content` /
 *                `ref_text`), as before;
 *   · `shadow` — (default) computes both, counts any disagreement in the sync
 *                metrics and RETURNS THE TEXT ANSWER, so nobody gains or loses
 *                access while the two are compared;
 *   · `refs`   — answers from `blob_refs` alone, never reading note text.
 *
 * Read per call so a deploy flips it with an env change and restart.
 */
export type AttachmentAclMode = "text" | "shadow" | "refs";
export function attachmentAclMode(): AttachmentAclMode {
  const v = (process.env.ATTACHMENT_ACL_MODE ?? "").trim().toLowerCase();
  return v === "text" || v === "refs" ? v : "shadow";
}

/**
 * Of `paths`, the ones some readable note links to per `blob_refs`
 * (migration 027: lowercased, percent-decoded forms recorded beside the raw
 * ones, written by the indexer from the same markdown as `note_index.content`).
 * Returns the INPUT spellings that matched.
 */
async function referencedByRefs(
  vaultId: string,
  paths: string[],
  readable: Set<string>,
  db: Queryable,
): Promise<Set<string>> {
  const out = new Set<string>();
  if (paths.length === 0 || readable.size === 0) return out;
  const lowered = paths.map((p) => p.toLowerCase());
  const { rows } = await db.query<{ rel_path: string }>(
    `SELECT DISTINCT rel_path FROM blob_refs
      WHERE vault_id = $1 AND doc_id = ANY($2::text[]) AND rel_path = ANY($3::text[])`,
    [vaultId, [...readable], [...new Set(lowered)]],
  );
  const hit = new Set(rows.map((r) => r.rel_path));
  paths.forEach((p, i) => {
    if (hit.has(lowered[i])) out.add(p);
  });
  return out;
}

/**
 * Shadow-mode bookkeeping: `attachment_acl.shadow.<kind>.checked` per blob
 * judged, `.disagree.text_only` (text grants, refs would refuse: the case that
 * would LOSE someone access on the flip) and `.disagree.refs_only` (refs would
 * grant what text refuses). Ids and counts only, never paths.
 *
 * The log line is a summary, at most one per (kind, vault) per
 * {@link SHADOW_LOG_EVERY_MS}: the first disagreement is said at once, later
 * ones are added up and said with the next line. One line per disagreeing
 * request (every attachment download, every list) filled a self-host's log
 * fast enough to rotate away the hours anyone needed to look at.
 */
const SHADOW_LOG_EVERY_MS = 10 * 60_000;
const shadowLog = new Map<string, { at: number; requests: number; users: Set<string>; textOnly: number; refsOnly: number }>();
function recordAclShadow(
  kind: "single" | "list",
  vaultId: string,
  userId: string,
  checked: number,
  textOnly: number,
  refsOnly: number,
): void {
  inc(`attachment_acl.shadow.${kind}.checked`, checked);
  if (textOnly === 0 && refsOnly === 0) return;
  inc(`attachment_acl.shadow.${kind}.disagree.text_only`, textOnly);
  inc(`attachment_acl.shadow.${kind}.disagree.refs_only`, refsOnly);
  const key = `${kind}|${vaultId}`;
  const now = Date.now();
  let s = shadowLog.get(key);
  if (!s) {
    s = { at: 0, requests: 0, users: new Set(), textOnly: 0, refsOnly: 0 };
    shadowLog.set(key, s);
  }
  s.requests += 1;
  s.users.add(userId);
  s.textOnly += textOnly;
  s.refsOnly += refsOnly;
  if (now - s.at < SHADOW_LOG_EVERY_MS) return;
  console.warn(
    `[attachment-acl] shadow disagreement kind=${kind} vault=${vaultId} requests=${s.requests} users=${s.users.size} ` +
      `user=${userId} text_only=${s.textOnly} refs_only=${s.refsOnly}`,
  );
  shadowLog.set(key, { at: now, requests: 0, users: new Set(), textOnly: 0, refsOnly: 0 });
}

/**
 * Filter a vault's blob list to the ones `userId` may read (see
 * {@link canReadAttachment}). The same two branches, applied to a batch.
 *
 * Tree files are settled by intersecting their `doc_id`s with
 * `listReadableDocsInVault` — ONE query for the whole list, and the set-based
 * dual of the `effectivePermission` the single-blob gate runs. It is asked even
 * for a vault-wide reader, because that set already accounts for the grant and
 * still subtracts a per-user deny, so a file someone was explicitly refused
 * does not reappear in a listing.
 *
 * Everything else — no `doc_id`, or one that names no `files` row — goes
 * through the path heuristic unchanged: vault-wide readers get all of it, a
 * scoped member only what a readable note references. That test runs in
 * Postgres, one `LIKE` per (path, readable note). It used to `SELECT content`
 * for every readable doc and concatenate the lot into one JS string — i.e. pull
 * an entire vault's markdown into the heap of a list request, on a path a
 * scoped member hits on every attachment sync.
 */
export async function filterReadableBlobs<T extends BlobAclRow>(
  userId: string,
  vaultId: string,
  blobs: T[],
  db: Queryable = defaultPool,
  crypto?: DocCrypto,
): Promise<T[]> {
  const access = await vaultAccess(db, userId, vaultId);
  if (!access) return [];

  // Which of the claimed doc_ids are really `files` rows in this vault. A
  // claim that resolves to nothing is not a tree file, so its blob falls into
  // the path branch below rather than being judged on a doc that isn't there.
  const claimed = [...new Set(blobs.map((b) => b.doc_id).filter((d): d is string => !!d))];
  // The readable set is asked at most ONCE per list: both branches below need
  // it for a scoped member, and it used to be computed twice.
  let readableOnce: Promise<Set<string>> | null = null;
  const readable = (): Promise<Set<string>> =>
    (readableOnce ??= listReadableDocsInVault(userId, vaultId, db));
  let readableDocs = new Set<string>();
  let realDocs = new Set<string>();
  if (claimed.length > 0) {
    const { rows } = await db.query<{ id: string }>(
      "SELECT id FROM files WHERE vault_id = $1 AND id = ANY($2::text[])",
      [vaultId, claimed],
    );
    realDocs = new Set(rows.map((r) => r.id));
    if (realDocs.size > 0) readableDocs = await readable();
  }
  const isTreeFile = (b: T): boolean => !!b.doc_id && realDocs.has(b.doc_id);
  const rest = blobs.filter((b) => !isTreeFile(b));
  // The caller's order is the caller's (the list route sorts by rel_path in
  // SQL), so the two branches decide membership and the original array decides
  // sequence — never `[...files, ...rest]`.
  const keep = new Set<T>(
    blobs.filter((b) => isTreeFile(b) && readableDocs.has(b.doc_id as string)),
  );
  if (rest.length > 0) {
    let visibleRest: T[];
    if (await readsWholeVault(db, userId, vaultId, access)) {
      const leaving = await awaitingRemoval(db, vaultId, rest.map((b) => b.rel_path));
      visibleRest = rest.filter((b) => !b.rel_path || !leaving.has(b.rel_path.toLowerCase()));
    } else {
      visibleRest = await filterByNoteReferenceMode(userId, vaultId, rest, await readable(), db, crypto);
    }
    for (const b of visibleRest) keep.add(b);
  }
  return blobs.filter((b) => keep.has(b));
}

/**
 * The anchor a path is found by in {@link filterByNoteReference}: everything
 * up to and including its first `/`, or null for a path with no `/`.
 *
 * Such an anchor can never overlap a second copy of itself in a text (its only
 * `/` is its last character, so no proper prefix of it is also a suffix), which
 * is what lets the query find EVERY occurrence by splitting the text on it.
 */
function referenceAnchor(path: string): string | null {
  const slash = path.indexOf("/");
  return slash >= 0 ? path.slice(0, slash + 1) : null;
}

/** Up to this many anchored paths are matched one LIKE each (see the first
 *  branch of {@link filterByNoteReference}); more go through the windows pass. */
const FEW_PATHS = 8;

/**
 * How many pieces after an occurrence of `anchor` the windows pass joins so
 * the window holds `path` minus its anchor (L characters): with every piece
 * empty, k pieces give (k - 1) anchors of text, so k = ceil(L / |anchor|) + 1.
 * Rounding down missed a path that ends partway into a following anchor
 * (`attachments/attach` in `attachments/attachments/x`). Counted in code
 * points, as Postgres counts the `len` and `r` the windows are cut to.
 */
export function piecesNeeded(path: string, anchor: string): number {
  const a = [...anchor].length;
  return Math.ceil(([...path].length - a) / a) + 1;
}

/** The `attachments/` half of {@link filterReadableBlobs}: blobs a scoped
 *  member may see only because a note they can read points at them.
 *
 *  "Points at" is plain substring containment: some readable note's indexed
 *  text contains the blob's `rel_path` verbatim (case-sensitive, `%`/`_`/`\`
 *  literal). That used to be one `LIKE '%path%'` per (path, readable note)
 *  pair — a few thousand paths against a few thousand notes is millions of
 *  full-text scans, and a scoped member's attachment list ran into the
 *  statement timeout (#338). The same question is now answered from the other
 *  side, in one pass over each readable note:
 *
 *    1. every path has an anchor (its leading `dir/`, {@link referenceAnchor});
 *       there are only a handful of distinct ones (`attachments/`, mostly);
 *    2. each readable note that contains an anchor is split on it, which yields
 *       the position of every occurrence (anchors cannot overlap themselves);
 *    3. the text after each occurrence is rebuilt from the following pieces,
 *       each cut to the longest path first, so a window costs the path length
 *       and never the note's; distinct windows are cut at every candidate path
 *       LENGTH and tested against the paths through a hashed `= ANY`.
 *
 *  A path occurs in a text iff it occurs at one of its anchor's occurrences,
 *  so the answer is identical; the work is proportional to the text plus the
 *  number of embeds, not to paths × notes. (#343: the first form of step 3
 *  took a substr() at each occurrence's character offset and carried the note
 *  text on every occurrence row, so a note with many embeds cost embeds × its
 *  length; with real file names that still hit the statement timeout.)
 *
 *  `blob_refs` would answer this from an index, but it is not the same
 *  question: it records only markdown link/image targets under
 *  `attachments/`, lowercased, so it misses `![[wikilinks]]`, bare paths and
 *  folder-path blobs and over-matches by case. Moving onto it changes who can
 *  read what (see `blobs/refs.ts`). A path with no `/` has no anchor and
 *  keeps the direct LIKE test (attachment drops always live under a folder, so
 *  this is the rare legacy case). */
/** {@link filterByNoteReference} under {@link attachmentAclMode}. */
async function filterByNoteReferenceMode<T extends BlobAclRow>(
  userId: string,
  vaultId: string,
  blobs: T[],
  readable: Set<string>,
  db: Queryable,
  crypto?: DocCrypto,
): Promise<T[]> {
  const mode = attachmentAclMode();
  const byRefs = async () => {
    const paths = [...new Set(blobs.map((b) => b.rel_path).filter((p): p is string => !!p))];
    const hit = await referencedByRefs(vaultId, paths, readable, db);
    return blobs.filter((b) => !!b.rel_path && hit.has(b.rel_path));
  };
  if (mode === "refs") return byRefs();
  const old = await filterByNoteReference(vaultId, blobs, readable, db, crypto);
  if (mode === "shadow") {
    const viaRefs = new Set(await byRefs());
    const viaText = new Set(old);
    let textOnly = 0;
    let refsOnly = 0;
    for (const b of viaText) if (!viaRefs.has(b)) textOnly++;
    for (const b of viaRefs) if (!viaText.has(b)) refsOnly++;
    recordAclShadow("list", vaultId, userId, blobs.length, textOnly, refsOnly);
  }
  return old;
}

async function filterByNoteReference<T extends BlobAclRow>(
  vaultId: string,
  blobs: T[],
  readable: Set<string>,
  db: Queryable,
  crypto?: DocCrypto,
): Promise<T[]> {
  if (readable.size === 0) return [];
  // W3: in a keyed vault, sealed rows leave the SQL (their plaintext columns
  // may be stale) and are judged in memory below with the same predicate.
  const keyed = await vaultIsKeyed(vaultId, db);
  const plainOnly = keyed ? " AND ni.search_enc IS NULL" : "";
  // A falsy rel_path can never match (it has no needle to search for), so it is
  // dropped here exactly as the old `!!b.rel_path` guard dropped it.
  const paths = [...new Set(blobs.map((b) => b.rel_path).filter((p): p is string => !!p))];
  if (paths.length === 0) return [];
  // Anchored paths short enough to sit whole in a note's reference excerpt
  // (`note_index.ref_text`, migration 063) are matched there; a longer one
  // is matched on full text, but only in notes whose excerpt holds its start.
  const fits = (p: string) => p.length - (referenceAnchor(p) as string).length <= REF_WINDOW_CHARS;
  const anchored = paths.filter((p) => referenceAnchor(p) !== null && fits(p));
  const long = paths.filter((p) => referenceAnchor(p) !== null && !fits(p));
  const bare = paths.filter((p) => referenceAnchor(p) === null);
  const readableIds = [...readable];
  const referenced = new Set<string>();
  // A note answers from its excerpt only when its heads cover every anchor
  // asked about; any other is read in full (always correct) and the vault's
  // excerpts are refreshed in the background, so the next list is cheap.
  const needed = [...new Set([...anchored, ...long].map((p) => referenceAnchor(p) as string))];
  if (needed.length > 0) {
    const { rows: stale } = await db.query<{ stale: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM note_index
          WHERE vault_id = $1 AND doc_id = ANY($2::text[])
            AND (ref_heads IS NULL OR NOT (ref_heads @> $3::text[]))
       ) AS stale`,
      [vaultId, readableIds, needed],
    );
    if (stale[0]?.stale) scheduleRefWindowRefresh(vaultId);
  }

  if (anchored.length > 0 && anchored.length <= FEW_PATHS) {
    // A download asks about one path. One LIKE per path over each note's
    // smaller exact text: its excerpt when that covers the anchor (it holds
    // every occurrence with the window after it) and is shorter than the note,
    // else the note. Linear in that text and done at the first note holding
    // the path. The windows pass below costs the same whatever the number of
    // paths, and on a note naming thousands of paths it is far slower than
    // reading the note (its excerpt then outgrows the note too).
    const { rows } = await db.query<{ rel_path: string }>(
      `SELECT p.rel_path
         FROM unnest($3::text[], $4::text[], $5::text[]) AS p(rel_path, needle, anchor)
        WHERE EXISTS (
          SELECT 1 FROM note_index ni
           WHERE ni.vault_id = $1 AND ni.doc_id = ANY($2::text[])${plainOnly}
             AND (CASE WHEN ni.ref_heads @> ARRAY[p.anchor]
                        AND (ni.content IS NULL OR octet_length(ni.ref_text) <= octet_length(ni.content))
                       THEN ni.ref_text ELSE ni.content END) LIKE '%' || p.needle || '%' ESCAPE '\\'
        )`,
      [vaultId, readableIds, anchored, anchored.map(likeEscape), anchored.map((p) => referenceAnchor(p) as string)],
    );
    for (const r of rows) referenced.add(r.rel_path);
  } else if (anchored.length > 0) {
    const ks = new Map<string, number>();
    for (const p of anchored) {
      const a = referenceAnchor(p) as string;
      ks.set(a, Math.max(ks.get(a) ?? 0, piecesNeeded(p, a)));
    }
    const frames = [...new Set(ks.values())]
      .map((k) => {
        if (!Number.isSafeInteger(k) || k < 1) throw new Error(`bad window size ${k}`);
        return `SELECT anchor, left(string_agg(part, anchor) OVER w, r) AS win
                  FROM pieces WHERE k = ${k}
                WINDOW w AS (PARTITION BY n, anchor ORDER BY o ROWS BETWEEN 1 FOLLOWING AND ${k} FOLLOWING)`;
      })
      .join(" UNION ALL ");
    const { rows } = await db.query<{ rel_path: string }>(
      `WITH needles AS (
          SELECT n.anchor, length(n.rel_path) - length(n.anchor) AS len
            FROM unnest($3::text[], $4::text[]) AS n(rel_path, anchor)
       ),
       -- Per anchor: r = the longest text a path needs AFTER its anchor, and
       -- k = how many consecutive pieces are enough to supply it ($6/$7, see
       -- {@link piecesNeeded}).
       anchors AS (
          SELECT n.anchor, max(n.len) AS r, ak.k
            FROM needles n JOIN unnest($6::text[], $7::int[]) AS ak(anchor, k) ON ak.anchor = n.anchor
           GROUP BY n.anchor, ak.k
       ),
       lens AS (SELECT DISTINCT anchor, len FROM needles),
       -- The excerpt when it covers the anchors asked about and is the shorter
       -- of the two, else the text. The excerpt holds every occurrence of those
       -- anchors with the next ${REF_WINDOW_CHARS} characters, so it gives the
       -- same answer; on a note naming paths thousands of times its windows
       -- overlap and it outgrows the note, which is then read instead.
       docs AS MATERIALIZED (
          SELECT CASE WHEN ni.ref_heads @> $5::text[]
                        AND (ni.content IS NULL OR octet_length(ni.ref_text) <= octet_length(ni.content))
                       THEN ni.ref_text ELSE ni.content END AS content
            FROM note_index ni
           WHERE ni.vault_id = $1 AND ni.doc_id = ANY($2::text[])${plainOnly}
       ),
       -- The text after occurrence i of an anchor is piece i+1, the anchor,
       -- piece i+2, ... Only its first r characters can matter, so every piece
       -- is cut to r up front (a piece longer than r already fills the window
       -- on its own) and the window is k cut pieces joined by the anchor.
       -- Nothing here is proportional to (occurrences × note length): no
       -- substr() at a deep character offset, no note text copied per row.
       -- Every piece of a note between two occurrences of an anchor, cut to r,
       -- numbered in order. A note's row number keeps two notes' pieces apart.
       pieces AS (
          SELECT d.n, a.anchor, a.r, a.k, s.o, left(s.part, a.r) AS part
            FROM (SELECT row_number() OVER () AS n, content FROM docs) d
            JOIN anchors a ON strpos(d.content, a.anchor) > 0
            CROSS JOIN LATERAL unnest(string_to_array(d.content, a.anchor)) WITH ORDINALITY AS s(part, o)
       ),
       -- The window after the occurrence that ends piece o: the next k pieces
       -- joined by the anchor, as a moving frame (one per distinct k, since a
       -- frame's size is a constant). It used to be an array slice
       -- lp[i+1 : i+k] per occurrence, and slicing an array of text walks it
       -- from the start, so a note naming a path thousands of times cost the
       -- square of that (a list hit the statement timeout). The last piece has
       -- no occurrence after it: its frame is empty (NULL).
       windows AS (
          SELECT DISTINCT anchor, win FROM (${frames}) x WHERE win IS NOT NULL
       )
       -- Each window cut at every candidate path length, tested against the
       -- paths with "= ANY" on the bound array, which Postgres answers from a
       -- hash table built once. Joining those cuts to the paths instead let
       -- the planner sort hundreds of thousands of them, spilling to disk.
       SELECT DISTINCT c.val AS rel_path
         FROM (SELECT w.anchor || left(w.win, l.len) AS val
                 FROM windows w JOIN lens l ON l.anchor = w.anchor) c
        WHERE c.val = ANY($3::text[])`,
      [
        vaultId,
        readableIds,
        anchored,
        anchored.map((p) => referenceAnchor(p) as string),
        needed,
        [...ks.keys()],
        [...ks.values()],
      ],
    );
    for (const r of rows) referenced.add(r.rel_path);
  }

  if (long.length > 0) {
    // Every occurrence of a long path starts with its anchor plus the first
    // window of characters, which a covering excerpt holds verbatim: only a
    // note whose excerpt has that prefix can contain the path, and only those
    // notes' text is read. The CASE fixes that order.
    const { rows } = await db.query<{ rel_path: string }>(
      `SELECT p.rel_path
         FROM unnest($3::text[], $4::text[], $5::text[]) AS p(rel_path, needle, prefix)
        WHERE EXISTS (
          SELECT 1 FROM note_index ni
           WHERE ni.vault_id = $1 AND ni.doc_id = ANY($2::text[])${plainOnly}
             AND CASE
                   WHEN ni.ref_heads @> $6::text[] AND NOT (ni.ref_text LIKE '%' || p.prefix || '%' ESCAPE '\\') THEN false
                   ELSE ni.content LIKE '%' || p.needle || '%' ESCAPE '\\'
                 END
        )`,
      [
        vaultId,
        readableIds,
        long,
        long.map(likeEscape),
        long.map((p) => likeEscape(p.slice(0, (referenceAnchor(p) as string).length + REF_WINDOW_CHARS))),
        needed,
      ],
    );
    for (const r of rows) referenced.add(r.rel_path);
  }

  if (bare.length > 0) {
    // Two parallel arrays, not one: the escaped form is what LIKE matches, the
    // raw form is what maps the answer back onto the blob rows.
    const { rows } = await db.query<{ rel_path: string }>(
      `SELECT p.rel_path
         FROM unnest($3::text[], $4::text[]) AS p(rel_path, needle)
        WHERE EXISTS (
          SELECT 1 FROM note_index ni
           WHERE ni.vault_id = $1 AND ni.doc_id = ANY($2::text[])${plainOnly}
             AND ni.content LIKE '%' || p.needle || '%' ESCAPE '\\'
        )`,
      [vaultId, readableIds, bare, bare.map(likeEscape)],
    );
    for (const r of rows) referenced.add(r.rel_path);
  }
  if (keyed) {
    const remaining = paths.filter((p) => !referenced.has(p));
    for (const p of await sealedReferencedPaths(vaultId, readableIds, remaining, crypto, db)) referenced.add(p);
  }
  return blobs.filter((b) => !!b.rel_path && referenced.has(b.rel_path));
}

/**
 * May `userId` CREATE a folder / note / file at `folderId` in `vaultId`?
 *
 * Creating is a write, and until now the HTTP registry's three create routes
 * asked only "are you a member of this vault?" — so a read-only user could not
 * change a single note but could add as many as they liked next to them. The
 * three ways a vault turns read-only (a `locked` share, a `view` grant, the
 * vault-wide Read-only posture) all have to close this door too, or "read-only"
 * means "cannot edit what already exists".
 *
 * Inside a folder this is exactly {@link canEditFolder} — the same gate MCP's
 * `create_note` / `create_folder` already use (`folderWritePermission`), so the
 * two surfaces cannot drift.
 *
 * At the vault ROOT there is no folder row to resolve against, and the two
 * surfaces legitimately differ: MCP keeps root writes admin-only, HTTP has
 * never applied that rule and a plain member creating a note at the top of
 * their own vault is the normal case. So the root check enforces only the
 * read-only contract: under the Read-only posture nobody creates at the root —
 * owners and admins included, because `vaultBaseline` caps every shortcut for
 * everyone (see the resolver) and an owner who can still add notes has not
 * really set the vault read-only. The way back is the Access panel, which is
 * role-gated through `shares.ts canManage` and so is unaffected; a per-user
 * vault-scoped `edit` grant also lifts one person out, exactly as it does for
 * editing an existing root note.
 */
export async function canCreateIn(
  userId: string,
  vaultId: string,
  folderId: string | null,
  db: Queryable = defaultPool,
  cache?: ResolverCache,
): Promise<boolean> {
  if (folderId) return canEditFolder(userId, folderId, db, cache);

  const org = await vaultOrg(vaultId, db);
  if (!org) return false;
  const role = cache ? await cache.role(db, org, userId) : await orgRole(org, userId, db);
  if (role === null) return false; // not a member of the vault
  return vaultRootWritable(userId, org, db, cache);
}

/**
 * Is the vault ROOT writable for `userId` at all?
 *
 * True unless the vault posture is Read-only **or sealed**, in which case only
 * an explicit per-user vault-scoped `edit` grant survives — the one thing the
 * resolver's posture branch still honours where there is no folder for a share
 * to hang on. Says nothing about membership or role; callers add that. A vault
 * that was never shared stays writable: that is the private-by-default space,
 * where what you create is yours.
 *
 * Sealed belongs here for the same reason Read-only does, and the failure it
 * prevents is sharper: in a sealed vault nobody can read a note they did not
 * have shared with them, authorship included, so a root create would have
 * handed someone a note that vanished from their own disk the moment it synced.
 * Creating in a vault you cannot read is not a lesser write, it is a worse one.
 *
 * Shared with the MCP layer (`folderWritePermission`), whose root branch is
 * admin-only and so was the one place a restricted vault still let writes
 * through: an owner could not touch a single existing note but could keep
 * creating new ones at the root.
 */
export async function vaultRootWritable(
  userId: string,
  organizationId: string,
  db: Queryable = defaultPool,
  cache?: ResolverCache,
): Promise<boolean> {
  // Billing lapse caps everyone, ahead of the person's own level.
  if (await isAccountReadOnly(db, organizationId, cache)) return false;
  // A person's own vault level decides for them, whatever the posture.
  const personal = cache
    ? await cache.personal(db, organizationId, userId)
    : await personalVaultLevel(db, organizationId, userId);
  // A setting just for the person decides over their groups (resolver): Can
  // edit opens the root, Can view / No access close it unless a "may raise"
  // mark on the whole vault names a group that edits the whole vault.
  if (personal === "edit") return true;
  if (personal !== null) {
    const marks = (await raiseMarksFor(db, organizationId, userId, cache)).filter(
      (m) => m.resourceType === "vault" && m.resourceId === organizationId,
    );
    if (marks.length === 0) return false;
    const { rows } = await db.query<{ ok: number }>(
      `SELECT 1 AS ok FROM shares s
         JOIN access_group_members gm ON gm.group_id = s.principal_id AND gm.user_id = $2
        WHERE s.resource_type = 'vault' AND s.resource_id = $1 AND s.permission = 'edit'
          AND s.principal_type = 'group' AND s.principal_id = ANY($3::text[])
        LIMIT 1`,
      [organizationId, userId, marks.map((m) => m.groupId)],
    );
    return rows.length > 0;
  }
  {
    const posture = cache
      ? await cache.baseline(db, organizationId)
      : await vaultBaseline(db, organizationId);
    if (posture !== "view" && posture !== "sealed") return true;
  }
  // A per-user OR a group whole-vault `edit` grant lifts the root, exactly as
  // either lifts every doc in the resolver.
  const groupIds = cache
    ? await cache.groups(db, organizationId, userId)
    : await memberGroupIds(db, organizationId, userId);
  const { rows } = await db.query<{ ok: number }>(
    `SELECT 1 AS ok FROM shares
      WHERE resource_type = 'vault' AND resource_id = $1
        AND permission = 'edit'
        AND ((principal_type = 'user' AND principal_id = $2)
          OR (principal_type = 'group' AND principal_id = ANY($3::text[])))
      LIMIT 1`,
    [organizationId, userId, groupIds],
  );
  return rows.length > 0;
}

/**
 * May `userId` UPLOAD an attachment blob into `vaultId`?
 *
 * Attachments carry no folder_id and no per-blob ACL row (see
 * {@link canReadAttachment}: read access is derived from the notes that embed
 * them), so there is no folder to resolve a lock or a `view` grant against.
 * A writable vault root answers yes. Under Can view / No access the root is
 * closed, and then the question is whether the person can edit ANY folder,
 * note or file in the vault (a per-user vault `edit` grant, or a folder/note
 * grant that lifts them): an editor of a note must be able to upload the image
 * they paste into it. Someone who can edit nothing adds no bytes.
 *
 * Known limit, now confined to the blobs it was always really about: a member
 * who is read-only only because of a folder lock or a folder `view` grant can
 * still upload a hash-named `attachments/` blob. It is inert on its own — it
 * becomes visible to anyone else only when a note they can read references it,
 * and writing that reference is gated by the note's own permission. A blob that
 * belongs to a tree file goes through {@link canWriteBlob} instead, which HAS a
 * folder to resolve those two overlays against.
 */
export async function canWriteAttachment(
  userId: string,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const access = await vaultAccess(db, userId, vaultId);
  if (!access || access.role === null) return false; // unknown vault or not a member
  if (await vaultRootWritable(userId, access.organizationId, db)) return true;
  // Under Can view / No access the root is closed, but a person may still edit
  // notes through a folder or note grant, and pasting an image into one of
  // those notes writes a hash-named drop the note then embeds. Refusing those
  // bytes left the embed text syncing to every teammate while the picture never
  // left the pasting device. So anyone who can really edit SOMETHING in this
  // vault may upload a drop; it stays inert until a note they can edit names it.
  return editsSomethingInVault(userId, access.organizationId, vaultId, db);
}

/** How many edit grants {@link editsSomethingInVault} resolves before giving up. */
const EMBED_GRANT_PROBE_LIMIT = 25;

/**
 * Does `userId` hold an EFFECTIVE edit grant on any folder, note or file in
 * `vaultId`? Candidates are the per-user and org-wide `edit` share rows on items
 * in this vault (the user's own first); each is confirmed through the same
 * resolver the item's own writes answer to, so a lock or a deny that cancels a
 * grant cancels it here too.
 */
async function editsSomethingInVault(
  userId: string,
  organizationId: string,
  vaultId: string,
  db: Queryable,
): Promise<boolean> {
  const { rows } = await db.query<{ resource_type: string; resource_id: string }>(
    `SELECT s.resource_type, s.resource_id
       FROM shares s
      WHERE s.org_id = $1
        AND s.permission = 'edit'
        AND s.resource_type IN ('folder', 'file')
        AND ((s.principal_type = 'user' AND s.principal_id = $2)
             OR (s.principal_type = 'org' AND s.principal_id = $1)
             OR (s.principal_type = 'group' AND s.principal_id IN (
                   SELECT group_id FROM access_group_members
                    WHERE organization_id = $1 AND user_id = $2)))
        AND (
          (s.resource_type = 'folder'
             AND EXISTS (SELECT 1 FROM folders f WHERE f.id = s.resource_id AND f.vault_id = $3))
          OR (s.resource_type = 'file'
             AND (EXISTS (SELECT 1 FROM notes n
                           WHERE n.id = s.resource_id AND n.vault_id = $3 AND n.deleted_at IS NULL)
                  OR EXISTS (SELECT 1 FROM files fl WHERE fl.id = s.resource_id AND fl.vault_id = $3)))
        )
      ORDER BY (s.principal_type = 'user') DESC
      LIMIT ${EMBED_GRANT_PROBE_LIMIT}`,
    [organizationId, userId, vaultId],
  );
  for (const r of rows) {
    const ok =
      r.resource_type === "folder"
        ? await canEditFolder(userId, r.resource_id, db)
        : await canEditDoc(userId, r.resource_id, db);
    if (ok) return true;
  }
  return false;
}

/**
 * May `userId` WRITE (publish, replace the text of, or delete) this blob?
 *
 * The single gate every blob mutation now asks, and the place the folder-lock
 * hole in {@link canWriteAttachment} finally closes — for the blobs that can
 * close it. A blob with a `doc_id` IS a file at a known place in the tree, so
 * there is a doc to resolve a lock or a `view` grant against, and that question
 * is asked FIRST ({@link canEditDoc}) — the same gate a rename or a registry
 * delete of that file answers to, so bytes and row cannot end up with different
 * locks. A blob whose `doc_id` names no registered file yet is a fresh upload:
 * there is nothing to have edit rights ON, so it falls through to the vault
 * posture.
 *
 * Without a resolvable `doc_id` there is still no folder to ask about, and the
 * vault-wide posture remains the whole answer. That is the documented limit
 * {@link canWriteAttachment} describes, now scoped to the blobs it was always
 * really about: the hash-named `attachments/` drops, which are inert until a
 * note someone can edit points at them.
 */
export async function canWriteBlob(
  userId: string,
  blob: BlobAclRow,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const vaultId = blob.vault_id;
  if (!vaultId) return false; // a legacy row with no collection has no folder and no posture
  if (blob.doc_id) {
    const file = await fileDoc(db, vaultId, blob.doc_id);
    if (file) {
      // The file ALREADY EXISTS, so `canCreateIn` on its folder is not the whole
      // question: it answers "may you put something here", and a share that caps
      // THIS DOC at view — a `locked` row, or a view-only grant on the file —
      // does not show up in it at all. Create rights in the folder were
      // therefore enough to destroy someone else's file bytes.
      //
      // Asked in two steps rather than swapped for `canEditDoc` outright,
      // because the resolver and the folder gate disagree in a direction that
      // matters: in a vault that was never shared, `effectivePermission`
      // withdraws the owner/admin shortcut (the private-by-default space) and
      // answers `none` for a file nobody is recorded as having authored, while
      // `canCreateIn` correctly still lets the owner write in their own vault.
      // So an explicit `view` — the cap this is about — refuses, and everything
      // else keeps the folder answer.
      if (await canEditDoc(userId, blob.doc_id, db)) return true;
      const perm = await effectivePermission(userId, blob.doc_id, db);
      if (perm === "view") return false;
      // A `none` that the file's OWN rows give (No access for this person, or
      // the file set Private) is a refusal too: the folder gate below never
      // looks at the file, so create rights in its folder let someone kept out
      // of the file replace its bytes.
      // Only an owner or admin may write a file they resolve to nothing on,
      // and only when no row of any kind keeps it from them.
      if (perm === "none") {
        const org = await vaultOrg(vaultId, db);
        if (!org || !isManagerRole(await orgRole(org, userId, db))) return false;
        const chain = await ancestorFolderIds(db, file.folder_id);
        if (await isDenied(db, "user", userId, blob.doc_id, chain)) return false;
        if (await isDenied(db, "org", org, blob.doc_id, [])) return false;
        const { rowCount } = await db.query(
          `SELECT 1 FROM shares s
             JOIN access_group_members m ON m.group_id = s.principal_id
            WHERE s.principal_type = 'group' AND s.permission = 'denied'
              AND m.organization_id = $1 AND m.user_id = $2
              AND ((s.resource_type = 'file' AND s.resource_id = $3)
                   OR (s.resource_type = 'folder' AND s.resource_id = ANY($4::text[])))
            LIMIT 1`,
          [org, userId, blob.doc_id, chain],
        );
        if (rowCount) return false;
      }
      return canCreateIn(userId, vaultId, file.folder_id, db);
    }
  }
  return canWriteAttachment(userId, vaultId, db);
}

export type DeleteRefusalCode = "delete_not_creator" | "folder_has_others_items" | "account_read_only";
export type DeleteGate = { ok: true } | { ok: false; code: DeleteRefusalCode };

/** True when a Better Auth role string (possibly comma-joined) names owner or admin. */
function isManagerRole(role: string | null | undefined): boolean {
  if (!role) return false;
  return role.split(",").some((r) => {
    const t = r.trim();
    return t === "owner" || t === "admin";
  });
}

/**
 * The deletion rule: an owner or admin may delete anything; a plain member may
 * delete only the notes, files and folders they created. A row with no
 * recorded creator counts as someone else's. A member's FOLDER delete is
 * refused as a whole (`folder_has_others_items`) when anything in its subtree
 * — note, file or sub-folder — was created by someone else or has no creator.
 *
 * This only NARROWS: every caller still applies its existing edit gate
 * (`canEditDoc`, `canEditFolder`, `canWriteBlob`, MCP's write checks) as well.
 * Checkpoint revert and trash purge are server-internal and never ask.
 * `orgRole` may be passed when the caller already knows it; otherwise it is read.
 */
/**
 * Rename/move follows the SAME authorship rule as delete (decided 2026-11-20):
 * owners and admins rename or move anything; a plain member only what they
 * created (a folder: the folder and everything in it). Edit access is still
 * required on top, by the caller's own gate. Codes: `rename_not_creator`, or
 * `account_read_only` when the billing account lapsed.
 */
export async function canRenameItem(
  db: Queryable,
  input: {
    orgId: string;
    userId: string;
    orgRole?: string | null;
    kind: "note" | "file" | "folder";
    id: string;
  },
): Promise<{ ok: true } | { ok: false; code: "rename_not_creator" | "account_read_only" }> {
  const gate = await canDeleteItem(db, input);
  if (gate.ok) return gate;
  return { ok: false, code: gate.code === "account_read_only" ? "account_read_only" : "rename_not_creator" };
}

export const RENAME_NOT_CREATOR_MESSAGE =
  "Only the person who created this, or an owner or admin, can rename or move it.";

export async function canDeleteItem(
  db: Queryable,
  input: {
    orgId: string;
    userId: string;
    orgRole?: string | null;
    kind: "note" | "file" | "folder";
    id: string;
  },
): Promise<DeleteGate> {
  // Billing lapse: no deletes either, owners included (402 `account_read_only`).
  if (await isAccountReadOnly(db, input.orgId)) return { ok: false, code: "account_read_only" };
  const role =
    input.orgRole !== undefined ? input.orgRole : await orgRole(input.orgId, input.userId, db);
  if (isManagerRole(role)) return { ok: true };
  const notCreator: DeleteGate = { ok: false, code: "delete_not_creator" };

  if (input.kind === "note" || input.kind === "file") {
    const table = input.kind === "note" ? "notes" : "files";
    const { rows } = await db.query<{ created_by: string | null }>(
      `SELECT created_by FROM ${table} WHERE id = $1`,
      [input.id],
    );
    return rows[0]?.created_by === input.userId ? { ok: true } : notCreator;
  }

  const { rows: folders } = await db.query<{ created_by: string | null; path: string; vault_id: string }>(
    "SELECT created_by, path, vault_id FROM folders WHERE id = $1",
    [input.id],
  );
  const folder = folders[0];
  if (!folder || folder.created_by !== input.userId) return notCreator;
  // Same double match as `tree-ops.ts deleteFolderCascade` (folder_id subtree OR
  // path prefix), so the check covers exactly what the cascade would remove.
  const { rows } = await db.query<{ foreign: boolean }>(
    `WITH RECURSIVE subtree AS (
        SELECT id FROM folders WHERE id = $1
        UNION
        SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id
     )
     SELECT (
          EXISTS (SELECT 1 FROM folders
                   WHERE id IN (SELECT id FROM subtree)
                     AND created_by IS DISTINCT FROM $5)
       OR EXISTS (SELECT 1 FROM notes
                   WHERE vault_id = $4 AND deleted_at IS NULL
                     AND (folder_id IN (SELECT id FROM subtree)
                          OR rel_path = $2 OR rel_path LIKE $3 || '/%' ESCAPE '\\')
                     AND created_by IS DISTINCT FROM $5)
       OR EXISTS (SELECT 1 FROM files
                   WHERE vault_id = $4
                     AND (folder_id IN (SELECT id FROM subtree)
                          OR path = $2 OR path LIKE $3 || '/%' ESCAPE '\\')
                     AND created_by IS DISTINCT FROM $5)
     ) AS foreign`,
    [input.id, folder.path, likeEscape(folder.path), folder.vault_id, input.userId],
  );
  return rows[0]?.foreign ? { ok: false, code: "folder_has_others_items" } : { ok: true };
}

/**
 * Can `userId` edit every note and file a folder delete would remove? Deleting
 * one note needs edit on it (`canEditDoc`); without the same rule for a folder,
 * a note someone was held to Can view on, or a padlocked one, went with its
 * folder. Same subtree as `tree-ops.ts deleteFolderCascade` (folder_id OR path
 * prefix). Stops at the first item that isn't editable.
 */
export async function subtreeAllEditable(db: Queryable, userId: string, folderId: string): Promise<boolean> {
  const { rows: folders } = await db.query<{ path: string; vault_id: string }>(
    "SELECT path, vault_id FROM folders WHERE id = $1",
    [folderId],
  );
  const folder = folders[0];
  if (!folder) return true;
  const { rows } = await db.query<{ id: string }>(
    `WITH RECURSIVE subtree AS (
        SELECT id FROM folders WHERE id = $1
        UNION
        SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id
     )
     SELECT id FROM notes
      WHERE vault_id = $4 AND deleted_at IS NULL
        AND (folder_id IN (SELECT id FROM subtree) OR rel_path = $2 OR rel_path LIKE $3 || '/%' ESCAPE '\\')
     UNION ALL
     SELECT id FROM files
      WHERE vault_id = $4
        AND (folder_id IN (SELECT id FROM subtree) OR path = $2 OR path LIKE $3 || '/%' ESCAPE '\\')`,
    [folderId, folder.path, likeEscape(folder.path), folder.vault_id],
  );
  const cache = createResolverCache();
  for (const { id } of rows) {
    if ((await effectivePermission(userId, id, db, cache)) !== "edit") return false;
  }
  return true;
}
