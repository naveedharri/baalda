-- SPDX-License-Identifier: Apache-2.0
--
-- Search ranks by exact words (src/index/search-score.ts), no longer by the
-- hashed word-count vectors. The column index keeps each entry's word count
-- instead of its vector, so an index of the old layout (format 1) is rebuilt by
-- the next backfill tick and never read meanwhile.
--
-- Search no longer reads the per-vault search pages either (the column index,
-- or the rows themselves, score everything), so their rows go: they are only
-- a copy of note and file vectors and words.
SET LOCAL lock_timeout = '10s';

ALTER TABLE search_col_state ADD COLUMN IF NOT EXISTS format INT NOT NULL DEFAULT 1;

TRUNCATE search_pages;
