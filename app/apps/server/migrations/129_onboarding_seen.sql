-- An account that has been shown the first-vault onboarding (the "How do you
-- want to start?" pop-up and the Getting started list), so no later vault or
-- computer shows it again. Goes with the account.
CREATE TABLE IF NOT EXISTS onboarding_seen (
  user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
