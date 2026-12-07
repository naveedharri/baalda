-- SPDX-License-Identifier: Apache-2.0
--
-- One password check at a time per account (sign-in and password unlock).
--
-- Was a transaction-scoped advisory lock, which held a pool connection for the
-- whole check (including the slow password hash) while the check itself needed
-- a second one: enough sign-ins at once, for any addresses, used up the pool
-- and stalled every other request. A short lease row needs no held connection.
--
-- `key` is a sha256 of the lowercased address, never the address itself. A
-- row is deleted when its check ends; one left by a crash is taken over once
-- `until` has passed.
CREATE TABLE IF NOT EXISTS signin_slots (
  key     TEXT PRIMARY KEY,
  holder  TEXT NOT NULL,
  until   TIMESTAMPTZ NOT NULL
);
