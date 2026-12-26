-- no-transaction
-- (Built while people keep writing; every statement can be run again.)
SET max_parallel_maintenance_workers = 0;

-- "How much do this vault's files take?" is asked before every new file on a plan with
-- a limit, and again by the page that shows it. It read every file row of the vault;
-- now it is answered from the index alone.
DROP INDEX CONCURRENTLY IF EXISTS blobs_vault_size_idx;
CREATE INDEX CONCURRENTLY blobs_vault_size_idx ON blobs (vault_id, status) INCLUDE (size, id);
-- Every index that starts with the vault finds a vault's files just as well.
DROP INDEX CONCURRENTLY IF EXISTS blobs_vault_idx;
