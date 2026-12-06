-- A member reported that the vault key sealed to them does not open. The wrap
-- moves to history with this mark; whoever sealed it may not seal another for
-- that member (a holder could otherwise keep them locked out with bad wraps).
ALTER TABLE vault_key_wrap_history ADD COLUMN IF NOT EXISTS reported_unusable_at timestamptz;
