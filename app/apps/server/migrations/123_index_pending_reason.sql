-- Why a note waits for a re-index: 'queued' (no key was held, or a whole-vault
-- check found it stale: drained as soon as a key is held) or 'edit' (a re-index
-- the server scheduled in memory, written down so a restart cannot lose it:
-- drained only once it is older than its timer could be).
ALTER TABLE index_pending ADD COLUMN IF NOT EXISTS reason TEXT NOT NULL DEFAULT 'queued';
