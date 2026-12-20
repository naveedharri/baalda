-- The two optional questions a new account is asked once (how they heard
-- about Baalda, who it is for). One row per account, gone with the account.
-- Read only as totals (GET /api/admin/signup-answers).
CREATE TABLE IF NOT EXISTS signup_answers (
  user_id     TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  heard       TEXT,
  heard_other TEXT,      -- their own words when they chose "Other" (≤ 200 chars)
  for_whom    TEXT,
  skipped     BOOLEAN NOT NULL DEFAULT false,
  answered_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS signup_answers_answered_at ON signup_answers (answered_at);
