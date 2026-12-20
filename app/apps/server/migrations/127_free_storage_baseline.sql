-- The Free plan's attachment limit: a vault that exists when this runs keeps
-- every attachment it has plus FREE_STORAGE_EXISTING_EXTRA_MB more
-- (billing/entitlements.ts effectiveStorageLimit). Vaults made later have no
-- baseline and get the plain limit. Nothing already on the server is ever
-- refused or removed: only new files count, and a new version of a file the
-- server already holds is never held back.
ALTER TABLE vaults ADD COLUMN IF NOT EXISTS free_storage_baseline_bytes bigint;

UPDATE vaults v
   SET free_storage_baseline_bytes = (
         SELECT coalesce(sum(b.size), 0)::bigint FROM blobs b
          WHERE b.vault_id = v.id AND b.status IN ('pending', 'ready')
       )
 WHERE v.free_storage_baseline_bytes IS NULL;
