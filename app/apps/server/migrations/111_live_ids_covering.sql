-- Every live note id of one vault, and every file id, from the index alone.
--
-- "Which notes and files are in this vault" is asked by every readable-set
-- computation (connects, registry pulls, listings, MCP search). With only
-- notes (vault_id) to go on, Postgres reads the table itself, and for a vault
-- holding a tenth of all notes it chose a sequential scan of the whole table:
-- 48 s for one call in the 2026-12 load test at ten times production's size.
-- These covering indexes answer it with an index-only scan.
SET LOCAL lock_timeout = '10s';
-- created_at is a key, not just carried: "notes made in the last two minutes
-- with no content yet" (checkpoint deferral, the connect's empty-note probe)
-- then reads a few index entries instead of scanning the table (26 s at 10×).
CREATE INDEX IF NOT EXISTS notes_vault_live_ids_idx ON notes (vault_id, created_at) INCLUDE (id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS files_vault_ids_idx ON files (vault_id, created_at) INCLUDE (id);
-- The locks listing filters share rows by organization first.
CREATE INDEX IF NOT EXISTS shares_org_idx ON shares (org_id);
-- Paged folder and file listings read one page in byte order (the cursor
-- convention of all three listings); without these each page sorted the whole
-- vault's rows first.
CREATE INDEX IF NOT EXISTS folders_vault_path_c_idx ON folders (vault_id, path COLLATE "C");
CREATE INDEX IF NOT EXISTS files_vault_path_c_idx ON files (vault_id, path COLLATE "C");
