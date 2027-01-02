import { sealBlobScoreRow, sealBlobTextRow } from "../../index/sealed-index.js";
import { searchRowWritten } from "../../index/indexer.js";
import { docCryptoOf, refuseKeyIncapableClient, requireVaultKey } from "../../crypto/transport.js";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { pipeline, Readable, Transform } from "node:stream";
import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { PoolClient } from "pg";
import type { Queryable } from "../../yjs/persistence.js";
import { pool } from "../../db/pool.js";
import { orgRole, vaultOrg } from "../../permissions/lookup.js";
import {
  canEditDoc,
  canReadAttachment,
  awaitingRemoval,
  canWriteBlob,
  filterReadableBlobs,
} from "../../permissions/http-gates.js";
import { ACCOUNT_READ_ONLY_BODY, refusedForBilling } from "../../permissions/http-gates.js";
import { getSession } from "../session.js";
import { relAssetPath } from "../../render/note-html.js";
import { config } from "../../config.js";
import { pgText } from "../../db/text.js";
import { NO_VECTOR } from "../../index/embedder.js";
import { searchTokenSet, sealedTokenSet } from "../../index/search-tokens.js";
import { ByteBudget, MAX_UPLOAD_QUEUE, UPLOAD_WAIT_MS } from "../../blobs/admission.js";
import { pacedBody, SlowBodyError } from "../../blobs/paced-body.js";
import {
  BLOB_MIME_ENFORCE,
  MAX_BLOB_BYTES,
  MAX_INFLIGHT_UPLOAD_BYTES,
} from "../../blobs/config.js";
import { objectKey, uploadObjectKey } from "../../blobs/keys.js";
import { objectStillReferenced, blobsDeleted, uploadPending } from "../../blobs/gc.js";
import { docsReferencing } from "../../blobs/refs.js";
import { refsAreCurrent } from "../../blobs/attachment-cleanup.js";
import {
  currentVersion,
  lockVersions,
  makeCurrent,
  NEXT_VERSION_AT,
  NO_VERSION,
  VERSION_AT,
  versionBase,
  versionConflict,
  type VersionRow,
} from "../../blobs/versions.js";
import { createResolverCache, effectivePermission } from "../../permissions/resolver.js";
import { readsWholeVault } from "../../permissions/vault-docs.js";
import {
  canSyncAttachments,
  storageLimitBytes,
  effectiveStorageLimit,
  accountStorageLimitBytes,
  accountStorageUsed,
} from "../../billing/entitlements.js";
import { teamModel } from "../../billing/plan.js";
import { verifyUploadToken } from "../../blobs/upload-token.js";
import {
  registerCtx,
  registerFile,
  type FileRow,
  type FileResult,
} from "../../registry/batch-ops.js";
import {
  categoryForMime,
  hasMagicSignature,
  isAllowedMime,
  maxBytesForMime,
  normalizeMime,
  sniffMime,
  storedMime,
} from "../../blobs/formats.js";
import {
  BlobStoreError,
  createBlobStore,
  resolveStoreForRow,
  storageKeyForRow,
  type BlobStore,
  type CompletedPart,
  type PresignedMultipart,
} from "../../blobs/store.js";

/**
 * Attachment blob routes (spec 02 §2/§5A). Routes only: where the bytes live is
 * `src/blobs/` — the store adapter, its Postgres provider, the format
 * allow-list and the upload admission budget.
 *
 * Authorization mirrors the registry routes and then applies the attachment
 * sync entitlement for standalone files. Embedded attachments sync on every
 * plan within storage quotas; standalone files require Pro when billing is on. A plan refusal is
 * always 402 `attachment_sync_requires_pro`; deletion stays available so a
 * downgrade never prevents cleanup of bytes already stored.
 *
 *   POST /api/vaults/:vaultId/blobs          raw binary body → store (legacy, dedupe by sha256)
 *   POST /api/vaults/:vaultId/blobs/intent   declare a file → dedupe answer or an upload URL
 *   PUT  /api/blobs/:id/data?t=              the bytes, for a provider with no object store
 *   POST /api/blobs/:id/parts                more presigned part URLs (multipart)
 *   POST /api/blobs/:id/complete             verify what landed and publish the blob
 *   GET  /api/vaults/:vaultId/blobs          list metadata
 *   GET  /api/vaults/:vaultId/file-tombstones ids of deleted tree files
 *   GET  /api/blobs/:id                      download bytes with the stored mime
 *   GET  /api/blobs/:id/url                  a URL to fetch the bytes from
 *   HEAD /api/blobs/:id                      the same headers, no body
 *   PUT  /api/vaults/:vaultId/blobs/:blobId/text   the file's extracted plain text
 *   DELETE /api/blobs/:id                    remove an attachment (409 if referenced)
 *   GET  /api/vaults/:vaultId/storage        how much of the quota this vault uses
 *
 * THE INTENT FLOW, and why it is the same three steps for both providers:
 *
 *   intent → (deduped? done) → PUT the bytes → complete
 *
 * The legacy POST answers "do you already have this?" by sending the whole file
 * and reading `deduped: true` off the response, so every new device re-uploads
 * every attachment in full to learn that nothing was needed. `intent` answers it
 * with a JSON round trip and ZERO bytes, and checks ACL, rel_path, MIME, the
 * size cap and (PR 2c) quota BEFORE anything moves. The S3 provider returns a
 * presigned bucket URL and the Postgres provider returns a signed same-origin
 * `PUT /api/blobs/:id/data?t=`, in the same envelope, so the client has one code
 * path. The legacy POST keeps working unchanged, forever — shipped desktops use
 * it, and they feature-detect the new flow by a 404 on intent.
 */
export const blobRoutes = new Hono();

/**
 * `/health` feature: `POST /vaults/:vaultId/blobs/intent` accepts
 * `register: { docId, relPath, folderId? }` and `complete` creates the `files`
 * row with the bytes (one-step file upload, migration 048). A desktop that does
 * not see it keeps the old `POST /api/files` + intent → PUT → complete flow,
 * which is unchanged.
 */
export const FILES_WITH_BYTES_FEATURE = "files-with-bytes";

/**
 * `/health` feature: `intent` accepts `size: 0` (an empty `__init__.py`, an empty
 * `.gitkeep`-style file). It answers like a dedupe hit: nothing to upload. A
 * desktop that does not see it keeps empty files local, as it always has.
 */
export const EMPTY_FILES_FEATURE = "empty-files";

/**
 * `/health` feature: a large upload can be picked up again. `intent` takes
 * `resumable: true` and the `uploadId` it had, `POST /blobs/:id/parts` works on
 * the sign-in, and `DELETE /blobs/:id/upload` gives an upload up. Only where the
 * storage takes uploads in parts.
 */
export const RESUMABLE_FILES_FEATURE = "resumable-files";

/** sha256 of zero bytes: the only content a 0-byte file can have. */
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/**
 * Who hears that a one-step upload created or moved a `files` row.
 *
 * `blobRoutes` is a module-level router with no deps object, unlike the
 * registry routes, so the app wires the same `onRegistryChanged` in here
 * (`http/app.ts`). Unset (tests that mount the router alone) ⇒ no broadcast.
 */
let registryNotifier: ((vaultId: string, originId: string | null) => void) | null = null;
export function setBlobRegistryNotifier(
  fn: ((vaultId: string, originId: string | null) => void) | null | undefined,
): void {
  registryNotifier = fn ?? null;
}
/** Same header as `registry.ts ORIGIN_HEADER`; spelled out here because
 *  `registry.ts` imports this module (a cycle otherwise). */
const ORIGIN_HEADER = "x-baalda-origin";
function registryChanged(c: Context, vaultId: string): void {
  try {
    registryNotifier?.(vaultId, c.req.header(ORIGIN_HEADER) ?? null);
  } catch (err) {
    console.warn(`[blobs] registry broadcast for ${vaultId} failed:`, err);
  }
}

/** The registration a one-step intent carries, and the blob row stores. */
interface PendingRegister {
  docId: string;
  relPath: string;
  folderId: string | null;
}

/** `register` from an intent body, or a 400 reason. Absent ⇒ null (old flow). */
function parseRegister(raw: unknown): PendingRegister | { invalid: string } | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return { invalid: "register must be an object" };
  const r = raw as Record<string, unknown>;
  const docId = normalizeDocId(r.docId);
  if (!docId) return { invalid: "register.docId is required" };
  const relPath = typeof r.relPath === "string" ? r.relPath : null;
  if (!relPath || relPath.length > 1024) return { invalid: "register.relPath is required" };
  if (r.folderId !== undefined && r.folderId !== null && typeof r.folderId !== "string") {
    return { invalid: "register.folderId must be a string or null" };
  }
  return { docId, relPath, folderId: typeof r.folderId === "string" && r.folderId ? r.folderId : null };
}

/** The stored column, read defensively (JSONB comes back parsed). */
function storedRegister(raw: unknown): PendingRegister | null {
  const parsed = parseRegister(raw);
  return parsed && !("invalid" in parsed) ? parsed : null;
}

/**
 * A refused registration, as `POST /api/files` answers it — same statuses,
 * same codes, so the desktop explains a one-step refusal exactly like a
 * two-step one.
 */
async function registerRefusal(
  c: Context,
  out: Extract<FileResult, { status: "error" }>,
  vaultId?: string | null,
): Promise<Response> {
  if (out.code === "no_write_access" && vaultId && (await refusedForBilling(await vaultOrg(vaultId)))) {
    return c.json(ACCOUNT_READ_ONLY_BODY, 402);
  }
  switch (out.code) {
    case "note_limit_reached":
      return c.json({ error: out.message, code: out.code, limit: out.limit || 20000 }, 402);
    case "path_folder_mismatch":
    case "transient_file":
      return c.json({ error: out.message, code: out.code }, 400);
    case "root_frozen":
      return c.json(
        { error: "This vault's root is frozen. Create this inside a folder instead.", code: "root_frozen" },
        403,
      );
    case "not_readable":
    case "doc_id_conflict":
      return c.json({ error: out.message, code: out.code }, 409);
    default:
      return c.json(
        { error: "You do not have permission to create a file here.", code: "no_write_access" },
        403,
      );
  }
}

/**
 * Run `registerFile` on one checked-out connection, inside a transaction.
 *
 * `commit: false` is the intent's DRY RUN: the exact gate sequence the files
 * route runs (adopt-by-path, `resolveParentFolder` → `path_folder_mismatch`,
 * `canCreateIn` / `vaultRootWritable`, frozen root) with the insert rolled
 * back, so a 400/403 leaves nothing behind and a pass proves the create would
 * succeed right now. `inTx` runs before COMMIT with the same client — that is
 * how `complete` marks the blob ready in the transaction that creates the row.
 */
async function withRegistration<T>(
  vaultId: string,
  userId: string,
  reg: PendingRegister,
  commit: boolean,
  inTx: (
    out: FileResult,
    client: import("pg").PoolClient,
  ) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    const register = async () => {
      await client.query("BEGIN");
      return registerFile(registerCtx(vaultId, userId, client), {
        path: reg.relPath,
        docId: reg.docId,
        folderId: reg.folderId,
      });
    };
    // Another file took this path at the same moment. A failed insert ends the
    // transaction, so the winner can only be read, and answered, in a new one.
    const out = await register().catch(async (err) => {
      if (!["23505", "25P02"].includes((err as { code?: string })?.code ?? "")) throw err;
      await client.query("ROLLBACK");
      return register();
    });
    let result: T;
    try {
      result = await inTx(out, client);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
    if (commit && out.status !== "error") await client.query("COMMIT");
    else await client.query("ROLLBACK");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** One person's uploads reserve at most one full-size file's worth at a time. */
const uploadBudget = new ByteBudget(MAX_INFLIGHT_UPLOAD_BYTES, MAX_UPLOAD_QUEUE, UPLOAD_WAIT_MS, MAX_BLOB_BYTES, MAX_UPLOAD_QUEUE / 2);

function tooSlow(c: Context): Response {
  return c.json({ error: "The upload stopped or was too slow. Try again", code: "upload_too_slow" }, 408);
}

/** One stable contract for every authenticated attachment-sync surface. */
async function attachmentSyncDenied(orgId: string, relPath: string | null, docId: string | null): Promise<boolean> {
  // Editor-owned attachments are part of notes on every plan. A registered
  // standalone file still requires Pro, even if its path resembles an embed.
  if (!docId && safeAttachmentRelPath(relPath)) return false;
  return !(await canSyncAttachments(orgId));
}

/**
 * An upload whose path resolved to neither a registered `files` row nor an
 * `attachments/` path. That is a standalone file by definition — so on a vault
 * that cannot sync standalone files, the plan is the real answer and it must
 * come FIRST. Answering 400 `invalid_rel_path` instead hid the 402 the desktop
 * reacts to (upgrade notice, stop retrying): a Free vault's binaries retried a
 * guaranteed 400 on every pass, forever, with no explanation (prod 2026-09-23).
 */
async function unlocatedUpload(c: Context, orgId: string): Promise<Response> {
  if (!(await canSyncAttachments(orgId))) return attachmentSyncRequired(c);
  return c.json(
    {
      error: "Attachment path must be a vault-relative path under attachments/",
      code: "invalid_rel_path",
    },
    400,
  );
}

function attachmentSyncRequired(c: Context): Response {
  return c.json(
    {
      error: teamModel()
        ? "Standalone file sync requires the Team plan"
        : "Standalone file sync requires a Pro vault",
      // Wire code kept: desktops match it exactly.
      code: "attachment_sync_requires_pro",
      requiredPlan: teamModel() ? "team" : "pro",
    },
    402,
  );
}

/** Bytes handed to the magic-byte sniff. 64 KB, not 4, because the zip family
 *  (docx/xlsx/pptx/zip) is told apart by an entry name in the archive's
 *  directory rather than by its first four bytes. */
const SNIFF_BYTES = 64 * 1024;

interface BlobRow {
  id: string;
  sha256: string;
  size: string | number;
  mime: string | null;
  rel_path: string | null;
  filename: string | null;
  /** The `files` doc these bytes are, or null for an `attachments/` drop. */
  doc_id?: string | null;
}

const BLOB_ROW_COLUMNS = "id, sha256, size, mime, rel_path, filename, doc_id";

function toMeta(row: BlobRow): {
  id: string;
  sha256: string;
  size: number;
  mime: string | null;
  relPath: string | null;
  filename: string | null;
  docId: string | null;
} {
  return {
    id: row.id,
    sha256: row.sha256,
    size: Number(row.size),
    mime: row.mime,
    relPath: row.rel_path,
    filename: row.filename,
    docId: row.doc_id ?? null,
  };
}

/**
 * Is this a rel_path an attachment may be stored under?
 *
 * Same rules as `render/note-html.ts relAssetPath` (no scheme, no backslash, no
 * `..`, no empty segment — a Windows drive letter is caught as a scheme), plus
 * the requirement that it live under `attachments/`. That last part is what
 * makes the value safe to hand back to a client: the desktop writes a
 * server-supplied rel_path to disk through `ensure_attachment_rel`, so a path
 * outside `attachments/` is at best dead weight and at worst a write the
 * desktop is right to refuse. Until now `..` was simply stored.
 */
function safeAttachmentRelPath(raw: string | null): string | null {
  if (!raw) return null;
  const rel = relAssetPath(raw);
  if (rel === null) return null;
  const segments = rel.split("/");
  if (segments.length < 2 || segments[0] !== "attachments") return null;
  return rel;
}

/**
 * Where a blob's bytes belong, given what the client claimed.
 *
 * Two kinds of blob, and only one of them may name its own path. A TREE FILE
 * (`docId` naming a `files` row in this vault) takes the path the registry
 * already stores for that row — the server's own value, validated when the file
 * was registered (`resolveParentFolder`, so `rel_path` and `folder_id` agree)
 * and therefore not something a client can talk us into. An `attachments/` drop
 * has no registry row to ask, so its path is the caller's and goes through
 * {@link safeAttachmentRelPath}, which is what keeps a server-supplied path
 * something the desktop's `ensure_attachment_rel` will accept.
 *
 * That split is the whole reason binaries may now live anywhere in the tree
 * without loosening the anti-IDOR rule: `Team/q3.xlsx` is only ever accepted
 * because THIS server already knows a file by that path and that id.
 */
async function resolveBlobRelPath(
  vaultId: string,
  docId: string | null,
  claimed: string | null,
): Promise<{ relPath: string; docId: string | null } | null> {
  if (docId) {
    const { rows } = await pool.query<{ path: string }>(
      "SELECT path FROM files WHERE id = $1 AND vault_id = $2",
      [docId, vaultId],
    );
    if (rows[0]) return { relPath: rows[0].path, docId };
  }
  const rel = safeAttachmentRelPath(claimed);
  // An unresolvable docId is dropped rather than stored: a doc_id that names no
  // file would send every ACL check down a branch with nothing behind it.
  return rel === null ? null : { relPath: rel, docId: null };
}

/** The same place on a disk that ignores capitals. */
function samePlace(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
}

/** A doc id, if it looks like one at all. Ids are TEXT server-side (Better Auth
 *  emits TEXT and clients supply their own), so the only real rule is a bound. */
function normalizeDocId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  return s.length > 0 && s.length <= 255 ? s : null;
}

/**
 * Adopt a doc_id onto a blob that has none.
 *
 * Only ever NULL → set. A blob is content-addressed per vault, so two tree
 * files with byte-identical contents share one row and only the first can own
 * it; letting the second overwrite `doc_id` would move the ACL of a file
 * someone can read onto whichever copy was uploaded last. First writer wins,
 * and the loser keeps the (weaker, path-based) attachment branch — the same
 * identical-bytes limitation the desktop's sha-keyed attachment diff already
 * has.
 */
async function adoptDocId(blobId: string, docId: string): Promise<void> {
  try {
    await pool.query(
      "UPDATE blobs SET doc_id = $2, updated_at = now() WHERE id = $1 AND doc_id IS NULL",
      [blobId, docId],
    );
  } catch (err) {
    // 23505 on `blobs_vault_sha_doc_idx` (migration 029): a concurrent upload
    // already claimed this content for the same doc. The other row is just as
    // good an answer — the bytes are identical by construction — so the caller
    // keeps the unclaimed row rather than getting a 500 for a race it won
    // nothing by losing.
    if ((err as { code?: string })?.code !== "23505") throw err;
    console.info(`[blobs] ${blobId} lost the adopt race for file ${docId}; leaving it unclaimed`);
  }
}

/** 64 lowercase hex characters, or null. */
function normalizeSha(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(s) ? s : null;
}

function shaEquals(a: string, b: string): boolean {
  // Not a secret, but constant-time costs nothing and keeps the habit.
  return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// ── upload ────────────────────────────────────────────────────────────────
blobRoutes.post(
  "/vaults/:vaultId/blobs",
  // The size cap has to be enforced BEFORE the body is buffered, otherwise it
  // protects nothing: `arrayBuffer()` on a 10 GB request kills the process long
  // before any post-read check could run. Hono's bodyLimit answers 413 straight
  // from the Content-Length when there is one (no body read at all), and for a
  // chunked/length-less request it reads incrementally and aborts the moment the
  // running total passes maxSize — so the limit is not spoofable by omitting or
  // lying about Content-Length.
  bodyLimit({
    maxSize: MAX_BLOB_BYTES,
    onError: (c) => c.json({ error: "Attachment too large" }, 413),
  }),
  async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);

    const vaultId = c.req.param("vaultId");
    const org = await vaultOrg(vaultId);
    if (!org) return c.json({ error: "Unknown vault" }, 404);
    if (!(await orgRole(org, session.userId))) {
      return c.json({ error: "Not a member of this vault" }, 403);
    }
    // Keyed vault + a build without vault keys: 426, nothing stored.
    const outdated = await refuseKeyIncapableClient(c, vaultId);
    if (outdated) return outdated;
    // ── validation, all of it before a single byte of body is read ──────────
    const filename = c.req.header("x-file-name") ?? c.req.query("filename") ?? null;
    // `x-doc-id`: these bytes are a registered tree file, not an anonymous
    // drop. It decides both the path (the registry's, not the caller's) and
    // which ACL the write is judged against, so it is read before the gate.
    const claimedDoc = normalizeDocId(c.req.header("x-doc-id") ?? c.req.query("docId"));
    const located = await resolveBlobRelPath(
      vaultId,
      claimedDoc,
      c.req.header("x-rel-path") ?? c.req.query("relPath") ?? filename,
    );
    if (!located) return unlocatedUpload(c, org);
    const { relPath, docId } = located;
    if (await attachmentSyncDenied(org, relPath, docId)) return attachmentSyncRequired(c);

    // Uploading is a write. A Read-only vault has to refuse it too, or
    // "read-only" would let anyone keep adding bytes to the vault's blob store;
    // for a tree file the gate is its own folder's (see `canWriteBlob`).
    if (!(await canWriteBlob(session.userId, { vault_id: vaultId, rel_path: relPath, doc_id: docId }))) {
      if (await refusedForBilling(org)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
      return c.json({ error: "This vault is read-only for you" }, 403);
    }

    const headerSha = normalizeSha(c.req.header("x-sha256"));
    if (headerSha && !(await mayReplaceAttachment(session.userId, vaultId, relPath, docId ? null : headerSha))) {
      return c.json(ATTACHMENT_IN_USE, 403);
    }

    let mime = normalizeMime(c.req.header("content-type")) || "application/octet-stream";
    if (!isAllowedMime(mime)) {
      if (BLOB_MIME_ENFORCE === "reject") {
        return c.json(
          { error: `Unsupported attachment type: ${mime}`, code: "unsupported_media_type" },
          415,
        );
      }
      const ext = fileExt(relPath);
      console.warn(
        `[blobs] BLOB_MIME_ENFORCE=warn: storing a .${ext} file with unlisted mime ${mime}`,
      );
    }

    const store = await createBlobStore();
    // The category ceiling, clamped to what this provider can actually hold.
    // On Postgres that clamp is the whole story (everything lands on
    // MAX_BLOB_BYTES, which bodyLimit has already enforced); the per-category
    // number starts to matter with a provider that streams.
    const sizeCap = Math.min(maxBytesForMime(mime), store.maxBytes(categoryForMime(mime)));

    // `x-sha256`: the client telling us what it is about to send. When the
    // content is already here, the upload is answered from the header alone and
    // ZERO bytes move — which is the whole point of sending it. (Claiming a
    // hash you do not have gets you metadata for a blob in a vault you can
    // already list, so there is nothing to gain by lying.) When it is new, the
    // header is verified against the real hash below.
    const claimedSha = normalizeSha(c.req.header("x-sha256"));
    if (claimedSha) {
      const hit = await claimableHit(c, await findBlob(vaultId, claimedSha, docId, relPath), session.userId, vaultId, docId, relPath);
      if (hit) return c.json({ ...toMeta(await claimDoc(hit, docId, relPath)), deduped: true }, 200);
    }
    // `x-base-sha256` / `?baseSha=`: the version this edit started from (see
    // `staleBaseConflict`). Judged before the body is read.
    const stale = await staleBaseConflict(
      vaultId,
      docId,
      normalizeSha(c.req.header("x-base-sha256") ?? c.req.query("baseSha")),
      claimedSha,
    );
    if (stale) return staleBase(c, stale);

    // Admission control, after auth (so anonymous callers can never occupy the
    // budget) and before the body is materialized. Reserve the declared size,
    // clamped to the hard cap; an absent/garbage Content-Length reserves the
    // whole cap, which is the honest worst case for a body we can't size yet.
    const declared = Number(c.req.header("content-length"));
    const reserve =
      Number.isFinite(declared) && declared > 0
        ? Math.min(Math.trunc(declared), MAX_BLOB_BYTES)
        : MAX_BLOB_BYTES;
    if (!(await uploadBudget.acquire(reserve, session.userId))) {
      return c.json({ error: "Too many uploads in flight. Retry shortly" }, 503, {
        "Retry-After": "5",
      });
    }
    try {
      const chunks: Buffer[] = [];
      try {
        if (c.req.raw.body) for await (const chunk of pacedBody(c.req.raw.body)) chunks.push(chunk);
      } catch (e) {
        if (e instanceof SlowBodyError) return tooSlow(c);
        throw e;
      }
      const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      chunks.length = 0;
      if (buf.byteLength === 0) {
        return c.json({ error: "empty body" }, 400);
      }
      // Belt-and-braces: bodyLimit already enforced this above.
      if (buf.byteLength > MAX_BLOB_BYTES) {
        return c.json({ error: "Attachment too large" }, 413);
      }
      if (buf.byteLength > sizeCap) {
        return c.json(
          {
            error: `Attachment too large for ${categoryForMime(mime)} (max ${sizeCap} bytes)`,
            code: "attachment_too_large",
          },
          413,
        );
      }
      const sha256 = createHash("sha256").update(buf).digest("hex");
      if (claimedSha && !shaEquals(claimedSha, sha256)) {
        return c.json(
          { error: "x-sha256 does not match the uploaded bytes", code: "sha_mismatch" },
          400,
        );
      }

      // Do the bytes agree with the declared type? Only for formats that HAVE a
      // signature — text has none, and `application/octet-stream` declares
      // nothing to contradict. A file named after another type is kept under its
      // real one (see `storedMime`), as long as it fits that type's size.
      if (hasMagicSignature(mime)) {
        const sniffed = await sniffMime(buf.subarray(0, SNIFF_BYTES));
        const real = storedMime(mime, sniffed);
        if (!real) {
          return c.json(
            {
              error: `Content-Type ${mime} does not match the uploaded bytes (${sniffed})`,
              code: "content_type_mismatch",
            },
            400,
          );
        }
        if (buf.byteLength > Math.min(maxBytesForMime(real), store.maxBytes(categoryForMime(real)))) {
          return c.json({ error: `Too large for ${real}`, code: "attachment_too_large" }, 413);
        }
        mime = real;
      }

      // Dedupe per vault by content hash: return the existing row if present.
      // Doing this before the bytes are handed to the store means a re-upload of
      // known content never pays the encode/serialize cost at all.
      const found = await findBlob(vaultId, sha256, docId, relPath);
      // The caller holds the bytes; a row at a path they can't read still isn't
      // the answer, since it names that path.
      const existing = docId ? found : await claimableHit(c, found, session.userId, vaultId, docId, relPath);
      if (existing) {
        return c.json({ ...toMeta(await claimDoc(existing, docId, relPath)), deduped: true }, 200);
      }
      if (!(await mayReplaceAttachment(session.userId, vaultId, relPath, docId ? null : sha256))) {
        return c.json(ATTACHMENT_IN_USE, 403);
      }
      // New bytes count against the storage limit here exactly as at intent.
      const quotaRoom = await storageRoom(vaultId, org);
      const quota = quotaRoom && (await overStorage(quotaRoom, vaultId, org, buf.byteLength, null, docId, relPath));
      if (quota) return c.json(quota, 402);

      const id = randomUUID();
      // The object key follows the provider exactly as the intent route does
      // (`objectKey` for S3/R2, NULL for postgres whose key IS the row id):
      // `blobs_external_key_chk` refuses an external row with no key, so a
      // direct upload against an S3-backed server used to 500 here and only
      // the presign flow could ever store a byte.
      const storageKey = store.provider === "postgres" ? null : objectKey(vaultId, sha256);
      // The row is created `pending` and the bytes are written into it through
      // the store, then it is flipped to `ready` — the flow PR 2b's
      // intent → PUT → complete needs, run here inside one transaction so a
      // half-written blob is never visible to a reader or to dedupe.
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // Asked once more with the vault's other uploads held back, so several
        // sent together can't each fit in the same room.
        if (quotaRoom) {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`blob-quota:${quotaRoom.scope}`]);
          const full = await overStorage(quotaRoom, vaultId, org, buf.byteLength, null, docId, relPath, client);
          if (full) {
            await client.query("ROLLBACK");
            return c.json(full, 402);
          }
        }
        const inserted = await client.query<BlobRow>(
          `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, rel_path, filename,
                              storage_provider, storage_key, status, created_by, doc_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $12, 'pending', $10, $11)
           ON CONFLICT DO NOTHING
           RETURNING ${BLOB_ROW_COLUMNS}`,
          [
            id,
            vaultId,
            org,
            sha256,
            buf.byteLength,
            mime,
            relPath,
            filename,
            store.provider,
            session.userId,
            docId,
            storageKey,
          ],
        );
        if (!inserted.rows[0]) {
          // Another request uploaded the same content between the dedupe read
          // and this insert. The per-doc unique index (migration 029) is what
          // settles it; the loser returns the winner's row rather than a 500.
          await client.query("ROLLBACK");
          const winner = await findBlob(vaultId, sha256, docId, relPath);
          if (winner && (docId || samePlace(winner.rel_path, relPath))) return c.json({ ...toMeta(await claimDoc(winner, docId, relPath)), deduped: true }, 200);
          return c.json({ error: "Upload conflicted. Retry" }, 409);
        }
        await store.put(
          {
            key: storageKey ?? id,
            blobId: id,
            vaultId,
            body: Readable.from(buf),
            size: buf.byteLength,
            mime,
            sha256,
            filename,
          },
          client,
        );
        await client.query("UPDATE blobs SET status = 'ready', updated_at = now() WHERE id = $1", [
          id,
        ]);
        await client.query("COMMIT");
        // After COMMIT: this row is the file's current content, so any older
        // ready row still claiming the same doc is a stale duplicate listing.
        await retireSupersededDocBlobs(docId, id);
        // A new ready blob: tell members' blob mirrors (see `complete`).
        registryChanged(c, vaultId);
        return c.json({ ...toMeta(inserted.rows[0]), deduped: false }, 201);
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        // The same content was finished at this path a moment earlier.
        const twin = (e as { code?: string })?.code === "23505" ? await findBlob(vaultId, sha256, docId, relPath) : undefined;
        if (twin && (docId || samePlace(twin.rel_path, relPath))) return c.json({ ...toMeta(twin), deduped: true }, 200);
        throw e;
      } finally {
        client.release();
      }
    } finally {
      uploadBudget.release(reserve, session.userId);
    }
  },
);

/**
 * The ready row this upload may dedupe onto — content hash AND doc.
 *
 * `docId` is load-bearing, not a filter for tidiness. Keyed on `(vault, sha256)`
 * alone, two REGISTERED FILES holding identical bytes at different paths
 * collapsed into one row with one `rel_path` and one `doc_id`: the second file
 * never appeared in `GET /vaults/:id/blobs` (so a new device could not
 * materialize it), and deleting the FIRST file ran `deleteDocBlobs` over the
 * shared row and took the second one's bytes with it (migration 029).
 *
 * So a tree file matches only its OWN row, or an unclaimed one it can adopt
 * (`claimDoc`) — never another file's. An attachment (`docId` null) matches only
 * unclaimed rows, which keeps the zero-bytes-moved dedupe that makes a fresh
 * device settle a vault full of attachments cheaply. When both are on offer the
 * doc's own row wins, because adopting the unclaimed one would leave two rows
 * claiming the same content for the same doc.
 */
/**
 * A dedupe hit found only by the hash the client CLAIMED (no bytes sent yet)
 * may be bound to the caller's file only if the caller can already read it, or
 * it already is that file's. Knowing a hash is no proof of holding the
 * content: otherwise anyone who knew (or guessed) a file's hash could copy its
 * bytes onto a file of their own and download them, or rebind someone else's
 * attachment. A hit refused here is treated as a miss, and the bytes are asked
 * for. Without a file id (an attachment) the row at the caller's own path is
 * the answer; one at another path only when they can read it, since the answer
 * names that path.
 */
async function claimableHit(
  c: Context,
  hit: BlobRow | undefined,
  userId: string,
  vaultId: string,
  docId: string | null,
  relPath: string | null,
): Promise<BlobRow | undefined> {
  if (!hit || !(await storedAsClaimed(hit, userId))) return undefined;
  if (docId ? hit.doc_id === docId : samePlace(hit.rel_path, relPath)) return hit;
  let crypto: ReturnType<typeof docCryptoOf> | undefined;
  if (!hit.doc_id) {
    const vkr = await requireVaultKey(c, vaultId);
    if (!vkr.ok) return undefined;
    crypto = docCryptoOf(vaultId, vkr);
  }
  return (await canReadAttachment(userId, vaultId, hit.rel_path, hit.doc_id, undefined, crypto)) ? hit : undefined;
}

/** Have an upload's own key emptied again once its URL no longer writes there. */
async function deleteWhenUrlEnds(store: BlobStore, provider: string, key: string): Promise<void> {
  // The queue takes a row 30 s after its last attempt; this one's lies ahead.
  await pool.query(
    `INSERT INTO blob_deletions (provider, storage_key, last_attempt_at)
     VALUES ($1, $2, now() + make_interval(secs => $3))`,
    [provider, key, store.uploadTtlSeconds ?? 900],
  );
}

/**
 * Move a finished upload to a key of its own and return that key. A bucket that
 * can't copy keeps the upload where it is: the file matters more. When another
 * request settled it first, its key is the answer.
 */
async function settleUpload(store: BlobStore, row: UploadRow, key: string): Promise<string> {
  const settled = `${key.replace(/~[0-9a-f-]+$/, "")}~${randomUUID().slice(0, 13)}`;
  try {
    if (!(await store.copy!(key, settled))) return key;
  } catch (err) {
    console.warn(`[blobs] could not move ${row.id} to its own key:`, err);
    return key;
  }
  const { rowCount } = await pool.query(
    "UPDATE blobs SET storage_key = $3 WHERE id = $1 AND storage_key = $2 AND status = 'pending'",
    [row.id, key, settled],
  );
  if (rowCount) {
    await deleteWhenUrlEnds(store, row.storage_provider ?? "s3", key);
    return settled;
  }
  await store.delete(settled).catch(() => deleteWhenUrlEnds(store, row.storage_provider ?? "s3", settled));
  const { rows } = await pool.query<{ storage_key: string | null }>("SELECT storage_key FROM blobs WHERE id = $1", [row.id]);
  return rows[0]?.storage_key ?? key;
}

/**
 * Bytes sent straight to the bucket were never hashed by this server, so a row
 * someone ELSE made may hold anything under the hash it claims. It is read and
 * hashed once, the first time it would stand in for another person's upload; a
 * row that turns out wrong goes, and the real bytes are asked for.
 */
async function storedAsClaimed(hit: BlobRow, userId: string): Promise<boolean> {
  const { rows } = await pool.query<{
    storage_provider: string | null;
    storage_key: string | null;
    created_by: string | null;
    sha_verified: boolean;
  }>("SELECT storage_provider, storage_key, created_by, sha_verified FROM blobs WHERE id = $1", [hit.id]);
  const row = rows[0];
  if (!row) return false;
  if (row.sha_verified || row.created_by === userId) return true;
  try {
    const full = { ...hit, ...row };
    const store = await resolveStoreForRow(full);
    if (!store.contentSha) return true;
    const actual = await hashingTurn(() => store.contentSha!(storageKeyForRow(full)));
    // No object there: nothing to stand in with, and nothing to throw away.
    if (actual === null) return true;
    if (actual === hit.sha256) {
      await pool.query("UPDATE blobs SET sha_verified = true WHERE id = $1", [hit.id]);
      return true;
    }
  } catch (err) {
    // The bucket is out of reach: answered as before, asked again next time.
    console.warn(`[blobs] could not check ${hit.id}:`, err);
    return true;
  }
  console.warn(`[blobs] ${hit.id} does not hold what it says; removed`);
  await pool.query("DELETE FROM blobs WHERE id = $1", [hit.id]);
  blobsDeleted();
  return false;
}

/** Large copies being read in the background, one at a time, each asked for once. */
const largeChecks = new Set<string>();
let largeCheck: Promise<unknown> = Promise.resolve();

/** True while `hit` is a large object of someone else's that still has to be
 *  read before it may stand in for this person's upload. Books that reading. */
async function checkedLater(hit: BlobRow | undefined, userId: string): Promise<boolean> {
  if (!hit) return false;
  if (largeChecks.has(hit.id)) return true;
  const { rows } = await pool.query<{ due: boolean }>(
    "SELECT NOT sha_verified AND created_by IS DISTINCT FROM $2 AND storage_provider = 's3' AS due FROM blobs WHERE id = $1",
    [hit.id, userId],
  );
  if (!rows[0]?.due) return false;
  const threshold = (await createBlobStore()).multipartThresholdBytes;
  if (threshold === null || Number(hit.size) < threshold) return false;
  if (largeChecks.has(hit.id)) return true;
  // Past a few, the app simply asks again once there is room.
  if (largeChecks.size < MAX_LARGE_CHECKS) {
    largeChecks.add(hit.id);
    largeCheck = largeCheck
      .then(() => storedAsClaimed(hit, userId))
      .catch((err) => console.warn(`[blobs] could not check ${hit.id}:`, err))
      .finally(() => largeChecks.delete(hit.id));
  }
  return true;
}
const MAX_LARGE_CHECKS = 200;

/** Two objects are read for hashing at once, never a bucketful. */
const hashingLanes: Promise<unknown>[] = [Promise.resolve(), Promise.resolve()];
let nextLane = 0;
function hashingTurn<T>(work: () => Promise<T>): Promise<T> {
  const lane = nextLane++ % hashingLanes.length;
  const run = hashingLanes[lane].then(work);
  hashingLanes[lane] = run.catch(() => {});
  return run;
}

/**
 * Another file of this vault with exactly these bytes, for a large copy: the
 * bucket copies the object and the person sends nothing. Only one they can
 * open, and only bytes they sent themselves or this server has hashed.
 */
async function copyableTwin(vaultId: string, sha256: string, size: number, userId: string): Promise<BlobRow | undefined> {
  const { rows } = await pool.query<BlobRow>(
    `SELECT ${BLOB_ROW_COLUMNS}
       FROM blobs b
      WHERE b.vault_id = $1 AND b.sha256 = $2 AND b.size = $3 AND b.status = 'ready'
        AND b.storage_provider = 's3' AND b.doc_id IS NOT NULL
        AND (b.sha_verified OR b.created_by = $4)
      ORDER BY b.created_at ASC, b.id ASC
      LIMIT 20`,
    [vaultId, sha256, size, userId],
  );
  for (const r of rows) if (await canReadAttachment(userId, vaultId, r.rel_path, r.doc_id)) return r;
  return undefined;
}

async function findBlob(
  vaultId: string,
  sha256: string,
  docId: string | null = null,
  relPath: string | null = null,
): Promise<BlobRow | undefined> {
  const { rows } = await pool.query<BlobRow>(
    `SELECT ${BLOB_ROW_COLUMNS}
       FROM blobs b
      WHERE b.vault_id = $1 AND b.sha256 = $2 AND b.status = 'ready'
        AND (
          b.doc_id IS NULL
          OR b.doc_id = $3
          -- A row bound to a file that NO LONGER EXISTS is not a claimant; it is
          -- bytes stranded on an id the resolver cannot answer for. claimDoc
          -- rebinds it rather than leaving it there.
          OR NOT EXISTS (SELECT 1 FROM files f WHERE f.id = b.doc_id)
        )
      ORDER BY (b.doc_id IS NOT DISTINCT FROM $3) DESC, (b.doc_id IS NULL) DESC,
               (lower(b.rel_path) IS NOT DISTINCT FROM lower($4)) DESC,
               b.created_at ASC, b.id ASC
      LIMIT 1`,
    [vaultId, sha256, docId, relPath],
  );
  return rows[0];
}

/**
 * Optimistic concurrency for a registered file's content.
 *
 * The server keeps ONE version per doc ({@link retireSupersededDocBlobs}), so an
 * upload from a device that never saw a teammate's newer version would retire
 * that version — and the teammate's device, seeing its bytes gone, re-uploaded
 * them: two devices flipping one file forever. A client that names the version
 * its edit started from (`baseSha`) is refused when the doc has moved on, and
 * downloads the current version instead.
 *
 * Answers the doc's current ready row when it conflicts, null otherwise. No
 * base (an older client), no doc, no current row, or a current row whose sha is
 * the base or the incoming content ⇒ no conflict, i.e. exactly the old behavior.
 */
async function staleBaseConflict(
  vaultId: string,
  docId: string | null,
  baseSha: string | null,
  incomingSha: string | null,
): Promise<BlobRow | null> {
  if (!docId || !baseSha) return null;
  const { rows } = await pool.query<BlobRow>(
    `SELECT ${BLOB_ROW_COLUMNS}
       FROM blobs b
      WHERE b.vault_id = $1 AND b.doc_id = $2 AND b.status = 'ready'
      ORDER BY b.created_at DESC, b.id DESC`,
    [vaultId, docId],
  );
  if (rows.length === 0) return null;
  if (rows.some((r) => r.sha256 === baseSha || (incomingSha !== null && r.sha256 === incomingSha))) {
    return null;
  }
  return rows[0];
}

/** The base of a file its app never saw on the server: no version matches it. */
const NO_BASE = "none";

function staleBase(c: Context, current: BlobRow | VersionRow) {
  return c.json(
    {
      error: "This file changed on the server since your copy was synced",
      code: "stale_base",
      current: toMeta(current),
    },
    409,
  );
}

/**
 * Retire any OTHER ready row still claiming this doc.
 *
 * A file's content changes: a new upload for the same `doc_id` carries a new
 * sha256, and migration 029's per-doc dedupe slot means it lands in a row of its
 * OWN rather than overwriting the old one. Left alone, `GET /vaults/:id/blobs`
 * would list the doc twice — two paths, two hashes — and the desktop's diff
 * would flap between them, re-downloading one over the other forever.
 *
 * Deleting the loser queues its object through migration 027's trigger, and the
 * drain re-checks for a live row on the key first, so a sibling that shares the
 * content keeps its bytes.
 */
export async function retireSupersededDocBlobs(docId: string | null, keepBlobId: string): Promise<void> {
  // An embedded attachment (no file id) keeps every version: apps send one
  // whenever its content is missing from the listing, so dropping the version
  // another computer holds made the two send theirs in turn for good. Each
  // version counts against the storage limit instead (`overStorage`).
  if (!docId) return;
  // Two uploads finishing together each mark their row ready, then each retire
  // "every row but mine": the first deleted the second's row, the second the
  // first's, and the file was left with NO version. A third device then saw a
  // file it knows with nothing on the server, re-uploaded its old bytes, and
  // both edits were reverted on every device. So retirements of one doc run
  // one at a time, and a row a concurrent retirement already removed keeps the
  // newest survivor instead: a ready file always keeps exactly one version.
  let client: PoolClient | null = null;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`blob-retire:${docId}`]);
    const { rowCount } = await client.query(
      `DELETE FROM blobs
        WHERE doc_id = $1 AND status = 'ready'
          AND id <> COALESCE(
            (SELECT id FROM blobs WHERE id = $2 AND doc_id = $1 AND status = 'ready'),
            (SELECT id FROM blobs WHERE doc_id = $1 AND status = 'ready'
              ORDER BY updated_at DESC, id DESC LIMIT 1)
          )`,
      [docId, keepBlobId],
    );
    await client.query("COMMIT");
    if (rowCount) {
      blobsDeleted();
      console.info(`[blobs] retired ${rowCount} superseded row(s) for file ${docId}`);
    }
  } catch (err) {
    await client?.query("ROLLBACK").catch(() => {});
    // Never fail an upload that has already landed over housekeeping — a stale
    // sibling is a duplicate listing, not lost content.
    console.warn(`[blobs] could not retire superseded rows for file ${docId}:`, err);
  } finally {
    client?.release();
  }
}

/**
 * A dedupe hit that arrives WITH a doc_id, onto a row that has none, adopts it.
 *
 * This is the ordinary path for a file whose bytes a teammate already uploaded
 * as an attachment: the content is here, the registry now knows it as a tree
 * file, and without this the row would keep the weaker path-based ACL forever
 * because nobody ever sends those bytes again.
 *
 * One more case, and only one: the row already names a doc that NO LONGER
 * EXISTS. First-writer-wins is about two live files sharing bytes; a `files`
 * row that has been deleted is not a claimant, and leaving the binding there
 * strands the bytes on an id the resolver cannot answer for (`canReadAttachment`
 * then falls back to the path heuristic). A doc that is merely unreadable to
 * this caller is NOT gone — the check is existence, never permission, so a
 * Private file's blob keeps its owner's row.
 */
async function claimDoc(
  row: BlobRow,
  docId: string | null,
  relPath: string | null = null,
): Promise<BlobRow> {
  if (!docId || docId === row.doc_id) return row;
  if (!row.doc_id && safeAttachmentRelPath(row.rel_path) && relPath && !samePlace(row.rel_path, relPath)) {
    return copyRowForDoc(row, docId, relPath);
  }
  if (!row.doc_id) {
    await adoptDocId(row.id, docId);
    return { ...row, doc_id: docId };
  }
  const { rows } = await pool.query("SELECT 1 FROM files WHERE id = $1", [row.doc_id]);
  if (rows.length > 0) return row;
  try {
    await pool.query(
      "UPDATE blobs SET doc_id = $2, updated_at = now() WHERE id = $1 AND doc_id = $3",
      [row.id, docId, row.doc_id],
    );
  } catch (err) {
    // 23505 on `blobs_vault_sha_doc_idx`: this doc already has a row for these
    // bytes, so the stranded one has nothing to offer it. Leave it — the pending
    // and orphan sweeps are what clear up rows nobody claims.
    if ((err as { code?: string })?.code !== "23505") throw err;
    return row;
  }
  console.info(`[blobs] ${row.id} was bound to the deleted file ${row.doc_id} — rebound to ${docId}`);
  return { ...row, doc_id: docId };
}

/**
 * A file OUTSIDE `attachments/` whose bytes equal an `attachments/` drop's
 * (#343: an attachment copied into a folder) gets a ROW OF ITS OWN on the same
 * content, never the drop's row. Adopting the drop's row bound the attachment's
 * fate to the file: superseding or deleting the copy deleted the attachment's
 * row too, every device holding the attachment saw its hash missing and sent
 * the bytes again, and the GC deleted the object behind them, forever.
 *
 * Zero bytes move. The new row shares the drop's storage object (keys are
 * content-addressed; the GC keeps an object while ANY row names it, see
 * `objectStillReferenced`), or on the Postgres provider copies its `data`.
 * A doc that already has a row for these bytes (23505 on
 * `blobs_vault_sha_doc_idx`) answers with that row.
 */
async function copyRowForDoc(row: BlobRow, docId: string, relPath: string): Promise<BlobRow> {
  const filename = relPath.split("/").pop() || relPath;
  const { rows } = await pool.query<BlobRow>(
    `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename,
                        storage_provider, storage_key, status, created_by, doc_id)
     SELECT $2, b.vault_id, b.org_id, b.sha256, b.size, b.mime, b.data, $3, $4,
            b.storage_provider, b.storage_key, 'ready', b.created_by, $5
       FROM blobs b WHERE b.id = $1 AND b.status = 'ready'
     ON CONFLICT DO NOTHING
     RETURNING ${BLOB_ROW_COLUMNS}`,
    [row.id, randomUUID(), relPath, filename, docId],
  );
  if (rows[0]) return rows[0];
  const own = await pool.query<BlobRow>(
    `SELECT ${BLOB_ROW_COLUMNS} FROM blobs
      WHERE vault_id = (SELECT vault_id FROM blobs WHERE id = $1)
        AND sha256 = $2 AND doc_id = $3 AND status = 'ready'
      LIMIT 1`,
    [row.id, row.sha256, docId],
  );
  return own.rows[0] ?? row;
}

/**
 * A picture put back to bytes the vault already holds under another name gets a
 * row of its own at its path: the listing answers by path, so one row can't be
 * the current version of two. No byte moves, as in {@link copyRowForDoc}.
 */
async function copyRowForPath(row: BlobRow, relPath: string, userId: string): Promise<BlobRow | null> {
  const { rows } = await pool.query<BlobRow>(
    `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename,
                        storage_provider, storage_key, status, created_by, sha_verified, current_at)
     SELECT $2, b.vault_id, b.org_id, b.sha256, b.size, b.mime, b.data, $3, $4,
            b.storage_provider, b.storage_key, 'ready', $5, b.sha_verified, '-infinity'
       FROM blobs b WHERE b.id = $1 AND b.status = 'ready'
     ON CONFLICT DO NOTHING
     RETURNING ${BLOB_ROW_COLUMNS}`,
    [row.id, randomUUID(), relPath, relPath.split("/").pop() || relPath, userId],
  );
  if (rows[0]) return rows[0];
  const { rows: own } = await pool.query<BlobRow>(
    `SELECT ${BLOB_ROW_COLUMNS} FROM blobs
      WHERE vault_id = (SELECT vault_id FROM blobs WHERE id = $1)
        AND sha256 = $2 AND doc_id IS NULL AND status = 'ready' AND lower(rel_path) = lower($3)
      LIMIT 1`,
    [row.id, row.sha256, relPath],
  );
  return own[0] ?? null;
}

// ── intent → PUT → complete ───────────────────────────────────────────────

/** A pending or ready row, as the upload flow needs to see it. */
interface UploadRow {
  id: string;
  vault_id: string | null;
  org_id: string | null;
  sha256: string;
  size: string | number;
  mime: string | null;
  rel_path: string | null;
  filename: string | null;
  status: string;
  storage_provider: string | null;
  storage_key: string | null;
  doc_id: string | null;
  created_by: string | null;
  /** One-step registration `complete` applies (migration 048), or null. */
  pending_register?: unknown;
}

const UPLOAD_ROW_COLUMNS =
  "id, vault_id, org_id, sha256, size, mime, rel_path, filename, status, storage_provider, storage_key, doc_id, created_by, pending_register";

/**
 * Absolute origin for URLs this server hands a client.
 *
 * `BETTER_AUTH_URL` first, because that is what every other absolute URL here
 * is built from (`public-links.ts`, invitations, password reset) and it is the
 * address clients were told to use — the request's own `Host` may be an
 * internal load-balancer name. The request URL is the fallback for a
 * misconfigured `BETTER_AUTH_URL`, so a self-host that never set it still gets
 * a working upload URL instead of a relative one.
 */
function apiOrigin(c: Context): string {
  try {
    return new URL(config.betterAuthUrl).origin;
  } catch {
    /* fall through */
  }
  try {
    return new URL(c.req.url).origin;
  } catch {
    return "";
  }
}

/** What a vault is currently using, and what it is allowed. */
interface StorageUsage {
  usedBytes: number;
  pendingBytes: number;
  blobCount: number;
}

/**
 * Bytes this vault's blobs occupy.
 *
 * `pending` rows COUNT. They are an upload in flight or an abandoned one, and
 * both hold real bytes (the object is written before `complete` runs) — so
 * excluding them would let a client stay permanently over the limit by never
 * finishing. The pending sweep is what eventually frees an abandoned one.
 */
async function storageUsage(
  vaultId: string,
  excludeBlobId: string | null = null,
  db: Queryable = pool,
): Promise<StorageUsage> {
  const { rows } = await db.query<{ used: string; pending: string; count: string }>(
    `SELECT coalesce(sum(size), 0)::bigint AS used,
            coalesce(sum(size) FILTER (WHERE status = 'pending'), 0)::bigint AS pending,
            count(*)::int AS count
       FROM blobs
      WHERE vault_id = $1
        AND status IN ('pending', 'ready')
        AND ($2::text IS NULL OR id <> $2)`,
    [vaultId, excludeBlobId],
  );
  return {
    usedBytes: Number(rows[0]?.used ?? 0),
    pendingBytes: Number(rows[0]?.pending ?? 0),
    blobCount: Number(rows[0]?.count ?? 0),
  };
}

/**
 * Storage quota. Answers the 402 body, or null when the upload fits.
 *
 * The ORDER this is called in is the load-bearing part: quota is the LAST gate,
 * after ACL and after the per-file caps, so a request that would be refused
 * anyway never costs a `sum()` over the vault's blobs. The limit lookup comes
 * before the sum for the same reason — an unlimited vault (self-host, or any
 * paid one) never runs the aggregate at all.
 *
 * `excludeBlobId` is for the defensive check at `complete`, where the blob's own
 * pending row is already inside the sum and would otherwise be counted twice.
 *
 * Nothing already on the server is ever held back (2026-12-18): a new version
 * of a file the server already holds (`docId` with a ready blob) always goes
 * through, so editing an attachment never stops it syncing, and a vault that
 * existed when the Free limit came in has its own, larger limit
 * (`effectiveStorageLimit`). Only new files count against the limit.
 */
async function checkStorageQuota(
  vaultId: string,
  orgId: string,
  addedBytes: number,
  excludeBlobId: string | null = null,
  docId: string | null = null,
  relPath: string | null = null,
): Promise<StorageRefusal | null> {
  const room = await storageRoom(vaultId, orgId);
  return room && overStorage(room, vaultId, orgId, addedBytes, excludeBlobId, docId, relPath);
}

interface StorageRefusal {
  error: string;
  code: string;
  limitBytes: number;
  usedBytes: number;
}

/** The limit a vault meets, or null for none. `scope` names what shares it. */
interface StorageRoom {
  limitBytes: number;
  wholeAccount: boolean;
  scope: string;
}

async function storageRoom(vaultId: string, orgId: string): Promise<StorageRoom | null> {
  const planLimit = await storageLimitBytes(orgId);
  if (planLimit === null) {
    // Plus counts attachments across every vault of the account.
    const accountLimit = await accountStorageLimitBytes(orgId);
    if (accountLimit === null) return null;
    const { rows } = await pool.query<{ id: string }>(
      "SELECT billing_account_id AS id FROM billing_account_orgs WHERE organization_id = $1",
      [orgId],
    );
    return { limitBytes: accountLimit, wholeAccount: true, scope: rows[0]?.id ?? orgId };
  }
  const { rows: base } = await pool.query<{ b: string | null }>(
    "SELECT free_storage_baseline_bytes AS b FROM vaults WHERE id = $1",
    [vaultId],
  );
  const baseline = base[0]?.b == null ? null : Number(base[0].b);
  return {
    limitBytes: effectiveStorageLimit(planLimit, baseline) ?? planLimit,
    wholeAccount: false,
    scope: vaultId,
  };
}

/** Unfinished new versions of one file that go through without being counted. */
const FREE_PENDING_VERSIONS = 3;

/** Bytes only a restore point still holds: of one vault, or of the whole account. */
async function onlyInCheckpoints(vaultId: string | null, orgId: string, db: Queryable): Promise<number> {
  const { rows } = await db.query<{ kept: string }>(
    `SELECT coalesce(sum(k.size), 0)::bigint AS kept FROM (
       SELECT DISTINCT ON (p.vault_id, p.sha256) coalesce(p.size, 0) AS size
         FROM vault_checkpoint_blobs p
        WHERE p.vault_id IN (
                SELECT v.id FROM vaults v
                 WHERE CASE WHEN $1::text IS NOT NULL THEN v.id = $1
                       ELSE v.organization_id = $2 OR v.organization_id IN (
                         SELECT o.organization_id FROM billing_account_orgs o
                          WHERE o.billing_account_id = (
                            SELECT billing_account_id FROM billing_account_orgs WHERE organization_id = $2))
                       END)
          AND NOT EXISTS (
                SELECT 1 FROM blobs b WHERE b.vault_id = p.vault_id AND b.sha256 = p.sha256)) k`,
    [vaultId, orgId],
  );
  return Number(rows[0]?.kept ?? 0);
}

async function overStorage(
  room: StorageRoom,
  vaultId: string,
  orgId: string,
  addedBytes: number,
  excludeBlobId: string | null,
  docId: string | null,
  relPath: string | null,
  db: Queryable = pool,
): Promise<StorageRefusal | null> {
  if (docId || relPath) {
    // A new version of a file the server already holds: by its file id, or for
    // an embedded attachment (no file id) by its path.
    // Only what it GROWS by counts: a version no bigger than the one held
    // always goes through, but an empty placeholder can't be filled later for
    // free (that let any number of full-size files past the limit).
    // An embedded attachment keeps its older versions, so only its first new
    // version goes by growth; from then on each counts in full.
    const { rows: held } = await db.query<{ size: string | null; versions: number; unfinished: number }>(
      `SELECT max(size) FILTER (WHERE status = 'ready') AS size,
              count(*) FILTER (WHERE status = 'ready')::int AS versions,
              count(*) FILTER (WHERE status = 'pending')::int AS unfinished
         FROM blobs
        WHERE vault_id = $1
          AND ($3::text IS NULL OR id <> $3)
          AND (($2::text IS NOT NULL AND doc_id = $2)
               OR ($2::text IS NULL AND $4::text IS NOT NULL AND doc_id IS NULL AND rel_path = $4))`,
      [vaultId, docId, excludeBlobId, relPath],
    );
    // Versions begun and never finished hold bytes too: past a few of them the
    // next one is counted like any other file.
    if (held[0]?.size != null && held[0].unfinished <= FREE_PENDING_VERSIONS && (docId || held[0].versions === 1)) {
      const growth = addedBytes - Number(held[0].size);
      if (growth <= 0) return null;
      addedBytes = growth;
    }
  }
  const live = room.wholeAccount
    ? await accountStorageUsed(orgId, excludeBlobId, db)
    : (await storageUsage(vaultId, excludeBlobId, db)).usedBytes;
  // Files gone from the vault but kept by its restore points are free up to one
  // whole allowance; past that they count, or deleting and refilling a vault
  // would hold several.
  const kept = await onlyInCheckpoints(room.wholeAccount ? null : vaultId, orgId, db);
  const usedBytes = live + Math.max(0, kept - room.limitBytes);
  if (usedBytes + addedBytes <= room.limitBytes) return null;
  return {
    error: room.wholeAccount
      ? `Your account has used its ${Math.round(room.limitBytes / (1024 * 1024 * 1024))} GB of attachment storage`
      : `This vault has used its ${Math.round(room.limitBytes / (1024 * 1024))} MB of attachment storage`,
    code: "storage_limit_reached",
    limitBytes: room.limitBytes,
    usedBytes,
  };
}

/** A positive, integral byte count, or null. */
function normalizeSize(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) return null;
  return n;
}

/**
 * Declare a file and get back either "already here" or somewhere to put it.
 *
 * Gate order is load-bearing and matches the legacy POST's: membership, then
 * WHERE this is going (the `docId`/rel_path resolution — which decides which
 * ACL applies, so it has to come first now that a tree file answers to its own
 * folder), then write access, then the rest of the shape (MIME), then the size
 * cap for that MIME on THIS provider, then quota. Each is cheaper than the one
 * after it, and all of them run before a byte moves.
 */
blobRoutes.post("/vaults/:vaultId/blobs/intent", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);

  const vaultId = c.req.param("vaultId");
  const org = await vaultOrg(vaultId);
  if (!org) return c.json({ error: "Unknown vault" }, 404);
  if (!(await orgRole(org, session.userId))) {
    return c.json({ error: "Not a member of this vault" }, 403);
  }
  // Keyed vault + a build without vault keys: 426, no intent, no row.
  const outdated = await refuseKeyIncapableClient(c, vaultId);
  if (outdated) return outdated;

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "Expected a JSON body", code: "invalid_body" }, 400);
  }

  const sha256 = normalizeSha(typeof body.sha256 === "string" ? body.sha256 : null);
  if (!sha256) {
    return c.json({ error: "sha256 must be 64 hex characters", code: "invalid_sha256" }, 400);
  }
  const size = normalizeSize(body.size);
  if (size === null) {
    return c.json({ error: "size must be a whole number of bytes", code: "invalid_size" }, 400);
  }
  if (size === 0 && sha256 !== EMPTY_SHA256) {
    return c.json({ error: "An empty file's sha256 must be the hash of no bytes", code: "invalid_sha256" }, 400);
  }
  const filename = typeof body.filename === "string" ? body.filename : null;
  // `docId`: these bytes are a registered tree file. Same meaning as the legacy
  // POST's `x-doc-id` header — the path comes from the registry rather than the
  // request, and the write is gated on that file's folder.
  let claimedDoc = normalizeDocId(body.docId);

  // `register` (one-step file upload, `files-with-bytes`): these bytes are a
  // tree file the registry does not know YET. The `files` row is created by
  // `complete` (or right here on a dedupe hit), never before the bytes are
  // accounted for — so every gate that decides whether it MAY exist runs now,
  // before any row is written: Pro first (the plan is the real answer, see
  // `unlocatedUpload`), then a rolled-back `registerFile` that runs the files
  // route's exact sequence — adopt-by-path, `resolveParentFolder`
  // (`path_folder_mismatch`), the CREATE gate on the destination folder
  // (`canCreateIn` / `vaultRootWritable`) and the frozen root. A 402/403/400
  // here leaves nothing behind.
  const register = parseRegister(body.register);
  if (register && "invalid" in register) {
    return c.json({ error: register.invalid, code: "invalid_register" }, 400);
  }
  let pending: PendingRegister | null = null;
  if (register) {
    const { rows: known } = await pool.query(
      "SELECT 1 FROM files WHERE id = $1 AND vault_id = $2",
      [register.docId, vaultId],
    );
    if (known[0]) {
      // Already registered: an ordinary upload for that file (the old flow).
      claimedDoc = register.docId;
    } else {
      if (!(await canSyncAttachments(org))) return attachmentSyncRequired(c);
      const dry = await withRegistration(vaultId, session.userId, register, false, async (out) => out);
      if (dry.status === "error") return registerRefusal(c, dry, vaultId);
      // `adopted` ⇒ a file already lives at this path (under another id):
      // the bytes are that file's, the ordinary flow, and the response names
      // the canonical id. `created` ⇒ the registration waits on the bytes.
      if (dry.status === "created") {
        pending = { docId: dry.row.id, relPath: dry.row.path, folderId: dry.row.folderId };
      }
      claimedDoc = dry.row.id;
    }
  }

  const located = pending
    ? { relPath: pending.relPath, docId: pending.docId }
    : await resolveBlobRelPath(
        vaultId,
        claimedDoc,
        typeof body.relPath === "string" ? body.relPath : filename,
      );
  if (!located) return unlocatedUpload(c, org);
  const { relPath, docId } = located;
  if (await attachmentSyncDenied(org, relPath, docId)) return attachmentSyncRequired(c);

  // Write access, now that we know WHAT is being written: a tree file answers
  // to its folder, an attachment to the vault posture (see `canWriteBlob`).
  // A pending registration has no row for `canWriteBlob` to resolve; its gate
  // was the create check above, and `complete` runs it again.
  if (
    !pending &&
    !(await canWriteBlob(session.userId, { vault_id: vaultId, rel_path: relPath, doc_id: docId }))
  ) {
    if (await refusedForBilling(org)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
    return c.json({ error: "This vault is read-only for you" }, 403);
  }

  if (!(await mayReplaceAttachment(session.userId, vaultId, relPath, docId ? null : sha256))) {
    return c.json(ATTACHMENT_IN_USE, 403);
  }

  /** `file` on every intent answer that knows of one: the client keys its local
   *  binary by `file.id`, which can differ from the docId it sent when the path
   *  was already registered under another id. */
  const fileInfo = (status: "pending" | "created" | "adopted", row: FileRow) => ({
    id: row.id,
    docId: row.id,
    folderId: row.folderId,
    path: row.path,
    status,
  });
  const adoptedFile: FileRow | null =
    register && !pending && docId ? { id: docId, folderId: null, path: relPath } : null;
  if (adoptedFile) {
    const { rows } = await pool.query<{ folder_id: string | null }>(
      "SELECT folder_id FROM files WHERE id = $1",
      [adoptedFile.id],
    );
    adoptedFile.folderId = rows[0]?.folder_id ?? null;
  }

  /**
   * A dedupe hit. With a pending registration, the bytes are already here, so
   * `complete` will never be called: the `files` row is created NOW, in this
   * response, through the same `registerFile` — committed only if it passes
   * (the gates may have moved since the dry run), then the blob is claimed.
   */
  const dedupedAnswer = async (hit: BlobRow): Promise<Response> => {
    if (!pending) {
      const blob = toMeta(await claimDoc(hit, docId, relPath));
      return c.json(
        { deduped: true, blob, ...(adoptedFile ? { file: fileInfo("adopted", adoptedFile) } : {}) },
        200,
      );
    }
    const reg = pending;
    const out = await withRegistration(vaultId, session.userId, reg, true, async (o) => o);
    if (out.status === "error") return registerRefusal(c, out, vaultId);
    if (out.wrote) registryChanged(c, vaultId);
    const blob = toMeta(await claimDoc(hit, out.row.id, out.row.path));
    return c.json(
      { deduped: true, blob, file: fileInfo(out.status === "created" ? "created" : "adopted", out.row) },
      200,
    );
  };

  const mime = normalizeMime(typeof body.mime === "string" ? body.mime : null) ||
    "application/octet-stream";
  if (!isAllowedMime(mime)) {
    if (BLOB_MIME_ENFORCE === "reject") {
      return c.json(
        { error: `Unsupported attachment type: ${mime}`, code: "unsupported_media_type" },
        415,
      );
    }
    const ext = fileExt(relPath);
    console.warn(
      `[blobs] BLOB_MIME_ENFORCE=warn: intent for a .${ext} file with unlisted mime ${mime}`,
    );
  }

  const store = await createBlobStore();
  const sizeCap = Math.min(maxBytesForMime(mime), store.maxBytes(categoryForMime(mime)));
  if (size > sizeCap) {
    return c.json(
      {
        error: `Attachment too large for ${categoryForMime(mime)} (max ${sizeCap} bytes)`,
        code: "attachment_too_large",
        maxBytes: sizeCap,
      },
      413,
    );
  }

  // The app can pick an upload up again, and names the one it had.
  const resumable = body.resumable === true;
  const resumeUploadId =
    resumable && typeof body.uploadId === "string" && body.uploadId.length <= 2048 ? body.uploadId : null;

  // A teammate's large copy that nobody has checked yet is read in the
  // background, never while a request waits; the app asks again.
  if (resumable && (await checkedLater(await findBlob(vaultId, sha256, docId, relPath), session.userId))) {
    c.header("Retry-After", "20");
    return c.json({ error: "This file is being checked. Try again shortly", code: "copy_being_checked" }, 409);
  }

  // Already here → the answer is a blob id and NOT ONE BYTE of the file. This
  // is the case the whole flow exists for: a fresh device with a vault full of
  // attachments settles them all with one round trip each.
  // An attachment's version is judged by its path (blobs/versions.ts): an app
  // that names the version its change started from never replaces another one.
  const base = docId ? null : versionBase(body.baseSha);
  const movedOn = await versionConflict(vaultId, relPath, base, sha256);
  if (movedOn) return staleBase(c, movedOn);

  let hit = await claimableHit(c, await findBlob(vaultId, sha256, docId, relPath), session.userId, vaultId, docId, relPath);
  if (hit && base) {
    // Back to a version the vault already holds: nothing is sent, that version
    // is the current one again, and the other computers are told.
    if (base !== NO_VERSION && (hit.doc_id || !samePlace(hit.rel_path, relPath))) {
      const quota = await checkStorageQuota(vaultId, org, size, null, null, relPath);
      if (quota) return c.json(quota, 402);
      hit = (await copyRowForPath(hit, relPath, session.userId)) ?? undefined;
    }
    if (hit && !hit.doc_id && samePlace(hit.rel_path, relPath)) {
      const { moved, conflict } = await makeCurrent(vaultId, relPath, hit.id, sha256, base);
      if (conflict) return staleBase(c, conflict);
      if (moved) registryChanged(c, vaultId);
    }
  }
  if (hit) return dedupedAnswer(hit);

  // Optional `baseSha`: refuse an edit of a version the doc has moved on from,
  // rather than retiring a teammate's newer bytes (see `staleBaseConflict`).
  const stale = await staleBaseConflict(
    vaultId,
    docId,
    normalizeSha(typeof body.baseSha === "string" ? body.baseSha : null),
    sha256,
  );
  if (stale) return staleBase(c, stale);
  // A new file here, and another one took its name since this app last looked:
  // the one already there stays, never silently replaced by a stranger's bytes.
  if (adoptedFile && register && adoptedFile.id !== register.docId && body.baseSha == null) {
    const taken = await staleBaseConflict(vaultId, adoptedFile.id, NO_BASE, sha256);
    if (taken) return staleBase(c, taken);
  }

  // Renamed or moved while it was going up: the same upload, for the file as it
  // is called now. Everything above was asked for that new place.
  if (resumable && typeof body.blobId === "string" && docId) {
    await pool.query(
      `UPDATE blobs b
          SET doc_id = $2, rel_path = $3, pending_register = $4::jsonb, updated_at = now()
        WHERE b.id = $1 AND b.vault_id = $5 AND b.sha256 = $6 AND b.size = $7
          AND b.status = 'pending' AND b.created_by = $8 AND b.doc_id IS DISTINCT FROM $2
          AND NOT EXISTS (SELECT 1 FROM blobs o WHERE o.vault_id = $5 AND o.sha256 = $6 AND o.doc_id = $2)`,
      [body.blobId, docId, relPath, pending ? JSON.stringify(pending) : null, vaultId, sha256, size, session.userId],
    );
  }

  // This person's own unfinished upload of these bytes already counts: asked
  // again after a restart, the same video must not be counted twice.
  const { rows: mine } = await pool.query<{ id: string }>(
    `SELECT id FROM blobs
      WHERE vault_id = $1 AND sha256 = $2 AND status = 'pending'
        AND ((doc_id IS NULL AND $3::text IS NULL AND created_by = $4) OR doc_id = $3)
      LIMIT 1`,
    [vaultId, sha256, docId, session.userId],
  );
  const quota = await checkStorageQuota(vaultId, org, size, mine[0]?.id ?? null, docId, relPath);
  if (quota) return c.json(quota, 402);

  // An empty file has no bytes to send, so there is no PUT and no `complete`:
  // the row is made ready here, in this database whatever the store (a
  // zero-byte object buys nothing, and `resolveStoreForRow` always reads
  // Postgres rows), unclaimed so `dedupedAnswer` binds it to the file exactly
  // like any dedupe hit, registration included.
  if (size === 0) {
    const { rows } = await pool.query<BlobRow>(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename,
                          storage_provider, storage_key, status, created_by, doc_id)
       VALUES ($1, $2, $3, $4, 0, $5, '\\x'::bytea, $6, $7, 'postgres', NULL, 'ready', $8, NULL)
       ON CONFLICT DO NOTHING
       RETURNING ${BLOB_ROW_COLUMNS}`,
      [randomUUID(), vaultId, org, sha256, mime, relPath, filename, session.userId],
    );
    // An empty file holds nothing to read, so no possession check.
    const empty = rows[0] ?? (await findBlob(vaultId, sha256, docId, relPath));
    if (!empty) return c.json({ error: "Upload conflicted. Retry" }, 409);
    return dedupedAnswer(empty);
  }

  // An existing PENDING row for the same content is re-used rather than
  // conflicting: the per-doc unique index would refuse a second insert anyway, and
  // re-issuing the same blob id with a fresh presign is exactly what a client
  // retrying an interrupted upload needs. `updated_at` is bumped so the pending
  // sweep does not collect a row a client is actively working on.
  const existing = await pool.query<UploadRow>(
    `UPDATE blobs
        SET updated_at = now(),
            mime = $3,
            rel_path = $4,
            filename = $5,
            doc_id = coalesce(blobs.doc_id, $6),
            pending_register = coalesce($7::jsonb, blobs.pending_register),
            -- A row from before uploads had keys of their own may still point
            -- at the shared content key: its fresh presign goes to its own
            -- object instead (see uploadObjectKey).
            storage_key = CASE
              WHEN blobs.storage_key IS NOT NULL AND blobs.storage_key NOT LIKE '%.' || blobs.id
                THEN blobs.storage_key || '.' || blobs.id
              ELSE blobs.storage_key END
      WHERE vault_id = $1 AND sha256 = $2 AND status = 'pending'
        -- A one-step registration ($7) only reuses its OWN doc's pending row:
        -- adopting an attachments/ drop's row would hand that upload's
        -- complete a file registration it never asked for.
        -- An upload with no file yet belongs to whoever began it: nobody else
        -- may bind it, or its path, to something of theirs.
        AND ((doc_id IS NULL AND $7::jsonb IS NULL AND created_by = $8) OR doc_id = $6)
        -- One person can have both (an attachment and a file of the same
        -- bytes): the file's own row first, and only one of them.
        AND id = (
          SELECT p.id FROM blobs p
           WHERE p.vault_id = $1 AND p.sha256 = $2 AND p.status = 'pending'
             AND ((p.doc_id IS NULL AND $7::jsonb IS NULL AND p.created_by = $8) OR p.doc_id = $6)
           ORDER BY (p.doc_id IS NOT NULL) DESC LIMIT 1)
      RETURNING ${UPLOAD_ROW_COLUMNS}`,
    [vaultId, sha256, mime, relPath, filename, docId, pending ? JSON.stringify(pending) : null, session.userId],
  );
  let row = existing.rows[0];

  if (!row) {
    const id = randomUUID();
    // Postgres has no object namespace (the bytes are the row's own column), so
    // its key IS the row id and `storage_key` stays NULL — which is what
    // migration 026's `blobs_external_key_chk` encodes.
    // Its OWN object, never the content key another row's bytes may live at
    // (see `uploadObjectKey`).
    const storageKey = store.provider === "postgres" ? null : uploadObjectKey(vaultId, sha256, id);
    const inserted = await pool.query<UploadRow>(
      `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, rel_path, filename,
                          storage_provider, storage_key, status, created_by, doc_id,
                          pending_register)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', $11, $12, $13::jsonb)
       ON CONFLICT DO NOTHING
       RETURNING ${UPLOAD_ROW_COLUMNS}`,
      [id, vaultId, org, sha256, size, mime, relPath, filename, store.provider, storageKey,
        session.userId, docId, pending ? JSON.stringify(pending) : null],
    );
    row = inserted.rows[0];
    if (row) uploadPending();
    if (!row) {
      // Someone finished uploading this content between the dedupe read and the
      // insert. The winner's row is the answer, not a 409.
      const winner = await claimableHit(c, await findBlob(vaultId, sha256, docId, relPath), session.userId, vaultId, docId, relPath);
      if (winner) return dedupedAnswer(winner);
      return c.json({ error: "Upload conflicted. Retry" }, 409);
    }
  }

  // The file these bytes become: `pending` until `complete` creates it.
  const uploadFileInfo = pending
    ? { file: fileInfo("pending", { id: pending.docId, folderId: pending.folderId, path: pending.relPath }) }
    : adoptedFile
      ? { file: fileInfo("adopted", adoptedFile) }
      : {};

  const origin = apiOrigin(c);
  const key = storageKeyForRow(row);
  const completeUrl = `${origin}/api/blobs/${encodeURIComponent(row.id)}/complete`;
  const presignInput = {
    key,
    blobId: row.id,
    vaultId,
    size,
    mime,
    sha256,
    origin,
    ...(typeof body.md5 === "string" ? { md5Base64: body.md5 } : {}),
  };

  try {
    // Over the provider's multipart threshold, a single PUT is a bad deal: no
    // resume, no parallelism, and one blip costs the whole transfer. AWS draws
    // the line at 100 MB and so do we.
    const threshold = store.multipartThresholdBytes;
    if (threshold !== null && size >= threshold) {
      const { PARTS_PER_ANSWER, PARTS_TOKEN_TTL_SECONDS } = await import("../../blobs/config.js");
      // An app that can pick an upload up again gets a few links at a time and
      // asks for the rest on its own sign-in (`POST /blobs/:id/parts`).
      const partsInput = resumable ? { ...presignInput, firstParts: PARTS_PER_ANSWER } : presignInput;
      // A second file with the bytes of one already here. Any trouble, and it
      // goes up like any other file.
      if (body.copies === true && !resumeUploadId && store.copy) {
        try {
          let there = (await store.head(key))?.size === size;
          const twin = there ? undefined : await copyableTwin(vaultId, sha256, size, session.userId);
          if (twin) {
            const { rows: src } = await pool.query<UploadRow>(`SELECT ${UPLOAD_ROW_COLUMNS} FROM blobs WHERE id = $1`, [twin.id]);
            there = !!src[0] && (await store.copy(storageKeyForRow(src[0]), key));
          }
          if (there) return c.json({ blobId: row.id, copied: true, completeUrl, ...uploadFileInfo }, 200);
        } catch (err) {
          console.warn(`[blobs] could not copy the bytes for ${row.id}; it is sent instead:`, err);
        }
      }
      let resumed: Awaited<ReturnType<NonNullable<BlobStore["resumeMultipart"]>>> = null;
      let assembled = false;
      if (resumeUploadId && store.resumeMultipart) {
        resumed = await store.resumeMultipart(partsInput, resumeUploadId);
        // The parts were put together and only that answer got lost: all that
        // is left is `complete`.
        if (!resumed) assembled = (await store.head(key))?.size === size;
      }
      const multi: PresignedMultipart = assembled
        ? { uploadId: resumeUploadId!, partBytes: 0, parts: [], expiresAt: Date.now(), direct: true }
        : (resumed ?? (await store.presignMultipart(partsInput)));
      const { mintUploadToken } = await import("../../blobs/upload-token.js");
      // The token is what `POST /api/blobs/:id/parts` authenticates: presigned
      // part URLs expire with everything else, and a long upload needs to ask
      // for more without re-running the whole intent gate.
      const token = await mintUploadToken(
        { blobId: row.id, vaultId, sha256, size, uploadId: multi.uploadId },
        PARTS_TOKEN_TTL_SECONDS,
      );
      return c.json(
        {
          blobId: row.id,
          upload: {
            kind: "multipart" as const,
            method: "PUT" as const,
            uploadId: multi.uploadId,
            partBytes: multi.partBytes,
            parts: multi.parts,
            ...(resumed ? { uploaded: resumed.uploaded } : {}),
            ...(assembled ? { assembled: true } : {}),
            headers: {},
            expiresAt: multi.expiresAt,
            direct: multi.direct,
            token,
            // Token already in the URL, the same way the single-PUT case works
            // — one fewer thing for a client to assemble by hand.
            partsUrl: `${origin}/api/blobs/${encodeURIComponent(row.id)}/parts?t=${encodeURIComponent(token)}`,
          },
          completeUrl,
          ...uploadFileInfo,
        },
        200,
      );
    }

    const single = await store.presignUpload(presignInput);
    return c.json(
      {
        blobId: row.id,
        upload: {
          kind: "single" as const,
          method: single.method,
          url: single.url,
          headers: single.headers,
          expiresAt: single.expiresAt,
          direct: single.direct,
        },
        completeUrl,
        ...uploadFileInfo,
      },
      200,
    );
  } catch (e) {
    return storeError(c, e);
  }
});

/**
 * Drop the bytes an upload left at `key` after it failed verification or the
 * quota, unless another row or a checkpoint still uses that object. A row made
 * before uploads had keys of their own may share its key with a ready file of
 * the same content; deleting it then took that file's bytes for everyone.
 */
async function dropUploadedObject(
  store: BlobStore,
  row: { id: string; storage_provider: string | null },
  key: string,
): Promise<void> {
  try {
    // In the database the bytes ARE the row: only an unfinished one is emptied.
    if ((row.storage_provider ?? "postgres") === "postgres") {
      await pool.query("UPDATE blobs SET data = NULL, updated_at = now() WHERE id = $1 AND status = 'pending'", [row.id]);
      return;
    }
    if (await objectStillReferenced(pool, row.storage_provider, key, row.id)) return;
    await deleteWhenUrlEnds(store, row.storage_provider ?? "s3", key);
    await store.delete(key);
  } catch {
    /* best effort, like before: the GC collects what is left */
  }
}

/** Read a blob row for the upload flow, by id. */
async function uploadRow(id: string): Promise<UploadRow | undefined> {
  const { rows } = await pool.query<UploadRow>(
    `SELECT ${UPLOAD_ROW_COLUMNS} FROM blobs WHERE id = $1`,
    [id],
  );
  return rows[0];
}

/**
 * The bytes, for a provider whose upload URL points back here.
 *
 * NO SESSION: the `?t=` upload token IS the authorization, and it was minted by
 * an `intent` that ran every gate. See `blobs/upload-token.ts` for why that is
 * the right trade — in short, the token binds blob id, vault, sha256 and size,
 * so it can only write the exact content it was issued for, and the transport
 * is then free to be a raw stream from another process with no cookie jar.
 */
blobRoutes.put(
  "/blobs/:id/data",
  // Same reasoning as the legacy POST: the cap has to be enforced before the
  // body is read. This route only ever serves a provider that buffers (Postgres
  // today), so MAX_BLOB_BYTES — not MAX_BLOB_BYTES_DIRECT — is the right bound;
  // anything bigger is on a provider whose intent handed out a direct URL.
  bodyLimit({
    maxSize: MAX_BLOB_BYTES,
    onError: (c) => c.json({ error: "Attachment too large", code: "attachment_too_large" }, 413),
  }),
  async (c) => {
    const unauthorized = () =>
      c.json({ error: "Invalid or expired upload token", code: "invalid_upload_token" }, 401);

    const raw = c.req.query("t");
    if (!raw) return unauthorized();
    let claims;
    try {
      claims = await verifyUploadToken(raw);
    } catch {
      return unauthorized();
    }
    // A token for another blob is not a token for this one, whatever it says.
    if (claims.blobId !== c.req.param("id")) return unauthorized();

    const row = await uploadRow(claims.blobId);
    if (!row) return c.json({ error: "Blob not found" }, 404);
    if (row.vault_id !== claims.vaultId || !shaEquals(row.sha256, claims.sha256)) {
      return unauthorized();
    }
    if (row.status === "ready") {
      return c.json({ error: "This blob already has its bytes", code: "already_uploaded" }, 409);
    }

    const declared = claims.size;
    if (declared > MAX_BLOB_BYTES) {
      return c.json({ error: "Attachment too large", code: "attachment_too_large" }, 413);
    }
    // Whoever asked for the upload; the token names nobody.
    const who = row.created_by ?? `vault:${claims.vaultId}`;
    if (!(await uploadBudget.acquire(declared, who))) {
      return c.json({ error: "Too many uploads in flight. Retry shortly" }, 503, {
        "Retry-After": "5",
      });
    }
    try {
      const webBody = c.req.raw.body;
      if (!webBody) return c.json({ error: "empty body" }, 400);

      // Hash, count and sniff AS THE BYTES GO PAST, rather than buffering the
      // request and then walking it again. The store still decides what it does
      // with the stream (the Postgres provider collects it, because pg cannot
      // stream a parameter in), but nothing on this side holds a second copy.
      const hash = createHash("sha256");
      let received = 0;
      const meter = new Transform({
        transform(chunk, _enc, cb) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          received += buf.byteLength;
          if (received > declared) {
            cb(new Error("size_mismatch"));
            return;
          }
          hash.update(buf);
          cb(null, buf);
        },
      });

      const store = await resolveStoreForRow(row);
      const key = storageKeyForRow(row);
      try {
        await store.put({
          key,
          blobId: row.id,
          vaultId: row.vault_id ?? "",
          // `pipeline`, not `pipe`: a body that fails must fail the write too.
          body: pipeline(Readable.from(pacedBody(webBody)), meter, () => {}),
          size: declared,
          mime: row.mime ?? "application/octet-stream",
          sha256: row.sha256,
          filename: row.filename,
          relPath: row.rel_path,
        });
      } catch (e) {
        if (e instanceof SlowBodyError) {
          await dropUploadedObject(store, row, key);
          return tooSlow(c);
        }
        if ((e as Error)?.message === "size_mismatch") {
          await dropUploadedObject(store, row, key);
          return c.json(
            { error: "More bytes arrived than the upload declared", code: "size_mismatch" },
            400,
          );
        }
        if (e instanceof BlobStoreError && e.code === "sha_mismatch") {
          return received === declared
            ? c.json({ error: "The bytes do not hash to the declared sha256", code: "sha_mismatch" }, 400)
            : c.json({ error: `Expected ${declared} bytes, received ${received}`, code: "size_mismatch" }, 400);
        }
        return storeError(c, e);
      }

      // Verification. The row stays `pending` on a failure and only the bytes
      // are dropped, so the client may retry with the SAME token and blob id
      // rather than re-running intent; the sweep collects it if it never does.
      if (received !== declared) {
        await dropUploadedObject(store, row, key);
        return c.json(
          { error: `Expected ${declared} bytes, received ${received}`, code: "size_mismatch" },
          400,
        );
      }
      const actual = hash.digest("hex");
      if (!shaEquals(actual, row.sha256)) {
        await dropUploadedObject(store, row, key);
        return c.json(
          { error: "The bytes do not hash to the declared sha256", code: "sha_mismatch" },
          400,
        );
      }
      // 204 and not the metadata: `complete` is what publishes the blob, and a
      // client that treated a 2xx here as "done" would have a blob nobody can
      // list. One meaning per step.
      return c.body(null, 204);
    } finally {
      uploadBudget.release(declared, who);
    }
  },
);

/**
 * May this person still finish this unfinished upload? The gates `intent` ran,
 * asked again: a long upload outlives access, membership and folders.
 */
async function mayContinue(c: Context, row: UploadRow, userId: string): Promise<Response | null> {
  const org = row.vault_id ? await vaultOrg(row.vault_id) : row.org_id;
  if (!org || !(await orgRole(org, userId))) return c.json({ error: "Not a member of this vault" }, 403);
  if (await attachmentSyncDenied(org, row.rel_path, row.doc_id)) return attachmentSyncRequired(c);
  const reg = row.vault_id ? storedRegister(row.pending_register) : null;
  if (reg && row.vault_id) {
    const out = await withRegistration(row.vault_id, userId, reg, false, async (o) => o);
    return out.status === "error" ? registerRefusal(c, out, row.vault_id) : null;
  }
  if (row.vault_id && !(await canWriteBlob(userId, row))) {
    if (await refusedForBilling(org)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
    return c.json({ error: "This vault is read-only for you", code: "no_write_access" }, 403);
  }
  return null;
}

/** An unfinished upload, for the person who began it. To anyone else it does
 *  not exist. */
async function ownUpload(id: string, userId: string): Promise<UploadRow | undefined> {
  const { rows } = await pool.query<UploadRow>(
    `SELECT ${UPLOAD_ROW_COLUMNS} FROM blobs WHERE id = $1 AND created_by = $2`,
    [id, userId],
  );
  return rows[0];
}

/** Part links for an app that resumes: on its sign-in, checked every time, and
 *  each request is news that keeps the unfinished upload from being collected. */
async function partsOnSession(c: Context): Promise<Response> {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const row = await ownUpload(c.req.param("id") ?? "", session.userId);
  if (!row) return c.json({ error: "Blob not found" }, 404);
  if (row.status === "ready") {
    return c.json({ error: "This blob already has its bytes", code: "already_uploaded" }, 409);
  }
  const refused = await mayContinue(c, row, session.userId);
  if (refused) return refused;
  const body = (await c.req.json().catch(() => null)) as { uploadId?: unknown; partNumbers?: unknown } | null;
  const uploadId = typeof body?.uploadId === "string" && body.uploadId.length <= 2048 ? body.uploadId : "";
  const numbers = (Array.isArray(body?.partNumbers) ? body.partNumbers : []).filter(
    (n): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 10_000,
  );
  const { PARTS_PER_ANSWER } = await import("../../blobs/config.js");
  if (!uploadId || numbers.length === 0 || numbers.length > PARTS_PER_ANSWER) {
    return c.json({ error: `uploadId and 1 to ${PARTS_PER_ANSWER} partNumbers are needed`, code: "invalid_parts" }, 400);
  }
  try {
    const store = await resolveStoreForRow(row);
    const links = await store.presignParts(storageKeyForRow(row), uploadId, numbers, Number(row.size));
    await pool.query("UPDATE blobs SET updated_at = now() WHERE id = $1 AND status = 'pending'", [row.id]);
    return c.json(links, 200);
  } catch (e) {
    return storeError(c, e);
  }
}

/** Give an unfinished upload up: its parts go now, and it stops counting. */
blobRoutes.delete("/blobs/:id/upload", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const row = await ownUpload(c.req.param("id"), session.userId);
  if (!row) return c.json({ error: "Blob not found" }, 404);
  const { rowCount } = await pool.query("DELETE FROM blobs WHERE id = $1 AND status = 'pending'", [row.id]);
  if (!rowCount) return c.json({ error: "This blob already has its bytes", code: "already_uploaded" }, 409);
  blobsDeleted();
  try {
    const store = await resolveStoreForRow(row);
    await store.abortMultipartsForKey(storageKeyForRow(row));
  } catch (err) {
    // The row is gone; the bucket drops unfinished uploads by itself later.
    console.warn(`[blobs] could not end the parts of ${row.id}:`, err);
  }
  return c.body(null, 204);
});

/**
 * More presigned part URLs for an upload already in flight.
 *
 * Authorized by the same upload token as the data PUT — a long multipart
 * transfer outlives its first batch of presigns, and re-running `intent` would
 * start a second multipart upload rather than continuing this one.
 */
blobRoutes.post("/blobs/:id/parts", async (c) => {
  const unauthorized = () =>
    c.json({ error: "Invalid or expired upload token", code: "invalid_upload_token" }, 401);

  const raw = c.req.query("t");
  if (!raw) return partsOnSession(c);
  let claims;
  try {
    claims = await verifyUploadToken(raw);
  } catch {
    return unauthorized();
  }
  if (claims.blobId !== c.req.param("id") || !claims.uploadId) return unauthorized();

  const row = await uploadRow(claims.blobId);
  if (!row) return c.json({ error: "Blob not found" }, 404);
  if (row.status === "ready") {
    return c.json({ error: "This blob already has its bytes", code: "already_uploaded" }, 409);
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    /* an empty body is legal — see the default below */
  }
  const requested = Array.isArray(body.partNumbers) ? body.partNumbers : [];
  const partNumbers = requested
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 10_000);
  if (partNumbers.length === 0) {
    return c.json({ error: "partNumbers must be a non-empty array", code: "invalid_parts" }, 400);
  }

  try {
    const store = await resolveStoreForRow(row);
    await pool.query("UPDATE blobs SET updated_at = now() WHERE id = $1 AND status = 'pending'", [row.id]);
    const presigned = await store.presignParts(
      storageKeyForRow(row),
      claims.uploadId,
      partNumbers,
      // The size the intent declared (signed into the token): only the parts it
      // needs, each bound to its length.
      claims.size,
    );
    return c.json(presigned, 200);
  } catch (e) {
    return storeError(c, e);
  }
});

/**
 * Verify what landed and publish the blob.
 *
 * Session-gated again (the token's job ended with the bytes), because this is
 * the step that makes the blob visible to every other member of the vault.
 * Everything it checks is something the server can see WITHOUT the bytes having
 * passed through it: the object's real size, and the first 64 KB of it.
 *
 * What it does NOT do is re-hash the object. On a direct upload that would mean
 * streaming the whole file back out of the bucket to check a number the
 * authenticated uploader supplied about bytes only they ever held — see the
 * integrity note in `blobs/s3-store.ts`. Size and magic bytes are what actually
 * protect the store; the sha is the content ADDRESS.
 */
/**
 * The last step of a one-step upload: the bytes are verified, so the `files`
 * row is created and the blob published in ONE transaction. Either both land
 * or neither does — there is no moment where a `files` row exists without its
 * bytes, which is the gap the two-step flow left on a refusal or a crash.
 *
 * `registerFile` runs the full create sequence again rather than trusting the
 * intent's dry run: access may have narrowed (or the path been taken) while the
 * bytes were in flight. A refusal now drops the pending row — its object is
 * queued by migration 027's trigger, which re-checks for a live row sharing the
 * key — and answers exactly as `POST /api/files` would have.
 */
async function completeWithRegistration(
  c: Context,
  row: UploadRow,
  vaultId: string,
  userId: string,
  reg: PendingRegister,
  size: number,
): Promise<Response> {
  type Done =
    | { kind: "refused"; out: Extract<FileResult, { status: "error" }> }
    | { kind: "taken"; current: BlobRow }
    | { kind: "ready"; out: Exclude<FileResult, { status: "error" }>; blob: BlobRow };
  const done = await withRegistration<Done>(vaultId, userId, reg, true, async (out, client) => {
    if (out.status === "error") return { kind: "refused", out };
    // Someone else's file took this name while the bytes went up. Theirs stays,
    // and the app says so; put on top, theirs was gone without a word.
    if (out.status === "adopted" && out.row.id !== reg.docId) {
      const taken = await staleBaseConflict(vaultId, out.row.id, NO_BASE, row.sha256);
      if (taken) return { kind: "taken", current: taken };
    }
    await client.query("SAVEPOINT mark_ready");
    try {
      const { rows } = await client.query<BlobRow>(
        `UPDATE blobs SET status = 'ready', size = $2, doc_id = $3, pending_register = NULL,
                          updated_at = now()
          WHERE id = $1 AND status = 'pending'
          RETURNING ${BLOB_ROW_COLUMNS}`,
        [row.id, size, out.row.id],
      );
      if (rows[0]) return { kind: "ready", out, blob: rows[0] };
      // A concurrent `complete` for the same row won; it registered the same
      // file (its `registerFile` created it, ours adopted it). Its answer is ours.
      const { rows: cur } = await client.query<BlobRow>(
        `SELECT ${BLOB_ROW_COLUMNS} FROM blobs WHERE id = $1`,
        [row.id],
      );
      if (!cur[0]) throw new Error(`blob ${row.id} vanished during complete`);
      return { kind: "ready", out, blob: cur[0] };
    } catch (err) {
      // 23505 on `blobs_vault_sha_doc_idx` (m029): the path was adopted onto a
      // file that ALREADY has a ready row with these exact bytes. That row is
      // the answer; this pending duplicate goes (same transaction, so the file
      // registration and the cleanup commit together).
      if ((err as { code?: string })?.code !== "23505") throw err;
      await client.query("ROLLBACK TO SAVEPOINT mark_ready");
      const { rows: twin } = await client.query<BlobRow>(
        `SELECT ${BLOB_ROW_COLUMNS} FROM blobs
          WHERE vault_id = $1 AND sha256 = $2 AND doc_id = $3 AND status = 'ready'
          LIMIT 1`,
        [vaultId, row.sha256, out.row.id],
      );
      if (!twin[0]) throw err;
      await client.query("DELETE FROM blobs WHERE id = $1 AND status = 'pending'", [row.id]);
      blobsDeleted();
      return { kind: "ready", out, blob: twin[0] };
    }
  });

  if (done.kind === "refused") {
    await pool.query("DELETE FROM blobs WHERE id = $1 AND status = 'pending'", [row.id]);
    blobsDeleted();
    return registerRefusal(c, done.out, vaultId);
  }
  if (done.kind === "taken") {
    await pool.query("DELETE FROM blobs WHERE id = $1 AND status = 'pending'", [row.id]);
    blobsDeleted();
    return staleBase(c, done.current);
  }
  const { out, blob } = done;
  if (out.wrote) registryChanged(c, vaultId);
  await retireSupersededDocBlobs(out.row.id, blob.id);
  return c.json(
    {
      ...toMeta(blob),
      file: {
        id: out.row.id,
        docId: out.row.id,
        folderId: out.row.folderId,
        path: out.row.path,
        status: out.status === "created" ? ("created" as const) : ("adopted" as const),
      },
    },
    200,
  );
}

/** Publish a verified upload; at an attachment's path, as its current version. */
async function markReady(
  row: UploadRow,
  size: number,
  versionOf: string | null,
  base: string | null,
): Promise<{ rows: BlobRow[]; conflict: VersionRow | null }> {
  if (!versionOf || !row.vault_id) {
    const { rows } = await pool.query<BlobRow>(
      `UPDATE blobs SET status = 'ready', size = $2, updated_at = now()
        WHERE id = $1
        RETURNING ${BLOB_ROW_COLUMNS}`,
      [row.id, size],
    );
    return { rows, conflict: null };
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockVersions(client, row.vault_id, versionOf);
    const conflict = await versionConflict(row.vault_id, versionOf, base, row.sha256, client);
    const { rows } = conflict
      ? { rows: [] }
      : await client.query<BlobRow>(
          `UPDATE blobs SET status = 'ready', size = $2, updated_at = now(),
                            current_at = ${NEXT_VERSION_AT("$3", "$4")}
            WHERE id = $1
            RETURNING ${BLOB_ROW_COLUMNS}`,
          [row.id, size, row.vault_id, versionOf],
        );
    await client.query("COMMIT");
    return { rows, conflict };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

blobRoutes.post("/blobs/:id/complete", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);

  const row = await uploadRow(c.req.param("id"));
  if (!row) return c.json({ error: "Blob not found" }, 404);

  const org = row.vault_id ? await vaultOrg(row.vault_id) : row.org_id;
  if (!org || !(await orgRole(org, session.userId))) {
    return c.json({ error: "Not a member of this vault" }, 403);
  }
  // Keyed vault + a build without vault keys: 426, the row stays pending.
  if (row.vault_id) {
    const outdated = await refuseKeyIncapableClient(c, row.vault_id);
    if (outdated) return outdated;
  }
  // A one-step upload's registration (migration 048). Its `files` row does not
  // exist yet, so `canWriteBlob` has nothing to resolve: the CREATE gate runs
  // instead, inside the transaction below that creates the row.
  const pendingReg =
    row.status === "pending" && row.vault_id ? storedRegister(row.pending_register) : null;
  if (await attachmentSyncDenied(org, row.rel_path, row.doc_id)) return attachmentSyncRequired(c);
  if (row.vault_id && !pendingReg && !(await canWriteBlob(session.userId, row))) {
    if (await refusedForBilling(org)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
    return c.json({ error: "This vault is read-only for you" }, 403);
  }

  if (
    row.status === "pending" && row.vault_id && row.rel_path &&
    !(await mayReplaceAttachment(session.userId, row.vault_id, row.rel_path, row.doc_id ? null : row.sha256))
  ) {
    return c.json(ATTACHMENT_IN_USE, 403);
  }

  // Idempotent: a client that retries `complete` (or two devices that finished
  // the same content) get the same metadata, not an error.
  if (row.status === "ready") return c.json(toMeta(row), 200);

  let body: Record<string, unknown> = {};
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    /* no body is the single-PUT case */
  }

  const expected = Number(row.size);
  let store: BlobStore;
  let key: string;
  try {
    store = await resolveStoreForRow(row);
    key = storageKeyForRow(row);
  } catch (e) {
    return storeError(c, e);
  }

  /** Mismatch ⇒ the bytes are wrong, so neither they nor the row may survive:
   *  a pending row holds the dedupe slot, and leaving it would make the NEXT
   *  upload of this content adopt a blob that failed verification. */
  const reject = async (error: string, code: string) => {
    await dropUploadedObject(store, row, key);
    await pool.query("DELETE FROM blobs WHERE id = $1 AND status = 'pending'", [row.id]);
    blobsDeleted();
    return c.json({ error, code }, 400);
  };

  // A client MAY restate the hash it uploaded. Disagreeing with the row means
  // the two sides are talking about different content — the bytes at this key
  // are not the bytes this blob id addresses — so it is rejected exactly like a
  // size or type mismatch, object and row together.
  const claimedSha = normalizeSha(typeof body.sha256 === "string" ? body.sha256 : null);
  if (claimedSha && !shaEquals(claimedSha, row.sha256)) {
    return reject(
      "sha256 does not match the blob this upload was opened for",
      "checksum_mismatch",
    );
  }

  try {
    const uploadId = typeof body.uploadId === "string" ? body.uploadId : null;
    if (uploadId) {
      const parts: CompletedPart[] = (Array.isArray(body.parts) ? body.parts : [])
        .map((p) => p as { partNumber?: unknown; etag?: unknown })
        .filter((p) => Number.isInteger(Number(p.partNumber)) && typeof p.etag === "string")
        .map((p) => ({ partNumber: Number(p.partNumber), etag: p.etag as string }));
      if (parts.length === 0) {
        return c.json(
          { error: "A multipart complete needs its parts", code: "invalid_parts" },
          400,
        );
      }
      await store.completeMultipart(key, uploadId, parts);
    }

    // A single upload's URL still writes until it runs out, so what is checked
    // and served is a copy at a key no one can write to.
    if (!uploadId && store.copy) key = await settleUpload(store, row, key);

    const head = await store.head(key);
    // No object at all: the bytes never arrived (or a multipart was never
    // completed). 409, not 404 — the BLOB exists, the upload is unfinished, and
    // the client's move is to send the bytes, not to start over.
    if (!head) {
      return c.json(
        { error: "No bytes have been uploaded for this blob yet", code: "upload_incomplete" },
        409,
      );
    }
    if (head.size !== expected) {
      return reject(`Expected ${expected} bytes, the object holds ${head.size}`, "size_mismatch");
    }

    const mime = row.mime ?? "application/octet-stream";
    if (hasMagicSignature(mime)) {
      // 64 KB, not 4: the zip family (docx/xlsx/pptx/zip) is told apart by an
      // entry name inside the archive rather than by its first four bytes.
      const peeked = await store.peek(key, SNIFF_BYTES);
      const sniffed = peeked ? await sniffMime(peeked) : null;
      const real = storedMime(mime, sniffed);
      if (!real) {
        return reject(
          `Content-Type ${mime} does not match the uploaded bytes (${sniffed})`,
          "content_type_mismatch",
        );
      }
      if (real !== mime) {
        // Named after another type (a JPEG called `.png`): kept, under its real
        // type, as long as it fits that type's size.
        if (head.size > Math.min(maxBytesForMime(real), store.maxBytes(categoryForMime(real)))) {
          return reject(`Too large for ${real}`, "content_type_mismatch");
        }
        await pool.query("UPDATE blobs SET mime = $2 WHERE id = $1 AND status = 'pending'", [row.id, real]);
      }
    }

    // Quota again, defensively. `intent` already checked it, but the object
    // has been sitting in the store since then and OTHER uploads may have
    // landed in between; this is the last moment the bytes can be refused
    // before they become a listed attachment. The blob's own pending row is
    // excluded from the sum — it is already in there, and counting the same
    // bytes twice would refuse an upload that fits.
    if (row.vault_id) {
      const quota = await checkStorageQuota(row.vault_id, org, head.size, row.id, row.doc_id ?? null, row.rel_path ?? null);
      if (quota) {
        // Same disposal as a failed verification: the object goes, and the
        // pending row goes with it so it stops holding the dedupe slot.
        await dropUploadedObject(store, row, key);
        await pool.query("DELETE FROM blobs WHERE id = $1 AND status = 'pending'", [row.id]);
        blobsDeleted();
        return c.json(quota, 402);
      }
    }

    if (pendingReg && row.vault_id) {
      return await completeWithRegistration(c, row, row.vault_id, session.userId, pendingReg, head.size);
    }

    // An attachment's finished upload is its path's current version, unless the
    // app named the version it started from and that has been replaced since.
    const versionOf = !row.doc_id && row.vault_id && row.rel_path ? row.rel_path : null;
    const base = versionOf ? versionBase(body.baseSha) : null;
    let rows: BlobRow[];
    try {
      const done = await markReady(row, head.size, versionOf, base);
      if (done.conflict) {
        await dropUploadedObject(store, row, key);
        await pool.query("DELETE FROM blobs WHERE id = $1 AND status = 'pending'", [row.id]);
        blobsDeleted();
        return staleBase(c, done.conflict);
      }
      rows = done.rows;
    } catch (err) {
      // Someone else finished the same content at the same place first: theirs
      // is the answer, and this copy goes.
      if ((err as { code?: string })?.code !== "23505" || !row.vault_id) throw err;
      const twin = await findBlob(row.vault_id, row.sha256, row.doc_id ?? null, row.rel_path);
      if (!twin || !(await storedAsClaimed(twin, session.userId))) {
        return c.json({ error: "Upload conflicted. Retry" }, 409);
      }
      await pool.query("DELETE FROM blobs WHERE id = $1 AND status = 'pending'", [row.id]);
      blobsDeleted();
      if (versionOf && base && !twin.doc_id && samePlace(twin.rel_path, versionOf)) {
        const { moved, conflict } = await makeCurrent(row.vault_id, versionOf, twin.id, row.sha256, base);
        if (conflict) return staleBase(c, conflict);
        if (moved) registryChanged(c, row.vault_id);
      }
      return c.json(toMeta(twin), 200);
    }
    if (!rows[0]) return c.json({ error: "Blob not found" }, 404);
    await retireSupersededDocBlobs(rows[0]?.doc_id ?? row.doc_id, row.id);
    // Any vault blob that just became ready is new content for every member's
    // blob mirror, including a hash-named `attachments/` embed with no `files`
    // row: nothing else tells them (the note that embeds it registered before
    // its bytes landed). The frame makes their desktops pull and re-run the
    // attachments pass; the uploader's own origin is skipped.
    if (row.vault_id) registryChanged(c, row.vault_id);
    return c.json(toMeta(rows[0]), 200);
  } catch (e) {
    return storeError(c, e);
  }
});

// ── extracted text ────────────────────────────────────────────────────────

/** Ids one `blobs/texts` request may ask about. */
export const BLOB_TEXTS_MAX = 500;

/**
 * Which of these files' text the server already holds: `{ texts: { blobId: chars } }`.
 *
 * Every computer that receives a file extracts its words for its own search, and each
 * one then sent them here: the same text once per member, rewritten and indexed again
 * each time. Now an app asks first and sends only what is missing, or what its own
 * extraction reads differently (another length).
 *
 * Only files of the tree that the caller may read are named. An id that is not (or an
 * `attachments/` drop, whose readers follow from the notes that show it) is left out,
 * which the app reads as "send it", and the route below decides as before.
 */
blobRoutes.post("/vaults/:vaultId/blobs/texts", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const vaultId = c.req.param("vaultId");
  const org = await vaultOrg(vaultId);
  if (!org) return c.json({ error: "Unknown vault" }, 404);
  if (!(await orgRole(org, session.userId))) {
    return c.json({ error: "Not a member of this vault" }, 403);
  }
  const body = (await c.req.json().catch(() => null)) as { ids?: unknown } | null;
  const ids = body?.ids;
  if (!Array.isArray(ids) || ids.length > BLOB_TEXTS_MAX || !ids.every((id) => typeof id === "string")) {
    return c.json({ error: `ids must be up to ${BLOB_TEXTS_MAX} strings`, code: "invalid_input" }, 400);
  }
  const { rows } = await pool.query<{ id: string; doc_id: string; chars: number }>(
    `SELECT b.id, b.doc_id, t.chars
       FROM blobs b
       JOIN files f ON f.id = b.doc_id AND f.vault_id = b.vault_id
       JOIN blob_text t ON t.blob_id = b.id
      WHERE b.id = ANY($2::text[]) AND b.vault_id = $1 AND b.status = 'ready'
        AND (t.search_enc IS NOT NULL OR t.content <> '')`,
    [vaultId, ids],
  );
  const cache = createResolverCache();
  await cache.prefetch(pool, rows.map((r) => r.doc_id));
  const texts: Record<string, number> = {};
  for (const r of rows) {
    if ((await effectivePermission(session.userId, r.doc_id, pool, cache)) !== "none") texts[r.id] = Number(r.chars);
  }
  return c.json({ texts });
});

/** Biggest extracted body we store per blob. A 200-page docx is ~300 KB of
 *  text; past a megabyte the marginal ranking value is nil and the cost is a
 *  TOASTed row every search has to scan. The desktop truncates to match. */
const MAX_BLOB_TEXT_BYTES = 1024 * 1024;

/**
 * The plain text inside a file, as its own client extracted it.
 *
 * WHY THE CLIENT AND NOT THE SERVER. With a presigned direct upload the bytes
 * never touch this process at all, and the ones that do arrive in a container
 * sized for JSON and Yjs updates, not for running mammoth or a spreadsheet
 * parser over a 25 MB workbook. The desktop already has the file on disk, has
 * Rust and the parsers, and does the same work to render it — so it sends the
 * words and the server stores them.
 *
 * WHAT THIS TEXT IS FOR, and the trust that follows: ranking and nothing else.
 * It is never served back as the file's content (the bytes are), it is never an
 * authorization input, and a member who can upload could already write any
 * words they liked into a note. So a wrong or mischievous extraction buys
 * exactly one thing — bad search results for a file the caller could write
 * anyway. What IS checked is that the caller may write this blob, and that they
 * are describing the content the row addresses (`sha256`).
 *
 *   204 stored · 401 no session · 403 no write access · 404 unknown/not ready
 *   409 `sha_mismatch` · 413 `text_too_large`
 *
 * Idempotent: the same call twice is one row, rewritten.
 */
blobRoutes.put("/vaults/:vaultId/blobs/:blobId/text", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);

  const vaultId = c.req.param("vaultId");
  const org = await vaultOrg(vaultId);
  if (!org) return c.json({ error: "Unknown vault" }, 404);
  if (!(await orgRole(org, session.userId))) {
    return c.json({ error: "Not a member of this vault" }, 403);
  }

  const row = await uploadRow(c.req.param("blobId"));
  // One 404 for "no such blob", "not this vault's blob" and "not ready": all
  // three mean the same thing to a client, and telling them apart would let a
  // member of one vault probe another's blob ids.
  if (!row || row.vault_id !== vaultId || row.status !== "ready") {
    return c.json({ error: "Blob not found" }, 404);
  }

  if (await attachmentSyncDenied(org, row.rel_path, row.doc_id)) return attachmentSyncRequired(c);

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "Expected a JSON body", code: "invalid_body" }, 400);
  }

  const content = typeof body.content === "string" ? body.content : null;
  if (content === null) {
    return c.json({ error: "content must be a string", code: "invalid_content" }, 400);
  }
  const sha256 = normalizeSha(typeof body.sha256 === "string" ? body.sha256 : null);
  if (!sha256) {
    return c.json({ error: "sha256 must be 64 hex characters", code: "invalid_sha256" }, 400);
  }

  // Write access and sight of the blob AS IT IS STORED, before anything about
  // it changes (see `canSeeBlob`: unseen is not found).
  if (!(await canWriteBlob(session.userId, row))) {
    if (await refusedForBilling(org)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
    return c.json({ error: "This vault is read-only for you" }, 403);
  }
  if (!(await canSeeBlob(session.userId, row))) return c.json({ error: "Blob not found" }, 404);

  // A `docId` here does the same job it does at intent: a file whose bytes were
  // already in the vault (a dedupe hit, a teammate's earlier upload) gets its
  // doc identity — and with it its real ACL — from whichever call learns it
  // first. Only a file the caller may edit, holding exactly these bytes, can
  // claim the blob; the gate below then judges the ADOPTED id.
  const claimedDoc = normalizeDocId(body.docId);
  if (claimedDoc && !row.doc_id && shaEquals(sha256, row.sha256)) {
    const located = await resolveBlobRelPath(vaultId, claimedDoc, row.rel_path);
    // Only the file at this row's own path: bound to any other file, a shared
    // attachment would answer to that file's access alone. (A file elsewhere
    // with the same bytes gets a row of its own when it is uploaded.)
    if (located?.docId && samePlace(located.relPath, row.rel_path)) {
      if (!(await canEditDoc(session.userId, located.docId))) {
        if (await refusedForBilling(org)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
        return c.json({ error: "This file is read-only for you" }, 403);
      }
      await adoptDocId(row.id, located.docId);
      row.doc_id = located.docId;
    }
  }

  // For a tree file `edit` on the file itself: this text is what the vault's
  // search says the file contains, so writing it is a write to that doc, not
  // merely to the vault's blob store.
  if (row.doc_id && !(await canEditDoc(session.userId, row.doc_id))) {
    if (await refusedForBilling(org)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);
    return c.json({ error: "This file is read-only for you" }, 403);
  }

  // The hash is what ties the text to the bytes. Disagreeing means the client
  // extracted a DIFFERENT version of this file (an edit that has not been
  // uploaded yet, or a stale queue entry), and storing it would make search
  // describe content the vault does not hold.
  if (!shaEquals(sha256, row.sha256)) {
    return c.json(
      { error: "sha256 does not match the bytes this blob holds", code: "sha_mismatch" },
      409,
    );
  }

  // Measured in BYTES, not characters: the cap protects a Postgres row and a
  // request body, and one emoji is four of the former per one of the latter.
  if (Buffer.byteLength(content, "utf8") > MAX_BLOB_TEXT_BYTES) {
    return c.json(
      {
        error: `Extracted text must be at most ${MAX_BLOB_TEXT_BYTES} bytes`,
        code: "text_too_large",
      },
      413,
    );
  }

  // `pgText` for the same reason every other derived copy uses it: Postgres
  // `text` cannot hold U+0000, and text pulled out of a binary container is
  // exactly where a stray NUL comes from.
  const stored = pgText(content);
  const chars = Number.isInteger(body.chars) && (body.chars as number) >= 0
    ? (body.chars as number)
    : stored.length;
  const source = typeof body.source === "string" && body.source ? body.source : "client";

  // W3: a keyed vault's text is sealed with THIS request's key (409
  // key_required without it; nothing stored). Only `search_enc` is written:
  // an existing row's plaintext columns are left exactly as they were.
  const vkr = await requireVaultKey(c, vaultId);
  if (!vkr.ok) return vkr.response;
  const textCrypto = docCryptoOf(vaultId, vkr);
  if (textCrypto) {
    const vector = NO_VECTOR as number[];
    const tokens = sealedTokenSet(stored) ?? null;
    await pool.query(
      `INSERT INTO blob_text (blob_id, vault_id, doc_id, chars, content, source, updated_at, search_enc, search_score_enc)
       VALUES ($1, $2, $3, $4, '', $5, now(), $6, $7)
       ON CONFLICT (blob_id) DO UPDATE
         SET vault_id = EXCLUDED.vault_id,
             doc_id = EXCLUDED.doc_id,
             chars = EXCLUDED.chars,
             source = EXCLUDED.source,
             updated_at = now(),
             search_enc = EXCLUDED.search_enc,
             search_score_enc = EXCLUDED.search_score_enc`,
      [
        row.id,
        vaultId,
        row.doc_id,
        chars,
        source,
        sealBlobTextRow(textCrypto, row.id, { body: stored, vector, tokens }),
        sealBlobScoreRow(textCrypto, row.id, { vector, tokens }),
      ],
    );
    searchRowWritten(vaultId);
    return c.body(null, 204);
  }

  await pool.query(
    `INSERT INTO blob_text (blob_id, vault_id, doc_id, chars, content, vector, source, updated_at, search_tokens)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, now(), $8)
     ON CONFLICT (blob_id) DO UPDATE
       SET vault_id = EXCLUDED.vault_id,
           doc_id = EXCLUDED.doc_id,
           chars = EXCLUDED.chars,
           content = EXCLUDED.content,
           vector = EXCLUDED.vector,
           source = EXCLUDED.source,
           updated_at = now(),
           search_tokens = EXCLUDED.search_tokens`,
    [row.id, vaultId, row.doc_id, chars, stored, JSON.stringify(NO_VECTOR), source, searchTokenSet(stored)],
  );

  return c.body(null, 204);
});

// ── file tombstones ───────────────────────────────────────────────────────
// The ids of registered tree files this vault deleted (`file_tombstones`,
// migration 029). A device that still holds one of these files under the SAME
// id is holding a stale copy: without this list its mirror sees bytes the
// server lacks and uploads them again, undoing the delete for everyone (#215).
// Ids only — a client can match an id it already persisted and learns nothing
// else. Newest first, capped.
export const FILE_TOMBSTONES_CAP = 5000;
blobRoutes.get("/vaults/:vaultId/file-tombstones", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const vaultId = c.req.param("vaultId");
  const org = await vaultOrg(vaultId);
  if (!org) return c.json({ error: "Unknown vault" }, 404);
  if (!(await orgRole(org, session.userId))) {
    return c.json({ error: "Not a member of this vault" }, 403);
  }
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM file_tombstones
      WHERE vault_id = $1
        AND NOT EXISTS (SELECT 1 FROM files f WHERE f.id = file_tombstones.id)
      ORDER BY deleted_at DESC LIMIT $2`,
    [vaultId, FILE_TOMBSTONES_CAP],
  );
  return c.json({ ids: rows.map((r) => r.id) });
});

// ── list ──────────────────────────────────────────────────────────────────
blobRoutes.get("/vaults/:vaultId/blobs", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);

  const vaultId = c.req.param("vaultId");
  const org = await vaultOrg(vaultId);
  if (!org) return c.json({ error: "Unknown vault" }, 404);
  if (!(await orgRole(org, session.userId))) {
    return c.json({ error: "Not a member of this vault" }, 403);
  }

  // `status = 'ready'` only: a pending row is an upload in flight (or an
  // abandoned one), and listing it would tell the desktop's attachment diff a
  // file it cannot download already exists.
  // A doc-bound blob is listed at its `files` row's CURRENT path: the blob's
  // own `rel_path` is where it was uploaded, and a rename or a folder move
  // only moves the `files` row. Listing the upload path told every other
  // device the file still had its old name (so a rename never reached them,
  // and a new device downloaded it under the old name).
  const { rows } = await pool.query<BlobRow & { place: string | null; version_at: number }>(
    `SELECT b.id, b.sha256, b.size, b.mime,
            COALESCE(f.path, b.rel_path) AS rel_path,
            COALESCE(regexp_replace(f.path, '^.*/', ''), b.filename) AS filename,
            b.doc_id,
            CASE WHEN b.doc_id IS NULL THEN lower(b.rel_path) END AS place,
            (extract(epoch FROM ${VERSION_AT("b")}) * 1000000)::float8 AS version_at
       FROM blobs b
       LEFT JOIN files f ON f.id = b.doc_id AND f.vault_id = b.vault_id
      WHERE b.vault_id = $1 AND b.status = 'ready'
      -- Byte order, and the same order every time: sorting by language rules cost
      -- several times the rest of the listing, and no reader needs it.
      ORDER BY COALESCE(f.path, b.rel_path) COLLATE "C", b.created_at, b.id`,
    [vaultId],
  );
  // Private-by-default: a scoped member only sees blobs referenced by notes
  // they can read (owner/admin + Open vaults see all). Mirrors the download gate.
  // W3: a keyed vault's reference rule reads sealed note text with THIS
  // request's key (409 key_required without one; nothing changes).
  const vkr = await requireVaultKey(c, vaultId);
  if (!vkr.ok) return vkr.response;
  const visible = await filterReadableBlobs(session.userId, vaultId, rows, undefined, docCryptoOf(vaultId, vkr));
  // An attachment keeps its older versions, and they stay listed (an older app
  // sends again whatever the listing lacks). `current` says which one to show.
  const current = new Map<string, (typeof visible)[number]>();
  for (const r of visible) {
    if (r.place === null) continue;
    const best = current.get(r.place);
    if (!best || r.version_at > best.version_at || (r.version_at === best.version_at && r.id > best.id)) {
      current.set(r.place, r);
    }
  }
  return c.json({
    blobs: visible.map((r) => (r.place === null ? toMeta(r) : { ...toMeta(r), current: current.get(r.place) === r })),
  });
});

// ── download ────────────────────────────────────────────────────────────────
interface DownloadRow {
  id: string;
  sha256: string;
  vault_id: string | null;
  org_id: string | null;
  mime: string | null;
  rel_path: string | null;
  filename: string | null;
  size: string | number | null;
  status: string;
  storage_provider: string | null;
  storage_key: string | null;
  doc_id: string | null;
}

/** `bytes=<start>-<end?>`. Multi-range and suffix ranges are ignored (the whole
 *  object is served), which is what every store here can actually honour. */
function parseRange(header: string | undefined): { start: number; end?: number } | null {
  if (!header) return null;
  const m = /^bytes=(\d+)-(\d+)?$/.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] === undefined ? undefined : Number(m[2]);
  if (!Number.isFinite(start) || (end !== undefined && (!Number.isFinite(end) || end < start))) {
    return null;
  }
  return end === undefined ? { start } : { start, end };
}

/**
 * Metadata + both gates, deliberately without the bytes. Selecting the data up
 * front meant every request — including the ones about to be rejected with 403 —
 * materialized the whole blob several times over (pg renders BYTEA as a hex
 * string twice the blob's size before decoding it to a Buffer). Only a caller
 * who passes both gates makes the process allocate anything large.
 *
 * Returns either the row or the response to send instead.
 */
async function authorizeDownload(
  c: Context,
): Promise<{ row: DownloadRow } | { deny: Response }> {
  const session = await getSession(c);
  if (!session) return { deny: c.json({ error: "Authentication required" }, 401) };

  const id = c.req.param("id");
  const { rows } = await pool.query<DownloadRow>(
    `SELECT id, sha256, vault_id, org_id, mime, rel_path, filename, size, status,
            storage_provider, storage_key, doc_id
       FROM blobs WHERE id = $1`,
    [id],
  );
  const blob = rows[0];
  if (!blob) return { deny: c.json({ error: "Blob not found" }, 404) };
  // A `pending` row is an upload in flight or an abandoned one: it has a
  // (vault, sha256) slot but no publishable bytes. The list route already hides
  // them, and a download has to agree or a client could fetch half a file.
  if (blob.status !== "ready") return { deny: c.json({ error: "Blob not found" }, 404) };

  // Membership is necessary but not sufficient (via the blob's note collection,
  // or its org_id fallback for legacy rows without vault_id).
  const org = blob.vault_id ? await vaultOrg(blob.vault_id) : blob.org_id;
  if (!org || !(await orgRole(org, session.userId))) {
    return { deny: c.json({ error: "Not a member of this vault" }, 403) };
  }
  if (await attachmentSyncDenied(org, blob.rel_path, blob.doc_id)) {
    return { deny: attachmentSyncRequired(c) };
  }
  // Per-attachment ACL: a scoped member may only download a blob referenced by
  // a note they can read (owner/admin + Open vaults are allowed everything).
  // Legacy rows without a vault_id keep membership-only access (no note to gate on).
  let blobCrypto: ReturnType<typeof docCryptoOf>;
  if (blob.vault_id) {
    const vkr = await requireVaultKey(c, blob.vault_id);
    if (!vkr.ok) return { deny: vkr.response };
    blobCrypto = docCryptoOf(blob.vault_id, vkr);
  }
  if (
    blob.vault_id &&
    !(await canReadAttachment(session.userId, blob.vault_id, blob.rel_path, blob.doc_id, undefined, blobCrypto))
  ) {
    return { deny: c.json({ error: "You do not have access to this attachment" }, 403) };
  }
  return { row: blob };
}

/**
 * The stored MIME is attacker-controlled (taken verbatim from the uploader's
 * content-type). Serve every blob as a non-rendering download: `nosniff` stops
 * the browser MIME-sniffing it into an active document, and
 * `Content-Disposition: attachment` forces a download rather than inline
 * rendering — so a stored text/html blob can't execute as script in the API
 * origin. The desktop reads the raw bytes regardless of these headers.
 */
function downloadHeaders(row: DownloadRow, size: number, acceptRanges: boolean) {
  return {
    "Content-Type": row.mime || "application/octet-stream",
    "Content-Length": String(size),
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": "attachment",
    "Accept-Ranges": acceptRanges ? "bytes" : "none",
    // Blobs are content-addressed: `sha256` is the hash of exactly these bytes
    // (computed at upload / verified at complete), so the bytes behind an id
    // never change. Only sent where the server itself serves the bytes, after
    // the permission check.
    ETag: `"${row.sha256}"`,
    "Cache-Control": "private, max-age=31536000, immutable",
  };
}

/** True when an `If-None-Match` header matches `etag` (list, `*`, `W/` prefix). */
function ifNoneMatchHit(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const want = etag.replace(/^W\//, "");
  return header.split(",").some((part) => {
    const t = part.trim();
    return t === "*" || t.replace(/^W\//, "") === want;
  });
}

/**
 * What the provider must pin onto the response — for S3 that means baking
 * `response-content-type` / `response-content-disposition` into the SIGNATURE,
 * so an object whose uploader set its metadata to `text/html` still comes back
 * as a download of the type the ROW says it is.
 */
function getOptionsFor(row: DownloadRow) {
  return {
    mime: row.mime || "application/octet-stream",
    filename: row.filename,
    disposition: "attachment" as const,
  };
}

blobRoutes.get("/blobs/:id", async (c) => {
  const gate = await authorizeDownload(c);
  if ("deny" in gate) return gate.deny;
  const blob = gate.row;

  // Authorized: now fetch the bytes, through the provider recorded on the ROW.
  // The "no bytes stored" case is decided here and not before, because until
  // the provider is known there is no such thing as a missing body — a NULL
  // `data` column on an S3 row is normal, not a 404.
  try {
    const store = await resolveStoreForRow(blob);
    const range = parseRange(c.req.header("range"));
    const result = await store.get(storageKeyForRow(blob), {
      ...getOptionsFor(blob),
      ...(range ? { range } : {}),
    });
    // s3 without `S3_PROXY_DOWNLOADS`: 302 to a short-lived presigned GET. This
    // is the BROWSER-context path (a public link, a webview `<img>`); the
    // desktop asks `GET /api/blobs/:id/url` instead, because reqwest forwards
    // `Authorization` across a redirect and S3 refuses a presign that arrives
    // with one.
    if (result.kind === "redirect") {
      return c.redirect(result.url, 302);
    }
    const headers = downloadHeaders(blob, result.size, result.acceptRanges);
    if (ifNoneMatchHit(c.req.header("if-none-match"), headers.ETag)) {
      result.body.destroy();
      return new Response(null, {
        status: 304,
        headers: { ETag: headers.ETag, "Cache-Control": headers["Cache-Control"] },
      });
    }
    if (result.range) {
      return c.body(Readable.toWeb(result.body) as ReadableStream, 206, {
        ...headers,
        "Content-Range": `bytes ${result.range.start}-${result.range.end}/${result.totalSize}`,
      });
    }
    return c.body(Readable.toWeb(result.body) as ReadableStream, 200, headers);
  } catch (e) {
    return storeError(c, e);
  }
});

/**
 * Where to fetch the bytes from, as JSON.
 *
 * The desktop's transport uses this rather than following `GET /api/blobs/:id`'s
 * 302, for one concrete reason: reqwest does not strip `Authorization` when it
 * follows a redirect, and S3 rejects a request that carries both a presigned
 * signature and an `Authorization` header. A URL in a JSON body is fetched with
 * a clean client and no such collision.
 *
 * Same ACL as the download it replaces. The Postgres provider answers with a
 * same-origin URL to that very route and no expiry — there is nothing to
 * presign, and the client's bearer is what authorizes it.
 */
blobRoutes.get("/blobs/:id/url", async (c) => {
  const gate = await authorizeDownload(c);
  if ("deny" in gate) return gate.deny;
  const blob = gate.row;

  try {
    const store = await resolveStoreForRow(blob);
    if (store.provider === "postgres") {
      return c.json({
        url: `${apiOrigin(c)}/api/blobs/${encodeURIComponent(blob.id)}`,
        expiresAt: null,
        direct: false,
      });
    }
    const result = await store.get(storageKeyForRow(blob), getOptionsFor(blob));
    if (result.kind !== "redirect") {
      // `S3_PROXY_DOWNLOADS=1` — the bucket is deliberately not reachable by
      // clients, so the only URL worth handing out is this server's own.
      result.body.destroy();
      return c.json({
        url: `${apiOrigin(c)}/api/blobs/${encodeURIComponent(blob.id)}`,
        expiresAt: null,
        direct: false,
      });
    }
    return c.json({ url: result.url, expiresAt: result.expiresAt, direct: true });
  } catch (e) {
    return storeError(c, e);
  }
});

// HEAD is the same gates and the same headers with no body. Nearly free on the
// Postgres provider (`octet_length` instead of the value) and the natural way
// for a client to ask "is this still there, and how big".
blobRoutes.on("HEAD", "/blobs/:id", async (c) => {
  const gate = await authorizeDownload(c);
  if ("deny" in gate) return gate.deny;
  const blob = gate.row;

  try {
    const store = await resolveStoreForRow(blob);
    const head = await store.head(storageKeyForRow(blob));
    if (!head) return c.body(null, 404);
    return c.body(null, 200, downloadHeaders(blob, head.size, false));
  } catch (e) {
    return storeError(c, e);
  }
});

// ── delete ────────────────────────────────────────────────────────────────

/**
 * Remove an attachment.
 *
 * There was no way to do this at all before: a blob could be uploaded and
 * never unmade, so a mistaken 25 MB drop stayed in the vault (and in every
 * teammate's sync) forever.
 *
 * A HARD delete, not a soft one. `blobs` has no tombstone and needs none — the
 * desktop's attachment diff is by content hash, so a row that is gone is simply
 * content the server does not have, and the object behind it is disposed of by
 * migration 027's `AFTER DELETE` trigger through the deletion queue. Nothing
 * here knows or cares whether the bytes were in Postgres or a bucket.
 *
 * The 409 is the interesting part. An attachment a note still embeds is not
 * garbage, and deleting it would leave a broken image in someone's document, so
 * the default answer is a refusal that NAMES the notes (`referencedBy`) — the
 * caller can then open them, or say `?force=1` and mean it.
 */

/**
 * May this member see the blob at all? Deleting it or writing its search text
 * is refused (as a 404, the same answer as no such blob) to anyone who could
 * not open it: a tree file by its own access, an `attachments/` drop when they
 * read the whole vault or a live note they can read uses it (`blob_refs`).
 * Stricter than the download gate's text search on purpose: no key is needed,
 * and a lagging index only ever refuses.
 */
async function canSeeBlob(
  userId: string,
  row: { vault_id: string | null; rel_path: string | null; doc_id: string | null },
): Promise<boolean> {
  if (!row.vault_id) return true;
  if (row.doc_id) {
    const { rowCount } = await pool.query("SELECT 1 FROM files WHERE id = $1 AND vault_id = $2", [row.doc_id, row.vault_id]);
    if ((rowCount ?? 0) > 0) return (await effectivePermission(userId, row.doc_id)) !== "none";
  }
  if (await readsWholeVault(pool, userId, row.vault_id)) {
    return !row.rel_path || !(await awaitingRemoval(pool, row.vault_id, [row.rel_path])).has(row.rel_path.toLowerCase());
  }
  const { readable } = await liveRefsFor(userId, row.vault_id, row.rel_path);
  return readable.length > 0;
}

/** Live notes that use this path, split by whether the member can read them. */
async function liveRefsFor(
  userId: string,
  vaultId: string,
  relPath: string | null,
): Promise<{ readable: string[]; viewOnly: number; hidden: number }> {
  const refs = await docsReferencing(vaultId, relPath);
  if (refs.length === 0) return { readable: [], viewOnly: 0, hidden: 0 };
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM notes WHERE id = ANY($1) AND deleted_at IS NULL",
    [refs],
  );
  const readable: string[] = [];
  let hidden = 0;
  let viewOnly = 0;
  const cache = createResolverCache();
  for (const { id } of rows) {
    const level = await effectivePermission(userId, id, pool, cache);
    if (level === "none") hidden += 1;
    else readable.push(id);
    if (level === "view") viewOnly += 1;
  }
  return { readable: readable.sort(), viewOnly, hidden };
}

const ATTACHMENT_IN_USE = {
  error: "This attachment is used by a note you can't edit",
  code: "no_write_access",
} as const;

/**
 * May this member put other bytes where an attachment already is? Every reader
 * of the notes that show it gets the new ones, so it takes edit on each of
 * those notes; one no note shows is its uploader's, or anyone's who reads the
 * whole vault. A path nothing holds, or the same content, asks nothing.
 * `sha` null: whatever is held there counts (a file is about to take the path).
 */
async function mayReplaceAttachment(
  userId: string,
  vaultId: string,
  relPath: string,
  sha: string | null,
): Promise<boolean> {
  if (!safeAttachmentRelPath(relPath)) return true;
  const { rows: held } = await pool.query<{ created_by: string | null }>(
    `SELECT created_by FROM blobs
      WHERE vault_id = $1 AND lower(rel_path) = lower($2) AND doc_id IS NULL AND status = 'ready'
        AND ($3::text IS NULL OR sha256 <> $3)`,
    [vaultId, relPath, sha],
  );
  if (held.length === 0) return true;
  const { readable, viewOnly, hidden } = await liveRefsFor(userId, vaultId, relPath);
  if (viewOnly > 0 || hidden > 0) return false;
  if (await readsWholeVault(pool, userId, vaultId)) return true;
  // A use the vault's references don't list yet may be one they can't see.
  if (!(await refsAreCurrent(vaultId))) return false;
  return readable.length > 0 || held.every((h) => h.created_by === userId);
}

blobRoutes.delete("/blobs/:id", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);

  const row = await uploadRow(c.req.param("id"));
  if (!row) return c.json({ error: "Blob not found" }, 404);

  const org = row.vault_id ? await vaultOrg(row.vault_id) : row.org_id;
  if (!org || !(await orgRole(org, session.userId))) {
    return c.json({ error: "Not a member of this vault" }, 403);
  }
  // Deleting is a write, and the same gate that decides who may ADD an
  // attachment decides who may take one away — a Read-only vault refuses both.
  if (row.vault_id && !(await canWriteBlob(session.userId, row))) {
    return c.json({ error: "This vault is read-only for you" }, 403);
  }

  // Only someone who can see it may delete it; to anyone else it does not exist.
  if (!(await canSeeBlob(session.userId, row))) return c.json({ error: "Blob not found" }, 404);

  const force = ["1", "true", "yes"].includes((c.req.query("force") ?? "").toLowerCase());
  if (row.vault_id) {
    // Names only the notes this member can read. A note they cannot edit, or
    // cannot read, that still uses it keeps it, `force` or not.
    // Until the vault's references are current (this brings them up to date
    // when it can) a hidden use may be missing from them, so only someone who
    // reads every note may force it then.
    const unsure =
      force && !(await readsWholeVault(pool, session.userId, row.vault_id)) && !(await refsAreCurrent(row.vault_id));
    const { readable, viewOnly, hidden } = await liveRefsFor(session.userId, row.vault_id, row.rel_path);
    if (unsure || hidden > 0 || viewOnly > 0 || (!force && readable.length > 0)) {
      return c.json(
        {
          error: "This attachment is still used by a note",
          code: "blob_referenced",
          referencedBy: readable,
        },
        409,
      );
    }
  }

  // Deleting an attachment's current version deletes the attachment. Its older
  // versions left behind would take its place and come back on every computer.
  if (
    row.vault_id && !row.doc_id && row.status === "ready" && safeAttachmentRelPath(row.rel_path) &&
    (await currentVersion(row.vault_id, row.rel_path!))?.id === row.id
  ) {
    const { rows: versions } = await pool.query<{ id: string }>(
      `DELETE FROM blobs WHERE vault_id = $1 AND lower(rel_path) = lower($2) AND doc_id IS NULL AND status = 'ready'
       RETURNING id`,
      [row.vault_id, row.rel_path],
    );
    for (const v of versions) await purgeBlobText(v.id);
  }
  await pool.query("DELETE FROM blobs WHERE id = $1", [row.id]);
  blobsDeleted();
  await purgeBlobText(row.id);

  return c.body(null, 204);
});

/**
 * Every blob that IS the tree file `docId`, gone.
 *
 * The file half of the delete above, exported because `DELETE /api/files/:id`
 * owns the row and this file owns the bytes — a registry route reaching into
 * `blobs` itself would be the second place that has to remember migration
 * 027's disposal queue and 028's text cache.
 *
 * No `blob_refs` check here, unlike the route: a doc-backed blob is the FILE,
 * and a note embed points at `attachments/…` (which never carries a `doc_id`),
 * so there is nothing for a reference to protect. Deleting the file IS the
 * decision. Answers how many rows went, for the caller's log line.
 */
export async function deleteDocBlobs(docId: string, vaultId: string): Promise<number> {
  const { rows } = await pool.query<{ id: string }>(
    "DELETE FROM blobs WHERE doc_id = $1 AND vault_id = $2 RETURNING id",
    [docId, vaultId],
  );
  if (rows.length > 0) blobsDeleted();
  for (const row of rows) await purgeBlobText(row.id);
  return rows.length;
}

/**
 * Drop the extracted-text cache for a blob.
 *
 * Migration 028's FK does this on its own (`blob_id REFERENCES blobs ON DELETE
 * CASCADE`, and `vault_id` cascades from `vaults`), so this is belt and braces
 * rather than the mechanism — it is here because a derived cache has to die
 * with the row it describes, and the one place that is easy to get wrong is a
 * delete path somebody adds later that writes around the FK. The `to_regclass`
 * guard stays for the same reason it went in: this runs on a deployment that
 * may not have applied 028 yet (the routes ship before the migration lands).
 */
async function purgeBlobText(blobId: string): Promise<void> {
  try {
    const { rows } = await pool.query<{ present: boolean }>(
      "SELECT to_regclass('public.blob_text') IS NOT NULL AS present",
    );
    if (!rows[0]?.present) return;
    await pool.query("DELETE FROM blob_text WHERE blob_id = $1", [blobId]);
  } catch (err) {
    // Never fatal: the blob row is already gone, and a stale cache row is a
    // bug to fix, not a reason to answer 500 for a delete that succeeded.
    console.warn(`[blobs] could not purge blob_text for ${blobId}:`, err);
  }
}

// ── quota ─────────────────────────────────────────────────────────────────

/**
 * How much attachment storage this vault uses, and how much it is allowed.
 *
 * Member-gated rather than write-gated: this is the number a client shows
 * BEFORE offering an upload, and someone who can only read the vault still
 * needs to understand why a teammate's upload was refused. It names no
 * individual blob, so it tells a scoped member nothing the per-blob ACL hides.
 *
 * `limitBytes: null` means unlimited — self-host with billing off, or any vault
 * with an active subscription — and is deliberately not `Infinity` or a huge
 * number, so a client renders "unlimited" instead of a meaningless bar.
 */
blobRoutes.get("/vaults/:vaultId/storage", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);

  const vaultId = c.req.param("vaultId");
  const org = await vaultOrg(vaultId);
  if (!org) return c.json({ error: "Unknown vault" }, 404);
  if (!(await orgRole(org, session.userId))) {
    return c.json({ error: "Not a member of this vault" }, 403);
  }

  const usage = await storageUsage(vaultId);
  const planLimit = await storageLimitBytes(org);
  // A vault older than the Free limit has its own, larger one (migration 127),
  // the same limit uploads meet in checkStorageQuota.
  const { rows: base } = planLimit === null
    ? { rows: [] as { b: string | null }[] }
    : await pool.query<{ b: string | null }>("SELECT free_storage_baseline_bytes AS b FROM vaults WHERE id = $1", [vaultId]);
  const limitBytes = planLimit === null
    ? null
    : effectiveStorageLimit(planLimit, base[0]?.b == null ? null : Number(base[0].b)) ?? planLimit;
  // Plus counts across the account: say so, with the account's figures.
  const accountLimitBytes = limitBytes === null ? await accountStorageLimitBytes(org) : null;
  return c.json({
    ...usage,
    limitBytes,
    ...(accountLimitBytes !== null
      ? { accountLimitBytes, accountUsedBytes: await accountStorageUsed(org) }
      : {}),
  });
});

/**
 * Map a store failure to a status. `storage_unavailable` is 503 and never 404:
 * a 404 tells the desktop's attachment diff the blob is gone, and it answers
 * that by re-uploading every byte.
 */
function storeError(c: Context, e: unknown) {
  if (e instanceof BlobStoreError) {
    if (e.code === "not_found") return c.json({ error: "Blob not found" }, 404);
    if (e.code === "invalid_parts") return c.json({ error: e.message, code: "invalid_parts" }, 400);
    return c.json(
      { error: "Attachment storage is unavailable", code: "storage_unavailable" },
      503,
    );
  }
  throw e;
}

/**
 * A file's extension for a log line, never its path (#267): a vault-relative
 * path carries client names, people and document titles, and log retention and
 * access are much broader than the data's. Lower-cased, capped, `none` if absent.
 */
function fileExt(relPath: string): string {
  const base = relPath.slice(relPath.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "none";
  return base.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10) || "none";
}
