// Railway Infrastructure as Code for the Baalda server service.
//
// Successor of the old repo-root `railway.json` (removed 2026-11-29: Railway
// stopped reading that legacy "Config as Code" form on 2026-12-01). This file
// carries the generic settings — Dockerfile build, pre-deploy migration, health
// check, restart policy, memory and CPU caps — so a Railway-hosted server gets
// them from code instead of the dashboard.
//
// Scope. `partial` limits the file to the `baalda-server` service; Postgres,
// volumes and domains belong to the Railway project and are never planned,
// changed or deleted from here. Every environment variable the server reads is
// listed with `preserve()`, which keeps whatever value the service already has
// and adds NOTHING when the variable is absent — a variable that is not listed
// would be deleted on apply, so add new server env vars here as well as to
// `apps/server/.env.example`. Source is repeated because an omitted source is
// treated as "detach the repo"; forks change the repo string.
//
// Run from `app/` (the SDK is a workspace devDependency there):
//
//   railway link            # pick the project + environment
//   railway config plan     # preview (never changes anything)
//   railway config apply    # apply after review
//
// Settings live on the service afterwards, so this only needs re-applying when
// the file changes — ordinary pushes deploy with whatever was last applied.
import { defineRailway, github, preserve, project, service } from "railway/iac";

export const partial = "baalda-server";

// Server env vars (see apps/server/.env.example and docs/DEPLOY.md). All optional
// here: `preserve()` keeps an existing value and creates nothing.
const SERVER_ENV = [
  "DATABASE_URL",
  "JWT_SECRET",
  "BETTER_AUTH_URL",
  "PORT",
  // Template Dockerfile detection; preserve when applying IaC to a template deployment.
  "RAILWAY_DOCKERFILE_PATH",
  "HOCUSPOCUS_PORT",
  "NODE_ENV",
  "BAALDA_DEPLOYMENT",
  // Client-held vault keys (W3); unset/off = today's behaviour.
  "BAALDA_VAULT_KEYS",
  // Rollout gate for converting existing vaults to vault keys; unset/off = never.
  "VAULT_KEY_CONVERSION",
  // Days a keyed vault keeps its verified pre-keying plaintext before the null-out; unset = 30.
  "VAULT_PLAINTEXT_RETENTION_DAYS",
  // Password unlocks the account key + peppered login hashes; unset = off. Never rotate.
  "ACCOUNT_KEY_PEPPER",
  // Server-held vault keys: the master key wrapping every vault key, and a rotation list.
  "VAULT_MASTER_KEY",
  "VAULT_MASTER_KEY_FILE",
  "VAULT_MASTER_KEY_PREVIOUS",
  "CLIENT_HELD_VAULT_KEYS",
  "KEY_RECOVERY_PUBLIC_KEY",
  "KEY_RECOVERY_ADMIN_TOKEN",
  // Messages to users (docs/MESSAGES.md): admin endpoints; unset = off.
  "BAALDA_ADMIN_TOKEN",
  // Attachment access rule mode: text | shadow (default) | refs.
  "ATTACHMENT_ACL_MODE",
  "NODE_OPTIONS",
  "SYNC_TOKEN_TTL_SECONDS",
  "COMPACTION_THRESHOLD",
  "CORS_ORIGINS",
  "OPENAI_API_KEY",
  "REDIS_URL",
  "PG_POOL_MAX",
  // Per-connection Postgres sort/hash memory (a size such as 16MB).
  "PG_WORK_MEM",
  // MCP tool calls per token: sustained per minute and burst.
  "MCP_RATE_LIMIT_PER_MIN",
  "TOKEN_SYNC",
  "MCP_2026",
  "CLI_SIGN_IN",
  "MCP_RATE_LIMIT_BURST",
  "MAX_NOTE_MB",
  "MAX_BLOB_BYTES",
  "MAX_INFLIGHT_UPLOAD_BYTES",
  // Attachment storage adapter: provider for new blobs, how strictly the upload
  // route enforces the MIME allow-list, and how long an abandoned upload holds
  // its dedupe slot.
  "BLOB_STORAGE",
  "BLOB_MIME_ENFORCE",
  "BLOB_PENDING_TTL_MINUTES",
  // Attachment lifecycle: the free-tier storage cap, and the orphan sweep
  // (default OFF — the deletion queue is always on and has no switch).
  "FREE_MAX_STORAGE_MB",
  "BLOB_GC_ENABLED",
  "BLOB_GC_ORPHAN_DAYS",
  "BLOB_GC_INTERVAL_MS",
  "BLOB_GC_MAX_DELETES_PER_RUN",
  // S3/R2/MinIO, read only when BLOB_STORAGE=s3. Every one of these must be
  // listed: `railway config apply` DELETES a variable the IaC does not name,
  // so an omission here silently unconfigures the bucket on the next apply.
  "S3_BUCKET",
  "S3_REGION",
  "S3_ENDPOINT",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
  "S3_FORCE_PATH_STYLE",
  "S3_KEY_PREFIX",
  "S3_PRESIGN_UPLOAD_TTL_SECONDS",
  "S3_PRESIGN_DOWNLOAD_TTL_SECONDS",
  "S3_PROXY_DOWNLOADS",
  "S3_CHECKSUM_MODE",
  "S3_MULTIPART_THRESHOLD_BYTES",
  "S3_MULTIPART_PART_BYTES",
  "MAX_BLOB_BYTES_DIRECT",
  "MAX_VIDEO_MB",
  "BACKFILL_CONCURRENCY",
  // Bulk sync engine: the per-request item ceilings for the `/batch` routes and
  // the bootstrap page/session budgets. All have safe defaults in
  // `apps/server/src/config.ts` — they are listed so a deployment CAN tune them
  // without the next `railway config apply` deleting the value.
  "BATCH_MAX_NOTES",
  "BATCH_MAX_FOLDERS",
  "BATCH_MAX_FILES",
  "BATCH_MAX_DOCS",
  "VAULT_CHANNEL_MAX_MB",
  "BATCH_MAX_DECODED_BYTES",
  "BOOTSTRAP_MAX_PAGE_BYTES",
  "BOOTSTRAP_MAX_PAGE_DOCS",
  "BOOTSTRAP_CONCURRENCY",
  "BOOTSTRAP_TTL_HOURS",
  "VERSION_IDLE_MS",
  "VAULT_SYNC_PATH",
  "VAULT_HEARTBEAT_MS",
  "VAULT_SEND_CAP_BYTES",
  "VAULT_SEND_POLL_MS",
  "VAULT_SEND_STALL_MS",
  "FREE_MAX_VAULTS",
  "FREE_MAX_MEMBERS",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "MICROSOFT_CLIENT_ID",
  "MICROSOFT_CLIENT_SECRET",
  "MICROSOFT_TENANT_ID",
  "CHATGPT_CLIENT_ID",
  "CHATGPT_CLIENT_SECRET",
  "DISABLE_PASSWORD_SIGNUP",
  "SIGNUP_EMAIL_DOMAINS",
  "POLAR_ACCESS_TOKEN",
  "POLAR_SERVER",
  "POLAR_PRODUCT_MONTHLY_ID",
  "POLAR_PRODUCT_YEARLY_ID",
  "POLAR_PRODUCT_TEAM_MONTHLY_ID",
  "POLAR_PRODUCT_TEAM_YEARLY_ID",
  "TEAM_PRICE_MONTHLY_CENTS",
  "TEAM_PRICE_YEARLY_CENTS",
  "TEAM_MIN_SEATS",
  "POLAR_PRODUCT_PLUS_MONTHLY_ID",
  "POLAR_PRODUCT_PLUS_YEARLY_ID",
  "PLUS_PRICE_MONTHLY_CENTS",
  "PLUS_PRICE_YEARLY_CENTS",
  "PLUS_PEOPLE",
  "PLUS_SYNCED_VAULTS",
  "PLUS_AGENTS",
  "PLUS_STORAGE_MB",
  "PLUS_NOTES",
  "FREE_PEOPLE",
  "FREE_SYNCED_VAULTS",
  "FREE_AGENTS",
  "ABUSE_MAX_NOTES",
  "ABUSE_MAX_STORAGE_MB",
  "FREE_NOTES_EXISTING_EXTRA",
  "UPGRADE_REMINDER_HOURS",
  "AI_SETUP_URL",
  "FREE_STORAGE_EXISTING_EXTRA_MB",
  "TEAM_MAX_AGENTS",
  "BILLING_MODEL",
  "POLAR_WEBHOOK_SECRET",
  // Outbound email (issue #99): EMAIL_FROM + one of SMTP_URL / RESEND_API_KEY
  // turns on password reset, sign-up verification and invitation emails.
  "EMAIL_FROM",
  "SMTP_URL",
  "RESEND_API_KEY",
  "EMAIL_TRANSPORT",
  // Inbox for the desktop's "Report a bug" dialog (needs email on); unset = off.
  "BUG_REPORT_EMAIL",
  // Contact served at /.well-known/security.txt; unset = 404.
  "SECURITY_CONTACT",
  // Desktop URL scheme the server's pages bounce into; `baalda-staging` on the
  // staging project so its links open the Staging app, not the released one.
  "DEEP_LINK_SCHEME",
  // Content-write safety (#251, #252): the oldest desktop build allowed to push
  // note content, what a build that reports no version gets, and the burst
  // brake on emptied notes.
  "MIN_CLIENT_VERSION",
  "UNVERSIONED_CLIENTS",
  "SHRINK_BRAKE_COUNT",
  "SHRINK_BRAKE_WINDOW_SECONDS",
  "SHRINK_BRAKE_HOLD_MINUTES",
  // Invitation lifetime (#268) and the release hint (#269); a staging project
  // points RELEASE_MANIFEST_URL at the staging prerelease manifest.
  "INVITATION_EXPIRES_HOURS",
  "RELEASE_MANIFEST_URL",
  "RELEASE_POLL_MINUTES",
  // Secrets from files (#445, src/secret-files.ts): X_FILE names a file holding X.
  "DATABASE_URL_FILE",
  "JWT_SECRET_FILE",
  "ACCOUNT_KEY_PEPPER_FILE",
  "VAULT_MASTER_KEY_PREVIOUS_FILE",
  "KEY_RECOVERY_ADMIN_TOKEN_FILE",
  "BAALDA_ADMIN_TOKEN_FILE",
  "SMTP_URL_FILE",
  "RESEND_API_KEY_FILE",
  "REDIS_URL_FILE",
  "OPENAI_API_KEY_FILE",
  "POLAR_ACCESS_TOKEN_FILE",
  "POLAR_WEBHOOK_SECRET_FILE",
  "GOOGLE_CLIENT_SECRET_FILE",
  "MICROSOFT_CLIENT_SECRET_FILE",
  "CHATGPT_CLIENT_SECRET_FILE",
  "S3_ACCESS_KEY_ID_FILE",
  "S3_SECRET_ACCESS_KEY_FILE",
] as const;

export default defineRailway((ctx) => {
  // A project whose name contains "staging" deploys the `staging` branch;
  // every other project deploys `main`.
  const branch = ctx.projectName.toLowerCase().includes("staging") ? "staging" : "main";

  const server = service("baalda-server", {
    source: github("naveedharri/baalda", { branch }),
    build: {
      builder: "DOCKERFILE",
      // Build context is the repo root (pnpm monorepo), so the path is from there.
      dockerfilePath: "app/apps/server/Dockerfile",
    },
    deploy: {
      // Migrations run in a one-off container before the new version takes
      // traffic; a failed migration fails the deploy and the old version keeps
      // serving.
      preDeployCommand: ["node dist/db/migrate.js"],
      healthcheckPath: "/health",
      healthcheckTimeout: 300,
      restartPolicyType: "ON_FAILURE",
      restartPolicyMaxRetries: 5,
      // Time between the stop signal and a forced stop (Railway's default is 0):
      // the server's clean stop (`SHUTDOWN_DEADLINE_MS`, src/index.ts) stores
      // open documents and writes the versions and search rows they owe.
      drainingSeconds: 30,
      // Every limit set on the service lives here too, or an apply clears it.
      limitOverride: { containers: { memoryBytes: 3000000000, cpu: 24 } },
    },
    env: Object.fromEntries(SERVER_ENV.map((name) => [name, preserve()])),
  });

  return project(ctx.projectName, { resources: [server] });
});
