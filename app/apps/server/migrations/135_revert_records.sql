-- SPDX-License-Identifier: Apache-2.0
--
-- 1. The purged note a restore brought back under a new id, so restoring the
--    same version again finds that note by what it is, not by its path.
ALTER TABLE notes ADD COLUMN restored_from TEXT;
CREATE INDEX notes_restored_from_idx ON notes (restored_from) WHERE restored_from IS NOT NULL;

-- 2. When a vault's last manual checkpoint was made, kept apart from the
--    checkpoint itself, which can be deleted.
ALTER TABLE vaults ADD COLUMN last_manual_checkpoint_at TIMESTAMPTZ;
UPDATE vaults v SET last_manual_checkpoint_at = c.at
  FROM (SELECT vault_id, max(created_at) AS at FROM vault_checkpoints WHERE kind = 'manual' GROUP BY vault_id) c
 WHERE c.vault_id = v.id;
