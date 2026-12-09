-- SPDX-License-Identifier: Apache-2.0
--
-- A keyed vault's search index laid out by column: per segment of notes, each
-- of the 256 embedding buckets is its own sealed part, and the words are a
-- sealed vocabulary with sealed posting blocks. A search opens only the
-- buckets of its own words and the posting blocks that hold them, instead of
-- every note's vector and word set (src/index/search-columns.ts). Same scores
-- and order as scoring every note.
SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS search_col_state (
  vault_id      TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('note', 'file')),
  generation    INT NOT NULL,
  built_at      TIMESTAMPTZ NOT NULL,
  full_built_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (vault_id, kind)
);

CREATE TABLE IF NOT EXISTS search_col_segments (
  vault_id   TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('note', 'file')),
  seg_no     INT NOT NULL,
  generation INT NOT NULL,
  docs       INT NOT NULL,
  -- Doc ids in segment order, newline-joined (not secret: search_pages
  -- keeps them too). Read only for readers of part of the vault.
  ids        TEXT NOT NULL,
  head_enc   BYTEA NOT NULL,
  PRIMARY KEY (vault_id, kind, seg_no)
);

CREATE TABLE IF NOT EXISTS search_col_parts (
  vault_id TEXT NOT NULL,
  kind     TEXT NOT NULL,
  seg_no   INT NOT NULL,
  part     TEXT NOT NULL,
  body_enc BYTEA NOT NULL,
  PRIMARY KEY (vault_id, kind, seg_no, part),
  FOREIGN KEY (vault_id, kind, seg_no) REFERENCES search_col_segments (vault_id, kind, seg_no) ON DELETE CASCADE
);

-- Where each note's CURRENT entry is, and the note_index.updated_at it was
-- built from. seg_no -1 = scored from its own row at every search.
CREATE TABLE IF NOT EXISTS search_col_docs (
  vault_id TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  kind     TEXT NOT NULL CHECK (kind IN ('note', 'file')),
  doc_id   TEXT NOT NULL,
  seg_no   INT NOT NULL,
  ord      INT NOT NULL,
  stamp    TEXT NOT NULL,
  PRIMARY KEY (vault_id, kind, doc_id)
);
CREATE INDEX IF NOT EXISTS search_col_docs_place_idx ON search_col_docs (vault_id, kind, seg_no, ord);

-- "Changed since the index was built" is a range read on this.
CREATE INDEX IF NOT EXISTS note_index_vault_updated_idx ON note_index (vault_id, updated_at);
