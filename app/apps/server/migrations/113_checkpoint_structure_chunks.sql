-- SPDX-License-Identifier: Apache-2.0
--
-- A checkpoint's structure (every note's and folder's id, path and place) as
-- shared, compressed pieces instead of one JSONB copy per checkpoint.
--
-- A piece holds a run of entries in path order; its boundaries are chosen by
-- the entries' own ids, so one added, moved or renamed entry changes only the
-- piece it sits in and the next day's checkpoint reuses every other piece. A
-- checkpoint lists its pieces in order (`vault_checkpoint_chunks`). The old
-- JSONB form stays readable for checkpoints taken before this.
--
-- Why: the JSONB form was built in one statement, which a vault with millions
-- of folders cannot finish within the statement timeout (and JSONB stops at
-- 256 MB), and it stored a full copy of the layout every day.
SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS vault_structure_chunks (
  vault_id   TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  hash       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('note', 'folder')),
  entries    INT NOT NULL,
  -- deflate-raw of the piece's JSON array (names and paths, never note text)
  body       BYTEA NOT NULL,
  -- moved by every capture that uses the piece; the sweep spares recent ones
  touched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (vault_id, hash)
);

CREATE TABLE IF NOT EXISTS vault_checkpoint_chunks (
  checkpoint_id TEXT NOT NULL REFERENCES vault_checkpoints (id) ON DELETE CASCADE,
  seq           INT NOT NULL,
  hash          TEXT NOT NULL,
  PRIMARY KEY (checkpoint_id, seq)
);

CREATE INDEX IF NOT EXISTS vault_checkpoint_chunks_hash_idx ON vault_checkpoint_chunks (hash);
