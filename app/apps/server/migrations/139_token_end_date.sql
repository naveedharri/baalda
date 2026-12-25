-- An AI token can have an end date. NULL: it works until it is removed.
ALTER TABLE mcp_tokens ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS mcp_tokens_expires_idx ON mcp_tokens (expires_at) WHERE expires_at IS NOT NULL;
