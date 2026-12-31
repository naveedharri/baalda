-- SPDX-License-Identifier: Apache-2.0
--
-- Which stored version of an `attachments/` file is the one everyone shows. An
-- attachment keeps its older versions (an app that still holds one would send
-- it again if it went), so "the newest row" was the only answer, and going back
-- to an earlier picture never changed it. The current version is the one with
-- the latest `coalesce(current_at, created_at)` at its path, so rows from
-- before this column need nothing.
ALTER TABLE blobs ADD COLUMN IF NOT EXISTS current_at TIMESTAMPTZ;

-- A restore point made from now on knows which version was current. One made
-- before may hold any of them, so going back to it leaves the picture alone.
ALTER TABLE vault_checkpoint_blobs ADD COLUMN IF NOT EXISTS is_current BOOLEAN NOT NULL DEFAULT false;
