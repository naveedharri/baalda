# Vault keys

Vault keys are encryption at rest. Each vault has a random 32-byte key; vault content is stored sealed under
it. Since 2026-12-12 the **server holds the vault keys itself** (see [Server-held keys](#server-held-keys)):
each vault key is kept wrapped under one master key that lives in the server's settings
(`VAULT_MASTER_KEY`), never in the database. Nobody waits for a teammate's computer to share a key,
approves a computer or saves a 24-word key, and AI tools connect without the desktop app.

**This is not end-to-end encryption.** A running server process sees plaintext and keys while it works.
What vault keys protect against is access to the database and its backups alone: those contain only
ciphertext for the columns listed below, and the wrapped vault keys cannot be opened without the master key,
which is not in the database. Someone who holds both the database and the server's settings can read
everything.

The feature is **off by default**. With it off, the server behaves exactly as it did before.

## Server-held keys

| Variable | Default | Meaning |
|---|---|---|
| `VAULT_MASTER_KEY` | generated | Base64 of 32 random bytes (`openssl rand -base64 32`). Wraps every vault key (AES-256-GCM, bound to the vault and key generation; table `vault_server_keys`). **Set it yourself and keep a copy offline**: without it every encrypted note, backups included, is unreadable. Unset with vault keys on, the server generates one on first start and keeps it in the database (`server_secrets`), which works but means a stolen database includes it. A server that already has encrypted vaults (or runs with `BAALDA_DEPLOYMENT=cloud`) refuses to start without it instead of generating one. Setting it later moves every wrapped key to the set one at start and deletes the generated one on the next start that finds nothing left under it, but **backups taken while the generated key was in the database still hold both**: they stay readable until the vault keys themselves are replaced. |
| `VAULT_MASTER_KEY_FILE` | unset | A file holding the key instead (a mounted secret). |
| `VAULT_MASTER_KEY_PREVIOUS` | unset | To change the key: set the new one and name the old one(s) here (comma-separated). At start every wrapped key moves to the new one; remove the old one only after a start that logged nothing left to move. The server records the key's fingerprint and refuses to start with a different key that is not named here, or with none, and refuses to start while any wrapped key is under a master key it was not given (rather than lose it). Only an instance running on the recorded key writes new wrapped keys, so an old instance still running during a change writes none. |
| `CLIENT_HELD_VAULT_KEYS` | on | `off` stops listing `vault-keys` in `GET /health` at once (see below). |

**Order for an existing server.** (1) Set `VAULT_MASTER_KEY` (and save a copy offline) BEFORE the first
start of this version, so no key is ever generated into the database. (2) Start this version: computers,
tokens and links hand over keys as they are used. (3) If `KEY_RECOVERY_PUBLIC_KEY` is set, run the
`import-all` below (dry run first) for vaults nobody opens; keep the recovery key set until then. (4) Once
every keyed vault has a server copy, the server says so once in its log and the old way ends for good (it
does not come back even if a vault later lacks a copy). `CLIENT_HELD_VAULT_KEYS=off` ends it by hand: do that only once the log lists no vault lacking a copy,
because after it older apps stop presenting keys, and a vault the server has no copy of stays closed to
them until a newer app that still holds its key hands it over.

**How the server gets each key.** New vaults (and vaults that were never keyed) are keyed by the server
itself, before their first note is stored. For a vault keyed earlier by a member's computer, the server keeps
a copy the first time a computer, an MCP token or a public link presents its key (only a key that opens the
vault's check is kept). The desktop also hands over every key its keychain still holds. A vault no computer
opens can be given its key from the offline recovery copies:
`tsx scripts/key-recovery.ts import-all <server-url> <private-key-file> [--dry-run]` (needs
`KEY_RECOVERY_PUBLIC_KEY` and `KEY_RECOVERY_ADMIN_TOKEN` on the server).

**Older desktops.** While any keyed vault has no server copy yet, `GET /health` still lists `vault-keys`
(beside `server-keys`), so older desktops keep presenting and handing over keys as before; new desktops skip
every key step for each vault the server already holds. Once every keyed vault has a server copy (or
`CLIENT_HELD_VAULT_KEYS=off`), `vault-keys` is no longer listed, for good (recorded in the database, so
every instance and restart agrees): older desktops then treat keys as off and
simply sync, the server keys new vaults itself, and an unkeyed vault the first time an app or an AI tool
uses it (an AI tool's call waits for that keying, so its write is sealed at once and never refused) (and refuses `keys/init` and `keys/pending` with 409
`server_keys`, so no computer makes a second key), and a desktop too old for vault keys may sync a vault
the server holds the key of. While `vault-keys` is listed, the server logs the vaults still lacking a copy
every 10 minutes (ids only).

**MCP, agents and public links** use the server's key when the token or link carries none, so a token made
without the app, an OAuth connection approved in the browser and a public link all work with no app open.

**New sign-ins.** Separately from keys: a sign-in made while the account is already signed in elsewhere
(used in the last 30 days) asks the person's other computers in a short notice (and sends one email, at
most three an hour). "Sign it out" ends that sign-in at once, on every server instance. Account Settings →
Profile → Your computers lists every sign-in. It never blocks or slows a sign-in. A new sign-in nobody has
answered yet (14 days) cannot sign out the older ones (`/me/computers`, Better Auth's revoke routes, a
password change that signs others out: 403 `sign_in_not_confirmed`), so a stranger who got in cannot
sign the owner out to hide; "Forgot password" still signs everyone out.

The sections below describe the client-held design that came before; it stays in place for vaults the
server holds no copy of yet, and is removed in a later release.

## Enabling it on a self-hosted server

| Variable | Default | Meaning |
|---|---|---|
| `BAALDA_VAULT_KEYS` | off | `on` enables vault keys: the key routes, the `vault-keys` feature in `GET /health`, and sealed storage for keyed vaults. Off: nothing in `src/crypto/` is consulted. Any value other than on/off (`1/true/on/yes`, `0/false/off/no`, empty) stops the server at first use. |
| `VAULT_PLAINTEXT_RETENTION_DAYS` | 7 | Days between a verified-complete conversion and removing the old plaintext (see "Removing the old plaintext"). `0` is allowed; an invalid value falls back to 7. |
| `VAULT_KEY_CONVERSION` | off | `on` lets desktops key vaults that asked for it (see below). Also requires the desktop to report a version at or above the `MIN_CLIENT_VERSION` floor. Keep it off until every member runs a desktop that supports vault keys. |

Turn on `BAALDA_VAULT_KEYS` first, upgrade desktops, raise `MIN_CLIENT_VERSION`, and only then turn on
`VAULT_KEY_CONVERSION`. A vault no member opens after that stays unkeyed until someone does.

**Which vaults get keyed.** Every vault, automatically. New vaults created while `BAALDA_VAULT_KEYS` is on
are encrypted from the start. While `VAULT_KEY_CONVERSION` is on, every existing vault counts as asked to
encrypt, and the first owner or admin device on a supporting version converts it when it opens it. There is
no button and no review. That device first checks that losing a laptop could not lose the vault: another
member already has an account key (and receives the vault key at conversion), or the account has a
password-unlock wrap, or two or more computers hold the account key. Until one holds, the vault stays as it
is and the check repeats. With `VAULT_KEY_CONVERSION` off, only a vault with a recorded request
(`vaults.encryption_requested_at`) may be keyed.

## What is encrypted

Sealed with AES-256-GCM under the vault key. Each value is bound to its table, column, vault and row, so a
ciphertext cannot be moved to another row.

- Note content: the CRDT update log and snapshots (`doc_updates.update_enc`, `doc_snapshots.snapshot_enc`).
- The search index: note text, vectors and token sets (`note_index.search_enc`; the ranking half again in
  `search_score_enc`, the attachment reference excerpt in `ref_enc`), and text extracted from files
  (`blob_text.search_enc`).
- Version history and checkpoint text (`note_texts.content_enc`).
- Public link tokens: only a hash and a sealed copy are stored (`public_links.token_hash`, `token_enc`), plus
  the vault key wrapped under a key derived from the link's secret (`public_links.wrapped_vk`).
- MCP tokens: only hashes are stored, plus the vault key wrapped under a key derived from each token's own
  secret (`mcp_token_keys`).

## What is not encrypted

- **Attachment and file bytes.** With `BLOB_STORAGE=s3` (S3, R2, MinIO) uploads and downloads go straight to
  the bucket through presigned URLs and are **not** encrypted with the vault key. They are protected only by
  the storage provider's own encryption at rest. With `BLOB_STORAGE=postgres` they sit in Postgres without
  vault-key encryption (`blobs.data`), and so do the file bytes pinned by checkpoints
  (`checkpoint_blob_bytes`). The null-out does not touch either: they have no sealed copy.
- Team skill files (`skill_version_files`, `skill_draft_files`).
- Wikilink targets (`note_links`), which are note titles.
- Note titles, file and folder paths and names, sizes, timestamps, membership, sharing rules and audit rows.
- Rows written before a vault was keyed stay as they were until a separate, delayed null-out step has checked
  every row. Database backups taken before then keep the plaintext until they age out under your retention.

## Removing the old plaintext

Once every older row has a verified sealed copy, the server waits `VAULT_PLAINTEXT_RETENTION_DAYS` (default
7; `0` is allowed, for testing) and then, only while a member's key is held, opens each sealed copy and
compares it byte for byte with the plaintext. Only an exact match clears the plaintext, in a statement that
also checks the row has not changed since. A row that does not match keeps both copies and is logged by id.
Until then, compaction of a converting note keeps exactly its old plaintext in one checked row and stores
everything newer encrypted only. Vault Settings shows "Older content is being encrypted; new edits are
already encrypted." until no plaintext is left. A search row re-indexed after keying keeps its older plaintext
beside the newer sealed entry, so the two never match. That plaintext is derived (rebuilt from the note), so
it is cleared too, with the same guarded statement, but only when the sealed entry is current: for a note,
its text equals the note's text right now; for a file, it is the entry every reader uses. A note edited
since its last re-index waits for the next one.

## How it works

- **Who holds keys.** Members' devices only. Each user has an X25519 key pair; the vault key is sealed to each
  member's public key (`vault_key_wraps`, one row per member per key generation). The server stores the check
  value `vaults.vk_check` to verify a presented key, and never the key itself.
- **Transport.** HTTP requests carry `X-Baalda-VK` (base64). Per-note sync sockets send `<jwt>.<vk>` as the
  token. The vault channel's `hello` carries the key. Neither the header nor the token suffix may be logged:
  the server redacts sync tokens in logs and never prints the header.
- **Rule 1 — every request presents the key itself.** Any request or socket that reads or writes content must
  carry the key, checked against `vk_check`. The in-memory key cache serves only the server's own background work
  (indexing, compaction, checkpoints, backfill), never a user request, so a session forged in the database reads
  nothing.
- **What fills the key cache.** A member's vault channel holds the key while it is connected, plus 10 minutes.
  A request that presented a key the server VERIFIED also fills it for 15 minutes after the last such request
  (`VaultKeyCache.holdForRequest`): any verified `X-Baalda-VK` request, an MCP or OAuth write with its token's own
  key (checked against `vk_check` first), and `keys/init` with the key it just set. So a keyed vault edited only
  over HTTP or MCP, with no desktop connected, is still indexed, its links kept and its idle versions captured
  (those fire about 10 minutes after the edit). It only ever goes one way: a request fills the cache and never
  reads from it. Read-only public-link views never fill it.
- **Indexing a keyed vault.** User writes index with the request's own key (debounced, after the response; the
  key copy is zeroed after the run). With no key at all, a note is queued in `index_pending`; any key arrival,
  and the 30-second tick while a key is held, drains the whole queue in batches of 500.
- **Rule 2 — only a member's device shares the key.** Sealing the key to a new member or device happens on an
  existing member's device. The server only queues the request, so a member or device inserted into the
  database gets nothing.
- **Trust on first use.** Devices pin each member's key fingerprint the first time they seal to it. A later
  change refuses to seal and shows "<name>'s security key changed" until someone approves it.
- **Rule 3 — tokens unwrap their own key.** MCP tokens and public links store hashes only, plus the vault key
  wrapped under a key derived from the token's secret. Each call unwraps it, uses it and zeroes it. MCP and
  public links keep working with no desktop online.
- **Device linking.** Signing in with a password on a new device unlocks the account key directly: it is
  stored wrapped under a key the server derives from the password and `ACCOUNT_KEY_PEPPER` (a secret kept out
  of the database), and login hashes are peppered too, so a stolen database alone cannot test passwords.
  Trade-off, chosen by the owner: anyone who has a person's password can open their vaults. Google-only
  accounts, and a wrap made stale by a password reset, use one-click approval instead: the new device shows a
  code, an existing device shows the same code with Approve / Not me, and that device shares the account key.
  A session alone never yields keys.
- **Seamless invites and joins.** The inviter's device seals the vault key to an invitee who already has an
  account key, and also wraps it under a one-time secret that travels only in the invite link's fragment;
  join codes carry a device secret after a dash. The server stores the wraps, never the secrets. Key holders
  also share keys for every vault they hold (not only the open one) with any member who lacks one, so
  encrypting an existing vault keys the whole team without anyone waiting.
- **Launch safety net (temporary).** While `KEY_RECOVERY_PUBLIC_KEY` is set, the server keeps one copy of
  each vault key sealed to a recovery public key whose private half is kept offline by Baalda. A stolen
  database or backup cannot open these copies. If someone is locked out, `scripts/key-recovery.ts rescue`
  (run on the owner's own computer) opens the copy and re-issues the key to that member's current account
  key. While it is on, the holder of the offline key can read any vault, and the website says so. Unsetting
  the variable stops new copies and deletes every existing one.
- **Owner vault key.** Owners can reveal the vault key in Vault Settings → General ("Show vault key") to copy
  or save it. It is never emailed or sent anywhere. An owner who has lost every device restores with it.
- **Conversion of an existing vault.** The first owner/admin device on a supporting version registers a
  pending key and allow-lists every existing MCP token, Claude/ChatGPT connection and public link; each is
  upgraded on its next use while any member's app holds the key. (A connection an earlier review excluded
  stays excluded and needs reconnecting after conversion.) Since 2026-11-02 the vault is keyed at once: it
  no longer waits for its connections. One that cannot pick up the key (a Claude/ChatGPT login renewed
  while nobody's app held it, a token or link first used later) is reconnected or recreated once; the AI
  app is told so. After that it works with no app open. The device that starts the
  conversion seals the pending key to the other owners/admins (`keys/pending/shares`, same pinned-key
  checks as sealing a vault key), so any of their open apps keeps it moving and can finish it.

## Older desktops

A desktop released before vault keys (0.1.97 and older) never sees a vault-key refusal it does not
understand. On a keyed vault, every request it makes that leads to content (sync and vault-channel
tokens, registration, bootstrap, pushes, uploads, search, versions) is answered `426 client_outdated`,
the "update required" refusal those builds already handle: they stop syncing, keep every local file
as it is, and install the update. Nothing is written on the server. A desktop counts as supporting
vault keys when it reports version 0.1.98 or later, or presents the vault's verified key. Unkeyed
vaults work for every version exactly as before.

## Zero data loss

- Plaintext is never removed before a per-row decrypt-and-compare check passes; removal is a separate,
  delayed and reversible step.
- A `key_required` refusal changes nothing on the server and never drops local edits; the desktop retries.
- Compaction replaces rows only after the new sealed snapshot decodes to the same state.
- Old key generations are never destroyed, so older rows stay readable.
- A vault is keyed only after a definitive "not keyed" answer. When in doubt, the server refuses and the
  client retries.

## Limits

- One key per vault. Per-note and per-folder access is still enforced by the server, not by separate keys.
- Removing a member does not rotate the key. Their wraps are deleted on the server, and their desktop deletes
  its copy of that vault's key from the keychain once the server confirms the membership ended or the vault
  is gone (a network error never counts; the account key stays). What happens to their local files is
  unchanged by vault keys.
- A solo owner who never saved the vault key and loses every device cannot recover the server copy.
