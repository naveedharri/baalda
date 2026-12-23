-- Notes made as "Untitled" and named afterwards kept "Untitled" as their title
-- here, so they were listed and searched under it. Give them their file's name
-- and look at them again for search.
SET LOCAL lock_timeout = '10s';

WITH named AS (
  UPDATE notes
     SET title = regexp_replace(regexp_replace(rel_path, '^.*/', ''), '\.[^.]+$', '')
   WHERE deleted_at IS NULL
     AND title ~ '^Untitled( [0-9]+)?$'
     AND title <> regexp_replace(regexp_replace(rel_path, '^.*/', ''), '\.[^.]+$', '')
  RETURNING id, vault_id
)
INSERT INTO index_pending (doc_id, vault_id, reason)
SELECT id, vault_id, 'edit' FROM named
ON CONFLICT (doc_id) DO NOTHING;
