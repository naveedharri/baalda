import { s3KeyPrefix } from "./config.js";

/**
 * Object keys for the content-addressed blob store.
 *
 * Content-addressed and vault-scoped: the same bytes uploaded twice into one
 * vault are one object (which is also what `blobs_vault_sha_idx` enforces), and
 * two vaults that happen to hold identical bytes never share an object, so
 * deleting one vault can never pull a file out from under another.
 *
 * No extension in the key. The name a user sees lives in `blobs.filename` /
 * `blobs.rel_path`, and the type in `blobs.mime`; putting either in the key
 * would make a rename an object copy, and would let an uploader choose the
 * suffix a bucket serves.
 *
 * An optional `S3_KEY_PREFIX` puts everything under one more path segment
 * (`<prefix>/vaults/<vaultId>/<sha256>`), which is what lets a staging and a
 * production server share ONE bucket without either one's keys landing on the
 * other's. It only ever affects keys computed from NOW on: every row stores the
 * FULL key in `blobs.storage_key`, and reads, deletes, the GC deletion queue
 * and `scripts/migrate-blobs.ts` all work from that stored value — so objects
 * written under an earlier prefix (or none) keep resolving after the setting
 * changes. Changing the prefix is therefore additive, never a migration; what
 * it must not do is MOVE anything.
 */
export function objectKey(vaultId: string, sha256: string, prefix = s3KeyPrefix()): string {
  const base = `vaults/${vaultId}/${sha256}`;
  return prefix ? `${prefix}/${base}` : base;
}

/**
 * The key a NEW presigned upload writes to: the content key plus the row id.
 *
 * A presigned PUT is not bound to the bytes it carries (only the size and the
 * type are signed), so an upload must never be handed a key another row's
 * bytes live at: a member could otherwise send any bytes over a file they may
 * only view, or have `complete` delete them by failing verification. Each new
 * row writes its own object; identical bytes cost one more object until the GC
 * collects it. Reads, deletes and the GC all use the row's stored key, so older
 * rows on the plain content key keep working unchanged.
 *
 * A dot, not a slash: a filesystem-backed store (MinIO in FS mode) cannot hold
 * `…/sha` as an object and as a folder at once.
 */
export function uploadObjectKey(vaultId: string, sha256: string, rowId: string, prefix = s3KeyPrefix()): string {
  return `${objectKey(vaultId, sha256, prefix)}.${rowId}`;
}
