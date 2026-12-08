-- SPDX-License-Identifier: Apache-2.0
--
-- The blob GC asks, before deleting an object, whether any row still uses its
-- storage key (`objectStillReferenced`, blobs/gc.ts). `vault_checkpoint_blobs`
-- has an index for it; `blobs` had none, so every ask read the whole table.
-- Small table: built inside the migration transaction (writes wait briefly).
SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS blobs_storage_key_idx ON blobs (storage_key);
