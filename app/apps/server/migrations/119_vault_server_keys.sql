SET LOCAL lock_timeout = '10s';

-- Server-held vault keys (decided 2026-12-12): each vault key wrapped under the
-- server's master key (crypto/master-key.ts), which lives outside the database.
-- The vault key is the same one members' devices held, so no sealed row is
-- re-encrypted. A stolen database or backup alone still opens nothing: the
-- master key is not in it (unless a self-hosted server generated its own,
-- which docs/DEPLOY.md explains).
--
-- No foreign keys, on purpose (as in 066): a cascade from `vaults` must never
-- silently destroy the only copy of a key. Cleanup is explicit.
CREATE TABLE IF NOT EXISTS vault_server_keys (
  vault_id   TEXT NOT NULL,
  generation INT NOT NULL,
  -- Which master key wrapped it (its fingerprint), so a rotation can move rows.
  master_fp  TEXT NOT NULL,
  wrapped    BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (vault_id, generation)
);
