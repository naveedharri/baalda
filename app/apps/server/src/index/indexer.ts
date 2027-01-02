import { createHash } from "node:crypto";
import type { DocCrypto } from "../crypto/doc-crypto.js";
import {
  indexCryptoFor,
  openBlobScoreRow,
  openBlobTextRow,
  openScoreRow,
  openSearchRow,
  sealScoreRow,
  sealSearchRow,
  sealRefText,
  type SealedScoreRow,
} from "./sealed-index.js";
import { KeyRequiredError, loadVkCheck } from "../crypto/transport.js";
import { vaultKeyCache } from "../crypto/key-cache.js";
import * as Y from "yjs";
import { pgText } from "../db/text.js";
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { loadDocState } from "../yjs/persistence.js";
import { purgeBlobRefs, replaceBlobRefs } from "../blobs/refs.js";
import { AWAITING_REMOVAL, queueAttachmentCleanup } from "../blobs/attachment-cleanup.js";
import { SUPERSEDED } from "../blobs/versions.js";
import { cachedRefHeads, refText } from "../blobs/ref-windows.js";
import { NO_VECTOR, tokenize } from "./embedder.js";
import { fileWordSet, scoreWords, wordSetOfText, wordSetOfTokens, type WordSet } from "./search-score.js";
import { breather } from "../util/breathe.js";
import { isPast, kindBound, pastBound, type KindBound } from "./search-bound.js";
import type { SearchPlace } from "./search-pages.js";
import { columnSearch, type ColumnHit, type ColumnStats } from "./search-columns.js";

/**
 * The best `k` of a stream of scores, ordered by score (highest first) and
 * then by the order they arrived in (`pos`): exactly the first `k` of a
 * stable descending sort over the whole stream, without keeping the stream.
 */
export class TopK {
  private readonly items: Array<{ docId: string; score: number; pos: number }> = [];
  constructor(private readonly k: number) {}
  offer(docId: string, score: number, pos: number): void {
    const it = this.items;
    const ahead = (a: { score: number; pos: number }) => score > a.score || (score === a.score && pos < a.pos);
    if (it.length >= this.k) {
      if (this.k <= 0 || !ahead(it[it.length - 1])) return;
    }
    let i = it.length;
    while (i > 0 && ahead(it[i - 1])) i--;
    it.splice(i, 0, { docId, score, pos });
    if (it.length > this.k) it.pop();
  }
  list(): Array<{ docId: string; score: number }> {
    return this.items;
  }
}
import { keywordMatchCount, searchTokenSet, sealedTokenSet } from "./search-tokens.js";
import { wikilinkTitles } from "../text/md-scan.js";

/**
 * Note indexing engine (links + the words search ranks by).
 *
 * Whenever a note's Yjs doc is stored we (re)derive search + graph data:
 *   - extract the note's plain text from the shared Y.Text `content`,
 *   - parse `[[wikilink]]` references into note_links edges,
 *   - upsert note_index with the text and its word set (no vector since
 *     2026-12-10: search stopped reading them, see `NO_VECTOR`).
 *
 * Indexing is debounced per doc so a burst of keystroke-sized updates collapses
 * into one DB write. note_index / note_links are a rebuildable cache derived
 * from the canonical Yjs state — see migration 005.
 */

type Queryable = Pick<pg.Pool, "query">;

/** The shared Y.Text that holds a note body (matches the desktop bridge). */
const CONTENT_FIELD = "content";

/** Default debounce window: collapse bursts of updates into one index write. */
const DEBOUNCE_MS = 2000;

// Per-doc pending timers (debounce). Keyed by docId. `crypto` is a COPY of a
// key the scheduling request presented and the server verified (W3), held only
// until the run fires and zeroed right after; absent = background path.
const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; crypto?: DocCrypto }>();
// Index runs whose timer already fired, so {@link flushIndexQueue} can wait for
// them too (a 0 ms schedule is usually mid-flight by the caller's next await).
const inFlight = new Set<Promise<void>>();

/**
 * A re-index waiting on a timer lives only in this process, and a restart (a
 * deploy stops the old process at once) loses it: the note's search row then
 * describes its previous text until its next edit. So the first schedule of a
 * note writes an `edit` row to `index_pending` (refreshed at most this often
 * while edits keep coming), and indexing it removes the row. A row whose timer
 * died with its process is older than this grace, and the vault's upkeep
 * indexes it (`catchUpIndex`); younger ones belong to a timer still running.
 * Before, every start read every note and search row on the server to find the
 * few a restart had dropped.
 */
export const INDEX_EDIT_MARK_EVERY_MS = 30_000;
export const INDEX_EDIT_GRACE_MS = 60_000;
/** SQL: the `index_pending` rows the upkeep may drain (not owned by a live timer). */
export const PENDING_DUE = `(reason <> 'edit' OR queued_at < clock_timestamp() - interval '${INDEX_EDIT_GRACE_MS / 1000} seconds')`;
const markedAt = new Map<string, number>();
/** Marks waiting for their one batched write (a 100-note push is one statement). */
const marksOwed = new Set<string>();
let markTimer: ReturnType<typeof setTimeout> | null = null;
let markWrite: Promise<void> = Promise.resolve();
const MARK_BATCH_MS = 200;

function markEdited(docId: string): void {
  const now = Date.now();
  const last = markedAt.get(docId);
  if (last !== undefined && now - last < INDEX_EDIT_MARK_EVERY_MS) return;
  markedAt.set(docId, now);
  marksOwed.add(docId);
  if (markTimer) return;
  markTimer = setTimeout(() => {
    markTimer = null;
    markWrite = markWrite.then(writeMarks);
  }, MARK_BATCH_MS);
  if (typeof markTimer.unref === "function") markTimer.unref();
}

async function writeMarks(): Promise<void> {
  // Only notes still waiting on their timer: one already indexed (or being
  // indexed) needs no mark, and writing it now would outlive its run.
  const ids = [...marksOwed].filter((id) => pending.has(id));
  marksOwed.clear();
  if (ids.length === 0) return;
  try {
    // A row queued for another reason (no key held) keeps it: that one is
    // drained as soon as a key is there.
    await defaultPool.query(
      `INSERT INTO index_pending (doc_id, vault_id, queued_at, reason)
       SELECT id, vault_id, clock_timestamp(), 'edit' FROM notes WHERE id = ANY($1::text[]) AND deleted_at IS NULL
       ON CONFLICT (doc_id) DO UPDATE SET queued_at = EXCLUDED.queued_at WHERE index_pending.reason = 'edit'`,
      [ids],
    );
  } catch (err) {
    for (const id of ids) markedAt.delete(id);
    console.error(`[indexer] could not mark ${ids.length} note(s) for re-indexing:`, (err as Error).message);
  }
}

/** Wait for the marks scheduled so far to be written (test hook). */
export async function flushIndexMarks(): Promise<void> {
  if (markTimer) {
    clearTimeout(markTimer);
    markTimer = null;
    markWrite = markWrite.then(writeMarks);
  }
  await markWrite;
}

/**
 * Index the notes whose `edit` mark a stopped process left behind: marks
 * older than `olderThanMs` (the time since this process started) cannot
 * belong to a timer of this process. The age is cut on the database's clock,
 * which wrote the marks, so a clock difference between the two machines
 * moves nothing. Run
 * once, a little after start (the old process has finished or died by then).
 * This is the only recovery an unkeyed vault has; a keyed one's upkeep also
 * drains them. Reads only `index_pending`, which holds just these few rows.
 * A keyed vault whose key is not held defers the note as usual.
 */
export async function indexOrphanedMarks(
  olderThanMs: number,
  db: Queryable = defaultPool,
  opts: { batch?: number; pauseMs?: number; stopped?: () => boolean } = {},
): Promise<number> {
  const batch = opts.batch ?? 200;
  let count = 0;
  let after = "";
  // One cut for the whole pass: marks written while it runs are never read.
  const { rows: cutRows } = await db.query<{ cut: Date }>(
    "SELECT now() - make_interval(secs => $1::float8 / 1000) AS cut",
    [Math.max(0, olderThanMs)],
  );
  const cut = cutRows[0].cut;
  for (;;) {
    if (opts.stopped?.()) break;
    const { rows } = await db.query<{ doc_id: string }>(
      `SELECT doc_id FROM index_pending
        WHERE reason = 'edit' AND queued_at < $1 AND doc_id > $2
        ORDER BY doc_id LIMIT $3`,
      [cut, after, batch],
    );
    for (const { doc_id } of rows) {
      after = doc_id;
      try {
        if (await indexDoc(doc_id, db)) count++;
        // A note deleted meanwhile has nothing left to index: drop its mark,
        // or every later pass would read it again.
        else
          await db.query(
            `DELETE FROM index_pending p WHERE p.doc_id = $1 AND p.reason = 'edit'
               AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.id = p.doc_id AND n.deleted_at IS NULL)`,
            [doc_id],
          );
      } catch (err) {
        console.error(`[indexer] could not index ${doc_id} after a restart:`, err);
      }
    }
    if (rows.length < batch) break;
    if (opts.pauseMs) await new Promise((r) => setTimeout(r, opts.pauseMs));
  }
  return count;
}

/**
 * Parse `[[wikilink]]` targets out of note text. Captures the title portion
 * only — the part before any `|` alias or `#` heading anchor — and trims it.
 * Duplicates within one doc are collapsed.
 *
 * A link is one line and must be CLOSED (`]]`, or an alias `|` / anchor `#`).
 * An unclosed `[[` — a JS array in a code block, a stray paste — used to
 * capture everything up to the next `]` across lines: a 34 KB "title" that
 * overflows the `note_links` primary key and failed the note's indexing on
 * every edit. Titles past WIKILINK_TITLE_MAX can't be a real note name and are
 * skipped for the same reason.
 */
export const WIKILINK_TITLE_MAX = 255;

/**
 * Links kept per note: far more than a person writes. A generated note past it
 * keeps its first ones, or one note could fill the link table and the graph.
 * Same number as the app's own index (`parse.rs MAX_LINKS`).
 */
export const WIKILINKS_MAX = 20_000;

export function parseWikilinks(text: string): string[] {
  // `wikilinkTitles` (text/md-scan.ts) gives exactly the matches of
  // /\[\[([^\]|#\r\n]+)(?=\]\]|\||#)/g, in one pass: the regex backtracked
  // quadratically on a line of `[`.
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of wikilinkTitles(text)) {
    const title = raw.trim();
    if (title && title.length <= WIKILINK_TITLE_MAX && !seen.has(title)) {
      seen.add(title);
      out.push(title);
      if (out.length >= WIKILINKS_MAX) break;
    }
  }
  return out;
}

/** Decode a doc's stored Yjs state into its plain-text `content` body. */
export async function extractDocText(
  docId: string,
  db: Queryable = defaultPool,
  crypto?: DocCrypto,
): Promise<string> {
  const state = await loadDocState(docId, db, crypto);
  if (!state) return "";
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return doc.getText(CONTENT_FIELD).toString();
  } finally {
    doc.destroy();
  }
}

/**
 * Finds the doc the sync server currently holds in memory, if any. Registered
 * once at startup (`index.ts`) so this module never imports the sync server.
 */
export type LiveDocLookup = (vaultId: string, docId: string) => Y.Doc | undefined;

let liveDocLookup: LiveDocLookup | null = null;

/**
 * Let {@link indexDoc} read a loaded doc's text straight from memory instead of
 * rebuilding a throwaway Y.Doc from Postgres. The loaded doc already holds every
 * persisted op (it was hydrated from the store and every later update went
 * through it), so its text is the same — or newer — than a reload would give.
 * `null` unregisters (tests).
 */
export function setLiveDocLookup(fn: LiveDocLookup | null): void {
  liveDocLookup = fn;
}

/**
 * Index one note now (no debounce). Resolves the doc's vault + title from the
 * notes table, extracts its text, then upserts note_index and replaces the
 * doc's note_links rows. No-op for docs with no live note row (e.g. binary
 * files), so we never index things that aren't markdown notes.
 */
export async function indexDoc(
  docId: string,
  db: Queryable = defaultPool,
  /**
   * W3: a key the CURRENT request presented and the server verified (e.g. an
   * MCP token's own wrap), so a keyed vault's write is searchable with no
   * member connected. Never zeroed here; the caller owns it.
   */
  given?: DocCrypto,
): Promise<boolean> {
  const { rows } = await db.query<{
    vault_id: string;
    title: string | null;
    rel_path: string;
    started: string;
  }>(
    // `started` (database clock, as TEXT to keep microseconds): a queued
    // deferral older than this run is satisfied by it (see `clearSatisfied`).
    "SELECT vault_id, title, rel_path, clock_timestamp()::text AS started FROM notes WHERE id = $1 AND deleted_at IS NULL",
    [docId],
  );
  const note = rows[0];
  if (!note) {
    // No LIVE note row: the note was hard- or soft-deleted (or this doc is a
    // binary `files` row, which is never indexed). Either way any note_index /
    // note_links rows for it are stale, and this early return used to strand
    // them forever — the delete happens in the registry/MCP layer while a
    // debounced re-index can still fire afterwards. Purge here so the derived
    // tables self-heal no matter which path deleted the note.
    await purgeNoteIndex([docId], db);
    return false;
  }

  // W3: a keyed vault indexes only with a key a connected member supplied
  // (process cache COPY, zeroed below). No key held: defer, writing nothing —
  // the existing row stays as it was and the next edit or connect re-indexes.
  if (given && given.vaultId === note.vault_id) {
    // Re-check the generation at run time: a debounced run fires after the
    // request, and a rotation in between must not seal under a retired key.
    // Any miss or failure falls through to the background path below (cached
    // key, else the queue), so a note is never dropped unindexed.
    const state = await loadVkCheck(note.vault_id, db);
    if (state && state.generation === given.generation) {
      try {
        const ok = await indexNoteRow(docId, note, given, db);
        await clearSatisfied(docId, note.started, db);
        return ok;
      } catch (err) {
        console.warn(`[indexer] keyed index of ${docId} failed, falling back:`, (err as Error).message);
      }
    }
  }
  const crypto = await indexCryptoFor(note.vault_id, db);
  if (crypto === null) {
    // Queue the doc so the key-arrival catch-up indexes exactly it (no vault
    // scan). `clock_timestamp()` so a re-queue during a drain is never
    // mistaken for the row the drain read (it deletes by queued_at).
    await db.query(
      `INSERT INTO index_pending (doc_id, vault_id, queued_at, reason) VALUES ($1, $2, clock_timestamp(), 'queued')
       ON CONFLICT (doc_id) DO UPDATE SET vault_id = EXCLUDED.vault_id, queued_at = EXCLUDED.queued_at, reason = 'queued'`,
      [docId, note.vault_id],
    );
    if (vaultKeyCache.has(note.vault_id)) {
      // A key arrived between the lookup above and the INSERT: the arrival's
      // drain may already have read the queue, so ask for another pass.
      try {
        indexDeferredHook?.(note.vault_id);
      } catch (err) {
        console.error("[indexer] deferral hook failed:", err);
      }
    }
    return false;
  }
  try {
    const ok = await indexNoteRow(docId, note, crypto, db);
    // Keyed or not: an `edit` mark is satisfied by any run that started after it.
    await clearSatisfied(docId, note.started, db);
    return ok;
  } finally {
    crypto?.key.fill(0);
  }
}

/**
 * A keyed index just ran: a deferral queued BEFORE it started is satisfied, so
 * drop it rather than have the catch-up index the note a second time. A row
 * re-queued after `started` (a newer edit deferred meanwhile) is kept.
 */
async function clearSatisfied(docId: string, started: string, db: Queryable): Promise<void> {
  await db.query("DELETE FROM index_pending WHERE doc_id = $1 AND queued_at < $2::timestamptz", [docId, started]);
}

/** Told (vault id only) when a search row was written under a vault's key; see `setIndexChangedHook`. */
let indexChangedHook: ((vaultId: string) => void) | null = null;

/** The upkeep schedule (crypto/backfill.ts) listens here to top up the search index. */
export function setIndexChangedHook(fn: ((vaultId: string) => void) | null): void {
  indexChangedHook = fn;
}

/** A keyed vault's note or file search row changed (indexer, file text upload). */
export function searchRowWritten(vaultId: string): void {
  try {
    indexChangedHook?.(vaultId);
  } catch (err) {
    console.error("[indexer] change hook failed:", err);
  }
}

/** Told (vault id only) when a note was queued while a key is cached; see `setIndexDeferredHook`. */
let indexDeferredHook: ((vaultId: string) => void) | null = null;

/**
 * Registered by the crypto backfill (which imports this module, so the hook
 * runs the other way): a deferral that raced a key arrival kicks a drain.
 */
export function setIndexDeferredHook(fn: ((vaultId: string) => void) | null): void {
  indexDeferredHook = fn;
}

async function indexNoteRow(
  docId: string,
  note: { vault_id: string; title: string | null; rel_path: string },
  crypto: DocCrypto | undefined,
  db: Queryable,
): Promise<boolean> {
  // Postgres rejects NUL in `text`; a single such byte in one note used to fail
  // that note's indexing forever (see `pgText`).
  const live = liveDocLookup?.(note.vault_id, docId);
  const content = pgText(
    live ? live.getText(CONTENT_FIELD).toString() : await extractDocText(docId, db, crypto),
  );
  const title = pgText(note.title ?? relPathStem(note.rel_path));
  const links = parseWikilinks(content);
  // No vector any more: search ranks by the words (see NO_VECTOR).
  const vector = NO_VECTOR as number[];

  // The excerpts the scoped attachment list reads instead of `content` (#343).
  const heads = await cachedRefHeads(note.vault_id, db);

  if (crypto) {
    const tokens = sealedTokenSet(`${title ?? ""} ${content}`) ?? null;
    // Keyed: content and tokens go ONLY into the sealed `search_enc` (and the
    // tokens again into `search_score_enc`, what ranking opens). Both keep a
    // `vector` field, now an empty list, so rows of every age read alike.
    // The plaintext columns are not written, and never nulled here: an old row
    // keeps its stale plaintext until the separate null-out step (W3 rule).
    // The reference excerpt goes sealed into `ref_enc` (never `ref_text`): the
    // attachment rule opens it instead of the body (`permissions/sealed-refs.ts`).
    await db.query(
      `INSERT INTO note_index (doc_id, vault_id, title, updated_at, ref_heads, search_enc, search_score_enc, ref_enc)
       VALUES ($1, $2, $3, now(), $4::text[], $5, $6, $7)
       ON CONFLICT (doc_id) DO UPDATE
         SET vault_id = EXCLUDED.vault_id,
             title = EXCLUDED.title,
             updated_at = now(),
             ref_heads = EXCLUDED.ref_heads,
             search_enc = EXCLUDED.search_enc,
             search_score_enc = EXCLUDED.search_score_enc,
             ref_enc = EXCLUDED.ref_enc`,
      [
        docId,
        note.vault_id,
        title,
        heads,
        sealSearchRow(crypto, docId, { body: content, vector, tokens }),
        sealScoreRow(crypto, docId, { vector, tokens }),
        sealRefText(crypto, docId, refText(content, heads)),
      ],
    );
    searchRowWritten(note.vault_id);
  } else await db.query(
    `INSERT INTO note_index (doc_id, vault_id, title, content, vector, updated_at, ref_text, ref_heads, search_tokens)
     VALUES ($1, $2, $3, $4, $5::jsonb, now(), $6, $7::text[], $8)
     ON CONFLICT (doc_id) DO UPDATE
       SET vault_id = EXCLUDED.vault_id,
           title = EXCLUDED.title,
           content = EXCLUDED.content,
           vector = EXCLUDED.vector,
           updated_at = now(),
           ref_text = EXCLUDED.ref_text,
           ref_heads = EXCLUDED.ref_heads,
           search_tokens = EXCLUDED.search_tokens`,
    [
      docId,
      note.vault_id,
      title,
      content,
      JSON.stringify(vector),
      refText(content, heads),
      heads,
      // Same string the old SQL matched against: title, a space, the body.
      searchTokenSet(`${title ?? ""} ${content}`),
    ],
  );

  // Which attachments this note points at (migration 027). Derived from the
  // SAME text `note_index.content` was just written from, so the two can never
  // disagree about what the note says, and written here because this is the one
  // place that sees a note's markdown after every edit.
  // `announce`: a newly embedded drop the server already holds is news for
  // members who see it only through this note (see `announceGainedRefs`).
  await replaceBlobRefs(docId, note.vault_id, content, db, { announce: true });

  // Replace this doc's link edges: drop the ones it no longer has, add the new
  // ones. Two statements whatever the link count, and an edit that keeps its
  // links rewrites no row (it used to delete and re-insert every edge on every
  // index: millions of dead rows).
  const linkList = [...links];
  await db.query("DELETE FROM note_links WHERE from_doc = $1 AND NOT (to_title = ANY($2::text[]))", [
    docId,
    linkList,
  ]);
  if (linkList.length > 0) {
    await db.query(
      `INSERT INTO note_links (vault_id, from_doc, to_title)
       SELECT $1, $2, t FROM unnest($3::text[]) AS t
       ON CONFLICT (from_doc, to_title) DO UPDATE SET vault_id = EXCLUDED.vault_id
         WHERE note_links.vault_id IS DISTINCT FROM EXCLUDED.vault_id`,
      [note.vault_id, docId, linkList],
    );
  }
  return true;
}

/**
 * Schedule a debounced (re)index for a doc. Called from the sync server's store
 * hook — repeated calls within the window reset the timer so only the last one
 * fires. Errors are logged, never thrown (indexing must not break sync).
 */
export function scheduleIndex(docId: string, delayMs: number = DEBOUNCE_MS, given?: DocCrypto): void {
  const existing = pending.get(docId);
  if (existing) clearTimeout(existing.timer);
  // Keep the newest key: a keyless reschedule (trash restore) must not drop a
  // key an earlier write in the same window supplied.
  let crypto = existing?.crypto;
  if (given) {
    crypto?.key.fill(0);
    crypto = { vaultId: given.vaultId, key: Buffer.from(given.key), generation: given.generation };
  }
  const timer = setTimeout(() => {
    pending.delete(docId);
    void runIndex(docId, crypto);
  }, delayMs);
  // Don't keep the event loop alive just for a pending index.
  if (typeof timer.unref === "function") timer.unref();
  pending.set(docId, { timer, crypto });
  markEdited(docId);
}

/**
 * How many debounced runs index at once. An upload's notes all come due in the
 * same moment; run together they took every database connection there is, and
 * whoever opened or saved a note then waited behind the search index.
 */
const INDEX_PARALLEL = 4;
let indexRunning = 0;
const indexWaiting: Array<() => void> = [];

async function inIndexTurn<T>(fn: () => Promise<T>): Promise<T> {
  // A finished run hands its place straight to the next one waiting.
  if (indexRunning >= INDEX_PARALLEL) await new Promise<void>((resolve) => indexWaiting.push(resolve));
  else indexRunning++;
  try {
    return await fn();
  } finally {
    const next = indexWaiting.shift();
    if (next) next();
    else indexRunning--;
  }
}

function runIndex(docId: string, crypto: DocCrypto | undefined): Promise<void> {
  const run: Promise<void> = inIndexTurn(() => indexDoc(docId, defaultPool, crypto))
    .then(() => undefined)
    .catch((err) => {
      console.error(`[indexer] failed to index ${docId}:`, err);
    })
    .finally(() => {
      crypto?.key.fill(0);
      inFlight.delete(run);
      // This run cleared the note's row. An edit that arrived while it ran was
      // throttled by the mark this run just cleared, so write it down again now.
      markedAt.delete(docId);
      if (pending.has(docId)) markEdited(docId);
    });
  inFlight.add(run);
  return run;
}

/**
 * Run every pending debounced index NOW, and wait for it — plus any run whose
 * timer already fired and is still in flight.
 *
 * A test hook, and the reason the bulk `docs/batch` path may hand its docs to
 * {@link scheduleIndex} instead of awaiting {@link indexDoc} per item: search is
 * eventually consistent on that path, so a test that wants to observe
 * `note_index` after a batch push asks for the queue to be flushed rather than
 * forcing the request path to pay for a second CRDT load per doc.
 *
 * Sequential on purpose — the same shape the timers would have had, and it must
 * not open 100 pool connections at once. New work scheduled WHILE this runs is
 * not awaited (its own timer still fires), so callers that need a quiet point
 * flush after the writes have settled.
 */
export async function flushIndexQueue(): Promise<void> {
  const entries = [...pending.entries()];
  for (const [id, { timer }] of entries) {
    clearTimeout(timer);
    pending.delete(id);
  }
  for (const [id, { crypto }] of entries) await runIndex(id, crypto);
  await Promise.all([...inFlight]);
}

/**
 * Drop the derived index rows for a set of docs.
 *
 * note_index / note_links are a rebuildable cache derived from the canonical
 * Yjs state (migration 005), so deleting them loses nothing that a re-index
 * can't recompute. Doing so on delete matters twice over: note_index holds a
 * FULL PLAIN-TEXT COPY of the note body, so keeping it for a "deleted" note is
 * both unbounded table growth and a privacy problem.
 */
export async function purgeNoteIndex(
  docIds: string[],
  db: Queryable = defaultPool,
): Promise<void> {
  if (docIds.length === 0) return;
  // Their places in the column search index go with them (before the rows
  // that say which vault they are in): left there, a deleted note still
  // counted as a live entry, so the index never shrank and the "too many
  // replaced entries" rebuild never saw a folder delete.
  await db.query(
    `DELETE FROM search_col_docs d USING note_index x
      WHERE x.doc_id = ANY($1::text[]) AND d.vault_id = x.vault_id AND d.kind = 'note' AND d.doc_id = x.doc_id`,
    [docIds],
  );
  await db.query("DELETE FROM note_index WHERE doc_id = ANY($1::text[])", [docIds]);
  await db.query("DELETE FROM note_links WHERE from_doc = ANY($1::text[])", [docIds]);
  // What it embedded, recorded before the references go: the drops no live
  // note still uses are removed once the note is purged (attachment-cleanup).
  await queueAttachmentCleanup(docIds, db);
  // A deleted note references nothing. Leaving its rows would keep every
  // attachment it ever embedded permanently uncollectable — the exact shape of
  // leak `blob_refs` exists to close.
  await purgeBlobRefs(docIds, db);
}

// ── search ──────────────────────────────────────────────────────────────────

/**
 * One ranked search hit. This shape is the API contract of BOTH
 * `GET /api/vaults/:vaultId/search` and the MCP `search_notes` tool — don't
 * change it without changing them together.
 *
 * A hit is a NOTE (ranked from `note_index`, the Yjs body) or a FILE (ranked
 * from `blob_text`, the words a desktop extracted out of a docx/xlsx/pdf/…).
 * `kind` is how a caller tells them apart; `blobId` and `ext` are only on file
 * hits, and `docId` is null for the one kind of file that has no doc of its own
 * — a hash-named `attachments/` drop.
 */
/** Hits that share at least one word with the query. The ranking fills its k
 *  places from every candidate, so a short list of matches came back padded
 *  with unrelated notes at score 0. */
export function onlyMatches<T extends { score: number }>(hits: T[]): T[] {
  return hits.filter((h) => h.score > 0);
}

export interface NoteSearchHit {
  docId: string | null;
  title: string;
  relPath: string;
  score: number;
  kind: "note" | "file";
  /** File hits only: the blob whose text matched (fetch it via /api/blobs/:id). */
  blobId?: string;
  /** File hits only: lowercase extension without the dot, e.g. `xlsx`. */
  ext?: string;
}

/**
 * How many note_index rows to score per round trip. A row sends its vector and
 * token set (plaintext columns, or a compressed sealed score blob of ~1.5 KB),
 * so a batch is a few MB regardless of vault size. Note BODIES never leave
 * Postgres. Every batch re-sends the whole readable id list, so fewer, larger
 * batches: at 500, a 14k-note vault re-sent it 28 times per search.
 */
const SEARCH_BATCH = 2000;

/**
 * A row whose words (or text) are larger than this is not sent with its batch:
 * it is read alone when its turn comes. A batch is counted in rows, and a
 * batch of very long rows used to be held all at once.
 */
const SEARCH_INLINE_BYTES = 32 * 1024;
const fits = (expr: string) => `CASE WHEN octet_length(${expr}) <= ${SEARCH_INLINE_BYTES} THEN ${expr} END`;
const whole = (expr: string) => expr;

/**
 * What a row is scored from: its sealed word set, else its sealed text, else
 * (a plaintext row only) its word set, else its text. A sealed row keeps its
 * pre-keying copy until the null-out, and reading that for a result the sealed
 * branch never uses made every search slow.
 */
function scoredFrom(t: string, text: string, size: typeof whole): string {
  const plain = `${t}.search_enc IS NULL AND ${t}.search_score_enc IS NULL`;
  return `CASE WHEN ${t}.search_score_enc IS NULL THEN ${size(`${t}.search_enc`)} END AS search_enc,
          ${size(`${t}.search_score_enc`)} AS search_score_enc,
          CASE WHEN ${plain} THEN ${size(`${t}.search_tokens`)} END AS search_tokens,
          CASE WHEN ${plain} AND ${t}.search_tokens IS NULL AND ${size === whole ? "TRUE" : `octet_length(${t}.content) <= ${SEARCH_INLINE_BYTES}`}
               THEN ${text} END AS plain_text`;
}
/** True for a row `scoredFrom(…, fits)` held back. */
const heldBack = (t: string) =>
  `COALESCE(octet_length(${t}.search_score_enc), octet_length(${t}.search_enc), octet_length(${t}.search_tokens), octet_length(${t}.content), 0) > ${SEARCH_INLINE_BYTES}`;
interface ScoredFrom {
  search_enc: Buffer | null;
  search_score_enc: Buffer | null;
  search_tokens: string | null;
  plain_text: string | null;
}
const NOTE_TEXT = "coalesce(ni.title, '') || ' ' || ni.content";

/**
 * How many `blob_text` rows one query may score.
 *
 * Files are capped where notes are not, and the asymmetry is deliberate: a
 * note's body is a few KB and a `blob_text` row is up to a megabyte, so the
 * `position(token IN lower(content))` pass costs orders of magnitude more per
 * row. A vault with tens of thousands of indexed files would otherwise turn one
 * search into a full scan of all of them. Bodies still never leave Postgres.
 *
 * A keyed vault with a built column index (search-columns.ts) scores every
 * file it may see with no cap; this bounds only the row scan.
 */
const FILE_SEARCH_CAP = 2000;

/** Lowercase extension of a path, without the dot (`""` when there is none). */
function extOf(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/**
 * Rank the notes of one vault against a query, keeping peak memory bounded.
 *
 * The ranking rule is search-score.ts: exact query words found among the
 * note's words, weighted by its length the BM25 way, plus a small bonus for
 * query words found inside its words. A keyed vault scores through the column
 * index (search-columns.ts) when it has one; otherwise every candidate's row is
 * scored: rows walked in keyset-paginated batches ordered by doc_id, only a
 * `{docId, score}` pair retained per note, the stored word set read instead
 * of the body whenever there is one; titles and rel_paths are fetched
 * afterwards for the <= k winners only.
 *
 * `readableDocIds` is pushed into the query rather than filtered afterwards, so
 * notes the caller may not read are never scored (they'd be a content oracle).
 * The same rule governs the FILE pass — see `searchBlobText`.
 */
/** The most of a search query that is read; the rest is ignored. */
export const SEARCH_QUERY_MAX_CHARS = 1000;
/** The most distinct words of a query matched one by one. */
export const SEARCH_QUERY_MAX_TOKENS = 64;

export async function searchNoteIndex(opts: {
  vaultId: string;
  query: string;
  /** Max hits to return. Callers clamp this (search route <= 100, MCP <= 50). */
  k: number;
  /** A later page (search-pages.ts): only what comes after this place in the
   *  whole ranking, matches only. */
  after?: SearchPlace;
  /** Doc ids the caller may read — the candidate set. */
  readableDocIds: Iterable<string>;
  /**
   * Also rank the vault's FILES (`blob_text`). Default true. The one caller
   * that turns it off is MCP's `search_notes` with `includeFiles: false`.
   */
  includeFiles?: boolean;
  /**
   * Does the caller hold vault-wide read? It decides one thing and only one:
   * whether the hash-named `attachments/` blobs — which have no doc of their
   * own to resolve — are in the file candidate set. Mirrors
   * `permissions/http-gates.ts canReadAttachment`'s vault-wide branch, which is
   * the same answer the download route gives for those blobs. A scoped member
   * never scores them; running the LIKE-per-note reference test over a search's
   * whole candidate set is not something a request path can afford.
   */
  vaultWideReader?: boolean;
  /**
   * The caller's readable set is EVERY live note and file of the vault (it
   * holds `readsWholeVault`). The rows are then filtered by vault alone, never
   * by sending the whole id list (sorted again per search, and as long as the
   * vault). Same candidates: a whole-vault reader's set is
   * exactly the live notes plus the files rows.
   */
  everyLiveDoc?: boolean;
  /**
   * W3: the REQUEST's verified vault key for a keyed vault. A sealed row is
   * scored from its decrypted text/vector/tokens with the same formula; a
   * sealed row without a key throws {@link KeyRequiredError} (fail closed).
   */
  crypto?: DocCrypto;
  db?: Queryable;
  /** Filled with where the pass spent its time (ids and counts only), for the
   *  slow-search log line. Best effort: a pass shared with another caller
   *  fills the first caller's. */
  stats?: SearchStats;
}): Promise<NoteSearchHit[]> {
  if (opts.k <= 0) return [];
  const docIds = Array.from(opts.readableDocIds);
  const includeFiles = opts.includeFiles !== false;
  // No readable docs AND no vault-wide reach: nothing to score at all. (A
  // vault-wide reader with an empty note set can still match an attachment.)
  if (docIds.length === 0 && opts.everyLiveDoc !== true && !(includeFiles && opts.vaultWideReader)) return [];

  // A search is a few words. Each distinct word can cost one substring scan
  // per note not yet re-indexed, so a long query is cut before it is scored.
  const text = opts.query.slice(0, SEARCH_QUERY_MAX_CHARS);
  const query: PassQuery = {
    qTokens: Array.from(new Set(tokenize(text))).slice(0, SEARCH_QUERY_MAX_TOKENS),
    k: opts.k,
    after: opts.after,
  };
  const scope: PassScope = {
    db: opts.db ?? defaultPool,
    vaultId: opts.vaultId,
    docIds,
    includeFiles,
    vaultWideReader: opts.vaultWideReader === true,
    everyLiveDoc: opts.everyLiveDoc === true,
    crypto: opts.crypto,
    stats: opts.stats,
  };
  // A keyed vault's search decrypts every candidate row, so concurrent ones
  // share a pass (see `joinPass`). A plaintext vault scores in SQL and the
  // database, not this process, carries the load.
  if (!opts.crypto || opts.db) return (await searchPass(scope, [query]))[0];
  return joinPass(scope, query);
}

/** Where one search pass spent its time; counts and milliseconds only. */
export interface SearchStats {
  candidates: number;
  /** Notes scored from a search page (no row read). */
  fromPages: number;
  /** Notes scored from their own row (stale, unpaged or plaintext). */
  fromRows: number;
  /** Sealed rows whose whole body had to be fetched, one query each. */
  bodyFetches: number;
  pagesMs: number;
  notesMs: number;
  filesMs: number;
  /** Column index segments and parts opened (0 = not used). */
  columnSegments?: number;
  columnParts?: number;
  columnLaps?: Record<string, number>;
}

export function newSearchStats(): SearchStats {
  return { candidates: 0, fromPages: 0, fromRows: 0, bodyFetches: 0, pagesMs: 0, notesMs: 0, filesMs: 0 };
}

/** One query inside a search pass. */
interface PassQuery {
  qTokens: string[];
  k: number;
  after?: SearchPlace;
}

/** One kind's share of a query, for the column index. */
const forKind = (queries: PassQuery[], kind: "note" | "file") =>
  queries.map((q) => ({ qTokens: q.qTokens, k: q.k, after: kindBound(q.after, kind) }));

/** What every query in one pass shares: the vault, the readable set, the
 *  flags, and a verified key that stays live until the pass settles. */
interface PassScope {
  db: Queryable;
  vaultId: string;
  docIds: string[];
  includeFiles: boolean;
  vaultWideReader: boolean;
  everyLiveDoc: boolean;
  crypto?: DocCrypto;
  stats?: SearchStats;
}

interface PassWaiter {
  scope: PassScope;
  query: PassQuery;
  resolve: (hits: NoteSearchHit[]) => void;
  reject: (err: unknown) => void;
}

/** Queries one shared pass scores at most. Each adds only its own scoring per
 *  row; reading and opening the rows is paid once. */
const SEARCH_PASS_MAX = 8;

/** Waiting searches per pass key, present while that key has a pass running. */
const passQueues = new Map<string, PassWaiter[]>();

/**
 * Same vault, same key generation, same readable set, same flags: searches with
 * an equal key would read exactly the same rows, so they may share a pass.
 */
function passKey(scope: PassScope): string {
  const h = createHash("sha256");
  h.update(`${scope.vaultId}\0${scope.crypto?.generation ?? ""}\0${scope.includeFiles}\0${scope.vaultWideReader}\0`);
  if (scope.everyLiveDoc) h.update("\0every-live-doc\0");
  else for (const id of [...scope.docIds].sort()) h.update(`${id}\0`);
  return h.digest("base64");
}

/**
 * A keyed search joins whatever pass its key has queued. The first one starts
 * at once; searches arriving while a pass runs wait for the next, which scores
 * up to {@link SEARCH_PASS_MAX} of them over ONE read of the vault's rows. One
 * AI client sent 15 searches of a 14k-note vault at once and each took ~50 s,
 * every one fetching and opening every row (2026-11-02). Nothing outlives the
 * pass: no decrypted row is kept, and the readable set is still the caller's.
 */
function joinPass(scope: PassScope, query: PassQuery): Promise<NoteSearchHit[]> {
  const key = passKey(scope);
  return new Promise((resolve, reject) => {
    const waiter = { scope, query, resolve, reject };
    const queue = passQueues.get(key);
    if (queue) {
      queue.push(waiter);
      return;
    }
    const fresh = [waiter];
    passQueues.set(key, fresh);
    void drainPasses(key, fresh);
  });
}

async function drainPasses(key: string, queue: PassWaiter[]): Promise<void> {
  try {
    while (queue.length > 0) {
      // The batch is taken once a slot is free, so searches that arrived
      // during the wait ride along.
      await withPassSlot(async () => {
        const batch = queue.splice(0, SEARCH_PASS_MAX);
        try {
          // The first waiter's key is the one used: its caller zeroes it only
          // after its promise settles, which is after this pass.
          const results = await searchPass(batch[0].scope, batch.map((w) => w.query));
          batch.forEach((w, i) => w.resolve(results[i]));
        } catch (err) {
          for (const w of batch) w.reject(err);
        }
      });
    }
  } finally {
    passQueues.delete(key);
  }
}

/**
 * Keyed search passes running at once, server-wide. A pass is CPU work in this
 * process (opening and scoring rows); past this many, more of them only slow
 * every other request down. A pass waiting for a slot keeps collecting
 * searches of its own vault, so the wait is shared too.
 */
const SEARCH_PASSES_AT_ONCE = 2;
let passesRunning = 0;
const passSlotWaiters: Array<() => void> = [];

async function withPassSlot<T>(run: () => Promise<T>): Promise<T> {
  if (passesRunning < SEARCH_PASSES_AT_ONCE) passesRunning++;
  else await new Promise<void>((resolve) => passSlotWaiters.push(resolve));
  try {
    return await run();
  } finally {
    // Handed straight to the next waiter, so a newcomer cannot take it first.
    const next = passSlotWaiters.shift();
    if (next) next();
    else passesRunning--;
  }
}

/** Searches of one vault waiting for a pass (tests). */
export function pendingSearchPasses(): number {
  return passQueues.size;
}

/**
 * Score every query in `queries` over one read of the scope's rows. Each
 * query's result is exactly what it would get alone: same formula, same
 * candidates, same tie order.
 */
async function searchPass(scope: PassScope, queries: PassQuery[]): Promise<NoteSearchHit[][]> {
  const { db, docIds, crypto } = scope;

  // Phase 1: score every candidate, retaining only id + score per note.
  // Only each query's best k, ordered (score desc, then place in the doc_id
  // walk): exactly the first k of the old stable sort over every score.
  const scored = queries.map((q) => new TopK(q.k));

  /** Score the rows of `ids` (doc_id order), one `emit` per row per query. */
  /** `null` = every live note of the vault ({@link PassScope.everyLiveDoc}). */
  const scoreRows = async (ids: string[] | null, emit: (qi: number, docId: string, score: number) => void) => {
    // Opening and matching rows is synchronous work: other requests run between.
    const breathe = breather(1);
    let after = "";
    for (; ids === null || ids.length > 0; ) {
      const { rows } = await db.query<ScoredFrom & { doc_id: string; title: string | null; held_back: boolean }>(
        `SELECT ni.doc_id, ni.title, ${heldBack("ni")} AS held_back,
                ${scoredFrom("ni", NOTE_TEXT, fits)}
           FROM note_index ni
           JOIN notes n ON n.id = ni.doc_id AND n.deleted_at IS NULL
          WHERE ni.vault_id = $1
            AND ${ids === null ? "n.vault_id = $1 AND $2::text[] IS NULL" : "ni.doc_id = ANY($2::text[])"}
            AND ni.doc_id > $3
          ORDER BY ni.doc_id
          LIMIT $4`,
        [scope.vaultId, ids, after, SEARCH_BATCH],
      );
      if (rows.length === 0) break;
      for (const r of rows) {
        await breathe();
        if (r.held_back) {
          const { rows: one } = await db.query<ScoredFrom>(
            `SELECT ${scoredFrom("ni", NOTE_TEXT, whole)} FROM note_index ni WHERE ni.doc_id = $1`,
            [r.doc_id],
          );
          if (!one[0]) continue; // deleted meanwhile
          Object.assign(r, one[0]);
        }
        let words: WordSet | null = null;
        let searchEnc = r.search_enc;
        if (r.search_score_enc) {
          if (!crypto) throw new KeyRequiredError();
          const s = openScoreOrNull(crypto, r.doc_id, r.search_score_enc);
          if (s && typeof s.tokens === "string") words = wordSetOfTokens(s.tokens);
          else {
            // Unopenable, or no word set (a very long note): the full row.
            if (scope.stats) scope.stats.bodyFetches++;
            searchEnc = await fullSealedRow(db, r.doc_id);
          }
        }
        if (!words && searchEnc) {
          if (!crypto) throw new KeyRequiredError();
          const sealed = openSearchRow(crypto, r.doc_id, searchEnc);
          words = sealed.tokens !== null ? wordSetOfTokens(sealed.tokens) : wordSetOfText(`${r.title ?? ""} ${sealed.body}`);
        }
        if (!words) words = r.search_tokens !== null ? wordSetOfTokens(r.search_tokens) : wordSetOfText(r.plain_text ?? "");
        for (let qi = 0; qi < queries.length; qi++) emit(qi, r.doc_id, scoreWords(queries[qi].qTokens, words));
        // Read alone, let go alone.
        if (r.held_back) r.search_enc = r.search_score_enc = r.search_tokens = r.plain_text = null;
      }
      after = rows[rows.length - 1].doc_id;
      if (rows.length < SEARCH_BATCH) break;
    }
  };

  const st = scope.stats;
  if (st) st.candidates = docIds.length;
  let t0 = Date.now();
  const anyNotes = docIds.length > 0 || scope.everyLiveDoc;
  // The column index (search-columns.ts): reads only the posting blocks of the
  // query's words. Same scores and order; null = not built yet.
  let colHits: ColumnHit[][] | null = null;
  if (crypto && anyNotes) {
    const cs: ColumnStats = { segments: 0, parts: 0, own: 0, checked: 0, widened: 0 };
    colHits = await columnSearch({
      db: db as Queryable & { connect?: () => Promise<pg.PoolClient>; totalCount?: number },
      crypto,
      queries: forKind(queries, "note"),
      readable: scope.everyLiveDoc ? null : new Set(docIds),
      scoreOwn: (ids, emit) => scoreRows(ids, emit),
      stats: cs,
    });
    if (colHits && st) {
      st.fromRows = cs.own;
      st.columnSegments = cs.segments;
      st.columnParts = cs.parts;
      st.columnLaps = cs.laps;
    }
  }
  if (st) st.pagesMs = Date.now() - t0;
  t0 = Date.now();
  if (colHits) {
    // Already in final order: the place in the list is the tie order.
    colHits.forEach((hits, qi) => hits.forEach((h, i) => scored[qi].offer(h.docId, h.score, i)));
  } else if (anyNotes) {
    let pos = -1;
    let last: string | null = null;
    const bounds = queries.map((q) => kindBound(q.after, "note"));
    // Equal to a later page's starting score: their ids decide, at the end.
    const tied = queries.map(() => new Map<string, number>());
    await scoreRows(scope.everyLiveDoc ? null : docIds, (qi, docId, score) => {
      // A row's emits are contiguous (scoreRows finishes a row before the next).
      if (docId !== last) {
        pos++;
        last = docId;
      }
      const b = bounds[qi];
      const past = b ? isPast(b, score) : true;
      if (past === null) tied[qi].set(docId, pos);
      else if (past) scored[qi].offer(docId, score, pos);
    });
    for (const [qi, at] of tied.entries()) {
      if (at.size === 0) continue;
      const b = bounds[qi]!;
      for (const id of (await pastBound(db, b, new Map([...at.keys()].map((id) => [id, b.score])))).keys()) {
        scored[qi].offer(id, b.score, at.get(id)!);
      }
    }
    if (st) st.fromRows = docIds.length;
  }

  if (st) st.notesMs = Date.now() - t0;
  t0 = Date.now();
  const fileHits = scope.includeFiles
    ? await searchBlobText(scope, queries)
    : queries.map(() => [] as NoteSearchHit[]);
  if (st) st.filesMs = Date.now() - t0;

  // Stable sort over doc_id-ordered input, so equal scores keep a deterministic
  // order (the previous version left ties at the database's arbitrary order).
  const tops = scored.map((s) => s.list());
  const winners = Array.from(new Set(tops.flat().map((t) => t.docId)));

  // Phase 2: fetch the display fields for the winners only.
  const meta = new Map<string, { title: string | null; rel_path: string }>();
  if (winners.length > 0) {
    const { rows: metaRows } = await db.query<{
      doc_id: string;
      title: string | null;
      rel_path: string;
    }>(
      `SELECT ni.doc_id, ni.title, n.rel_path
         FROM note_index ni
         JOIN notes n ON n.id = ni.doc_id AND n.deleted_at IS NULL
        WHERE ni.doc_id = ANY($1::text[])`,
      [winners],
    );
    for (const r of metaRows) meta.set(r.doc_id, r);
  }

  return queries.map((q, qi) => {
    const top = tops[qi];
    if (top.length === 0) return fileHits[qi].slice(0, q.k);
    const hits: NoteSearchHit[] = [];
    for (const t of top) {
      const m = meta.get(t.docId);
      if (!m) continue; // deleted between the two phases
      hits.push({
        docId: t.docId,
        title: m.title ?? relPathStem(m.rel_path),
        relPath: m.rel_path,
        score: t.score,
        kind: "note",
      });
    }
    if (fileHits[qi].length === 0) return hits;

    // One ranking, two sources. Notes win a TIE rather than being nudged by a
    // magic penalty term: the scores are comparable (same embedder, same keyword
    // boost), so the only place the two kinds need separating is where they are
    // equal — and there the note, whose text a person actually wrote, is the
    // better answer.
    return [...hits, ...fileHits[qi]]
      .sort((a, b) => b.score - a.score || (a.kind === b.kind ? 0 : a.kind === "note" ? -1 : 1))
      .slice(0, q.k);
  });
}

/** A score blob opened, or null when it cannot be (search then opens the full row). */
function openScoreOrNull(crypto: DocCrypto, docId: string, sealed: Buffer): SealedScoreRow | null {
  try {
    return openScoreRow(crypto, docId, sealed);
  } catch {
    return null;
  }
}

async function fullSealedRow(db: Queryable, docId: string): Promise<Buffer | null> {
  const { rows } = await db.query<{ search_enc: Buffer | null }>(
    "SELECT search_enc FROM note_index WHERE doc_id = $1",
    [docId],
  );
  return rows[0]?.search_enc ?? null;
}

/** The pre-068 SQL rule in app memory: query tokens found as substrings of lower(text). */
function legacySubstringCount(qTokens: string[], text: string): number {
  const hay = text.toLowerCase();
  let n = 0;
  for (const t of qTokens) if (hay.includes(t)) n++;
  return n;
}

/**
 * The FILE half of {@link searchNoteIndex}: rank `blob_text` the same way.
 *
 * Same embedder, same keyword boost, same "bodies stay in Postgres" shape as
 * the note pass — `position(token IN lower(content))` is computed in SQL and
 * only a blob id, a vector and a small integer come back.
 *
 * VISIBILITY IS THE POINT, so it is in the WHERE clause and not a filter after
 * the fact. Two kinds of file, matching the two branches of
 * `canReadAttachment`:
 *
 *   · a registered tree file — `blobs.doc_id` (the live column, not the
 *     denormalised copy, so a blob that adopted its doc after its text was
 *     stored is still found) must be in the caller's readable set;
 *   · an `attachments/` drop with no doc — only for a vault-wide reader.
 *
 * Everything else is never scored, which is what keeps an unreadable file's
 * contents from influencing the ranking of a readable one (a content oracle:
 * "your query scored higher when I added a word that only appears in a file you
 * cannot see" is a slow read of that file).
 */
async function searchBlobText(scope: PassScope, queries: PassQuery[]): Promise<NoteSearchHit[][]> {
  const { db, crypto } = scope;
  const fullRows = (only: string[] | null) => db.query<ScoredFrom & {
    held_back: boolean;
    blob_id: string;
    doc_id: string | null;
    rel_path: string | null;
    filename: string | null;
    current_path: string | null;
  }>(
    `SELECT bt.blob_id,
            ${heldBack("bt")} AS held_back,
            ${scoredFrom("bt", "bt.content", fits)},
            b.doc_id,
            b.rel_path,
            b.filename,
            f.path AS current_path
       FROM blob_text bt
       JOIN blobs b ON b.id = bt.blob_id AND b.status = 'ready'
       LEFT JOIN files f ON f.id = b.doc_id AND f.vault_id = b.vault_id
      WHERE bt.vault_id = $1
        AND (
          (b.doc_id IS NOT NULL AND ${
            scope.everyLiveDoc
              ? `$2::text[] IS NULL AND (f.id IS NOT NULL OR EXISTS (
                  SELECT 1 FROM notes nx WHERE nx.id = b.doc_id AND nx.vault_id = $1 AND nx.deleted_at IS NULL))`
              : "b.doc_id = ANY($2::text[])"
          })
          OR (b.doc_id IS NULL AND $3::boolean AND NOT ${AWAITING_REMOVAL("b")} AND NOT ${SUPERSEDED("b")})
        )
        AND ($5::text[] IS NULL OR bt.blob_id = ANY($5::text[]))
      ORDER BY bt.blob_id
      LIMIT $4`,
    [scope.vaultId, scope.everyLiveDoc ? null : scope.docIds, scope.vaultWideReader, FILE_SEARCH_CAP, only],
  );
  type FileRow = Awaited<ReturnType<typeof fullRows>>["rows"][number];

  // Scoring reads the upload path (`b.rel_path`, what the index was built
  // from); the hit names the file where it is NOW (its `files` row), or a
  // renamed or moved file was reported under its old name.
  const hitOf = (r: { blob_id: string; doc_id: string | null; rel_path: string | null; filename: string | null; current_path?: string | null }, score: number) => {
    const relPath = r.current_path ?? r.rel_path ?? "";
    return {
      docId: r.doc_id,
      blobId: r.blob_id,
      relPath,
      title: r.current_path ? (r.current_path.split("/").pop() ?? r.current_path) : (r.filename ?? (relPath ? (relPath.split("/").pop() ?? relPath) : r.blob_id)),
      ext: extOf(relPath),
      score,
      kind: "file" as const,
    } as NoteSearchHit;
  };
  /** A file's words (search-score.ts): its upload path's and its text's. */
  const wordsOfFile = async (row: FileRow): Promise<WordSet> => {
    let r = row;
    if (row.held_back) {
      const { rows: one } = await db.query<ScoredFrom>(
        `SELECT ${scoredFrom("bt", "bt.content", whole)} FROM blob_text bt WHERE bt.blob_id = $1`,
        [row.blob_id],
      );
      r = { ...row, ...(one[0] ?? {}) };
    }
    let text: WordSet | null = null;
    let searchEnc = r.search_enc;
    if (r.search_score_enc) {
      if (!crypto) throw new KeyRequiredError();
      let s: SealedScoreRow | null = null;
      try {
        s = openBlobScoreRow(crypto, r.blob_id, r.search_score_enc);
      } catch {
        s = null;
      }
      if (s && typeof s.tokens === "string") text = wordSetOfTokens(s.tokens);
      else searchEnc = await fullBlobTextRow(db, r.blob_id);
    }
    if (!text && searchEnc) {
      if (!crypto) throw new KeyRequiredError();
      const sealed = openBlobTextRow(crypto, r.blob_id, searchEnc);
      text = sealed.tokens !== null ? wordSetOfTokens(sealed.tokens) : wordSetOfText(sealed.body);
    }
    if (!text) text = r.search_tokens !== null ? wordSetOfTokens(r.search_tokens) : wordSetOfText(r.plain_text ?? "");
    return fileWordSet(r.rel_path ?? "", text);
  };
  const breathe = breather(1);
  const scoreFileRow = async (r: FileRow, emit: (qi: number, hit: NoteSearchHit) => void) => {
    await breathe();
    const words = await wordsOfFile(r);
    for (let qi = 0; qi < queries.length; qi++) emit(qi, hitOf(r, scoreWords(queries[qi].qTokens, words)));
  };

  // Keyed: the file column index (search-columns.ts). Every file the reader
  // may see is a candidate (the row scan below stops at FILE_SEARCH_CAP),
  // with the same scores and order; null = not built yet.
  if (crypto) {
    const col = await columnSearch({
      kind: "file",
      db: db as Queryable & { connect?: () => Promise<pg.PoolClient>; totalCount?: number },
      crypto,
      queries: forKind(queries, "file"),
      readable: null,
      files: { docIds: scope.everyLiveDoc ? null : scope.docIds, wide: scope.vaultWideReader },
      scoreOwn: async (ids, emit) => {
        for (let i = 0; i < ids.length; i += FILE_SEARCH_CAP) {
          const { rows } = await fullRows(ids.slice(i, i + FILE_SEARCH_CAP));
          for (const r of rows) await scoreFileRow(r, (qi, hit) => emit(qi, r.blob_id, hit.score));
        }
      },
    });
    if (col) {
      const winners = Array.from(new Set(col.flat().map((h) => h.docId)));
      const meta = new Map<string, { blob_id: string; doc_id: string | null; rel_path: string | null; filename: string | null; current_path: string | null }>();
      if (winners.length > 0) {
        const { rows } = await db.query<{ blob_id: string; doc_id: string | null; rel_path: string | null; filename: string | null; current_path: string | null }>(
          `SELECT b.id AS blob_id, b.doc_id, b.rel_path, b.filename, f.path AS current_path
             FROM blobs b LEFT JOIN files f ON f.id = b.doc_id AND f.vault_id = b.vault_id
            WHERE b.id = ANY($1::text[])`,
          [winners],
        );
        for (const r of rows) meta.set(r.blob_id, r);
      }
      return col.map((hits) => hits.flatMap((h) => {
        const m = meta.get(h.docId);
        return m ? [hitOf(m, h.score)] : [];
      }));
    }
  }

  const scored: NoteSearchHit[][] = queries.map(() => []);
  const { rows } = await fullRows(null);
  for (const r of rows) {
    await scoreFileRow(r, (qi, hit) => scored[qi].push(hit));
  }
  const out: NoteSearchHit[][] = [];
  for (const [qi, s] of scored.entries()) {
    const past = await pastBound(db, kindBound(queries[qi].after, "file"), new Map(s.map((h) => [h.blobId!, h.score])));
    out.push(s.filter((h) => past.has(h.blobId!)).sort((a, b) => b.score - a.score).slice(0, queries[qi].k));
  }
  return out;
}

async function fullBlobTextRow(db: Queryable, blobId: string): Promise<Buffer | null> {
  const { rows } = await db.query<{ search_enc: Buffer | null }>(
    "SELECT search_enc FROM blob_text WHERE blob_id = $1",
    [blobId],
  );
  return rows[0]?.search_enc ?? null;
}

/** Filename stem of a rel_path, used as a fallback title. */
function relPathStem(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  return base.replace(/\.[^.]+$/, "");
}
