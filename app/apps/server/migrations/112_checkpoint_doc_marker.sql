-- Incremental daily checkpoints: each captured note records where its stored
-- history stood (newest log row, snapshot seq and time). The next capture
-- reuses the text of a note whose history has not moved instead of reading
-- every note of the vault again. Nullable, no default: a catalog-only change.
SET LOCAL lock_timeout = '10s';
ALTER TABLE vault_checkpoint_docs ADD COLUMN IF NOT EXISTS marker TEXT;
