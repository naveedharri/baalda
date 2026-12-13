-- Giving a vault to another member (#452). One open offer per vault: the owner
-- offers, the member accepts or declines, the owner may cancel. An offer ends
-- by itself after 7 days, and is ignored once either person is no longer in
-- the role it was made for.
CREATE TABLE IF NOT EXISTS vault_transfers (
  organization_id TEXT PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  from_user_id    TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  to_user_id      TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL DEFAULT now() + interval '7 days'
);
CREATE INDEX IF NOT EXISTS vault_transfers_to_user ON vault_transfers (to_user_id);
