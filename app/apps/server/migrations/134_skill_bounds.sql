-- SPDX-License-Identifier: Apache-2.0
--
-- 1. The bundle hash of a skill's draft, kept with the revision it was taken
--    from, so listing skills no longer reads every draft file to compute it.
--    A row without one (or with an older revision) is computed once when read.
ALTER TABLE skills ADD COLUMN draft_bundle TEXT;
ALTER TABLE skills ADD COLUMN draft_bundle_rev INTEGER;

-- A person's download lists for one vault, read when a new one is made.
CREATE INDEX bootstrap_sessions_owner_idx ON bootstrap_sessions (user_id, vault_id);

-- 2. A person's own skill levels leave with their membership, like their other
--    per-person grants, whatever path removes it.
CREATE FUNCTION forget_member_skill_access() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM skill_member_access sma USING skills s
   WHERE s.id = sma.skill_id AND s.organization_id = OLD."organizationId" AND sma.user_id = OLD."userId";
  RETURN NULL;
END
$$;
CREATE TRIGGER member_skill_access_gone AFTER DELETE ON member
  FOR EACH ROW EXECUTE FUNCTION forget_member_skill_access();

DELETE FROM skill_member_access sma USING skills s
 WHERE s.id = sma.skill_id
   AND NOT EXISTS (SELECT 1 FROM member m
                    WHERE m."organizationId" = s.organization_id AND m."userId" = sma.user_id);
