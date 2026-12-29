/**
 * Blob lifecycle sweeps.
 *
 * THREE of them, on one timer:
 *
 *   1. **pending** (always on) — abandoned uploads, below.
 *   2. **deletion queue** (always on) — objects whose `blobs` row is already
 *      gone. Migration 027's `AFTER DELETE` trigger queues them, because a
 *      vault cascade and an org delete remove rows without running a line of
 *      application code; this is the only place that knows the bytes survived
 *      and has a store to remove them with.
 *   3. **orphan** (OPT-IN, `BLOB_GC_ENABLED`) — a stored attachment no note
 *      references any more. The only sweep that deletes something a user made,
 *      and therefore the only one wrapped in guards rather than just a TTL.
 *
 * The pending sweep, and why it has to exist at all: `intent` made abandoned
 * uploads possible. Before it, every `blobs` row
 * was created and filled in a single request, so a row existing meant its bytes
 * existed. Now a row is created BEFORE a byte moves, and a client that quits
 * between `intent` and `complete` leaves behind:
 *
 *   · a `pending` row holding the (vault, sha256) DEDUPE SLOT — which is the
 *     real damage, because a later upload of that same content is handed the
 *     abandoned blob id instead of starting a fresh upload;
 *   · possibly an object at its key (the PUT landed, `complete` never ran);
 *   · possibly a multipart upload whose parts the bucket bills for until they
 *     are aborted (S3 and R2 both keep them indefinitely).
 *
 * So the sweep deletes the row and, best-effort first, the bytes.
 *
 * Scheduling: there is no scheduler in this process, so it is an `unref()`ed
 * interval — a timer that never holds the process open — and every tick runs
 * under a Postgres advisory lock so N instances behind a load balancer do not
 * all sweep the same rows. Same pattern as `versions/checkpoints.ts`.
 */
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { claimJobRun, releaseJobRun } from "../jobs/job-runs.js";
import {
  BLOB_GC_ENABLED,
  BLOB_GC_INTERVAL_MS,
  BLOB_GC_MAX_DELETES_PER_RUN,
  BLOB_GC_ORPHAN_DAYS,
  BLOB_PENDING_LARGE_MAX_DAYS,
  BLOB_PENDING_LARGE_TTL_MINUTES,
  BLOB_PENDING_TTL_MINUTES,
  s3Config,
} from "./config.js";
import { rebuildBlobRefs } from "./refs.js";
import { refsAreCurrent } from "./attachment-cleanup.js";
import { BlobStoreError, resolveStoreForRow, storageKeyForRow, type StorageRow } from "./store.js";

/** Rows removed in one tick, so a backlog drains over several ticks instead of
 *  holding a connection (and an advisory lock) for minutes. */
const SWEEP_BATCH = 200;

/** The size from which an upload goes in parts, and so can be picked up again. */
function largeUploadBytes(): string {
  return String(s3Config()?.multipartThresholdBytes ?? Number.MAX_SAFE_INTEGER);
}

/**
 * When a pending upload may be collected: `$1` minutes after its last news and
 * a day after it began (a hard cap no re-intent can push back), or for one in
 * parts (`$3` bytes and up) a day after its last news and a week in all.
 */
const PENDING_ENDS_SQL = `(CASE WHEN size >= $3::bigint AND storage_provider = 's3'
    THEN least(updated_at + interval '${BLOB_PENDING_LARGE_TTL_MINUTES} minutes', created_at + interval '${BLOB_PENDING_LARGE_MAX_DAYS} days')
    ELSE least(updated_at + ($1 || ' minutes')::interval, created_at + interval '24 hours') END)`;

interface PendingRow extends StorageRow {
  id: string;
  storage_provider: string | null;
  storage_key: string | null;
}

/**
 * One sweep. Returns how many rows were removed.
 *
 * Exported for the tests, and deliberately callable on demand: an operator
 * cleaning up after an incident should not have to wait for a timer.
 *
 * `pg_try_advisory_xact_lock` — TRY, not wait: a second instance whose tick
 * lands during this one skips its turn rather than queueing behind it. The lock
 * is transaction-scoped, so it is released by COMMIT/ROLLBACK even if the
 * process dies mid-sweep.
 */
export async function sweepPendingOnce(pool: pg.Pool = defaultPool): Promise<number> {
  const client = await pool.connect();
  let rows: PendingRow[] = [];
  try {
    await client.query("BEGIN");
    const lock = await client.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok",
      ["blob-gc"],
    );
    if (!lock.rows[0]?.ok) {
      await client.query("ROLLBACK");
      return 0;
    }
    // `updated_at`, not `created_at`: `intent` refreshes it every time a client
    // re-asks for a presign on the same pending row, so a long upload that is
    // being retried is NOT collected out from under the client that is still
    // working on it. (The partial index is on `created_at`; this scan is over
    // the pending rows either way, and there are normally none.)
    //
    // The rows are deleted HERE, inside the lock, and their objects are removed
    // afterwards. The other order would be worse: an object deleted for a row
    // that then survives a rollback is a `ready`-looking blob with no bytes,
    // whereas an object left behind by a deleted row is an orphan, which is
    // exactly what PR 2c's orphan sweep is for.
    const deleted = await client.query<PendingRow>(
      `DELETE FROM blobs
         WHERE id IN (
           SELECT id FROM blobs
            WHERE status = 'pending'
              AND now() > ${PENDING_ENDS_SQL}
            ORDER BY updated_at
            LIMIT $2
         )
         RETURNING id, storage_provider, storage_key`,
      [String(BLOB_PENDING_TTL_MINUTES), SWEEP_BATCH, largeUploadBytes()],
    );
    rows = deleted.rows;
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  for (const row of rows) {
    // Best-effort, one row at a time, never fatal: the row is already gone, and
    // a bucket that is briefly unreachable must not stop the sweep (or crash
    // the interval, which has no supervisor).
    try {
      const store = await resolveStoreForRow(row);
      const key = storageKeyForRow(row);
      // Aborts first: a multipart upload and a finished object are mutually
      // exclusive, and there is nowhere to record which one this row got to.
      await store.abortMultipartsForKey(key).catch(() => {});
      // The swept row held the (vault, sha256) dedupe slot, so the most likely
      // next event is someone re-uploading exactly these bytes — onto exactly
      // this key. Never delete an object a live row is standing on.
      if (await objectStillReferenced(pool, row.storage_provider, key)) {
        console.log(
          `[blob-gc] kept the bytes of swept pending blob ${row.id}: a live blobs row still points at ${key}.`,
        );
        continue;
      }
      await store.delete(key);
    } catch (err) {
      console.warn(`[blob-gc] could not remove bytes for swept blob ${row.id}:`, err);
    }
  }
  return rows.length;
}

/**
 * Is a LIVE `blobs` row still standing on this object?
 *
 * Object keys are content-addressed and deterministic (`keys.ts`:
 * `vaults/<vaultId>/<sha256>`), so "the row that owned this key is gone" is NOT
 * the same as "these bytes are unreferenced". Delete a file and re-upload the
 * same content into the same vault inside the drain window (a tick is 15 min,
 * and a failing row backs off up to ~64 more) and the queued key now addresses
 * the NEW, `ready` row's object — removing it leaves a row whose downloads 404
 * forever, because the desktop's diff sees the row and never re-uploads.
 *
 * Asked immediately before every `store.delete`, never once at claim time: the
 * re-upload is exactly the thing that can happen in between.
 */
export async function objectStillReferenced(
  db: Pick<pg.Pool, "query">,
  provider: string | null | undefined,
  storageKey: string,
  /** A row that does not count (the one whose own upload is being dropped). */
  exceptBlobId: string | null = null,
): Promise<boolean> {
  // A vault checkpoint that pins these bytes (migration 047) counts as a live
  // reference too: a deleted file's object is RETIRED while a checkpoint can
  // still restore it, and re-queued by the pin trigger once the last such
  // checkpoint is pruned.
  const { rows } = await db.query<{ live: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM blobs
        WHERE storage_key = $1
          AND lower(coalesce(storage_provider, 'postgres')) = lower($2)
          AND ($3::text IS NULL OR id <> $3)
     ) OR EXISTS (
       SELECT 1 FROM vault_checkpoint_blobs
        WHERE storage_key = $1
          AND lower(storage_provider) = lower($2)
     ) AS live`,
    [storageKey, provider ?? "postgres", exceptBlobId],
  );
  return rows[0]?.live === true;
}

// ── the deletion queue ─────────────────────────────────────────────────────

/** Queue rows claimed per tick. Small: each one is a round trip to an object
 *  store, and a backlog drains over several ticks rather than holding one. */
const DELETION_BATCH = 100;

/** After this many failures a row is left alone with its `last_error` for an
 *  operator to look at. Ten failures spread over the backoff below is the best
 *  part of a day of trying; past that the problem is not transient. */
const MAX_DELETION_ATTEMPTS = 10;

interface DeletionRow {
  id: string;
  provider: string;
  storage_key: string;
  attempts: number;
}

/**
 * Drain the object-deletion queue once. Returns how many objects were removed.
 *
 * Always on, whatever `BLOB_GC_ENABLED` says: this deletes bytes whose row is
 * ALREADY gone, on the instruction of a delete that has already committed. It
 * is the opposite of the orphan sweep's judgement call.
 *
 * The lock is held only across the CLAIM, not across the network work. Bumping
 * `last_attempt_at` as rows are claimed doubles as a lease — the backoff filter
 * below then hides them from every other instance's tick — so the transaction
 * commits in milliseconds instead of being held open for a hundred round trips
 * to a bucket.
 */
export async function drainBlobDeletionsOnce(pool: pg.Pool = defaultPool): Promise<number> {
  const client = await pool.connect();
  let rows: DeletionRow[] = [];
  try {
    await client.query("BEGIN");
    const lock = await client.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok",
      ["blob-gc-deletions"],
    );
    if (!lock.rows[0]?.ok) {
      await client.query("ROLLBACK");
      return 0;
    }
    // Exponential backoff measured from the last attempt: 30s, 60s, 2m, … up to
    // ~64 minutes, so a bucket that is down for an hour is retried a handful of
    // times rather than hammered every tick.
    const claimed = await client.query<DeletionRow>(
      `UPDATE blob_deletions
          SET last_attempt_at = now()
        WHERE id IN (
          SELECT id FROM blob_deletions
           WHERE attempts < $1
             AND (
               last_attempt_at IS NULL
               OR last_attempt_at < now()
                  - make_interval(secs => 30 * power(2, least(attempts, 7))::int)
             )
           ORDER BY id
           LIMIT $2
        )
        RETURNING id, provider, storage_key, attempts`,
      [MAX_DELETION_ATTEMPTS, DELETION_BATCH],
    );
    rows = claimed.rows;
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  let removed = 0;
  for (const row of rows) {
    try {
      // The row carries its own provider, exactly like a `blobs` row does, so a
      // queue filled while the server was on S3 still drains after an operator
      // flips new writes back to Postgres.
      const store = await resolveStoreForRow({
        id: `blob_deletions:${row.id}`,
        storage_provider: row.provider,
        storage_key: row.storage_key,
      });
      // Aborts first: a key may hold an unfinished multipart upload instead of
      // an object, and only one of the two can be true.
      await store.abortMultipartsForKey(row.storage_key).catch(() => {});
      // A queued key can have been re-claimed since the delete that queued it
      // (see `objectStillReferenced`). Dropping the QUEUE row and keeping the
      // object is right: the bytes are in use, and if that row is deleted later
      // the trigger queues them again.
      if (await objectStillReferenced(pool, row.provider, row.storage_key)) {
        console.log(
          `[blob-gc] discarding deletion ${row.id}: a live blobs row now points at ${row.provider}:${row.storage_key}.`,
        );
        await pool.query("DELETE FROM blob_deletions WHERE id = $1", [row.id]);
        continue;
      }
      await store.delete(row.storage_key);
      await pool.query("DELETE FROM blob_deletions WHERE id = $1", [row.id]);
      removed++;
    } catch (err) {
      // A provider this build cannot talk to is not a failed attempt — it is a
      // deployment that has not been given the bucket yet, and counting it
      // would burn the row's ten tries against a configuration problem. The
      // lease expires and it is picked up again once the config arrives.
      if (err instanceof BlobStoreError && err.code === "storage_unavailable") {
        console.warn(
          `[blob-gc] deletion ${row.id} needs \`${row.provider}\`, which this server has no configuration for; leaving it queued.`,
        );
        continue;
      }
      const attempts = row.attempts + 1;
      await pool
        .query(
          "UPDATE blob_deletions SET attempts = $2, last_error = $3 WHERE id = $1",
          [row.id, attempts, String((err as Error)?.message ?? err).slice(0, 500)],
        )
        .catch(() => {});
      if (attempts >= MAX_DELETION_ATTEMPTS) {
        // Left in the table on purpose. The object is still there and still
        // being billed, and a row with a `last_error` is the only record of it;
        // deleting the row would lose the leak AND the reason for it.
        console.error(
          `[blob-gc] giving up on deleting ${row.provider}:${row.storage_key} after ${attempts} attempts:`,
          err,
        );
      } else {
        console.warn(`[blob-gc] deletion ${row.id} failed (attempt ${attempts}):`, err);
      }
    }
  }
  return removed;
}

// ── the orphan sweep ───────────────────────────────────────────────────────

interface OrphanRow {
  id: string;
  vault_id: string;
  rel_path: string | null;
  size: string | number | null;
}

/**
 * Delete stored attachments that no note references any more. Returns how many
 * rows were removed (their objects go through the deletion queue above).
 *
 * The guards, and what each one is defending against:
 *
 *   · **`BLOB_GC_ENABLED`** — off by default. Everything below is a reason this
 *     sweep can be wrong; the switch is the admission that they might not be
 *     enough.
 *   · **age** (`BLOB_GC_ORPHAN_DAYS`) — an attachment is uploaded before the
 *     note embedding it is written, and that note may be indexed days later
 *     (an offline device). Young blobs are not orphans, they are in flight.
 *   · **a vault with no `note_index` rows is skipped** — an unindexed vault
 *     says nothing references anything, which is not the same as nothing
 *     referencing anything.
 *   · **a vault with notes but no `blob_refs` is rebuilt, then re-asked** —
 *     this table is new, so every vault indexed by an older build is in exactly
 *     that state, and it is indistinguishable from "genuinely references
 *     nothing" without asking the note text again.
 *   · **`rel_path IS NULL` is never collected** — a blob with no path cannot be
 *     referenced BY path, so the evidence that it is unused is missing rather
 *     than negative.
 *   · **`doc_id IS NOT NULL` is never collected** — a doc-backed blob IS a
 *     registered tree file, not an attachment, and `blob_refs` only ever holds
 *     `attachments/…` paths (`refs.ts` returns early on anything else). So every
 *     tree file is an "orphan" by construction and this sweep, once enabled,
 *     would delete the bytes of every PDF in the vault. A tree file's lifetime is
 *     `DELETE /api/files/:id`, never a TTL.
 *   · **`BLOB_GC_MAX_DELETES_PER_RUN`** — the blast radius if all of the above
 *     is somehow still wrong.
 *
 * Every deletion is logged with its id, vault, path and size, because the only
 * thing worse than deleting the wrong file is not being able to say which.
 */
export async function sweepOrphansOnce(
  pool: pg.Pool = defaultPool,
  opts: { enabled?: boolean; orphanDays?: number; maxDeletes?: number } = {},
): Promise<number> {
  const enabled = opts.enabled ?? BLOB_GC_ENABLED;
  if (!enabled) return 0;
  const orphanDays = opts.orphanDays ?? BLOB_GC_ORPHAN_DAYS;
  const maxDeletes = opts.maxDeletes ?? BLOB_GC_MAX_DELETES_PER_RUN;
  if (maxDeletes <= 0) return 0;

  const client = await pool.connect();
  try {
    // One transaction around the whole sweep. `pg_try_advisory_xact_lock`
    // outside an explicit transaction would be released by the very statement
    // that took it, and there is no network work here to keep it short for —
    // every step is a query, and the object deletions happen later, through the
    // queue the DELETEs below fill.
    await client.query("BEGIN");
    const lock = await client.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok",
      ["blob-gc-orphans"],
    );
    if (!lock.rows[0]?.ok) {
      await client.query("ROLLBACK");
      return 0;
    }

    // Only vaults that HAVE a candidate are considered, so the per-vault guards
    // below are paid for once per vault that might lose something rather than
    // once per vault in the database.
    const { rows: vaults } = await client.query<{ vault_id: string }>(
      `SELECT DISTINCT b.vault_id
         FROM blobs b
        WHERE b.status = 'ready'
          AND b.vault_id IS NOT NULL
          AND b.rel_path IS NOT NULL
          AND b.doc_id IS NULL
          AND b.created_at < now() - ($1 || ' days')::interval`,
      [String(orphanDays)],
    );

    let deleted = 0;
    for (const { vault_id: vaultId } of vaults) {
      if (deleted >= maxDeletes) break;

      const { rows: counts } = await client.query<{ notes: number; refs: number }>(
        `SELECT (SELECT count(*) FROM note_index WHERE vault_id = $1)::int AS notes,
                (SELECT count(*) FROM blob_refs  WHERE vault_id = $1)::int AS refs`,
        [vaultId],
      );
      const notes = counts[0]?.notes ?? 0;
      let refs = counts[0]?.refs ?? 0;
      if (notes === 0) {
        console.warn(
          `[blob-gc] vault ${vaultId} has no indexed notes; skipping its attachments rather than calling them orphans.`,
        );
        continue;
      }
      // The same bar the purge cleanup sets (`refsAreCurrent`): references cut
      // by an older extractor, a re-index still queued or an edit not yet
      // indexed may miss an embed, and this deletes on their word.
      if (!(await refsAreCurrent(vaultId, client))) {
        console.warn(`[blob-gc] vault ${vaultId} references are not current yet; skipping its attachments this run.`);
        continue;
      }
      if (refs === 0) {
        // Indexed notes, no references: either the notes genuinely embed
        // nothing, or this vault was indexed by a build with no `blob_refs`.
        // Rebuild from the note text and ask again — the only way to tell.
        const rebuilt = await rebuildBlobRefs(vaultId, client);
        const { rows: after } = await client.query<{ refs: number }>(
          "SELECT count(*)::int AS refs FROM blob_refs WHERE vault_id = $1",
          [vaultId],
        );
        refs = after[0]?.refs ?? 0;
        console.log(
          `[blob-gc] vault ${vaultId} had no blob_refs; rebuilt from ${rebuilt} note(s) → ${refs} reference(s).`,
        );
      }

      const { rows: orphans } = await client.query<OrphanRow>(
        `SELECT b.id, b.vault_id, b.rel_path, b.size
           FROM blobs b
          WHERE b.vault_id = $1
            AND b.status = 'ready'
            AND b.rel_path IS NOT NULL
            AND b.doc_id IS NULL
            AND b.created_at < now() - ($2 || ' days')::interval
            AND NOT EXISTS (
              SELECT 1 FROM blob_refs r
               WHERE r.vault_id = b.vault_id AND r.rel_path = lower(b.rel_path)
            )
          ORDER BY b.created_at
          LIMIT $3`,
        [vaultId, String(orphanDays), maxDeletes - deleted],
      );

      for (const orphan of orphans) {
        // One row at a time, so the log line and the deletion cannot disagree.
        // The AFTER DELETE trigger queues the object; nothing here needs to
        // know whether this vault's bytes live in Postgres or a bucket.
        await client.query("DELETE FROM blobs WHERE id = $1", [orphan.id]);
        deleted++;
        console.log(
          `[blob-gc] orphan removed: blob=${orphan.id} vault=${orphan.vault_id} size=${Number(orphan.size ?? 0)}`,
        );
      }
    }
    await client.query("COMMIT");
    return deleted;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ── when the sweeps run ────────────────────────────────────────────────────
//
// By what happened, not by the clock: a delete queues its objects and asks
// for a drain; an upload intent asks for a look once its pending row could
// have been abandoned. A drain or sweep that leaves work behind books the
// next run for when that work is due (the queue's own retry backoff, the next
// pending row's expiry). A slow backstop runs everything anyway, so a path
// that forgot to ask, or a crash, only delays the clean-up.

/** Backstop for everything, and the orphan sweep's own pace when it is on. */
export const BLOB_GC_BACKSTOP_MS = Math.min(6 * 60 * 60_000, BLOB_GC_INTERVAL_MS);
/** A delete's objects go this long after it: its transaction has committed by then. */
export const BLOB_DRAIN_AFTER_DELETE_MS = 10_000;
/** The first look after start (pending uploads and the deletion queue; never the
 *  orphan sweep): after the first minutes' reconnects and the other start-up looks. */
export const BLOB_GC_FIRST_MS = 3 * 60_000;
/** Never sooner than this between two runs booked by leftover work. */
const MIN_REBOOK_MS = 30_000;

let gcPool: pg.Pool | null = null;
let backstop: ReturnType<typeof setInterval> | null = null;
type Slot = { at: number; timer: ReturnType<typeof setTimeout> } | null;
let drainSlot: Slot = null;
let pendingSlot: Slot = null;
/** The orphan sweep's run record (`job_runs`): paced by its LAST run, across
 *  restarts. Kept in memory before, from start, so a server restarted more
 *  often than the interval never swept. */
export const ORPHAN_SWEEP_JOB = "blob-orphan-sweep";

function book(slot: Slot, ms: number, run: () => Promise<void>, set: (s: Slot) => void): void {
  const at = Date.now() + Math.max(0, ms);
  if (slot && slot.at <= at) return;
  if (slot) clearTimeout(slot.timer);
  const timer = setTimeout(() => {
    set(null);
    void run();
  }, Math.max(0, ms));
  if (typeof timer.unref === "function") timer.unref();
  set({ at, timer });
}

function bookDrain(ms: number): void {
  if (!gcPool) return;
  book(drainSlot, ms, runDrain, (s) => (drainSlot = s));
}

function bookPending(ms: number): void {
  if (!gcPool) return;
  book(pendingSlot, ms, runPending, (s) => (pendingSlot = s));
}

/** Milliseconds until the deletion queue's next row may be tried, or null when it is empty. */
async function nextDeletionDueMs(pool: pg.Pool): Promise<number | null> {
  const { rows } = await pool.query<{ ms: number | null }>(
    `SELECT (extract(epoch FROM min(
              coalesce(last_attempt_at + make_interval(secs => 30 * power(2, least(attempts, 7))::int), now())
            ) - now()) * 1000)::float8 AS ms
       FROM blob_deletions WHERE attempts < $1`,
    [MAX_DELETION_ATTEMPTS],
  );
  return rows[0]?.ms ?? null;
}

/** Milliseconds until the oldest pending upload may be collected, or null when there is none. */
async function nextPendingDueMs(pool: pg.Pool): Promise<number | null> {
  const { rows } = await pool.query<{ ms: number | null }>(
    `SELECT (extract(epoch FROM min(${PENDING_ENDS_SQL}) - now()) * 1000)::float8 AS ms
       FROM blobs WHERE status = 'pending' AND $2::int IS NOT NULL`,
    [String(BLOB_PENDING_TTL_MINUTES), 0, largeUploadBytes()],
  );
  return rows[0]?.ms ?? null;
}

/** One drain, then the next booked for when the queue's next row is due (exported for tests). */
export async function runDrain(): Promise<void> {
  const pool = gcPool;
  if (!pool) return;
  await drainBlobDeletionsOnce(pool)
    .then((n) => n > 0 && console.log(`[blob-gc] deleted ${n} orphaned object(s) from storage.`))
    .catch((err) => console.error("[blob-gc] deletion queue drain failed:", err));
  try {
    const due = await nextDeletionDueMs(pool);
    if (due !== null) bookDrain(Math.max(MIN_REBOOK_MS, due));
  } catch (err) {
    console.error("[blob-gc] deletion queue check failed:", err);
    bookDrain(BLOB_GC_FIRST_MS);
  }
}

/** One pending sweep, then the next booked for the oldest row's expiry (exported for tests). */
export async function runPending(): Promise<void> {
  const pool = gcPool;
  if (!pool) return;
  await sweepPendingOnce(pool)
    .then((n) => n > 0 && console.log(`[blob-gc] swept ${n} abandoned pending upload(s).`))
    .catch((err) => console.error("[blob-gc] pending sweep failed:", err));
  try {
    const due = await nextPendingDueMs(pool);
    if (due !== null) bookPending(Math.max(MIN_REBOOK_MS, due + 1_000));
  } catch (err) {
    console.error("[blob-gc] pending check failed:", err);
    bookPending(BLOB_GC_FIRST_MS);
  }
}

/**
 * Rows of `blobs`, `files`, a vault or a checkpoint were just deleted (or are
 * about to be, inside the caller's transaction): drain the objects they
 * queued shortly. Cheap and safe to call from anywhere; a no-op until
 * `startBlobGc` ran.
 */
export function blobsDeleted(): void {
  bookDrain(BLOB_DRAIN_AFTER_DELETE_MS);
}

/** An upload intent left a pending row: look again once it could have been abandoned. */
export function uploadPending(): void {
  bookPending(BLOB_PENDING_TTL_MINUTES * 60_000 + 60_000);
}

/** Milliseconds until the booked drain / pending look, or null (tests). */
export function blobGcDueIn(): { drain: number | null; pending: number | null } {
  return {
    drain: drainSlot ? drainSlot.at - Date.now() : null,
    pending: pendingSlot ? pendingSlot.at - Date.now() : null,
  };
}

/**
 * Everything: the two always-on sweeps, plus the orphan sweep when it is both
 * enabled and due. The backstop's run, exported so an operator (or a test) can
 * run a full cycle on demand. Each sweep takes its OWN advisory lock, so a slow
 * one never blocks the others across instances, and a failure in one is logged
 * rather than skipping the rest.
 */
export async function runBlobGcTick(
  pool: pg.Pool = defaultPool,
  /** Tests only: the orphan sweep to run. */
  sweepOrphans: (pool: pg.Pool) => Promise<number> = sweepOrphansOnce,
): Promise<void> {
  await sweepPendingOnce(pool)
    .then((n) => n > 0 && console.log(`[blob-gc] swept ${n} abandoned pending upload(s).`))
    .catch((err) => console.error("[blob-gc] pending sweep failed:", err));

  await drainBlobDeletionsOnce(pool)
    .then((n) => n > 0 && console.log(`[blob-gc] deleted ${n} orphaned object(s) from storage.`))
    .catch((err) => console.error("[blob-gc] deletion queue drain failed:", err));

  if (!BLOB_GC_ENABLED) return;
  const claimed = await claimJobRun(ORPHAN_SWEEP_JOB, BLOB_GC_INTERVAL_MS - 60_000, pool).catch((err) => {
    console.error("[blob-gc] orphan sweep schedule failed:", (err as Error).message);
    return false as const;
  });
  if (claimed === false) return;
  await sweepOrphans(pool)
    .then((n) => {
      if (n <= 0) return;
      console.log(`[blob-gc] collected ${n} unreferenced attachment(s).`);
      // Their objects were queued: drain them now rather than at the next backstop.
      blobsDeleted();
    })
    .catch(async (err) => {
      console.error("[blob-gc] orphan sweep failed:", err);
      // Give the run back: the next backstop tries again, not a whole interval later.
      // The backstop is its pace, so it is due at once: the next tick runs it.
      await releaseJobRun(ORPHAN_SWEEP_JOB, BLOB_GC_INTERVAL_MS - 60_000, 0, pool).catch(() => {});
    });
}

/** Start the lifecycle sweeps. Idempotent; a second call is a no-op. */
export function startBlobGc(pool: pg.Pool = defaultPool, opts: { firstMs?: number } = {}): void {
  if (gcPool) return;
  gcPool = pool;
  // The orphan sweep never runs at start: only from the backstop, and only
  // once its last run (here or before a restart) is an interval old.
  // Work left from before the restart (a queue a crash interrupted, uploads
  // abandoned meanwhile) is looked at once; each look books its own follow-up.
  bookDrain(opts.firstMs ?? BLOB_GC_FIRST_MS);
  bookPending(opts.firstMs ?? BLOB_GC_FIRST_MS);
  backstop = setInterval(() => {
    void runBlobGcTick(pool);
  }, BLOB_GC_BACKSTOP_MS);
  // A background sweep is never a reason for the process to stay alive.
  if (typeof backstop.unref === "function") backstop.unref();
}

export function stopBlobGc(): void {
  if (backstop) clearInterval(backstop);
  backstop = null;
  if (drainSlot) clearTimeout(drainSlot.timer);
  if (pendingSlot) clearTimeout(pendingSlot.timer);
  drainSlot = null;
  pendingSlot = null;
  gcPool = null;
}
