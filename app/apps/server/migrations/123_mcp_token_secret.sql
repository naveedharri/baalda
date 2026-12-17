-- MCP tokens can be copied again: the token, sealed with a vault key the
-- server holds (NULL for tokens made before, or when no key is held).
ALTER TABLE mcp_tokens ADD COLUMN IF NOT EXISTS secret_enc BYTEA;
ALTER TABLE mcp_tokens ADD COLUMN IF NOT EXISTS secret_vault_id TEXT;
