import { pool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";
import { flushIndexQueue } from "../../src/index/indexer.js";
import {
  invitationRecipientThrottle,
  invitationSenderThrottle,
  verificationMailThrottle,
} from "../../src/email/send-throttle.js";

let migrated = false;

export async function ensureMigrated(): Promise<void> {
  if (migrated) return;
  await runMigrations();
  migrated = true;
}

const TABLES = [
  // No FK to organization since migration 065, so the CASCADE below misses it.
  "access_audit",
  "signin_slots",
  "index_pending",
  "skill_version_files",
  "skill_versions",
  "skill_draft_files",
  "skills",
  "skill_sources",
  "note_versions",
  "note_texts",
  "vault_checkpoint_docs",
  "vault_checkpoints",
  "billing_events",
  "subscriptions",
  "billing_account_orgs",
  "billing_accounts",
  "mcp_tokens",
  "shares",
  "notes",
  "files",
  "folders",
  "vaults",
  // Trusted by `loadDocDiff`'s fast path, and `RESTART IDENTITY` below rewinds
  // `doc_updates`' ids — so a row left behind by an earlier test can have a
  // watermark that accidentally matches the next test's fresh log, and a stale
  // vector then reads as valid. It has to be reset with the log it describes.
  "doc_state_vectors",
  "doc_updates",
  "doc_snapshots",
  // `blob_refs` cascades from `vaults`, but TRUNCATE fires no row triggers, so
  // `blob_deletions` is never filled by the reset — both are named explicitly
  // so a suite starts with an empty queue whatever the last one left.
  "blob_refs",
  "blob_deletions",
  // Cascades from `blobs`, but named anyway so the reset is explicit about
  // every derived cache it clears — the same reason `blob_refs` is here.
  "blob_text",
  "blobs",
  "invitation",
  "member",
  "organization",
  "session",
  "account",
  "verification",
  "signin_throttle",
  "user_keys",
  "user_device_keys",
  "vault_key_wraps",
  "vault_key_requests",
  "vault_crypto_state",
  "mcp_token_keys",
  "mcp_token_allow",
  "oauth_grant_allow",
  "oauth_grant_keys",
  "oauth_consents",
  "vault_pending_keys",
  "user_device_registrations",
  "user_key_history",
  "vault_key_wrap_history",
  "invitation_vault_keys",
  "vault_join_wraps",
  "vault_key_recovery",
  "server_secrets",
  "vault_pending_key_shares",
  "oauth_grant_consumed",
  "oauth_grant_carry",
  "server_secret_fingerprints",
  "vault_server_keys",
  "sign_ins",
  '"user"',
];

export async function resetDb(): Promise<void> {
  await ensureMigrated();
  // A previous test's background re-index (e.g. the 0 ms one a Trash restore
  // schedules) reads and writes several of these tables; truncating under it
  // deadlocks. Let it finish first.
  await flushIndexQueue();
  await pool.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
  // Mail counters are per address; a fresh database reuses the same addresses.
  verificationMailThrottle.clear();
  invitationRecipientThrottle.clear();
  invitationSenderThrottle.clear();
}

export { pool };
