-- SPDX-License-Identifier: Apache-2.0
--
-- One id is one thing: never both a note and a file.
--
-- The permission check finds a doc by id alone (notes first, then files), so a
-- note created with the id of a file (from any vault) made that note's creator
-- the judge of the file. The registration routes refuse such ids; this is the
-- same rule for every other path that writes a row (MCP, checkpoint revert,
-- anything added later). Existing rows are not checked or changed.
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
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS notes_doc_id_one_kind ON notes;
CREATE TRIGGER notes_doc_id_one_kind
  BEFORE INSERT OR UPDATE OF id ON notes
  FOR EACH ROW EXECUTE FUNCTION refuse_shared_doc_id();

DROP TRIGGER IF EXISTS files_doc_id_one_kind ON files;
CREATE TRIGGER files_doc_id_one_kind
  BEFORE INSERT OR UPDATE OF id ON files
  FOR EACH ROW EXECUTE FUNCTION refuse_shared_doc_id();
