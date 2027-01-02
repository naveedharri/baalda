-- SPDX-License-Identifier: Apache-2.0
--
-- An AI app's connection may reach several vaults: one row per vault it was
-- given, where there was one row per connection.
DO $$
DECLARE pk text;
BEGIN
  SELECT conname INTO pk FROM pg_constraint
   WHERE conrelid = 'mcp_oauth_vault'::regclass AND contype = 'p';
  EXECUTE format('ALTER TABLE mcp_oauth_vault DROP CONSTRAINT %I', pk);
END $$;
ALTER TABLE mcp_oauth_vault ADD PRIMARY KEY (client_id, user_id, organization_id);

-- A connection ends with the LAST vault it was given, not with any of them.
CREATE OR REPLACE FUNCTION end_grants_of_vault() RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM organization WHERE id = OLD.organization_id)
     OR EXISTS (SELECT 1 FROM mcp_oauth_vault WHERE client_id = OLD.client_id AND user_id = OLD.user_id) THEN
    RETURN OLD;
  END IF;
  DELETE FROM "oauthAccessToken" WHERE "clientId" = OLD.client_id AND "userId" = OLD.user_id;
  DELETE FROM "oauthConsent" WHERE "clientId" = OLD.client_id AND "userId" = OLD.user_id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
