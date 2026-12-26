-- no-transaction
-- (Each statement runs on its own, so the indexes can be built while people keep
-- writing. Every statement can be run again: a build that was cut short leaves an
-- invalid index behind, which the DROP before it removes.)

-- One worker: a parallel build needs more shared memory than a small container has.
SET max_parallel_maintenance_workers = 0;

-- "Which rows still hold readable text?" is asked for every vault each day, and the
-- answer is nearly always "none". Without these it read every row of the vault, and
-- for saved versions the whole table. They hold only the rows still left over.
DROP INDEX CONCURRENTLY IF EXISTS doc_updates_plain_idx;
CREATE INDEX CONCURRENTLY doc_updates_plain_idx ON doc_updates (doc_id, id) WHERE update IS NOT NULL;
DROP INDEX CONCURRENTLY IF EXISTS doc_snapshots_plain_idx;
CREATE INDEX CONCURRENTLY doc_snapshots_plain_idx ON doc_snapshots (doc_id) WHERE snapshot IS NOT NULL;
DROP INDEX CONCURRENTLY IF EXISTS note_index_plain_idx;
CREATE INDEX CONCURRENTLY note_index_plain_idx ON note_index (vault_id, doc_id)
  WHERE search_enc IS NULL OR content <> '' OR vector IS NOT NULL OR search_tokens IS NOT NULL OR ref_text IS NOT NULL;
DROP INDEX CONCURRENTLY IF EXISTS blob_text_plain_idx;
CREATE INDEX CONCURRENTLY blob_text_plain_idx ON blob_text (vault_id, blob_id)
  WHERE search_enc IS NULL OR content <> '' OR vector IS NOT NULL OR search_tokens IS NOT NULL;
DROP INDEX CONCURRENTLY IF EXISTS note_texts_plain_idx;
CREATE INDEX CONCURRENTLY note_texts_plain_idx ON note_texts (vault_id, doc_id, sha256)
  WHERE content_enc IS NULL OR content <> '';
DROP INDEX CONCURRENTLY IF EXISTS note_versions_plain_idx;
CREATE INDEX CONCURRENTLY note_versions_plain_idx ON note_versions (vault_id, id) WHERE content IS NOT NULL;
DROP INDEX CONCURRENTLY IF EXISTS vault_checkpoint_docs_plain_idx;
CREATE INDEX CONCURRENTLY vault_checkpoint_docs_plain_idx ON vault_checkpoint_docs (checkpoint_id, doc_id) WHERE content IS NOT NULL;

-- "Does this vault already hold these exact bytes?" before every upload. The unique
-- indexes on the same columns each cover only some rows, so none of them could answer
-- it, and every file row of the vault was read.
DROP INDEX CONCURRENTLY IF EXISTS blobs_vault_sha_idx;
CREATE INDEX CONCURRENTLY blobs_vault_sha_idx ON blobs (vault_id, sha256);

-- "When was this note last written?" from the index alone: the daily check that every
-- note's search entry is current asks it for each note, one table read each.
DROP INDEX CONCURRENTLY IF EXISTS doc_updates_doc_stamp_idx;
CREATE INDEX CONCURRENTLY doc_updates_doc_stamp_idx ON doc_updates (doc_id, id) INCLUDE (created_at);
-- It holds everything the older one did.
DROP INDEX CONCURRENTLY IF EXISTS doc_updates_doc_id_idx;

-- Clean up after far fewer changes than the default (a fifth of the table). On big
-- tables that point is weeks away, and until then an index alone cannot answer.
ALTER TABLE notes SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE files SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE folders SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE blobs SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE doc_updates SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_insert_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE doc_state_vectors SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE note_index SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE note_links SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
ALTER TABLE note_versions SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_insert_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);
