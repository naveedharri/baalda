-- A note's location is stored twice — rel_path (what clients render and write to
-- disk) and folder_id (what every ACL walk and the root-freeze latch read) — and
-- nothing kept them in agreement. The server now derives/validates folder_id from
-- rel_path on every create and move (registry/tree-ops.ts resolveParentFolder);
-- this migration repairs the rows written before that.
--
-- Found in production on 2026-08-27: 104 live notes with folder_id NULL and a
-- nested rel_path (registered without a folder id — "at the root" for permissions,
-- so folder shares never reached them, and refused as root creations once the
-- root was frozen), plus 3 whose folder_id pointed at a folder other than the one
-- at their path — one of them rendering a phantom root-level folder on every
-- desktop that no folder row backed and that re-materialized after every delete.

-- 0. Duplicate folder rows at one path. Nothing enforced (vault_id, path)
--    uniqueness, and two devices reconciling the same new folder at once (the
--    adopt-by-path SELECT races the INSERT) left 2–5 rows per path in production —
--    the desktop's path→id map then picked one at random, so notes and children
--    were split across twins. Keep the OLDEST row, re-point everything at it,
--    delete the rest. No tombstones for the losers: a tombstone tells clients to
--    remove the local folder, and the local folder IS the keeper's.
CREATE TEMP TABLE folder_dupes AS
SELECT f.id AS loser,
       (SELECT k.id FROM folders k
         WHERE k.vault_id = f.vault_id AND k.path = f.path
         ORDER BY k.created_at ASC, k.id ASC LIMIT 1) AS keeper
  FROM folders f;
DELETE FROM folder_dupes WHERE loser = keeper;

UPDATE notes n SET folder_id = d.keeper FROM folder_dupes d WHERE n.folder_id = d.loser;
UPDATE files fi SET folder_id = d.keeper FROM folder_dupes d WHERE fi.folder_id = d.loser;
UPDATE folders c SET parent_id = d.keeper FROM folder_dupes d WHERE c.parent_id = d.loser;
-- What was set on a loser follows it. Where both carry a row for the same person
-- the stricter one stays: a No access or a lock set on either still holds.
CREATE TEMP TABLE share_merge AS
SELECT DISTINCT ON (m.keeper, s.principal_type, s.principal_id) s.id, m.keeper
  FROM shares s
  JOIN (SELECT loser AS id, keeper FROM folder_dupes
        UNION SELECT keeper, keeper FROM folder_dupes) m ON m.id = s.resource_id
 WHERE s.resource_type = 'folder'
 ORDER BY m.keeper, s.principal_type, s.principal_id,
          CASE s.permission WHEN 'denied' THEN 0 WHEN 'locked' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, s.id;
DELETE FROM shares s USING folder_dupes d
 WHERE s.resource_type = 'folder' AND s.resource_id IN (d.loser, d.keeper)
   AND NOT EXISTS (SELECT 1 FROM share_merge k WHERE k.id = s.id);
UPDATE shares s SET resource_id = k.keeper FROM share_merge k WHERE k.id = s.id AND s.resource_id <> k.keeper;
DROP TABLE share_merge;
-- Children were re-pointed above, so ON DELETE CASCADE has nothing to cascade.
DELETE FROM folders f USING folder_dupes d WHERE f.id = d.loser;
DROP TABLE folder_dupes;

-- One path, one folder — the backstop the dedupe above should never be needed
-- again for. Both create surfaces adopt by path first; a lost race now surfaces
-- as 23505, which they catch and adopt.
CREATE UNIQUE INDEX IF NOT EXISTS folders_vault_path_uq ON folders (vault_id, path);

-- 1. A folder exists at the path's directory → the path wins; re-point folder_id.
--    Covers folder_id NULL + nested path, and folder_id pointing elsewhere.
UPDATE notes n
   SET folder_id = f.id, updated_at = now()
  FROM folders f
 WHERE n.deleted_at IS NULL
   AND position('/' IN n.rel_path) > 0
   AND f.vault_id = n.vault_id
   AND f.path = regexp_replace(n.rel_path, '/[^/]*$', '')
   AND n.folder_id IS DISTINCT FROM f.id;

-- 2. No folder exists at the path's directory but folder_id names a real folder →
--    the folder wins; move the file under it, keeping its name. If that name is
--    taken there, put a hash of the doc id before the extension so the
--    live-path unique index (migration 021) is honoured and no content is lost.
--    (dirname of a root-level path is '', which a bare regexp_replace would not
--    give — hence the CASE.)
--    Two notes moved here at once can want the same name too: the first keeps it.
WITH moving AS (
  SELECT n.id, n.vault_id, f.path AS dir, regexp_replace(n.rel_path, '^.*/', '') AS name,
         row_number() OVER (PARTITION BY n.vault_id, f.path, regexp_replace(n.rel_path, '^.*/', '')
                            ORDER BY n.created_at, n.id) AS nth
    FROM notes n
    JOIN folders f ON f.id = n.folder_id
   WHERE n.deleted_at IS NULL
     AND f.path <> (CASE WHEN position('/' IN n.rel_path) > 0
                         THEN regexp_replace(n.rel_path, '/[^/]*$', '') ELSE '' END)
     AND NOT EXISTS (
       SELECT 1 FROM folders g
        WHERE g.vault_id = n.vault_id
          AND g.path = (CASE WHEN position('/' IN n.rel_path) > 0
                             THEN regexp_replace(n.rel_path, '/[^/]*$', '') ELSE '' END)
     )
)
UPDATE notes n
   SET rel_path = m.dir || '/' ||
       CASE
         WHEN m.nth > 1 OR EXISTS (
           SELECT 1 FROM notes o
            WHERE o.vault_id = m.vault_id AND o.deleted_at IS NULL AND o.id <> m.id
              AND o.rel_path = m.dir || '/' || m.name
         )
         THEN regexp_replace(m.name, '(\.[^./]*)?$', '-' || md5(m.id) || '\1')
         ELSE m.name
       END,
       updated_at = now()
  FROM moving m
 WHERE n.id = m.id;

-- 3. Same as (1) for binary files (path column). None mismatched in production;
--    kept so the two tables can't drift apart in shape.
UPDATE files fi
   SET folder_id = f.id
  FROM folders f
 WHERE position('/' IN fi.path) > 0
   AND f.vault_id = fi.vault_id
   AND f.path = regexp_replace(fi.path, '/[^/]*$', '')
   AND fi.folder_id IS DISTINCT FROM f.id;
