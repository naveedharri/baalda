-- Deleting an account (#453). A billing account outlives its owner as a
-- record (like a vault's subscription outlives the vault, migration 024), so a
-- late provider event still finds it; the owner link is simply cleared.
-- Give up rather than queue every write behind a long read.
SET LOCAL lock_timeout = '10s';
ALTER TABLE billing_accounts ALTER COLUMN owner_user_id DROP NOT NULL;
ALTER TABLE billing_accounts DROP CONSTRAINT IF EXISTS billing_accounts_owner_user_id_fkey;
ALTER TABLE billing_accounts
  ADD CONSTRAINT billing_accounts_owner_user_id_fkey
  FOREIGN KEY (owner_user_id) REFERENCES "user" (id) ON DELETE SET NULL;
