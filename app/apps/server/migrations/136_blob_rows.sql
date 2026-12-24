-- SPDX-License-Identifier: Apache-2.0
--
-- 1. An attachment's stored row is one per content AND path, so a person whose
--    picture has the bytes of one they can't see gets a row of their own. An
--    unfinished upload belongs to the person who began it.
DROP INDEX IF EXISTS blobs_vault_sha_attachment_idx;
CREATE UNIQUE INDEX blobs_vault_sha_path_idx
  ON blobs (vault_id, sha256, coalesce(rel_path, '')) WHERE doc_id IS NULL AND status = 'ready';
CREATE UNIQUE INDEX blobs_vault_sha_uploader_idx
  ON blobs (vault_id, sha256, coalesce(created_by, '')) WHERE doc_id IS NULL AND status = 'pending';
CREATE INDEX blobs_vault_path_lower_idx
  ON blobs (vault_id, lower(rel_path)) WHERE doc_id IS NULL AND status = 'ready';

-- 2. Set once the server has read an object and found the hash it is filed under.
ALTER TABLE blobs ADD COLUMN sha_verified BOOLEAN NOT NULL DEFAULT false;

-- 3. A checkpoint keeps the bytes of a finished file only.
CREATE OR REPLACE FUNCTION retire_pinned_blob() RETURNS trigger AS $$
BEGIN
  IF OLD.vault_id IS NOT NULL
     AND OLD.sha256 IS NOT NULL
     AND OLD.data IS NOT NULL
     AND OLD.status = 'ready'
     AND coalesce(OLD.storage_provider, 'postgres') = 'postgres'
     AND EXISTS (
       SELECT 1 FROM vault_checkpoint_blobs p
        WHERE p.vault_id = OLD.vault_id AND p.sha256 = OLD.sha256
     )  THEN
    INSERT INTO checkpoint_blob_bytes (vault_id, sha256, size, mime, data)
    VALUES (OLD.vault_id, OLD.sha256, OLD.size, OLD.mime, OLD.data)
    ON CONFLICT (vault_id, sha256) DO NOTHING;
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

-- 4. The last checkpoint holding an OBJECT lets it go, whatever other object of
--    the same content another checkpoint holds.
CREATE OR REPLACE FUNCTION release_checkpoint_blob_pin() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM vault_checkpoint_blobs p
     WHERE p.vault_id = OLD.vault_id AND p.sha256 = OLD.sha256
  ) THEN
    DELETE FROM checkpoint_blob_bytes
     WHERE vault_id = OLD.vault_id AND sha256 = OLD.sha256;
  END IF;
  IF OLD.storage_provider <> 'postgres'
     AND OLD.storage_key IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM vault_checkpoint_blobs p
        WHERE p.vault_id = OLD.vault_id AND p.storage_key = OLD.storage_key
          AND p.storage_provider = OLD.storage_provider
     )
     AND NOT EXISTS (
       SELECT 1 FROM blobs b
        WHERE b.storage_key = OLD.storage_key AND b.storage_provider = OLD.storage_provider
     )
  THEN
    INSERT INTO blob_deletions (provider, storage_key)
    VALUES (OLD.storage_provider, OLD.storage_key);
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
