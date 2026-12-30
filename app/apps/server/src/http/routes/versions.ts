import { Hono } from "hono";
import { blobsDeleted } from "../../blobs/gc.js";
import { pool } from "../../db/pool.js";
import { ACCOUNT_READ_ONLY_BODY, canEditDoc, refusedForBilling } from "../../permissions/http-gates.js";
import { orgRole, vaultOrg } from "../../permissions/lookup.js";
import { effectivePermission } from "../../permissions/resolver.js";
import { blockingItems, opensWholeVault, vaultAccess } from "../../permissions/vault-docs.js";
import { deletedReadableDocsForActivity, readableDocsForActivity } from "../../permissions/readable-cache.js";
import { extractDocText } from "../../index/indexer.js";
import type { DocWriter } from "../../mcp/doc-writer.js";
import { recordVersion, sha256Hex, stampLastEdited, type VersionCause } from "../../versions/capture.js";
import { resolveText, VERSION_CONTENT, VERSION_CONTENT_ENC, VERSION_SIZE, VERSION_TEXT_JOIN } from "../../versions/texts.js";
import { docCryptoOf, requireVaultKey } from "../../crypto/transport.js";
import {
  captureCheckpoint,
  getCheckpointSummary,
  listCheckpoints,
  withVaultCheckpointLock,
} from "../../versions/checkpoints.js";
import {
  checkpointSchedule,
  nextManualCheckpointAt,
  plainCheckpointDate,
} from "../../versions/checkpoint-plan.js";
import {
  revertVaultToCheckpoint,
  RevertError,
  RevertTooLargeError,
  RevertFolderLoopError,
  RevertTooDestructiveError,
} from "../../versions/revert.js";
import {
  applyRecovery,
  listRecoveryCandidates,
  RECOVERY_APPLY_MAX,
  type RecoveryCandidate,
  type RecoveryItem,
} from "../../versions/recovery.js";
import { getSession } from "../session.js";
import { trashedNotePermission } from "../../trash/access.js";
import { sweepStructureChunks } from "../../versions/structure-chunks.js";

/**
 * Version history API (session-authenticated).
 *
 *   GET    /api/notes/:id/versions                    list (view)
 *   GET    /api/notes/:id/versions/:versionId         one version + content (view)
 *   POST   /api/notes/:id/versions/:versionId/revert  restore it (edit)
 *   GET    /api/vaults/:vaultId/checkpoints           list (member)
 *   POST   /api/vaults/:vaultId/checkpoints           create (owner/admin)
 *   DELETE /api/vaults/:vaultId/checkpoints/:id       delete (owner/admin)
 *   POST   /api/vaults/:vaultId/checkpoints/:id/revert  revert the vault (owner/admin)
 *   GET    /api/vaults/:vaultId/recovery          damaged notes + proposals (owner/admin; ?format=csv)
 *   POST   /api/vaults/:vaultId/recovery/apply    restore reviewed {docId, versionId} pairs (owner/admin)
 *
 * Gates mirror the rest of the app: per-doc `effectivePermission` for note
 * versions (so a `locked` share caps at view and a revert 403s), org role for
 * vault-wide operations. Version CONTENT is served only from the per-version
 * endpoint, never from a listing.
 */

export interface VersionRouteDeps {
  docWriter: DocWriter;
  /** Broadcast so open clients re-pull after a revert. */
  onRegistryChanged: (vaultId: string, originId: string | null) => void;
  /** Close a doc's open sockets, so each asks for its access again. */
  disconnectDoc?: (vaultId: string, docId: string) => void;
  /** Close them and drop the server's in-memory copy too (a deleted note). */
  evictDoc?: (vaultId: string, docId: string) => Promise<void> | void;
}

interface VersionRow {
  id: string;
  doc_id: string;
  created_at: Date;
  cause: VersionCause;
  author_id: string | null;
  author_name: string | null;
  sha256: string;
  size: number;
}

function versionSummary(r: VersionRow) {
  return {
    id: Number(r.id),
    createdAt: new Date(r.created_at).toISOString(),
    cause: r.cause,
    authorId: r.author_id,
    authorName: r.author_name,
    sha256: r.sha256,
    size: r.size,
  };
}

/**
 * One CSV cell. Text a note's author chose (its path, its lines) that starts
 * like a formula gets a leading quote mark, so a spreadsheet shows it as text
 * instead of running it. Numbers stay numbers.
 */
export function csvCell(value: string | number): string {
  let s = String(value);
  // Also after a `;`: some countries' spreadsheets start a new cell there.
  if (typeof value === "string") s = s.replace(/(^|[;\t\r\n])(\s*)(?=[=+\-@\t\r])/g, "$1$2'");
  return /[",;\n\r\t]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** One row per candidate; `apply` is prefilled yes only for a lossless restore. */
function recoveryCsv(candidates: RecoveryCandidate[]): string {
  const head = "apply,docId,versionId,path,kind,status,currentChars,proposedChars,proposedAt,novelLines";
  const rows = candidates.map((r) =>
    [
      r.status === "restore" ? "yes" : "no",
      r.docId,
      r.proposedVersionId,
      r.path,
      r.kind,
      r.status,
      r.currentChars,
      r.proposedChars,
      r.proposedAt,
      r.novelLines.join(" | "),
    ]
      .map(csvCell)
      .join(","),
  );
  return [head, ...rows].join("\n") + "\n";
}

/** Default look-back and page cap for `GET /vaults/:id/shrink-events`. */
const SHRINK_EVENTS_DEFAULT_DAYS = 30;
const SHRINK_EVENTS_MAX = 200;

/** Live note → its collection id, or null when the note is gone. */
async function noteVaultId(docId: string): Promise<string | null> {
  const { rows } = await pool.query<{ vault_id: string }>(
    "SELECT vault_id FROM notes WHERE id = $1 AND deleted_at IS NULL",
    [docId],
  );
  return rows[0]?.vault_id ?? null;
}

/** Any note row, live or in Trash. Version READS work on a deleted note so the
 *  Trash can show its history; a revert stays refused (409 `note_deleted`). */
async function anyNote(docId: string): Promise<{ vaultId: string; deleted: boolean } | null> {
  const { rows } = await pool.query<{ vault_id: string; deleted: boolean }>(
    "SELECT vault_id, deleted_at IS NOT NULL AS deleted FROM notes WHERE id = $1",
    [docId],
  );
  return rows[0] ? { vaultId: rows[0].vault_id, deleted: rows[0].deleted } : null;
}

async function readPermission(userId: string, docId: string, deleted: boolean) {
  return deleted ? trashedNotePermission(userId, docId) : effectivePermission(userId, docId);
}

export function createVersionRoutes(deps: VersionRouteDeps): Hono {
  const routes = new Hono();

  // ── per-note versions ──────────────────────────────────────────────────────

  routes.get("/notes/:id/versions", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("id");
    const note = await anyNote(docId);
    if (!note) return c.json({ error: "Unknown note" }, 404);
    if ((await readPermission(session.userId, docId, note.deleted)) === "none") {
      return c.json({ error: "No access to this note" }, 403);
    }

    const { rows } = await pool.query<VersionRow>(
      `SELECT v.id, v.doc_id, v.created_at, v.cause, v.author_id,
              u.name AS author_name, v.sha256, ${VERSION_SIZE} AS size
         FROM note_versions v
         ${VERSION_TEXT_JOIN}
         LEFT JOIN "user" u ON u.id = v.author_id
        WHERE v.doc_id = $1
        ORDER BY v.id DESC`,
      [docId],
    );
    return c.json({ versions: rows.map(versionSummary) });
  });

  routes.get("/notes/:id/versions/:versionId", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("id");
    const note = await anyNote(docId);
    if (!note) return c.json({ error: "Unknown note" }, 404);
    if ((await readPermission(session.userId, docId, note.deleted)) === "none") {
      return c.json({ error: "No access to this note" }, 403);
    }

    const versionId = Number.parseInt(c.req.param("versionId"), 10);
    if (!Number.isFinite(versionId)) return c.json({ error: "Unknown version" }, 404);
    const { rows } = await pool.query<VersionRow & { content: string; content_enc: Buffer | null; vault_id: string }>(
      `SELECT v.id, v.doc_id, v.vault_id, v.created_at, v.cause, v.author_id,
              u.name AS author_name, v.sha256, ${VERSION_SIZE} AS size,
              ${VERSION_CONTENT} AS content, ${VERSION_CONTENT_ENC} AS content_enc
         FROM note_versions v
         ${VERSION_TEXT_JOIN}
         LEFT JOIN "user" u ON u.id = v.author_id
        WHERE v.id = $1`,
      [versionId],
    );
    const row = rows[0];
    // A version id belongs to exactly one doc; asking for it under another note
    // is a 404, not a peek at someone else's content.
    if (!row || row.doc_id !== docId) return c.json({ error: "Unknown version" }, 404);
    // W3: a sealed text needs this request's key (409 key_required).
    const vkr = await requireVaultKey(c, row.vault_id);
    if (!vkr.ok) return vkr.response;
    const content = resolveText(row, { vaultId: row.vault_id, docId, sha: row.sha256 }, docCryptoOf(row.vault_id, vkr));
    return c.json({ ...versionSummary(row), content });
  });

  routes.post("/notes/:id/versions/:versionId/revert", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("id");
    const vaultId = await noteVaultId(docId);
    if (!vaultId) {
      const gone = await anyNote(docId);
      if (gone?.deleted) {
        return c.json({ error: "Restore the note from Trash before reverting it", code: "note_deleted" }, 409);
      }
      return c.json({ error: "Unknown note" }, 404);
    }
    if (!(await canEditDoc(session.userId, docId))) {
      if (await refusedForBilling(await vaultOrg(vaultId))) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
      return c.json({ error: "You cannot edit this note" }, 403);
    }

    const versionId = Number.parseInt(c.req.param("versionId"), 10);
    if (!Number.isFinite(versionId)) return c.json({ error: "Unknown version" }, 404);
    // W3: reverting a keyed vault's note reads sealed text and the sealed log
    // with THIS request's key; refused (nothing written) without it.
    const vkr = await requireVaultKey(c, vaultId);
    if (!vkr.ok) return vkr.response;
    const crypto = docCryptoOf(vaultId, vkr);
    const { rows: rawRows } = await pool.query<{ doc_id: string; content: string; content_enc: Buffer | null; sha256: string }>(
      `SELECT v.doc_id, v.sha256, ${VERSION_CONTENT} AS content, ${VERSION_CONTENT_ENC} AS content_enc
         FROM note_versions v ${VERSION_TEXT_JOIN} WHERE v.id = $1`,
      [versionId],
    );
    const raw = rawRows[0];
    if (!raw || raw.doc_id !== docId) return c.json({ error: "Unknown version" }, 404);
    const version = { doc_id: raw.doc_id, content: resolveText(raw, { vaultId, docId, sha: raw.sha256 }, crypto) };
    // Fail safe: a version whose text cannot be resolved is never "restored"
    // as an empty note.
    if (version.content == null) return c.json({ error: "Version content unavailable" }, 409);

    // Capture where we are BEFORE overwriting it, so a revert is itself
    // undoable. `recordVersion` dedupes against the newest stored version, so
    // this is a no-op (null) when nothing has changed since the last capture.
    const current = await deps.docWriter.readContent(vaultId, docId, crypto);
    const preRevertVersionId = await recordVersion({
      vaultId,
      docId,
      content: current,
      cause: "pre-revert",
      authorId: session.userId,
      crypto,
    });

    // Forward-only: set the target text as a normal transaction so live editors
    // merge it. Never a state replace.
    if (sha256Hex(current) !== sha256Hex(version.content)) {
      await deps.docWriter.setContent(vaultId, docId, version.content, {
        userId: session.userId,
        crypto,
      });
    }
    await stampLastEdited(docId, session.userId);
    deps.onRegistryChanged(vaultId, null);
    return c.json({ ok: true, preRevertVersionId });
  });

  // ── vault checkpoints ──────────────────────────────────────────────────────

  /** Caller's role in the vault's organization, or null when not a member. */
  async function vaultRole(vaultId: string, userId: string): Promise<string | null | undefined> {
    const org = await vaultOrg(vaultId);
    if (!org) return undefined; // unknown vault
    return orgRole(org, userId);
  }

  // ── recovery of damaged notes (#200) ────────────────────────────────────────
  // Propose, never apply: the listing is for a person to review, and apply takes
  // back only the pairs they kept. Each restore is a forward write with a
  // pre-revert version, so it is undoable from the note's Version History.

  const recoveryScans = new Map<string, Promise<RecoveryCandidate[]>>();

  routes.get("/vaults/:vaultId/recovery", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const role = await vaultRole(vaultId, session.userId);
    if (role === undefined) return c.json({ error: "Unknown vault" }, 404);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only a vault owner/admin can review recovery" }, 403);
    }
    const vkr = await requireVaultKey(c, vaultId);
    if (!vkr.ok) return vkr.response;
    // One scan of a vault per person at a time; asking again meanwhile gets its answer.
    const scanKey = `${session.userId}\u0000${vaultId}`;
    let scan = recoveryScans.get(scanKey);
    if (!scan) {
      scan = listRecoveryCandidates(vaultId, {
        docWriter: deps.docWriter,
        canEdit: (docId) => canEditDoc(session.userId, docId),
        crypto: docCryptoOf(vaultId, vkr),
      }).finally(() => recoveryScans.delete(scanKey));
      recoveryScans.set(scanKey, scan);
    }
    const candidates = await scan;
    if (c.req.query("format") === "csv") {
      c.header("Content-Type", "text/csv; charset=utf-8");
      c.header("Content-Disposition", `attachment; filename="recovery-${vaultId}.csv"`);
      return c.body(recoveryCsv(candidates));
    }
    return c.json({ candidates });
  });

  routes.post("/vaults/:vaultId/recovery/apply", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const role = await vaultRole(vaultId, session.userId);
    if (role === undefined) return c.json({ error: "Unknown vault" }, 404);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only a vault owner/admin can apply recovery" }, 403);
    }
    // A forward write to every listed note: refused while the account is lapsed.
    if (await refusedForBilling(await vaultOrg(vaultId))) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
    const body = (await c.req.json().catch(() => null)) as { items?: unknown } | null;
    const raw = Array.isArray(body?.items) ? body.items : null;
    const items: RecoveryItem[] = [];
    for (const it of raw ?? []) {
      const docId = (it as { docId?: unknown })?.docId;
      const versionId = Number((it as { versionId?: unknown })?.versionId);
      if (typeof docId !== "string" || !Number.isInteger(versionId)) {
        return c.json({ error: "Each item needs a docId and an integer versionId" }, 400);
      }
      items.push({ docId, versionId });
    }
    if (!raw || items.length === 0) return c.json({ error: "items required" }, 400);
    if (items.length > RECOVERY_APPLY_MAX) {
      return c.json({ error: `At most ${RECOVERY_APPLY_MAX} items per call` }, 400);
    }
    const vkr = await requireVaultKey(c, vaultId);
    if (!vkr.ok) return vkr.response;
    const results = await applyRecovery(vaultId, items, session.userId, {
      docWriter: deps.docWriter,
      canEdit: (docId) => canEditDoc(session.userId, docId),
      crypto: docCryptoOf(vaultId, vkr),
    });
    if (results.some((r) => r.ok)) deps.onRegistryChanged(vaultId, null);
    return c.json({ results });
  });

  // ── shrink events (#200) ──────────────────────────────────────────────────
  // GET /api/vaults/:vaultId/shrink-events?since=<ISO>&limit=<n≤200>
  // Every `pre-shrink` version (an update that left ≤20% of a note; see
  // `versions/shrink-guard.ts`) on a note the caller can read, deleted notes
  // included, newest first. `beforeChars` is the captured text's length. The
  // capture does not store the post-shrink text, so `afterChars` is the note's
  // CURRENT length and the response says so with `afterIsCurrent: true`.
  routes.get("/vaults/:vaultId/shrink-events", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const role = await vaultRole(vaultId, session.userId);
    if (role === undefined) return c.json({ error: "Unknown vault" }, 404);
    if (!role) return c.json({ error: "Not a member of this vault" }, 403);

    const sinceRaw = c.req.query("since");
    const since = sinceRaw ? new Date(sinceRaw) : new Date(Date.now() - SHRINK_EVENTS_DEFAULT_DAYS * 86_400_000);
    if (Number.isNaN(since.getTime())) return c.json({ error: "since must be an ISO date", code: "invalid_since" }, 400);
    const limitRaw = Number.parseInt(c.req.query("limit") ?? "", 10);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, SHRINK_EVENTS_MAX) : SHRINK_EVENTS_MAX;

    // Candidates FIRST (#261): the docs with any `pre-shrink` version in the
    // window, through `note_versions_pre_shrink_idx` (migration 041). Shrinks
    // are rare, so this is usually empty and no readable set is built at all;
    // otherwise readability is checked for these few ids only, against the
    // display-only cached sets (`permissions/readable-cache.ts` — this listing
    // drives nothing on a client's disk). It used to build both full sets on
    // every call and send every readable id back as `= ANY($3)`.
    const { rows: candidateRows } = await pool.query<{ doc_id: string }>(
      `SELECT DISTINCT doc_id FROM note_versions
        WHERE vault_id = $1 AND cause = 'pre-shrink' AND created_at >= $2`,
      [vaultId, since],
    );
    if (candidateRows.length === 0) return c.json({ items: [], truncated: false, afterIsCurrent: true });
    const [live, deleted] = await Promise.all([
      readableDocsForActivity(session.userId, vaultId),
      deletedReadableDocsForActivity(session.userId, vaultId),
    ]);
    const readable = candidateRows.map((r) => r.doc_id).filter((d) => live.has(d) || deleted.has(d));
    if (readable.length === 0) return c.json({ items: [], truncated: false, afterIsCurrent: true });
    // Lengths of a keyed vault's texts are read with THIS request's key.
    const vkr = await requireVaultKey(c, vaultId);
    if (!vkr.ok) return vkr.response;
    const crypto = docCryptoOf(vaultId, vkr);

    const { rows } = await pool.query<{
      id: string;
      doc_id: string;
      rel_path: string;
      created_at: Date;
      before_chars: number | null;
      content_enc: Buffer | null;
      sha256: string;
      deleted: boolean;
    }>(
      `SELECT v.id, v.doc_id, n.rel_path, v.created_at,
              (CASE WHEN ${VERSION_CONTENT_ENC} IS NULL THEN char_length(${VERSION_CONTENT}) END)::int AS before_chars,
              ${VERSION_CONTENT_ENC} AS content_enc, v.sha256,
              n.deleted_at IS NOT NULL AS deleted
         FROM note_versions v
         ${VERSION_TEXT_JOIN}
         JOIN notes n ON n.id = v.doc_id AND n.vault_id = $1
        WHERE v.vault_id = $1 AND v.cause = 'pre-shrink' AND v.created_at >= $2
          AND v.doc_id = ANY($3::text[])
        ORDER BY v.created_at DESC, v.id DESC
        LIMIT $4`,
      [vaultId, since, readable, limit + 1],
    );
    const page = rows.slice(0, limit);
    // Current length per distinct doc, derived the way the indexer derives text.
    const docIds = [...new Set(page.map((r) => r.doc_id))];
    const current = new Map<string, number>();
    for (let i = 0; i < docIds.length; i += 8) {
      await Promise.all(
        docIds.slice(i, i + 8).map(async (d) => current.set(d, (await extractDocText(d, pool, crypto)).length)),
      );
    }
    return c.json({
      items: page.map((r) => ({
        versionId: Number(r.id),
        docId: r.doc_id,
        relPath: r.rel_path,
        capturedAt: r.created_at.toISOString(),
        beforeChars:
          r.before_chars ??
          resolveText({ content: null, content_enc: r.content_enc }, { vaultId, docId: r.doc_id, sha: r.sha256 }, crypto)
            ?.length ??
          0,
        afterChars: current.get(r.doc_id) ?? 0,
        deleted: r.deleted,
      })),
      truncated: rows.length > limit,
      afterIsCurrent: true,
    });
  });

  routes.get("/vaults/:vaultId/checkpoints", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const role = await vaultRole(vaultId, session.userId);
    if (role === undefined) return c.json({ error: "Unknown vault" }, 404);
    // Like making, deleting and reverting one: labels and note counts describe
    // the whole vault, and most members see only a part of it.
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only a vault owner/admin can see checkpoints" }, 403);
    }
    const schedule = await checkpointSchedule(pool, vaultId, { fresh: true });
    const nextAt = await nextManualCheckpointAt(pool, vaultId, schedule);
    return c.json({
      checkpoints: await listCheckpoints(pool, vaultId),
      schedule: {
        auto: schedule.auto,
        manualEveryDays:
          schedule.manualEveryMs === null ? null : Math.round(schedule.manualEveryMs / 86_400_000),
        nextManualAt: nextAt?.toISOString() ?? null,
      },
    });
  });

  routes.post("/vaults/:vaultId/checkpoints", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const role = await vaultRole(vaultId, session.userId);
    if (role === undefined) return c.json({ error: "Unknown vault" }, 404);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only a vault owner/admin can create checkpoints" }, 403);
    }
    const body = await c.req.json().catch(() => ({}));
    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : null;

    const vkr = await requireVaultKey(c, vaultId);
    if (!vkr.ok) return vkr.response;
    const schedule = await checkpointSchedule(pool, vaultId, { fresh: true });
    const outcome = await withVaultCheckpointLock(vaultId, async (db) => {
      // Judged under the lock, so two clicks cannot both pass the window.
      const nextAt = await nextManualCheckpointAt(db, vaultId, schedule);
      if (nextAt) return { limited: nextAt } as const;
      const made = await captureCheckpoint({
        db,
        docWriter: deps.docWriter,
        crypto: docCryptoOf(vaultId, vkr),
        vaultId,
        kind: "manual",
        label,
        createdBy: session.userId,
      });
      // Kept apart from the checkpoint, which this person can delete.
      await db.query("UPDATE vaults SET last_manual_checkpoint_at = now() WHERE id = $1", [vaultId]);
      return made;
    });
    // Busy: another checkpoint or a revert is running on this vault right now.
    if (!outcome.acquired) return c.json({ error: "Vault is busy, try again" }, 409);
    if ("limited" in outcome.value) {
      const nextAt = outcome.value.limited;
      return c.json(
        {
          error: "checkpoint_limit",
          message: `This vault can make one checkpoint a week. The next one can be made on ${plainCheckpointDate(nextAt)}.`,
          nextAt: nextAt.toISOString(),
        },
        429,
      );
    }

    const summary = await getCheckpointSummary(pool, vaultId, outcome.value.id);
    return c.json(summary ?? { id: outcome.value.id }, 201);
  });

  routes.delete("/vaults/:vaultId/checkpoints/:id", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const role = await vaultRole(vaultId, session.userId);
    if (role === undefined) return c.json({ error: "Unknown vault" }, 404);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only a vault owner/admin can delete checkpoints" }, 403);
    }
    const { rowCount } = await pool.query(
      "DELETE FROM vault_checkpoints WHERE id = $1 AND vault_id = $2",
      [c.req.param("id"), vaultId],
    );
    if (!rowCount) return c.json({ error: "Unknown checkpoint" }, 404);
    blobsDeleted();
    // Its structure pieces no other checkpoint lists go with it (after the grace).
    await sweepStructureChunks(pool, vaultId).catch(() => {});
    return c.body(null, 204);
  });

  routes.post("/vaults/:vaultId/checkpoints/:id/revert", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId");
    const role = await vaultRole(vaultId, session.userId);
    if (role === undefined) return c.json({ error: "Unknown vault" }, 404);
    // Owner/admin: this rewrites every note in the vault at once, so it stays
    // a privileged action — but it matches who can *create* and *delete* a
    // checkpoint. Admins already run the vault's structure and access; leaving
    // the one recovery action owner-only meant a team whose owner was away
    // could take checkpoints and not use them.
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only a vault owner or admin can revert a vault" }, 403);
    }
    // Rewrites every note in the vault: refused while the account is lapsed.
    if (await refusedForBilling(await vaultOrg(vaultId))) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
    // …and only someone the whole vault is actually readable to. This rewrites
    // every note at once, so it cannot be done from a seat that can only see
    // some of them: the role stopped implying vault-wide read when the Private
    // posture stopped exempting owners, and a partial revert is worse than
    // none — the structure would come back whole while the contents did not.
    // A Private vault's owner reverts per note instead (the routes above,
    // gated on `effectivePermission`), or opens the vault first.
    const access = await vaultAccess(pool, session.userId, vaultId);
    if (!(await opensWholeVault(pool, session.userId, vaultId, access))) {
      // Owners and admins see every folder's name where they manage access, so
      // what stands in the way may be named here.
      const blocked = access ? [...new Set(await blockingItems(pool, session.userId, vaultId, access, 4))] : [];
      const names = blocked.slice(0, 3).map((p) => `"${p}"`).join(", ") + (blocked.length > 3 ? " and more" : "");
      return c.json(
        {
          error: blocked.length
            ? `You have no access to ${names}, so the whole vault can't go back. Give yourself access there first, or put notes back one by one.`
            : "Some notes in this vault are hidden from you, so the whole vault can't go back. Give yourself access to everything first, or put notes back one by one.",
          code: "no_vault_wide_access",
          blockedBy: blocked.slice(0, 3),
        },
        403,
      );
    }
    const checkpointId = c.req.param("id");
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM vault_checkpoints WHERE id = $1 AND vault_id = $2",
      [checkpointId, vaultId],
    );
    if (!rows[0]) return c.json({ error: "Unknown checkpoint" }, 404);

    const vkr = await requireVaultKey(c, vaultId);
    if (!vkr.ok) return vkr.response;
    try {
      const outcome = await revertVaultToCheckpoint({
        vaultId,
        checkpointId,
        userId: session.userId,
        docWriter: deps.docWriter,
        crypto: docCryptoOf(vaultId, vkr),
        onRegistryChanged: deps.onRegistryChanged,
        disconnectDoc: deps.disconnectDoc,
        evictDoc: deps.evictDoc,
      });
      if (!outcome.acquired) return c.json({ error: "Vault is busy, try again" }, 409);
      return c.json({ ok: true, ...outcome.result });
    } catch (err) {
      // A refusal is not a missing checkpoint: the checkpoint is fine, the
      // revert it describes is too destructive to run (see the class docblock).
      // 409 + a code, so a client can say so rather than reporting "not found".
      if (err instanceof RevertTooDestructiveError) {
        return c.json(
          {
            error: err.message,
            code: "revert_too_destructive",
            wouldDelete: err.wouldDelete,
            cap: err.cap,
          },
          409,
        );
      }
      if (err instanceof RevertFolderLoopError) {
        return c.json({ error: err.message, code: "revert_folder_loop" }, 409);
      }
      if (err instanceof RevertTooLargeError) {
        return c.json({ error: err.message, code: "revert_too_large" }, 409);
      }
      if (err instanceof RevertError) return c.json({ error: err.message }, 404);
      throw err;
    }
  });

  return routes;
}
