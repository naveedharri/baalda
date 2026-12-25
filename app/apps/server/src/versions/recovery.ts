import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import type { DocWriter } from "../mcp/doc-writer.js";
import { recordVersion, sha256Hex, stampLastEdited } from "./capture.js";
import { resolveText, VERSION_CONTENT, VERSION_CONTENT_ENC, VERSION_SIZE, VERSION_TEXT_JOIN } from "./texts.js";
import type { DocCrypto } from "../crypto/doc-crypto.js";

/**
 * Reviewed recovery of notes damaged by past sync bugs (issue #200).
 *
 * Two kinds of damage are still in place on the server copy, which every
 * client writes back to disk:
 *
 *  - **shrunk** — the stale-copy wipe (#93) emptied a note or left it a few
 *    stray fragments, so its current text is far shorter than it once was;
 *  - **repeated** — the cold-apply loop (fixed in 0.1.58) re-inserted the same
 *    edit on every open, leaving runs like `,,,,,,` or `::::::`.
 *
 * Nothing here restores automatically. {@link listRecoveryCandidates} proposes,
 * for each damaged note, the newest version from before the damage and whether
 * restoring it is safe (`restore`) or would drop text the note gained since
 * (`review`). {@link applyRecovery} then restores only the (note, version)
 * pairs the reviewer passes back, each through the same forward write as a
 * per-note Version History revert: a `pre-revert` version first, then the old
 * text as a normal transaction — so every restore is itself undoable and syncs
 * like any other edit.
 */

type Queryable = Pick<pg.Pool, "query">;

/** A note must once have had at least this much text for a shrink to count. */
export const RECOVERY_MIN_CHARS = 200;
/** Current text at or under this share of its peak version counts as shrunk. */
export const RECOVERY_SHRUNK_RATIO = 0.5;
/** A version within this share of the peak is "good" enough to propose. */
export const RECOVERY_GOOD_RATIO = 0.8;
/**
 * One punctuation character repeated six or more times in a row — the loop's
 * signature (`,,,,,,`, `::::::`). Characters markdown legitimately repeats
 * (table rules, dividers, fences, emphasis, leaders) are left out.
 */
const REPEAT_RUN = /([^\p{L}\p{N}\s\-=_*#`~.|+])\1{5,}/u;
/** Most items one apply call accepts. */
export const RECOVERY_APPLY_MAX = 500;

export interface VersionText {
  id: number;
  createdAt: string;
  content: string;
}

export type DamageKind = "shrunk" | "repeated";

export interface Assessment {
  kind: DamageKind;
  /** `restore` = the proposal contains everything the note holds now; `review` = it doesn't. */
  status: "restore" | "review";
  proposedVersionId: number;
  proposedAt: string;
  proposedChars: number;
  /** Lines in the current text that the proposed version does not contain. */
  novelLines: string[];
}

function size(text: string): number {
  return text.trim().length;
}

function lineSet(text: string): Set<string> {
  return new Set(
    text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  );
}

/** Lines of `current` worth keeping that `proposed` lacks (stray markers skipped). */
function novelLines(current: string, proposed: string): string[] {
  const have = lineSet(proposed);
  const out: string[] = [];
  for (const line of lineSet(current)) {
    if (have.has(line)) continue;
    // A bare marker or two (`**:`, `#`, `/`) is the residue of the damage, not
    // content someone added.
    if (line.replace(/[^\p{L}\p{N}]/gu, "").length < 3) continue;
    out.push(line);
  }
  return out;
}

/** Character → the longest run of it (six or more in a row) in `text`. */
function repeatRuns(text: string): Map<string, number> {
  const longest = new Map<string, number>();
  for (const m of text.matchAll(new RegExp(REPEAT_RUN.source, "gu"))) {
    const n = m[0].length / m[1]!.length;
    if (n > (longest.get(m[1]!) ?? 0)) longest.set(m[1]!, n);
  }
  return longest;
}

/** What judging a note needs of one version, without keeping its text. */
interface VersionFacts {
  id: number;
  createdAt: string;
  chars: number;
  runs: Map<string, number>;
}

function versionFacts(v: VersionText): VersionFacts {
  return { id: v.id, createdAt: v.createdAt, chars: size(v.content), runs: repeatRuns(v.content) };
}

/** The versions worth proposing for this note, best first (at most one per kind). */
function proposals(current: string, versions: VersionFacts[]): Array<{ kind: DamageKind; version: VersionFacts }> {
  const newestFirst = [...versions].sort((a, b) => b.id - a.id);
  const out: Array<{ kind: DamageKind; version: VersionFacts }> = [];

  // ── shrunk ────────────────────────────────────────────────────────────────
  const peak = newestFirst.reduce((n, v) => Math.max(n, v.chars), 0);
  if (peak >= RECOVERY_MIN_CHARS && size(current) <= peak * RECOVERY_SHRUNK_RATIO) {
    out.push({ kind: "shrunk", version: newestFirst.find((v) => v.chars >= peak * RECOVERY_GOOD_RATIO)! });
  }

  // ── repeated ──────────────────────────────────────────────────────────────
  // Only runs that appeared at some point — some earlier version lacks them. A
  // divider the note always had is not damage (and a later one is still only
  // proposed for review). A version lacks a run when its own longest run of
  // that character is shorter, so per character the shortest introduced run
  // decides.
  const introduced = new Map<string, number>();
  for (const m of current.matchAll(new RegExp(REPEAT_RUN.source, "gu"))) {
    const char = m[1]!;
    const n = m[0].length / char.length;
    if (n >= (introduced.get(char) ?? Infinity)) continue;
    if (newestFirst.some((v) => (v.runs.get(char) ?? 0) < n)) introduced.set(char, n);
  }
  if (introduced.size > 0) {
    const clean = newestFirst.find(
      (v) => v.chars > 0 && [...introduced].every(([char, n]) => (v.runs.get(char) ?? 0) < n),
    );
    if (clean) out.push({ kind: "repeated", version: clean });
  }
  return out;
}

/** The verdict for one proposal, or null when it is what the note holds now. */
function judge(current: string, kind: DamageKind, version: VersionFacts, content: string): Assessment | null {
  if (content === current) return null;
  const novel = novelLines(current, content);
  return {
    kind,
    // The loop's output IS novel text, so "repeated" is always a judgement call.
    status: kind === "shrunk" && novel.length === 0 ? "restore" : "review",
    proposedVersionId: version.id,
    proposedAt: version.createdAt,
    proposedChars: version.chars,
    novelLines: novel,
  };
}

/**
 * Judge one note: is its current text damaged, and which version would restore
 * it? `versions` in any order. Pure, for tests.
 */
export function assessNote(current: string, versions: VersionText[]): Assessment | null {
  const texts = new Map(versions.map((v) => [v.id, v.content]));
  for (const p of proposals(current, versions.map(versionFacts))) {
    const verdict = judge(current, p.kind, p.version, texts.get(p.version.id)!);
    if (verdict) return verdict;
  }
  return null;
}

/**
 * {@link assessNote} over stored versions, holding one version's text at a
 * time. `bytes` is each text's stored size, never below its length, so a note
 * that can't have shrunk and repeats nothing is answered without opening any.
 */
export async function assessStoredNote(
  current: string,
  versions: Array<{ id: number; createdAt: string; bytes: number }>,
  read: (id: number) => Promise<string>,
): Promise<Assessment | null> {
  const largest = versions.reduce((n, v) => Math.max(n, v.bytes), 0);
  const mayHaveShrunk = largest >= RECOVERY_MIN_CHARS && size(current) <= largest * RECOVERY_SHRUNK_RATIO;
  if (!mayHaveShrunk && !REPEAT_RUN.test(current)) return null;
  const facts: VersionFacts[] = [];
  for (const v of versions) {
    facts.push(versionFacts({ id: v.id, createdAt: v.createdAt, content: await read(v.id) }));
  }
  for (const p of proposals(current, facts)) {
    const verdict = judge(current, p.kind, p.version, await read(p.version.id));
    if (verdict) return verdict;
  }
  return null;
}

export interface RecoveryCandidate extends Assessment {
  docId: string;
  path: string;
  currentChars: number;
}

/**
 * Every damaged note in a vault that `canEdit` allows, with its proposal.
 * Reads each candidate's live text through the doc writer, so an open note is
 * judged on what editors see, not on the stored log alone.
 */
export async function listRecoveryCandidates(
  vaultId: string,
  deps: {
    docWriter: Pick<DocWriter, "peekContent">;
    canEdit: (docId: string) => Promise<boolean>;
    db?: Queryable;
    /** W3: the request's vault key for a keyed vault. */
    crypto?: DocCrypto;
  },
): Promise<RecoveryCandidate[]> {
  const db = deps.db ?? defaultPool;
  const { rows: notes } = await db.query<{ id: string; rel_path: string }>(
    `SELECT n.id, n.rel_path FROM notes n
      WHERE n.vault_id = $1 AND n.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM note_versions v WHERE v.doc_id = n.id)
      ORDER BY n.rel_path`,
    [vaultId],
  );
  const out: RecoveryCandidate[] = [];
  for (const note of notes) {
    if (!(await deps.canEdit(note.id))) continue;
    const current = (await deps.docWriter.peekContent(vaultId, note.id, deps.crypto)) ?? "";
    const { rows } = await db.query<{ id: string; created_at: Date; bytes: number }>(
      `SELECT v.id, v.created_at, (${VERSION_SIZE})::int AS bytes
         FROM note_versions v ${VERSION_TEXT_JOIN}
        WHERE v.doc_id = $1 AND ${VERSION_CONTENT} IS NOT NULL`,
      [note.id],
    );
    const verdict = await assessStoredNote(
      current,
      rows.map((r) => ({ id: Number(r.id), createdAt: new Date(r.created_at).toISOString(), bytes: r.bytes })),
      async (id) => {
        const one = await db.query<{ content: string; content_enc: Buffer | null; sha256: string }>(
          `SELECT v.sha256, ${VERSION_CONTENT} AS content, ${VERSION_CONTENT_ENC} AS content_enc
             FROM note_versions v ${VERSION_TEXT_JOIN} WHERE v.id = $1`,
          [id],
        );
        const row = one.rows[0]; // gone when an old version was just dropped
        return row ? (resolveText(row, { vaultId, docId: note.id, sha: row.sha256 }, deps.crypto) ?? "") : "";
      },
    );
    if (verdict) {
      out.push({ docId: note.id, path: note.rel_path, currentChars: size(current), ...verdict });
    }
  }
  return out;
}

export interface RecoveryItem {
  docId: string;
  versionId: number;
}

export type RecoveryResult =
  | { docId: string; ok: true; preRevertVersionId: number | null }
  | { docId: string; ok: false; error: "unknown_note" | "no_write_access" | "unknown_version" };

/**
 * Restore each reviewed (note, version) pair, forward-only. The caller has
 * already checked the vault role; `canEdit` is the per-note gate.
 */
export async function applyRecovery(
  vaultId: string,
  items: RecoveryItem[],
  userId: string,
  deps: {
    docWriter: Pick<DocWriter, "readContent" | "setContent">;
    canEdit: (docId: string) => Promise<boolean>;
    db?: Queryable;
    /** W3: the request's vault key for a keyed vault. */
    crypto?: DocCrypto;
  },
): Promise<RecoveryResult[]> {
  const db = deps.db ?? defaultPool;
  const results: RecoveryResult[] = [];
  for (const { docId, versionId } of items) {
    const { rows: note } = await db.query(
      "SELECT 1 FROM notes WHERE id = $1 AND vault_id = $2 AND deleted_at IS NULL",
      [docId, vaultId],
    );
    if (!note[0]) {
      results.push({ docId, ok: false, error: "unknown_note" });
      continue;
    }
    if (!(await deps.canEdit(docId))) {
      results.push({ docId, ok: false, error: "no_write_access" });
      continue;
    }
    const { rows } = await db.query<{ content: string; content_enc: Buffer | null; sha256: string }>(
      `SELECT v.sha256, ${VERSION_CONTENT} AS content, ${VERSION_CONTENT_ENC} AS content_enc
         FROM note_versions v ${VERSION_TEXT_JOIN}
        WHERE v.id = $1 AND v.doc_id = $2 AND ${VERSION_CONTENT} IS NOT NULL`,
      [versionId, docId],
    );
    if (!rows[0]) {
      results.push({ docId, ok: false, error: "unknown_version" });
      continue;
    }
    const target = resolveText(rows[0], { vaultId, docId, sha: rows[0].sha256 }, deps.crypto);
    if (target == null) {
      results.push({ docId, ok: false, error: "unknown_version" });
      continue;
    }
    const current = await deps.docWriter.readContent(vaultId, docId, deps.crypto);
    const preRevertVersionId = await recordVersion(
      { vaultId, docId, content: current, cause: "pre-revert", authorId: userId, crypto: deps.crypto },
      db,
    );
    if (sha256Hex(current) !== sha256Hex(target)) {
      await deps.docWriter.setContent(vaultId, docId, target, { userId, crypto: deps.crypto });
    }
    await stampLastEdited(docId, userId, db);
    results.push({ docId, ok: true, preRevertVersionId });
  }
  return results;
}
