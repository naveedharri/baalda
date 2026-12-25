-- SPDX-License-Identifier: Apache-2.0
--
-- What someone could still use after their way in ended.

-- 1. Which sign-in and person made or copied a token, so it can stop with them.
CREATE TABLE mcp_token_seen (
  token_id   TEXT NOT NULL REFERENCES mcp_tokens (id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL DEFAULT '',
  seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (token_id, user_id, session_id)
);
CREATE INDEX mcp_token_seen_session_idx ON mcp_token_seen (session_id);
CREATE INDEX mcp_token_seen_user_idx ON mcp_token_seen (user_id);

-- 2. An offer to give the vault away ends when either person leaves it.
CREATE FUNCTION end_transfer_of_leaver() RETURNS trigger AS $$
BEGIN
  DELETE FROM vault_transfers
   WHERE organization_id = OLD."organizationId"
     AND OLD."userId" IN (from_user_id, to_user_id);
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER member_leaves_transfer AFTER DELETE ON member
  FOR EACH ROW EXECUTE FUNCTION end_transfer_of_leaver();
DELETE FROM vault_transfers t
 WHERE NOT EXISTS (SELECT 1 FROM member m WHERE m."organizationId" = t.organization_id AND m."userId" = t.from_user_id)
    OR NOT EXISTS (SELECT 1 FROM member m WHERE m."organizationId" = t.organization_id AND m."userId" = t.to_user_id);

-- 3. An app connected to one vault doesn't move to another when that one goes:
--    its connection ends with the vault it was made for.
CREATE FUNCTION end_grants_of_vault() RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM organization WHERE id = OLD.organization_id) THEN
    RETURN OLD;
  END IF;
  DELETE FROM "oauthAccessToken" WHERE "clientId" = OLD.client_id AND "userId" = OLD.user_id;
  DELETE FROM "oauthConsent" WHERE "clientId" = OLD.client_id AND "userId" = OLD.user_id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER mcp_oauth_vault_ends_grants AFTER DELETE ON mcp_oauth_vault
  FOR EACH ROW EXECUTE FUNCTION end_grants_of_vault();
