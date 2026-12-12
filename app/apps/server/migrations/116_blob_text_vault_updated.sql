-- SPDX-License-Identifier: Apache-2.0
--
-- Files use the search column index too (src/index/search-columns.ts): "changed
-- since the index was built" is a range read on this, as for note_index (115).
SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS blob_text_vault_updated_idx ON blob_text (vault_id, updated_at);
