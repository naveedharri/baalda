-- SPDX-License-Identifier: Apache-2.0
--
-- How many segments the last full build of a vault's column index wrote.
-- Segments now also close on a word budget, so a large vault's full build may
-- write many; only the add-on segments written after it count toward the
-- next rebuild (src/index/search-columns.ts). Existing rows read 0, which
-- keeps their behaviour until their next full build.
SET LOCAL lock_timeout = '10s';

ALTER TABLE search_col_state ADD COLUMN IF NOT EXISTS full_segs INT NOT NULL DEFAULT 0;
