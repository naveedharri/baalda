-- SPDX-License-Identifier: Apache-2.0
--
-- Search walks a vault's indexed notes in doc_id order with each row's
-- `updated_at` (to tell which search-page rows are still current). With only
-- (vault_id, doc_id) indexed, Postgres read the table itself for every row
-- (7 s cold for a 72k-note vault, 2026-12 load test); with `updated_at`
-- carried in the index it is an index-only scan in the order search wants.
--
-- The two older indexes are prefixes of this one, so they go.
SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS note_index_vault_doc_stamp_idx ON note_index (vault_id, doc_id) INCLUDE (updated_at);
DROP INDEX IF EXISTS note_index_vault_doc_idx;
DROP INDEX IF EXISTS note_index_vault_idx;
