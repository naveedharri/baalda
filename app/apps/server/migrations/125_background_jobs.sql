-- Background jobs remember when they last ran, so a restart neither re-runs a
-- daily job nor postpones it again (with frequent deploys some never ran).
-- Give up rather than queue every note write behind a long read.
SET LOCAL lock_timeout = '10s';
CREATE TABLE IF NOT EXISTS job_runs (
  name        TEXT PRIMARY KEY,
  last_run_at TIMESTAMPTZ NOT NULL
);

-- When a vault's last upkeep found nothing to do: a key arriving within the
-- hour after that books no extra run, across restarts too.
ALTER TABLE vault_crypto_state ADD COLUMN IF NOT EXISTS upkeep_idle_at TIMESTAMPTZ;

-- The last lapse verdict acted on per account (NULL = never judged), so a
-- restart does not close the connections of a lapsed account's vaults again.
ALTER TABLE billing_accounts ADD COLUMN IF NOT EXISTS lapsed_verdict BOOLEAN;

-- The deleted-note clean-up reads only notes still waiting to be purged, and
-- the late-write check only recently purged ones; the old index held every
-- note ever deleted.
CREATE INDEX IF NOT EXISTS notes_purge_due_idx
  ON notes (purge_after) WHERE purge_after IS NOT NULL AND purged_at IS NULL;
CREATE INDEX IF NOT EXISTS notes_purged_at_idx
  ON notes (purged_at) WHERE purged_at IS NOT NULL;
DROP INDEX IF EXISTS notes_purge_after_idx;
