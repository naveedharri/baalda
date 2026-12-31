import { getSession } from "./session.js";
import { bumpVaultSetGeneration } from "../permissions/set-builds.js";
import { heavyAdmission } from "./admission.js";
import { RegisterBusyError } from "../registry/register-turns.js";
import { auditRequestActor, attributeMembershipEvent } from "../audit/access.js";
import { accessAuditRoutes } from "./routes/access-audit.js";
import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { NOTES_WITH_STATE_FEATURE } from "../registry/seed-on-register.js";
import { FOLDER_CYCLE_FEATURE, FOLDER_DELETE_IF_EMPTY_FEATURE, FOLDER_SWAP_FEATURE } from "../registry/tree-ops.js";
import { BOOTSTRAP_ONLY_FEATURE } from "./routes/bootstrap.js";
import { compress } from "hono/compress";
import { notModified } from "./not-modified.js";
import { cors } from "hono/cors";
import { requestBodyLimit } from "./body-limits.js";
import { allowedOrigins } from "./origins.js";
import { TOKEN_SYNC_FEATURE, tokenSessionRoutes, tokenSync, tokenSyncOn } from "./token-sync.js";
import { mcp2026On } from "../mcp/revision.js";
import { READ_ONLY_COPY_FEATURE, readOnlyCopy } from "./read-only-copy.js";
import { oAuthDiscoveryMetadata, oAuthProtectedResourceMetadata } from "better-auth/plugins";
import { config } from "../config.js";
import { requiresCloudPlan } from "../deployment-policy.js";
import { auth } from "../auth/auth.js";
import { throttledSignIn } from "../auth/signin-throttle.js";
import { accountKeyPepper, clearPasswordWrap, upgradeLoginHash } from "../auth/login-pepper.js";
import {
  CLIENT_VERSION_HEADER,
  clientVersionPolicy,
  requireSupportedClient,
} from "./client-version.js";
import { oauthConnectRoutes } from "./routes/oauth-connect.js";
import { CLI_SIGN_IN_FEATURE, cliSignInRoutes } from "./routes/cli-sign-in.js";
import { cliSignInOn, dropUserCliCodes } from "../auth/cli-sign-in.js";
import { accountPageRoutes } from "./routes/account-pages.js";
import { invitationRoutes } from "./routes/invitations.js";
import { createMemberShareRoutes, memberRoutes } from "./routes/members.js";
import { ACCESS_GROUPS_FEATURE, createGroupRoutes } from "./routes/groups.js";
import { createAppearanceRoutes } from "./routes/appearance.js";
import { createSyncRulesRoutes } from "./routes/sync-rules.js";
import {
  BAALDAIGNORE_FEATURE,
  MORE_FILE_TYPES_FEATURE,
  SYNC_FOLDER_SWITCHES_FEATURE,
  SYNC_RULES_FEATURE,
} from "../sync-rules/schema.js";
import { createFontRoutes } from "./fonts.js";
import { createSkillRoutes } from "./routes/skills.js";
import { SKILL_ACCESS_FEATURE, SKILLS_FEATURE } from "../skills/feature.js";
import { passwordResetRoutes } from "./routes/password-reset.js";
import { openLinkRoutes, publicBaseUrl } from "./routes/open-link.js";
import { esc } from "./pages.js";
import { createPublicLinkApiRoutes, createPublicPageRoutes } from "./routes/public-links.js";
import { ACCESS_BOARD_FEATURE } from "../permissions/access-board.js";
import { BLOB_BATCH_FEATURE, createBlobBatchRoutes } from "./routes/blob-batch.js";
import { blobRoutes, EMPTY_FILES_FEATURE, FILES_WITH_BYTES_FEATURE, RESUMABLE_FILES_FEATURE, setBlobRegistryNotifier } from "./routes/blobs.js";
import { BLOB_STORAGE, MAX_BLOB_BYTES, maxVideoBytes } from "../blobs/config.js";
import { setAttachmentCleanupNotifier } from "../blobs/attachment-cleanup.js";
import { setBlobRefsNotifier } from "../blobs/refs.js";
import { createRegistryRoutes, ORIGIN_HEADER } from "./routes/registry.js";
import { createBulkRoutes } from "./routes/bulk.js";
import { bootstrapRoutes } from "./routes/bootstrap.js";
import { syncTokenRoutes } from "./routes/sync-token.js";
import { vaultTokenRoutes } from "./routes/vault-token.js";
import { DESKTOP_AUTH_BEGIN_FEATURE, desktopOauthRoutes } from "./routes/desktop-oauth.js";
import { SITE_ICON_PNG_BASE64 } from "../site-icon.js";
import { bugReportRoutes } from "./routes/bug-reports.js";
import { createShareRoutes, type ShareDeps } from "./routes/shares.js";
import { createOrgRoutes } from "./routes/orgs.js";
import { createVaultTransferRoutes, VAULT_TRANSFER_FEATURE } from "./routes/vault-transfer.js";
import { createAccountDeleteRoutes, DELETE_ACCOUNT_FEATURE } from "./routes/account-delete.js";
import { createSignupAnswerRoutes } from "./routes/signup-answers.js";
import { AGENT_ACCOUNTS_FEATURE, createAgentRoutes } from "./routes/agents.js";
import { TOKEN_COPY_FEATURE } from "../mcp/token-secret.js";
import { TOKEN_END_DATE_FEATURE } from "../mcp/tokens.js";
import { SEARCH_FOLDER_FEATURE } from "../index/search-scope.js";
import { SEARCH_PAGES_FEATURE } from "../index/search-pages.js";
import { createVaultKeyRoutes } from "./routes/vault-keys.js";
import { createKeyRecoveryRoutes } from "./routes/key-recovery.js";
import { createComputerRoutes, isUnconfirmedSignIn, SIGN_IN_NOT_CONFIRMED } from "./routes/computers.js";
import { createMessageRoutes, MESSAGES_FEATURE } from "./routes/messages.js";
import { createMcpKeyRoutes } from "./routes/mcp-keys.js";
import { vaultKeyHeader } from "../crypto/transport.js";
import { VAULT_KEYS_FEATURE } from "../crypto/config.js";
import { clientHeldKeysAdvertised, SERVER_KEYS_FEATURE, serverKeysOn } from "../crypto/server-keys.js";
import { graphRoutes } from "./routes/graph.js";
import { createMcpRoutes } from "./routes/mcp.js";
import { createRepairRoutes } from "./routes/repair.js";
import { createVersionRoutes } from "./routes/versions.js";
import { createTrashRoutes } from "./routes/trash.js";
import { createShrinkBrakeRoutes } from "./routes/shrink-brake.js";
import { createBillingRoutes } from "./routes/billing.js";
import { PolarBillingProvider } from "../billing/polar.js";
import { planEnforced } from "../billing/plan.js";
import { BRAND_NAME } from "../brand.js";
import type { BillingProvider } from "../billing/provider.js";
import type { DocWriter } from "../mcp/doc-writer.js";
import { pool } from "../db/pool.js";
import { handleMcpToken, isMcpGetSessionPath, isMcpTokenPath, revokeUserOAuthGrants } from "../mcp/oauth-token-endpoint.js";
import { revokeUserMcpTokens } from "../mcp/tokens.js";
import { rewrapOnIssue } from "../mcp/oauth-grant-keys.js";
import { desktopReleaseStatus } from "../sync/release-watch.js";


/**
 * The server's package version, read ONCE at startup. `../../package.json`
 * resolves to the server package from both `src/http/` (tsx) and `dist/http/`.
 */
const SERVER_VERSION: string = (() => {
  try {
    const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    const v = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof v === "string" ? v : "unknown";
  } catch {
    return "unknown";
  }
})();

export interface AppDeps extends ShareDeps {
  /** Server-side note writer for the MCP tools (backed by the sync server). */
  docWriter: DocWriter;
  /**
   * Close every socket on a doc AND drop the server's cached copy of it.
   *
   * Stronger than `disconnectDoc`, and required by any route that rewrites a
   * doc's rows underneath the sync server: without the unload, Hocuspocus keeps
   * the loaded `Y.Doc` and hands that stale copy to the next client, undoing the
   * write. Backed by `sync/hocuspocus.ts` `evictDoc`.
   */
  evictDoc: (vaultId: string, docId: string) => Promise<void> | void;
  /** Payment provider. Defaults to Polar; tests inject a fake. */
  billingProvider?: BillingProvider;
  /**
   * Structure changed (folder/note create/rename/move/delete) → broadcast.
   * `originId` identifies the client that made the change (x-baalda-origin), so
   * the broadcast can skip it — see `RegistryDeps.onRegistryChanged`.
   *
   * **Required**, unlike its counterparts on the inner `RegistryDeps`/`McpDeps`.
   * This is the one seam where the whole app is constructed, and forgetting it
   * here is both catastrophic and silent: every write still succeeds, and no
   * running app ever hears about it — a note exists in Postgres and in nobody's
   * sidebar until they restart. Making it required turns that into a compile
   * error. Pass an explicit no-op if a test genuinely doesn't care.
   */
  onRegistryChanged: (vaultId: string, originId: string | null) => void;
  /**
   * Access changed in a collection → subscribers re-resolve their readable set.
   *
   * Narrowed from optional (`ShareDeps`) to **required** here for the same reason,
   * with sharper teeth: this is the only thing that revokes access on a live
   * vault-channel socket. An app built without it keeps streaming vault content to
   * someone whose share — or whose membership — was just taken away, until their
   * token expires. Inner routers keep it optional for focused unit tests.
   */
  onAclChanged: (vaultId: string, users?: readonly string[]) => void;
}

/**
 * The HTTP surface (Hono):
 *  - /api/auth/*  → Better Auth (sign-up/in, sessions, organization plugin:
 *                   invitations, members, etc.)
 *  - /api/sync-token → mint per-doc sync JWTs
 *  - /api/{vaults,folders,notes,files} → registry
 *  - /api/vaults/:id/{folders,notes,files,docs}/batch → bulk registration + push
 *  - /api/vaults/:id/bootstrap[/:sessionId] → whole-vault download session
 *  - /api/vaults/:id/blobs, /api/blobs/:id → attachment blob store
 *  - /api/notes/:id/versions, /api/vaults/:id/checkpoints → version history
 *  - /api/shares → folder/file ACL management
 *  - /api/notes/:docId/public-link → mint/inspect/revoke a public note link
 *  - /p/:token → public read-only note page (no auth; token is the capability)
 *  - /api/orgs/join-code, /api/orgs/join → vault join codes
 *  - /api/invitations/mine, /api/invitations/:id/{preview,send} → invitation inbox/preview/email
 *  - /api/password-reset/request → emailed reset link (reports the outcome)
 *  - /forgot-password, /reset-password, /email-verified, /invite/:id → account pages
 *  - /api/vaults/:id/graph, /api/vaults/:id/search → note index (links+vectors)
 *  - /api/mcp → Model Context Protocol endpoint (AI clients); /api/mcp/tokens → token mgmt
 */
/** RFC 9116 body for `contact`, or null when no contact is configured. */
export function securityTxt(contact: string | undefined, now: Date = new Date()): string | null {
  const value = contact?.trim();
  if (!value) return null;
  const expires = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000).toISOString();
  return [
    `Contact: ${value}`,
    `Expires: ${expires}`,
    "Policy: https://github.com/naveedharri/baalda/blob/main/SECURITY.md",
    "Preferred-Languages: en",
    "",
  ].join("\n");
}

/**
 * The page a browser sees at `/`. The managed service points people at
 * baalda.com. Any other server is someone's own, and sending its visitors to
 * baalda.com walks them into signing up on the managed service by mistake, so
 * it says how to use THIS server instead: install the app, choose "Your own
 * server", or follow the `/open/connect` link that points the app here.
 * `selfHostedUrl` is this server's public base URL, or null on the managed
 * service.
 */
export function landingPage(selfHostedUrl: string | null): string {
  const brand = esc(BRAND_NAME);
  const main = selfHostedUrl
    ? `<h1>This is a self-hosted ${brand} server</h1>
  <p>There is no web app here. Notes are written in the ${brand} desktop app, which syncs through this server.</p>
  <a class="button" href="${esc(selfHostedUrl)}/open/connect">Connect ${brand} to this server</a>
  <p>Or connect by hand: install ${brand}, choose <strong>Your own server</strong> when it opens
     (or later in <strong>Account Settings → Connection</strong>), and enter <code>${esc(selfHostedUrl)}</code>.</p>
  <p><a class="plain" href="https://baalda.com" rel="noopener">Get ${brand}</a></p>`
    : `<p>This is the ${brand} sync and MCP server. The app lives at <a href="https://baalda.com">baalda.com</a>.</p>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${brand}</title>
<link rel="icon" type="image/png" sizes="256x256" href="/icon.png" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
         display: grid; place-items: center; min-height: 100vh; margin: 0;
         background: #f6f5f2; color: #2a2a28; }
  main { text-align: center; padding: 2rem; }
  h1 { font-size: 1.2rem; font-weight: 600; }
  p { color: #6b6b66; max-width: 34rem; margin-left: auto; margin-right: auto; }
  code { background: #eceae4; border-radius: 6px; padding: 0.1rem 0.35rem; }
  a.button { display: inline-block; margin: 0.5rem 0 1rem; padding: 0.6rem 1.4rem;
             border-radius: 999px; background: #2a2a28; color: #fff;
             text-decoration: none; font-weight: 600; }
  a.plain { color: #6b6b66; }
</style>
</head>
<body>
<main>
  <p><img src="/icon.png" alt="${brand}" width="64" height="64" /></p>
  ${main}
</main>
</body>
</html>`;
}

/**
 * Is this the managed service? Only it runs with plan limits on (Cloud with
 * billing configured). Keyed on that, not on `BAALDA_DEPLOYMENT` alone: a
 * self-hoster who runs the image without our compose files never sets that
 * variable, and must still not be sent to baalda.com.
 */
function isManagedService(): boolean {
  try {
    return planEnforced();
  } catch {
    // An unreadable BAALDA_DEPLOYMENT breaks billing, not the landing page.
    return false;
  }
}

export function createApp(given: AppDeps): Hono {
  // Every access or structure change a route reports moves the vault's
  // readable-set generation first, whatever the caller wired behind it
  // (`permissions/set-builds.ts`): a set built before the change is never
  // joined or reused after it.
  const deps: AppDeps = {
    ...given,
    onAclChanged: (vaultId, users) => {
      bumpVaultSetGeneration(vaultId);
      given.onAclChanged(vaultId, users);
    },
    onRegistryChanged: (vaultId, originId) => {
      bumpVaultSetGeneration(vaultId);
      given.onRegistryChanged(vaultId, originId);
    },
  };
  const app = new Hono();

  // Text the database cannot hold (an id or a name with a NUL in it, a number or
  // date out of range) is the caller's bad request, wherever it is noticed, not
  // a fault of the server. Everything else answers as Hono does by itself.
  app.onError((err, c) => {
    if ("getResponse" in err) return (err as { getResponse(): Response }).getResponse();
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && /^22[0-9A-Z]{3}$/.test(code)) {
      return c.json({ error: "Something in this request is not valid", code: "invalid_input" }, 400);
    }
    if (err instanceof RegisterBusyError) {
      c.header("Retry-After", "5");
      return c.json({ error: err.message, code: err.code }, err.status);
    }
    console.error(err);
    return c.text("Internal Server Error", 500);
  });
  // A body of `null` reads as an empty one: every route looks fields up in it.
  app.use("/api/*", async (c, next) => {
    const json = c.req.json.bind(c.req);
    c.req.json = (async () => (await json()) ?? {}) as typeof c.req.json;
    await next();
  });

  // CORS must run before any route (incl. Better Auth) so cross-origin browser
  // clients — chiefly the Tauri webview — succeed and can read auth headers.
  // Applied to everything; also answers OPTIONS preflights for /api/*.
  const origins = allowedOrigins();
  app.use(
    "*",
    cors({
      origin: origins,
      credentials: true,
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: [
        "Content-Type",
        "Authorization",
        // A computer that signed in before (auth/known-signin.ts).
        "X-Baalda-Known-Signin",
        "x-file-name",
        "x-rel-path",
        // Content hash a client declares before an attachment upload, so known
        // content is deduped without sending a byte.
        "x-sha256",
        // The `files` doc a legacy-POST upload's bytes belong to, so a tree
        // binary's blob carries the doc identity its ACL is resolved from.
        "x-doc-id",
        // The version a tree binary's edit started from (409 `stale_base`).
        "x-base-sha256",
        // Opaque per-client instance id on registry writes, so the vault channel
        // doesn't tell a client to re-pull its own structural change.
        ORIGIN_HEADER,
        // The desktop's app version on every call, so the content-write routes
        // can refuse a build too old to push safely (`client-version.ts`, #251).
        CLIENT_VERSION_HEADER,
        // The vault key a device presents for a keyed vault (`crypto/`): a
        // webview refuses to send it cross-origin unless it is listed here.
        "x-baalda-vk",
        // AI apps that run in a browser send these with every MCP call.
        "MCP-Protocol-Version",
        "Mcp-Method",
        "Mcp-Name",
      ],
      // set-auth-token carries the session token the desktop client reads after
      // sign-in/up; without exposing it the browser hides it even on success.
      //
      // The bootstrap page headers are here for exactly the same reason, and the
      // failure is sharper: a cross-origin reader that cannot see
      // `X-Baalda-Cursor` cannot tell a drained session from a page boundary, so
      // it would stop after the first page of a whole-vault download and report
      // success. The webview IS cross-origin to the API in every configuration
      // we ship.
      exposeHeaders: [
        "set-auth-token",
        "X-Baalda-Cursor",
        "X-Baalda-Docs",
        "X-Baalda-Bytes",
        "ETag",
        // "Server busy, try again in N seconds": without this the webview hides
        // it and the app falls back to its own, shorter, waits.
        "Retry-After",
        // The known-computer token a password sign-in hands back (auth/known-signin.ts).
        "X-Baalda-Known-Signin",
      ],
      // Lets the webview reuse a preflight instead of sending an OPTIONS before
      // every call: without it half of all requests were preflights. Browsers
      // cap it (WebKit 10 min, Chromium 2 h); the answer never varies by user.
      maxAge: 7200,
    }),
  );

  // Every request body is bounded before a route reads it (http/body-limits.ts).
  app.use("*", requestBodyLimit());

  // Listings and MCP calls take turns once many run at once (http/admission.ts).
  app.use("/api/*", heavyAdmission());

  // The guards below compare sign-in paths exactly; Better Auth routes the
  // request itself. A path only in a form those comparisons would miss
  // (a doubled or trailing slash, an encoded slash or dot) is refused here, so
  // it can never reach Better Auth past them.
  app.use("/api/auth/*", async (c, next) => {
    const path = new URL(c.req.url).pathname;
    // (The AI connector's token endpoint has always taken a trailing slash; it
    // is matched by its own tolerant check, so that one form stays.)
    const plain = isMcpTokenPath(path) ? path.replace(/\/+$/, "") : path;
    if (/\/\/|\/$|%2f|%2e|%5c|\\/i.test(plain)) return c.json({ error: "not_found" }, 404);
    return next();
  });

  // Baseline safety headers on everything this server answers, where a route
  // did not set its own: no type sniffing, no address of our pages (a reset
  // link carries its token) sent to other sites, and no framing of our pages
  // (sign-in and consent screens) by another site. Shared note pages (/p/*)
  // set their own and may be embedded. `same-origin`, not `no-referrer`: under
  // no-referrer a browser sends `Origin: null` on a same-origin form POST, and
  // Better Auth refuses that.
  app.use("*", async (c, next) => {
    await next();
    const add = (name: string, value: string) => {
      if (c.res.headers.has(name)) return;
      try {
        c.res.headers.set(name, value);
      } catch {
        // An immutable Response (Response.redirect): copy it once, then set.
        c.res = new Response(c.res.body, c.res);
        c.res.headers.set(name, value);
      }
    };
    add("X-Content-Type-Options", "nosniff");
    add("Referrer-Policy", "same-origin");
    // An app's own server, never a page for search engines.
    add("X-Robots-Tag", "noindex");
    // None of this server's pages — the public note page, the sign-in and
    // account pages, the OAuth consent page — use the camera, microphone,
    // location, payment or USB, so switch those powerful features off: an
    // injected or embedded fragment has nothing to reach for. Media playback,
    // fullscreen and the rest are left alone (the public note page plays audio
    // and video).
    add(
      "Permissions-Policy",
      "accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()",
    );
    if (!c.req.path.startsWith("/p/")) add("X-Frame-Options", "DENY");
    // Tell a browser to keep talking to this host over HTTPS, so a public note
    // page or an account page can't be served or stripped back to plain HTTP by
    // something in the middle. Only for a request that arrived over TLS (the
    // proxy in front says so), and never from a self-hosted server: a browser
    // applies it to the host's every port for a year, so it would shut people
    // out of whatever else that machine serves over plain HTTP. There the proxy
    // in front is the place for it. No includeSubDomains or preload.
    const proto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
    if (proto === "https" && requiresCloudPlan()) add("Strict-Transport-Security", "max-age=31536000");
  });

  // Response compression for the JSON API. The registry listings are what make
  // this worth having: GET /api/notes for a several-hundred-note vault is a few
  // hundred KB of highly repetitive JSON, and it is on the critical path of every
  // client start-up and every `registry` broadcast.
  //
  // After CORS (so preflights are answered plain) and scoped to /api/*, which
  // also keeps it off the WS upgrade paths — those are handled by the Node
  // server, not by Hono, but /health and /p/:token stay uncompressed too.
  //
  // Hono's compress already limits itself to compressible content types (its
  // default regex covers JSON/text and never image/*, application/octet-stream
  // or text/event-stream). Blob DOWNLOAD is nonetheless excluded by path rather
  // than trusted to that: a stored mime of text/markdown would otherwise put a
  // re-encode on a route whose only job is handing back exact bytes. The blob
  // LIST route (/api/vaults/:id/blobs) is JSON and stays compressed.
  const compressor = compress();
  app.use("/api/*", async (c, next) => {
    if (c.req.path.startsWith("/api/blobs/")) return next();
    return compressor(c, next);
  });

  // Inside compression, so the hash is of the plain JSON and a 304 has no body
  // to compress (http/not-modified.ts).
  app.use("/api/*", notModified());

  // A token (#435) is let through only to the sync routes, for its own vault
  // (http/token-sync.ts). Before every route, so none can miss it.
  app.use("/api/*", tokenSync());
  // A read-only copy changes nothing (http/read-only-copy.ts), whoever asks.
  app.use("/api/*", readOnlyCopy());
  app.route("/api", tokenSessionRoutes);

  // `features`: what this server accepts beyond the base protocol, so a desktop
  // can pick a path with one call per server URL instead of wasting a chunk on
  // an old server. `notes-with-state` = `notes/batch` and `POST /api/notes` take
  // an item's `state` and answer `seeded`. A missing field means none; the
  // per-item `seeded` flag stays the fallback (absent ⇒ not seeded).
  // `access-board` = `GET /vaults/:id/access-board` answers the member Access
  // tab in one request (desktops fall back to access-tree + summaries).
  // `skills` = the team skills catalog (`/api/orgs/:orgId/skills`,
  // `/api/skills/manifest`, docs/SKILLS.md).
  // `version` is this server's package version (read once at startup);
  // `minDesktopVersion` is the floor `client-version.ts` enforces on content
  // writes, read live like the gate itself (null when the floor is off).
  // `desktopRelease` is the newest desktop release this server has seen and
  // whether it is out on every platform (`sync/release-watch.ts`); null while
  // unknown. Desktops raise "Update required" after failed installs only once
  // it is `complete`.
  app.get("/health", (c) =>
    c.json({
      ok: true,
      version: SERVER_VERSION,
      minDesktopVersion: clientVersionPolicy().minRaw,
      desktopRelease: desktopReleaseStatus(),
      // The guide "Set up with your AI" points the AI at (AI_SETUP_URL).
      aiSetupUrl: config.aiSetupUrl,
      // The most one video may be here, so an app can say so before sending it.
      maxVideoBytes: BLOB_STORAGE === "s3" ? maxVideoBytes() : Math.min(maxVideoBytes(), MAX_BLOB_BYTES),
      features: [
        NOTES_WITH_STATE_FEATURE,
        BOOTSTRAP_ONLY_FEATURE,
        FILES_WITH_BYTES_FEATURE,
        // `intent` takes 0-byte files (routes/blobs.ts).
        EMPTY_FILES_FEATURE,
        // Large uploads can be picked up again (routes/blobs.ts).
        ...(BLOB_STORAGE === "s3" ? [RESUMABLE_FILES_FEATURE] : []),
        // Small file steps sent together (routes/blob-batch.ts).
        BLOB_BATCH_FEATURE,
        ACCESS_BOARD_FEATURE,
        // Access groups (migration 097, `routes/groups.ts`).
        ACCESS_GROUPS_FEATURE,
        AGENT_ACCOUNTS_FEATURE,
        // A token can be copied again (mcp/token-secret.ts).
        TOKEN_COPY_FEATURE,
        TOKEN_END_DATE_FEATURE,
        // Search takes `folder` (index/search-scope.ts).
        SEARCH_FOLDER_FEATURE,
        SEARCH_PAGES_FEATURE,
        DESKTOP_AUTH_BEGIN_FEATURE,
        SKILLS_FEATURE,
        SKILL_ACCESS_FEATURE,
        // Claude loads the team's skills over MCP (mcp/skills-extension.ts), and
        // a skill's page says when it can't (`loadProblem`).
        ...(mcp2026On() ? ["skills-over-mcp"] : []),
        // In-app messages (`/api/messages`, docs/MESSAGES.md).
        MESSAGES_FEATURE,
        // `DELETE /api/folders/:id?ifEmpty=1` (registry/tree-ops.ts).
        FOLDER_DELETE_IF_EMPTY_FEATURE,
        // `POST /api/folders/swap` (registry/tree-ops.ts swapFolders).
        FOLDER_SWAP_FEATURE,
        // …and `{cycle: [ids]}` there: folders trading places in a ring.
        FOLDER_CYCLE_FEATURE,
        // A setting just for a person decides over their groups; groups ask
        // first and may be let decide (2026-11-27, migrations 101/102).
        "personal-access",
        // The vault's sync rules (`/api/orgs/:orgId/sync-rules`, #401).
        SYNC_RULES_FEATURE,
        MORE_FILE_TYPES_FEATURE,
        SYNC_FOLDER_SWITCHES_FEATURE,
        BAALDAIGNORE_FEATURE,
        // `POST /api/orgs/:orgId/join-code/rotate`: a new code, the old one stops.
        "join-code-rotate",
        VAULT_TRANSFER_FEATURE,
        DELETE_ACCOUNT_FEATURE,
        // The client-held key protocol older desktops follow: listed only while
        // some keyed vault still has no server copy (crypto/server-keys.ts), so
        // their keys keep reaching the server; after that they simply sync.
        ...(clientHeldKeysAdvertised() ? [VAULT_KEYS_FEATURE] : []),
        // The server holds every vault key itself: a desktop brings no key,
        // and never waits for one.
        ...(serverKeysOn() ? [SERVER_KEYS_FEATURE] : []),
        // The sync routes take a token (`baalda` command line, http/token-sync.ts).
        ...(tokenSyncOn() ? [TOKEN_SYNC_FEATURE] : []),
        READ_ONLY_COPY_FEATURE,
        ...(cliSignInOn() ? [CLI_SIGN_IN_FEATURE] : []),
      ],
    }),
  );

  // ── Site icon ─────────────────────────────────────────────────────────────
  // Connector directories and favicon services look up the icon of the MCP
  // server's own origin (this host), not baalda.com. Without these they found
  // nothing here and fell back to stale caches of other icons. The root page
  // exists only to carry the <link rel="icon"> for fetchers that read HTML.
  const siteIcon = new Uint8Array(Buffer.from(SITE_ICON_PNG_BASE64, "base64"));
  const iconHeaders = {
    "Content-Type": "image/png",
    "Cache-Control": "public, max-age=86400",
  };
  app.get("/favicon.ico", (c) => c.body(siteIcon, 200, iconHeaders));
  app.get("/icon.png", (c) => c.body(siteIcon, 200, iconHeaders));
  app.get("/apple-touch-icon.png", (c) => c.body(siteIcon, 200, iconHeaders));
  app.get("/", (c) => {
    if (isManagedService()) return c.html(landingPage(null));
    // Names this server from the request's Host: a shared cache must never
    // keep one visitor's answer for the next.
    c.header("Cache-Control", "no-store");
    return c.html(landingPage(publicBaseUrl(c)));
  });

  // RFC 9116 security.txt, read per request from SECURITY_CONTACT (e.g.
  // `mailto:security@example.com`). Unset ⇒ 404, so a self-hosted server never
  // advertises someone else's contact.
  app.get("/.well-known/security.txt", (c) => {
    const body = securityTxt(process.env.SECURITY_CONTACT);
    if (!body) return c.notFound();
    return c.body(body, 200, { "content-type": "text/plain; charset=utf-8" });
  });

  // ── MCP OAuth discovery (RFC 8414 / RFC 9728) ─────────────────────────────
  // These MUST sit at the origin root: our protected-resource metadata names
  // the origin as the authorization server, so an MCP client (e.g. a Claude
  // custom connector) fetches /.well-known/* from the origin, not /api/auth.
  // The helpers proxy to the Better Auth `mcp` plugin's own endpoints.
  app.get("/.well-known/oauth-authorization-server", (c) =>
    oAuthDiscoveryMetadata(auth)(c.req.raw),
  );
  app.get("/.well-known/oauth-protected-resource", (c) =>
    oAuthProtectedResourceMetadata(auth)(c.req.raw),
  );
  // RFC 9728 §3.1 path-suffixed form for the MCP endpoint: a client that knows
  // the resource as <origin>/api/mcp asks here first (production saw it 404).
  // The same document: its `resource` already names the MCP endpoint
  // (auth.ts), the exact URL §3.3 requires.
  app.get("/.well-known/oauth-protected-resource/api/mcp", (c) =>
    oAuthProtectedResourceMetadata(auth)(c.req.raw),
  );
  // Clients following the older MCP discovery treat the MCP URL as the issuer
  // and insert its path (RFC 8414 §3.1). Our issuer is the origin, so this is
  // the same document as the bare one.
  app.get("/.well-known/oauth-authorization-server/api/mcp", (c) =>
    oAuthDiscoveryMetadata(auth)(c.req.raw),
  );
  // Self-hosted woff2 fonts for the pages below and the public link page.
  app.route("/", createFontRoutes());
  // The human-facing login + consent screens of that OAuth flow.
  app.route("/", oauthConnectRoutes);
  app.route("/", cliSignInRoutes);
  // Account pages the emails link to: forgot/reset password, email verified,
  // and the invitation landing page (bounces into the app's deep link).
  app.route("/", accountPageRoutes);

  // Clickable share links: https://<server>/open/note/… bounces into the app's
  // baalda:// deep link. Public — the URL carries identity, never access.
  app.route("/", openLinkRoutes);

  // Public note pages: /p/<token> renders a note read-only for anyone with the
  // link. Here the URL DOES carry access — the token is the capability.
  app.route("/", createPublicPageRoutes({ docWriter: deps.docWriter }));

  // Better Auth owns everything under /api/auth (web-standard Request handler).
  // Email sign-in passes the per-account failure throttle first (#237).
  // With ACCOUNT_KEY_PEPPER set, a successful sign-in also upgrades an old
  // unpeppered login hash to `p1$` in place (seamless keys F, best-effort).
  app.post("/api/auth/sign-in/email", async (c) => {
    const creds = accountKeyPepper()
      ? ((await c.req.raw.clone().json().catch(() => null)) as { email?: unknown; password?: unknown } | null)
      : null;
    const res = await throttledSignIn(c.req.raw, auth.handler);
    if (res.ok && typeof creds?.email === "string" && typeof creds.password === "string") {
      await upgradeLoginHash({ email: creds.email.trim() }, creds.password);
    }
    return res;
  });
  // A successful password change leaves the account key's password wrap under
  // the old password's unlock key, so it can never open again: clear it (the
  // reset path does the same in `onPasswordReset`). Session read BEFORE the
  // handler, which may revoke it (`revokeOtherSessions`).
  // A new sign-in nobody has answered yet may not end the account's older
  // sign-ins (http/routes/computers.ts): a stranger who got in must not be able
  // to sign the owner out and bury the notice about themselves. "Forgot
  // password" (which signs every computer out) stays open to everyone.
  for (const path of ["/api/auth/revoke-session", "/api/auth/revoke-sessions", "/api/auth/revoke-other-sessions"]) {
    app.post(path, async (c) => {
      const r = await auth.api.getSession({ headers: c.req.raw.headers }).catch(() => null);
      const sid = (r?.session as { id?: string } | undefined)?.id;
      if (sid && (await isUnconfirmedSignIn(sid))) return c.json(SIGN_IN_NOT_CONFIRMED, 403);
      if (!r?.user || !sid) return auth.handler(c.req.raw);
      // The list names other sign-ins by their stored form, not their token, so
      // the one asking is told apart by its id, and one is ended by that form.
      if (path.endsWith("other-sessions")) {
        await pool.query(`DELETE FROM session WHERE "userId" = $1 AND id <> $2`, [r.user.id, sid]);
        await dropUserCliCodes(pool, r.user.id);
        return c.json({ status: true });
      }
      if (path.endsWith("revoke-session")) {
        const body = (await c.req.raw.clone().json().catch(() => null)) as { token?: unknown } | null;
        if (typeof body?.token === "string") {
          await pool.query(`DELETE FROM session WHERE "userId" = $1 AND token = $2`, [r.user.id, body.token]);
        }
      }
      const res = await auth.handler(c.req.raw);
      if (res.ok) await dropUserCliCodes(pool, r.user.id);
      return res;
    });
  }
  app.post("/api/auth/change-password", async (c) => {
    const session = await getSession(c);
    const wantsRevoke = ((await c.req.raw.clone().json().catch(() => null)) as { revokeOtherSessions?: unknown } | null)
      ?.revokeOtherSessions === true;
    if (wantsRevoke) {
      const r = await auth.api.getSession({ headers: c.req.raw.headers }).catch(() => null);
      const sid = (r?.session as { id?: string } | undefined)?.id;
      if (sid && (await isUnconfirmedSignIn(sid))) return c.json(SIGN_IN_NOT_CONFIRMED, 403);
    }
    const res = await auth.handler(c.req.raw);
    if (res.ok && session) {
      await dropUserCliCodes(pool, session.userId).catch((err: unknown) =>
        console.error(`[auth] dropping command line codes after a change failed: ${(err as Error).name}`),
      );
      await clearPasswordWrap(session.userId).catch((err: unknown) =>
        console.error(`[auth] clearing the password wrap after a change failed: ${(err as Error).name}`),
      );
      await revokeUserOAuthGrants(pool, session.userId).catch((err: unknown) =>
        console.error(`[auth] disconnecting AI connectors after a change failed: ${(err as Error).name}`),
      );
      await revokeUserMcpTokens(pool, session.userId).catch((err: unknown) =>
        console.error(`[auth] removing MCP tokens after a change failed: ${(err as Error).name}`),
      );
    }
    return res;
  });
  /** Is this user an owner or admin of the vault? */
  const managesOrg = async (orgId: string, userId: string): Promise<boolean> =>
    (
      await pool.query(
        `SELECT 1 FROM member WHERE "organizationId" = $1 AND "userId" = $2 AND role IN ('owner', 'admin')`,
        [orgId, userId],
      )
    ).rows.length > 0;
  // The roster older screens read (Better Auth's list-members) leaves out an
  // agent still being set up (#435), like the members overview. Untouched
  // (the same response) whenever there is none, which is nearly always.
  app.get("/api/auth/organization/list-members", async (c) => {
    const res = await auth.handler(c.req.raw);
    if (!res.ok) return res;
    const body = (await res.clone().json().catch(() => null)) as
      | { members?: Array<{ userId?: string }>; total?: number }
      | Array<{ userId?: string }>
      | null;
    const list = Array.isArray(body) ? body : body?.members;
    if (!Array.isArray(list) || list.length === 0) return res;
    const ids = list.map((m) => m?.userId).filter((id): id is string => typeof id === "string");
    const { rows } = await pool.query<{ user_id: string }>(
      "SELECT user_id FROM agent_accounts WHERE user_id = ANY($1::text[]) AND draft_since IS NOT NULL",
      [ids],
    );
    if (rows.length === 0) return res;
    const hidden = new Set(rows.map((r) => r.user_id));
    const kept = list.filter((m) => !hidden.has(m?.userId ?? ""));
    const next = Array.isArray(body)
      ? kept
      : { ...body, members: kept, ...(typeof body?.total === "number" ? { total: body.total - (list.length - kept.length) } : {}) };
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify(next), { status: res.status, headers });
  });

  // Invitation ids are what an invite link carries, so only owners and admins
  // may list them. Anyone can sign up with any address: a member who joined by
  // code under an invitee's unconfirmed address must not read the id there.
  app.get("/api/auth/organization/list-invitations", async (c) => {
    const session = await getSession(c);
    const orgId = c.req.query("organizationId") ?? session?.activeOrganizationId ?? null;
    if (session && (!orgId || !(await managesOrg(orgId, session.userId)))) {
      return c.json({ message: "Only an owner or admin can see invitations", code: "access_manager_required" }, 403);
    }
    return auth.handler(c.req.raw);
  });
  app.get("/api/auth/organization/get-full-organization", async (c) => {
    const res = await auth.handler(c.req.raw);
    if (!res.ok) return res;
    const body = (await res.clone().json().catch(() => null)) as { id?: unknown; invitations?: unknown } | null;
    if (!body || typeof body.id !== "string" || !Array.isArray(body.invitations) || body.invitations.length === 0) return res;
    const session = await getSession(c);
    if (session && (await managesOrg(body.id, session.userId))) return res;
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify({ ...body, invitations: [] }), { status: res.status, headers });
  });

  app.on(["GET", "POST"], "/api/auth/*", async (c) => {
    // OAuth connector tokens are stored as hashes (W3): the token endpoint is
    // wrapped, and Better Auth's HTTP session probe (which would accept a
    // stored hash as a bearer) is closed; POST /api/mcp resolves tokens itself.
    if (isMcpGetSessionPath(c.req.path)) return c.json(null);
    if (c.req.method === "POST" && isMcpTokenPath(c.req.path)) {
      return handleMcpToken(c.req.raw, auth.handler, pool, { onIssued: rewrapOnIssue });
    }
    if (c.req.method !== "POST" || !c.req.path.startsWith("/api/auth/organization/")) {
      return auth.handler(c.req.raw);
    }
    // Leaving goes through POST /api/orgs/:orgId/leave, which drops the
    // leaver's own access rows and keys with the membership and refuses the
    // owner. Better Auth's leave has no organization hook and did neither, so a
    // member who left through it got every per-person row back on rejoining.
    if (c.req.method === "POST" && c.req.path === "/api/auth/organization/leave") {
      return c.json({ error: "leave_not_supported_here", message: "Leave a vault with POST /api/orgs/:orgId/leave." }, 403);
    }
    const session = await getSession(c);
    // Someone already in the vault never accepts an invitation into it.
    if (session && c.req.path === "/api/auth/organization/accept-invitation") {
      const body = (await c.req.raw.clone().json().catch(() => null)) as { invitationId?: unknown } | null;
      if (typeof body?.invitationId === "string") {
        const { rows } = await pool.query(
          `SELECT 1 FROM invitation i JOIN member m ON m."organizationId" = i."organizationId" AND m."userId" = $2
            WHERE i.id = $1`,
          [body.invitationId, session.userId],
        );
        if (rows.length) return c.json({ message: "You are already in this vault", code: "already_member" }, 400);
      }
    }
    const response = await auditRequestActor.run(session?.userId ?? null, () => auth.handler(c.req.raw));
    // Better Auth's leave endpoint bypasses its afterRemoveMember hook.
    if (session && response.ok && c.req.path === "/api/auth/organization/leave") {
      // Attribution is best-effort: an unreadable body must never turn a
      // completed leave into a 500. The event keeps its honest null actor.
      const member = await response.clone().json().catch(() => null) as { id?: string } | null;
      if (member?.id) await attributeMembershipEvent(member.id, "delete", session.userId);
    }
    return response;
  });

  // Desktop Google sign-in handoff — deliberately NOT under /api/auth (the
  // catch-all above would shadow it). See desktop-oauth.ts.
  app.route("/api", desktopOauthRoutes);
  app.route("/api", bugReportRoutes);
  // Invitation preview (public, by unguessable id) + the signed-in inbox that
  // sidesteps Better Auth's verified-email gate on list-user-invitations.
  app.route("/api", invitationRoutes);
  app.route("/api", memberRoutes);
  app.route("/api", accessAuditRoutes);
  app.route("/api", createAppearanceRoutes(deps));
  app.route("/api", createSyncRulesRoutes());
  app.route("/api", createSkillRoutes());
  app.route("/api", createMessageRoutes());
  // Client-held vault keys (W3): off unless BAALDA_VAULT_KEYS is on. The
  // header middleware only decodes X-Baalda-VK; it never logs or caches it.
  app.use("/api/*", vaultKeyHeader);
  app.route("/api", createVaultKeyRoutes());
  app.route("/api", createKeyRecoveryRoutes());
  app.route("/api", createComputerRoutes());
  app.route("/api", createMcpKeyRoutes());
  app.route(
    "/api",
    createMemberShareRoutes({ disconnectDoc: deps.disconnectDoc, onAclChanged: deps.onAclChanged }),
  );
  app.route(
    "/api",
    createGroupRoutes({ disconnectDoc: deps.disconnectDoc, onAclChanged: deps.onAclChanged }),
  );
  // Password reset request that reports sent / no account / failed (Better
  // Auth's own endpoint is neutral and swallows send errors).
  app.route("/api", passwordResetRoutes);
  // Outdated-client gate (#251) on every route that hands out the ability to
  // push CRDT state: the per-doc token (the only key to a writable Hocuspocus
  // socket), the vault-channel token and the batch push. Mounted here, ahead
  // of the routers, so the policy lives in one place. Reads stay open, so an
  // old build can still sign in and list its vault while its updater runs.
  // The policy is evaluated once now so a malformed MIN_CLIENT_VERSION fails
  // at startup rather than on the first push.
  clientVersionPolicy();
  const clientGate = requireSupportedClient();
  app.use("/api/sync-token", clientGate);
  app.use("/api/vault-sync-token", clientGate);
  app.use("/api/vaults/:vaultId/docs/batch", clientGate);
  app.route("/api", syncTokenRoutes);
  app.route("/api", vaultTokenRoutes);
  app.route(
    "/api",
    createRegistryRoutes({
      onRegistryChanged: deps.onRegistryChanged,
      disconnectDoc: deps.disconnectDoc,
      evictDoc: deps.evictDoc,
    }),
  );
  // Bulk engine: the batched twins of the registry creates, plus the whole-vault
  // bootstrap download. Mounted beside the registry because they ARE the
  // registry — same shared `registry/batch-ops.ts` body, same refusal codes —
  // only without a network round trip per item.
  app.route(
    "/api",
    createBulkRoutes({
      onRegistryChanged: deps.onRegistryChanged,
      // The bulk delete route kicks + unloads the docs it removes, off the
      // response path. `evictDoc` and not `disconnectDoc`: the rows are gone, so
      // a cached `Y.Doc` served to the next connect would re-materialise them.
      evictDoc: deps.evictDoc,
    }),
  );
  app.route("/api", bootstrapRoutes);
  // A one-step file upload (`files-with-bytes`) creates its `files` row at
  // `complete`; it owes the same registry broadcast `POST /api/files` makes.
  setBlobRegistryNotifier(deps.onRegistryChanged);
  setAttachmentCleanupNotifier(
    deps.onRegistryChanged ? (vaultId) => deps.onRegistryChanged?.(vaultId, null) : null,
  );
  setBlobRefsNotifier(deps.onRegistryChanged ? (vaultId) => deps.onRegistryChanged?.(vaultId, null) : null);
  app.route("/api", blobRoutes);
  app.route("/api", createBlobBatchRoutes({ dispatch: (req, env) => app.fetch(req, env as never) }));
  app.route(
    "/api",
    createVersionRoutes({
      docWriter: deps.docWriter,
      onRegistryChanged: deps.onRegistryChanged,
      disconnectDoc: deps.disconnectDoc,
      evictDoc: deps.evictDoc,
    }),
  );
  app.route("/api", createTrashRoutes({ onRegistryChanged: deps.onRegistryChanged }));
  app.route("/api", createShrinkBrakeRoutes());
  app.route("/api", createRepairRoutes({ evictDoc: deps.evictDoc }));
  app.route("/api", createShareRoutes(deps));
  app.route("/api", createPublicLinkApiRoutes({ docWriter: deps.docWriter }));
  const billingProvider = deps.billingProvider ?? new PolarBillingProvider();
  app.route(
    "/api",
    createOrgRoutes({
      disconnectDoc: deps.disconnectDoc,
      // Was simply never plumbed here, which is why removing a member left their
      // vault-channel socket streaming content for up to the token TTL.
      onAclChanged: deps.onAclChanged,
      billingProvider,
    }),
  );
  app.route("/api", createVaultTransferRoutes({ disconnectDoc: deps.disconnectDoc, onAclChanged: deps.onAclChanged }));
  app.route("/api", createSignupAnswerRoutes());
  app.route("/api", createAccountDeleteRoutes({ disconnectDoc: deps.disconnectDoc, onAclChanged: deps.onAclChanged, billingProvider }));
  app.route(
    "/api",
    createAgentRoutes({ disconnectDoc: deps.disconnectDoc, onAclChanged: deps.onAclChanged, billingProvider }),
  );
  app.route("/api", createBillingRoutes({ provider: billingProvider }));
  app.route("/api", graphRoutes);
  app.route(
    "/api",
    createMcpRoutes({
      docWriter: deps.docWriter,
      disconnectDoc: deps.disconnectDoc,
      onRegistryChanged: deps.onRegistryChanged,
      onAclChanged: deps.onAclChanged,
    }),
  );

  return app;
}
