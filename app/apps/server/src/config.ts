import "dotenv/config";
import { parseSignupDomains } from "./auth/signup-domains.js";
import { dropEmptySettings, readSecretFiles } from "./secret-files.js";

// Before anything reads a setting: a blank one is not set, and `X_FILE` fills `X` (#445).
dropEmptySettings();
readSecretFiles();

function required(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") {
    throw new Error(`Missing required env var: ${name}`);
  }
  return v;
}

/** The insecure example secret shipped in .env.example. Never allowed in prod. */
const INSECURE_JWT_SECRET = "dev-only-insecure-change-me-please-32bytes";

/**
 * The shared signing secret (Better Auth crypto + HS256 sync/vault JWTs), read
 * fail-closed. In production (NODE_ENV=production, set by the Dockerfile) an
 * unset secret OR the known example placeholder is a FATAL startup error, so a
 * deploy can never silently sign real tokens with a globally-known key
 * (`cp .env.example .env` and forget). Outside production the placeholder is
 * tolerated with a loud warning, so local dev / tests keep working unchanged.
 */
function jwtSecret(): string {
  const v = process.env.JWT_SECRET;
  const prod = process.env.NODE_ENV === "production";
  if (v === undefined || v === "") {
    if (prod) {
      throw new Error(
        "JWT_SECRET is required in production. Generate one with: openssl rand -base64 32",
      );
    }
    console.warn(
      "[config] JWT_SECRET is unset — falling back to an INSECURE development secret. Never run production this way.",
    );
    return INSECURE_JWT_SECRET;
  }
  if (v === INSECURE_JWT_SECRET) {
    if (prod) {
      throw new Error(
        "JWT_SECRET is the insecure .env.example placeholder. Generate a real secret with: openssl rand -base64 32",
      );
    }
    console.warn(
      "[config] JWT_SECRET is the insecure .env.example placeholder — fine for local dev only, FATAL in production.",
    );
  }
  // HS256 keys shorter than the hash add nothing but guessability. Warned, not
  // refused: refusing would take down a running self-host on its next restart.
  if (Buffer.byteLength(v, "utf8") < 32) {
    console.warn(
      "[config] JWT_SECRET is shorter than 32 bytes. Use a longer one: openssl rand -base64 32 (changing it signs everyone out).",
    );
  }
  return v;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) throw new Error(`Env var ${name} must be an integer`);
  return n;
}

/** `DEEP_LINK_SCHEME`, validated to the shape a URL scheme may take. */
function deepLinkScheme(): string {
  const v = optional("DEEP_LINK_SCHEME") ?? "baalda";
  if (!/^[a-z][a-z0-9+.-]{0,63}$/.test(v)) {
    throw new Error(`DEEP_LINK_SCHEME must be a URL scheme like "baalda" (got "${v}")`);
  }
  return v;
}

/** An env var that may be absent; empty string is treated as unset. */
function optional(name: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === "" ? undefined : v;
}

/** Where "Set up with your AI" sends the AI (the desktop reads it from
 *  `GET /health`). Only an http(s) address is used; anything else falls back. */
export const DEFAULT_AI_SETUP_URL = "https://baalda.com/skills/setup.md";
function aiSetupUrl(): string {
  const v = optional("AI_SETUP_URL")?.trim();
  if (!v) return DEFAULT_AI_SETUP_URL;
  try {
    const u = new URL(v);
    if (u.protocol === "https:" || u.protocol === "http:") return u.toString();
  } catch {
    /* fall through */
  }
  console.warn("[config] AI_SETUP_URL is not an http(s) address; using the default");
  return DEFAULT_AI_SETUP_URL;
}

export const config = {
  databaseUrl: required(
    "DATABASE_URL",
    "postgres://context:context@localhost:5439/context",
  ),
  /** Shared secret: Better Auth crypto + HS256 per-doc sync JWTs. Fail-closed
   *  in production (see {@link jwtSecret}). */
  jwtSecret: jwtSecret(),
  betterAuthUrl: required("BETTER_AUTH_URL", "http://localhost:3010"),
  port: int("PORT", 3010),
  hocuspocusPort: int("HOCUSPOCUS_PORT", 3011),
  syncTokenTtlSeconds: int("SYNC_TOKEN_TTL_SECONDS", 600),
  compactionThreshold: int("COMPACTION_THRESHOLD", 50),
  /** Days a soft-deleted note stays in Trash before purge (`src/trash/retention.ts`). */
  /** Quiet time after a note's last edit before a version is captured.
   *  Lower it locally to test the history panel without the 10-minute wait. */
  versionIdleMs: int("VERSION_IDLE_MS", 10 * 60_000),
  /**
   * How long a vault invitation stays acceptable. Was a fixed 48 h (spec 04
   * §2), and most invitations expired unaccepted: people open the email days
   * later (#268). `INVITATION_EXPIRES_HOURS`, default 7 days. Applies to
   * invitations created from now on; an existing row keeps the expiry it was
   * created with, and an owner/admin can Resend an expired one.
   */
  invitationExpiresInSeconds: int("INVITATION_EXPIRES_HOURS", 7 * 24) * 60 * 60,
  // ---- Vault sync engine (spec 05) ----
  /** Redis connection string. Unset ⇒ in-memory pub/sub, single instance.
   *  Set ⇒ Redis fanout so N server instances share the vault feed (HA). */
  redisUrl: optional("REDIS_URL"),
  /** Max docs backfilled concurrently to a freshly-connected vault subscriber. */
  backfillConcurrency: int("BACKFILL_CONCURRENCY", 6),
  /** WebSocket path for the vault replication channel. */
  vaultSyncPath: required("VAULT_SYNC_PATH", "/vault-sync"),
  /**
   * Outbound bound for ONE vault-channel connection: how many bytes may sit in
   * its socket queue before the server stops producing frames for it (backfill
   * parks *before* its Postgres read; live updates fold into a pending
   * full-state resend). The channel keeps no second userland queue, so
   * `ws.bufferedAmount` is the connection's whole outbound footprint and this is
   * a real bound, not a watermark on part of it. Peak per connection is this cap
   * plus the frames the concurrently-admitted backfill loads hand over (at most
   * `backfillConcurrency` of them — a WebSocket frame is indivisible, so it is
   * always enqueued whole once its doc has been read).
   *
   * 4 MiB is ~320 ms of a 100 Mbit/s link, so producing never becomes the
   * throughput limit for a healthy client; 32 connections backfilling at once
   * total 128 MiB, which fits the headroom the 512 MB heap cap (Dockerfile
   * NODE_OPTIONS) leaves above the ~160 MB idle footprint.
   */
  vaultSendCapBytes: int("VAULT_SEND_CAP_BYTES", 4 * 1024 * 1024),
  /**
   * How long a connection may sit AT `vaultSendCapBytes` with **zero** bytes
   * leaving its socket before it is terminated. Any drain progress at all resets
   * the window, so a peer draining even a trickle is paced indefinitely and is
   * never closed for being slow; this fires only on a peer that has stopped
   * reading. 60 s matches the idle deadline `@hocuspocus/server` applies to its
   * own sockets in this same process.
   */
  vaultSendStallMs: int("VAULT_SEND_STALL_MS", 60_000),
  /**
   * Sampling period for a **blocked** connection — no timer runs for a
   * connection that is under its cap. This is how often it re-reads
   * `ws.bufferedAmount` to release parked producers and to check drain progress.
   * At 25 ms the cap can be refilled ~40×/s (≈160 MB/s at the 4 MiB default),
   * well above any real link, so sampling latency is never the bottleneck.
   */
  vaultSendPollMs: int("VAULT_SEND_POLL_MS", 25),
  /**
   * Vault-channel heartbeat period. One shared interval pings every connection
   * and terminates any that did not answer the previous tick, so a peer that
   * vanished without FIN/RST is reaped after one to two ticks (30–60 s) instead
   * of keeping its PubSub subscription — and its presence dot in every
   * teammate's sidebar — forever. Comparable to `@hocuspocus/server`'s 60 s
   * `timeout` default.
   */
  vaultHeartbeatMs: int("VAULT_HEARTBEAT_MS", 30_000),
  // ---- Google OAuth (spec 04 §7 — social sign-in) ----
  /** Google OAuth client id/secret. Both unset ⇒ Google sign-in is simply
   *  disabled and the desktop hides the button; self-host stays fully usable
   *  on email+password alone. Set only via env (never committed). */
  googleClientId: optional("GOOGLE_CLIENT_ID"),
  googleClientSecret: optional("GOOGLE_CLIENT_SECRET"),
  // ---- Microsoft sign-in (#404) ----
  /** Microsoft (Entra ID) app registration. Both unset ⇒ Microsoft sign-in is
   *  off and the desktop hides the button, like Google. */
  microsoftClientId: optional("MICROSOFT_CLIENT_ID"),
  microsoftClientSecret: optional("MICROSOFT_CLIENT_SECRET"),
  /** Which Microsoft accounts may sign in: `common` (work and personal, the
   *  default), `organizations` (work only), `consumers` (personal only), or
   *  one company's tenant id (a GUID), which also lets that company's members
   *  link onto existing accounts with the same address (auth/microsoft-profile.ts). */
  microsoftTenantId: optional("MICROSOFT_TENANT_ID") ?? "common",
  // ---- ChatGPT sign-in ----
  /** The client OpenAI approved for this server. Unset ⇒ ChatGPT sign-in is off
   *  and the desktop hides the button. The secret stays unset for a client
   *  OpenAI registered as public. */
  chatgptClientId: optional("CHATGPT_CLIENT_ID"),
  chatgptClientSecret: optional("CHATGPT_CLIENT_SECRET"),
  /** `DISABLE_PASSWORD_SIGNUP=true` ⇒ no new email+password accounts: new
   *  people join with Google or Microsoft. Existing passwords keep working
   *  (sign-in, reset, the Baalda password that unlocks vaults). */
  disablePasswordSignup: /^(1|true|yes|on)$/i.test(optional("DISABLE_PASSWORD_SIGNUP") ?? ""),
  /** `SIGNUP_EMAIL_DOMAINS=example.com,example.org` (#447) ⇒ only addresses at
   *  these domains may create an account, by any sign-in. Unset ⇒ anyone.
   *  Existing accounts are never affected (auth/signup-domains.ts). */
  signupEmailDomains: parseSignupDomains(optional("SIGNUP_EMAIL_DOMAINS")),
  /**
   * URL scheme of the desktop app this server's pages bounce into (`/open/*`,
   * `/invite/:id`, `/email-verified`, `/reset-password`). The released app
   * registers `baalda`; the Staging app registers `baalda-staging`, so a staging
   * server must say so or its links open whichever app grabbed `baalda://` last
   * on a machine that has both installed.
   */
  deepLinkScheme: deepLinkScheme(),
  // ---- Outbound email (issue #99) ----
  /** Sender address, e.g. `Baalda <no-reply@example.com>`. Required to send
   *  anything; with it and ONE transport below, password reset + sign-up
   *  verification + invitation emails switch on. Unset ⇒ email off, and every
   *  feature that needs it is simply not offered. Resolution + validation live
   *  in `email/mailer.ts` (`resolveEmailConfig`), which throws at startup on a
   *  half-configured setup rather than offering reset links that never arrive. */
  emailFrom: optional("EMAIL_FROM"),
  /** SMTP connection URL: `smtp://user:pass@host:587` or `smtps://…:465`. */
  smtpUrl: optional("SMTP_URL"),
  /** Resend API key (https://resend.com) — the HTTP alternative to SMTP. */
  resendApiKey: optional("RESEND_API_KEY"),
  /** Force a transport (`smtp` | `resend` | `log` | `memory`). Normally inferred
   *  from which credential is set; `log`/`memory` are dev/test only. */
  emailTransport: optional("EMAIL_TRANSPORT"),
  /** Where the desktop's "Report a bug" dialog delivers (needs email on, above).
   *  Unset ⇒ bug reports are off and the app hides the button — the default
   *  for a self-host, whose users' reports belong to its own operator. */
  bugReportEmail: optional("BUG_REPORT_EMAIL"),
  // ---- Subscription billing (Polar) ----
  /** Polar organization access token. Its presence is the ON switch for the
   *  whole billing feature (see `billingEnabled` below): unset ⇒ billing is
   *  disabled, no free-tier limits are enforced (self-host = unlimited), and
   *  every billing route except GET /api/billing/config returns 404. Set only
   *  via env, never committed. */
  polarAccessToken: optional("POLAR_ACCESS_TOKEN"),
  /** Shared secret for verifying Polar webhook signatures (Standard Webhooks). */
  polarWebhookSecret: optional("POLAR_WEBHOOK_SECRET"),
  /** Which Polar API to hit: 'sandbox' (default) or 'production'. */
  polarServer: optional("POLAR_SERVER") ?? "sandbox",
  /** Polar product ids for the monthly / yearly Pro plan (from the Polar
   *  dashboard). Checkout picks one based on the requested interval. */
  polarProductMonthlyId: optional("POLAR_PRODUCT_MONTHLY_ID"),
  polarProductYearlyId: optional("POLAR_PRODUCT_YEARLY_ID"),
  /** Polar seat-based Team products (one per interval). Checkout in `team`
   *  mode uses these; the legacy ids above only CLASSIFY old subscriptions. */
  polarProductTeamMonthlyId: optional("POLAR_PRODUCT_TEAM_MONTHLY_ID"),
  polarProductTeamYearlyId: optional("POLAR_PRODUCT_TEAM_YEARLY_ID"),
  /** Team list price per seat, minor units (display + preview math only:
   *  Polar's product price is what is actually charged). */
  teamPriceMonthlyCents: int("TEAM_PRICE_MONTHLY_CENTS", 1000),
  teamPriceYearlyCents: int("TEAM_PRICE_YEARLY_CENTS", 9600),
  /** Fewest seats a Team subscription may hold. */
  teamMinSeats: int("TEAM_MIN_SEATS", 3),
  /** Polar fixed-price Plus products (one per interval): one price for the
   *  account, up to PLUS people. Unset = no Plus plan, everything as before. */
  polarProductPlusMonthlyId: optional("POLAR_PRODUCT_PLUS_MONTHLY_ID"),
  polarProductPlusYearlyId: optional("POLAR_PRODUCT_PLUS_YEARLY_ID"),
  /** Plus list price, minor units (display only: Polar's price is charged). */
  plusPriceMonthlyCents: int("PLUS_PRICE_MONTHLY_CENTS", 800),
  plusPriceYearlyCents: int("PLUS_PRICE_YEARLY_CENTS", 7200),
  /** Plus limits; the app shows whatever these say. Vaults and notes: 0 = no
   *  limit. Notes and storage count across the whole account. */
  plusPeople: int("PLUS_PEOPLE", 2),
  plusSyncedVaults: int("PLUS_SYNCED_VAULTS", 0),
  plusAgents: int("PLUS_AGENTS", 10),
  plusStorageMb: int("PLUS_STORAGE_MB", 10240),
  plusNotes: int("PLUS_NOTES", 100000),
  /** Free limits (team model); a billing account's own recorded limit wins. */
  freePeople: int("FREE_PEOPLE", 2),
  freeSyncedVaults: int("FREE_SYNCED_VAULTS", 1),
  freeAgents: int("FREE_AGENTS", 1),
  /** Abuse ceilings that apply even to paid Team accounts. */
  abuseMaxNotes: int("ABUSE_MAX_NOTES", 1000),
  abuseMaxStorageMb: int("ABUSE_MAX_STORAGE_MB", 500),
  // Free plan: vaults that existed when the note limit arrived keep their notes
  // plus this many more (their count is stored by migration 126).
  freeNotesExistingExtra: int("FREE_NOTES_EXISTING_EXTRA", 1000),
  upgradeReminderHours: int("UPGRADE_REMINDER_HOURS", 168),
  aiSetupUrl: aiSetupUrl(),
  freeStorageExistingExtraMb: int("FREE_STORAGE_EXISTING_EXTRA_MB", 500),
  /** Most agent accounts one Team account may have (#435). Agents take no
   *  seat on Team; this ceiling is never shown in the app. */
  teamMaxAgents: int("TEAM_MAX_AGENTS", 20),
  /** 'vault' (default: per-vault Pro, FREE_MAX_* caps) or 'team' (per-seat). */
  billingModel: (optional("BILLING_MODEL") === "team" ? "team" : "vault") as "vault" | "team",
  /** Free-tier caps (only enforced when billing is enabled). A user may OWN up
   *  to this many UNSUBSCRIBED vaults; each unsubscribed vault may hold
   *  up to this many members (incl. pending invitations).
   *
   *  New accounts get 2 vaults; migration 031 records the previous allowance
   *  for every account that existed at rollout. Members remain capped at 3.
   *  member cap gates only NEW seats — invitations and join-code redemptions
   *  (`canAddMember`) — so a free vault that already holds more than the cap
   *  keeps every existing member and simply cannot add another until it goes
   *  Pro; nobody is removed or locked out by lowering this number. */
  freeMaxVaults: int("FREE_MAX_VAULTS", 2),
  freeMaxMembers: int("FREE_MAX_MEMBERS", 3),
  /** Free-tier attachment storage per unsubscribed vault, in MB. Enforced on
   *  the same terms as the two caps above — only when billing is enabled, and
   *  never against a vault with an active subscription (`storageLimitBytes`).
   *  Like them it gates only NEW uploads: lowering it never deletes a byte, it
   *  just stops the next one. */
  freeMaxStorageMb: int("FREE_MAX_STORAGE_MB", 1024),
  /** Hard ceiling on a single note-sync message / note body, in MB. Real notes
   *  are tiny (production p99 ≈ 600 kB; the largest legitimate page ≈ 7 MB), so
   *  anything past this is a runaway — most likely a forked-note feedback loop
   *  duplicating content on every bounce (2026-08-25: single updates reached
   *  17 MB and OOM-crash-looped the server). The cap is the circuit breaker. */
  maxNoteMb: int("MAX_NOTE_MB", 10),
  // ---- Bulk sync engine (bootstrap + batch) ----
  /**
   * Per-request item ceilings for the batch registration routes, mirrored
   * client-side in `apps/desktop/src/lib/sync/pool.ts` so the desktop chunks to
   * them rather than earning a 400 `batch_too_large`.
   *
   * They are deliberately different numbers rather than one shared cap: a folder
   * row is a handful of columns and resolves its parent from a path the server
   * already indexed, while a note additionally walks `resolveParentFolder` and a
   * permission gate. Sized so ONE request is bounded work at `PG_POOL_MAX`
   * shared with the vault channel's backfill, not so the arithmetic is tidy.
   */
  batchMaxNotes: int("BATCH_MAX_NOTES", 200),
  batchMaxFolders: int("BATCH_MAX_FOLDERS", 500),
  batchMaxFiles: int("BATCH_MAX_FILES", 200),
  batchMaxDocs: int("BATCH_MAX_DOCS", 100),
  /**
   * Largest single vault-channel message, in MiB. The first message carries
   * one line per note the device holds (~100 bytes each), so 64 fits a vault
   * of about 600,000 notes; raise it for a bigger self-hosted vault.
   */
  vaultChannelMaxMb: int("VAULT_CHANNEL_MAX_MB", 64),
  /**
   * Total DECODED bytes one `docs/batch` may carry. The route also takes a
   * 16 MB `bodyLimit`, which bounds what is read off the socket; this bounds
   * what is held in heap after base64 decoding, which is the number that
   * actually matters at a 512 MB cap with four of these in flight.
   */
  batchMaxDecodedBytes: int("BATCH_MAX_DECODED_BYTES", 4 * 1024 * 1024),
  /**
   * Bootstrap page budgets. A page is built in memory (merge + gzip) before a
   * byte is written, so `bootstrapConcurrency × bootstrapMaxPageBytes` is the
   * floor of the peak — ~50 MB at these defaults once the merge transient and
   * the gzip buffer are counted. `bootstrapMaxPageDocs` bounds the per-page
   * work instead of the bytes, for a vault of many tiny notes: each page is a
   * round trip and one read of what the person may see, so small pages cost
   * both sides time.
   *
   * A single doc larger than a page ships ALONE rather than being refused: a
   * 6 MB note is legitimate and must still reach a joiner.
   */
  bootstrapMaxPageBytes: int("BOOTSTRAP_MAX_PAGE_BYTES", 4 * 1024 * 1024),
  bootstrapMaxPageDocs: int("BOOTSTRAP_MAX_PAGE_DOCS", 1000),
  /** Concurrent page builds across the whole process. Past it a GET waits its
   *  turn, and only after a long wait answers 503 + `Retry-After` with code
   *  `bootstrap_busy`. */
  bootstrapConcurrency: int("BOOTSTRAP_CONCURRENCY", 4),
  /** How long a bootstrap session (its materialised doc list) stays valid.
   *  Past it a GET answers 410 `session_expired` and the client re-POSTs with a
   *  fresh `have` — which is also the resume path after a very long pause. */
  bootstrapTtlHours: int("BOOTSTRAP_TTL_HOURS", 24),
} as const;

/**
 * Billing is enabled iff a Polar access token is configured — mirrors the
 * `googleEnabled` env-presence pattern. When disabled, self-hosters get an
 * unlimited, unmetered product (no caps, config reports `{ enabled: false }`).
 *
 * Evaluated live from the environment (not captured at import) so the switch is
 * deterministic under test toggling; production sets it once and never changes.
 */
export function billingEnabled(): boolean {
  const t = process.env.POLAR_ACCESS_TOKEN;
  return t !== undefined && t !== "";
}

export type AppConfig = typeof config;

// ---- Typed billing getters (Team seat billing) ----
export type BillingModel = "vault" | "team";
export const billingModel = (): BillingModel => config.billingModel;
export const teamProductId = (interval: "month" | "year"): string | undefined =>
  interval === "year" ? config.polarProductTeamYearlyId : config.polarProductTeamMonthlyId;
export const teamPricePerSeatCents = (interval: "month" | "year"): number =>
  interval === "year" ? config.teamPriceYearlyCents : config.teamPriceMonthlyCents;
export const teamMinSeats = (): number => config.teamMinSeats;
/** The Plus product for an interval (undefined when Plus is not set up). */
export const plusProductId = (interval: "month" | "year"): string | undefined =>
  interval === "year" ? config.polarProductPlusYearlyId : config.polarProductPlusMonthlyId;
export const plusPriceCents = (interval: "month" | "year"): number =>
  interval === "year" ? config.plusPriceYearlyCents : config.plusPriceMonthlyCents;
export const plusPeople = (): number => config.plusPeople;
/** Synced vaults on Plus; null = no limit (PLUS_SYNCED_VAULTS 0). */
export const plusSyncedVaults = (): number | null => (config.plusSyncedVaults > 0 ? config.plusSyncedVaults : null);
export const plusAgents = (): number => config.plusAgents;
export const plusStorageBytes = (): number => config.plusStorageMb * 1024 * 1024;
/** Notes across the whole account on Plus; null = no limit (PLUS_NOTES 0). */
export const plusNotes = (): number | null => (config.plusNotes > 0 ? config.plusNotes : null);
export const freePeople = (): number => config.freePeople;
export const freeSyncedVaults = (): number => config.freeSyncedVaults;
export const freeAgents = (): number => config.freeAgents;
/** Plus is offered only when both of its products are set. */
export const plusEnabled = (): boolean => !!config.polarProductPlusMonthlyId && !!config.polarProductPlusYearlyId;
/** Is this provider product one of the Plus products? */
export const isPlusProduct = (productId: string | null | undefined): boolean =>
  !!productId && (productId === config.polarProductPlusMonthlyId || productId === config.polarProductPlusYearlyId);
export const abuseMaxNotes = (): number => config.abuseMaxNotes;
export const abuseMaxStorageBytes = (): number => config.abuseMaxStorageMb * 1024 * 1024;
export const freeNotesExistingExtra = (): number => config.freeNotesExistingExtra;
export const freeStorageExistingExtraBytes = (): number => config.freeStorageExistingExtraMb * 1024 * 1024;
export const teamMaxAgents = (): number => config.teamMaxAgents;
/** Legacy per-vault product ids, used only to classify existing subscriptions. */
export const legacyProductIds = (): string[] =>
  [config.polarProductMonthlyId, config.polarProductYearlyId].filter((x): x is string => !!x);
