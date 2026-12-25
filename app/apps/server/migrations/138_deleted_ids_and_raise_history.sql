-- SPDX-License-Identifier: Apache-2.0
SET LOCAL lock_timeout = '10s';

-- The id of a deleted file stays that vault's (migration 107 looked at live
-- files only): used elsewhere meanwhile, the file could never be restored.
CREATE OR REPLACE FUNCTION refuse_shared_doc_id() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'notes' THEN
    IF EXISTS (SELECT 1 FROM files WHERE id = NEW.id) THEN
      RAISE EXCEPTION 'doc_id_conflict: this id belongs to a file';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM notes WHERE id = NEW.id) THEN
    RAISE EXCEPTION 'doc_id_conflict: this id belongs to a note';
  END IF;
  IF EXISTS (SELECT 1 FROM file_tombstones WHERE id = NEW.id AND vault_id <> NEW.vault_id) THEN
    RAISE EXCEPTION 'doc_id_conflict: this id belongs to a deleted file';
  END IF;
  RETURN NEW;
END
$$;

-- Access history also covers "this group may raise them here".
CREATE OR REPLACE FUNCTION record_raise_audit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r access_group_raises := CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
  state JSONB := jsonb_build_object('groupId', r.group_id, 'userId', r.user_id,
    'resourceType', r.resource_type, 'resourceId', r.resource_id);
  actor TEXT := nullif(current_setting('baalda.audit_actor', true), '');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM organization WHERE id = r.organization_id) THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' THEN actor := coalesce(actor, r.created_by); END IF;
  INSERT INTO access_audit (organization_id, actor_user_id, actor_name, entity_type, entity_id, action, before_state, after_state)
    VALUES (r.organization_id, actor, (SELECT name FROM "user" WHERE id = actor), TG_TABLE_NAME, r.group_id, lower(TG_OP),
      CASE TG_OP WHEN 'DELETE' THEN state END, CASE TG_OP WHEN 'INSERT' THEN state END);
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS audit_access_group_raises ON access_group_raises;
CREATE TRIGGER audit_access_group_raises AFTER INSERT OR DELETE ON access_group_raises
  FOR EACH ROW EXECUTE FUNCTION record_raise_audit();
