-- The Free plan's note limit: a vault that exists when this runs keeps every
-- note it has plus FREE_NOTES_EXISTING_EXTRA more (billing/note-quota.ts
-- effectiveNoteLimit). Vaults made later have no baseline and get the plain
-- limit. Notes already on the server are never refused either way: only new
-- notes count against the limit.
ALTER TABLE vaults ADD COLUMN IF NOT EXISTS free_note_baseline integer;

UPDATE vaults v
   SET free_note_baseline = (
         SELECT count(*)::int FROM notes n
          WHERE n.vault_id = v.id AND n.deleted_at IS NULL
       )
 WHERE v.free_note_baseline IS NULL;
