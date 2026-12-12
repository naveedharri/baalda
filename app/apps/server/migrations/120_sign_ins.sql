SET LOCAL lock_timeout = '10s';

-- Sign-ins of each account (decided 2026-12-12). A session made while the
-- account already had another one signed in is a NEW SIGN-IN: the person's
-- other computers ask "Was this you?" and one email says the same; "No, sign
-- it out" ends that session. Written by the server when the session is made
-- (auth.ts), so a sign-in through any app or script is seen; the app only adds
-- a name for its own session. It never blocks a sign-in.
-- Ids, a name and a platform only; never an address or a location.
CREATE TABLE IF NOT EXISTS sign_ins (
  session_id   TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  name         TEXT,
  platform     TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  needs_answer BOOLEAN NOT NULL DEFAULT false,
  answered_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS sign_ins_user ON sign_ins (user_id, created_at DESC);
