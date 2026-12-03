-- SPDX-License-Identifier: Apache-2.0
--
-- Agent accounts (#435): a vault member that is not a person. An owner or admin
-- creates it from their own account; it has no password, never signs in, and
-- reaches the vault only through the MCP keys an owner or admin makes for it.
-- Its access comes from the same places as anyone's (its own level, groups,
-- shares), so no permission code knows about agents.
--
-- The agent's "user" row is an ordinary Better Auth user with an undeliverable
-- address (agent-<id>@agents.baalda.invalid) and no "account" row; this table
-- marks it. Rows are kept after removal (removed_at) so history still names it.
--
-- Additive only: nothing reads this table until the agent routes ship.
CREATE TABLE agent_accounts (
  user_id         TEXT PRIMARY KEY REFERENCES "user" (id) ON DELETE CASCADE,
  organization_id TEXT NOT NULL,
  created_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_at      TIMESTAMPTZ,
  -- Set while the Add agent window is still open: nobody else sees it, it
  -- gets no keys, and finishing clears it. An unfinished one over an hour old
  -- is deleted the next time someone adds an agent to the vault.
  draft_since     TIMESTAMPTZ
);
CREATE INDEX agent_accounts_org ON agent_accounts (organization_id) WHERE removed_at IS NULL;

-- An agent starts with exactly what the person creating it picks: it never
-- joins the vault's auto-join groups (097). The agent row is written before
-- its member row, in the same transaction.
CREATE OR REPLACE FUNCTION join_auto_groups() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.role = 'owner' THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM agent_accounts WHERE user_id = NEW."userId") THEN
    RETURN NEW;
  END IF;
  INSERT INTO access_group_members (group_id, organization_id, user_id)
  SELECT g.id, g.organization_id, NEW."userId"
    FROM access_groups g
   WHERE g.organization_id = NEW."organizationId" AND g.auto_join
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
