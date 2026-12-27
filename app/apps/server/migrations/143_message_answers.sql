-- Answers to a message's question (docs/MESSAGES.md): the choice picked and,
-- when the message asks for it, a few words. One per person and message (and
-- vault, for per-vault ones); gone with the account or the message.
CREATE TABLE IF NOT EXISTS app_message_answers (
  message_id  TEXT NOT NULL REFERENCES app_messages (id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  org_id      TEXT NOT NULL DEFAULT '',
  choice      TEXT NOT NULL,
  answer_text TEXT,
  answered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, user_id, org_id)
);
CREATE INDEX IF NOT EXISTS app_message_answers_user ON app_message_answers (user_id);
