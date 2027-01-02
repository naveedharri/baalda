import { randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { Hono } from "hono";
import type { Context } from "hono";
import { pool } from "../../db/pool.js";
import { config } from "../../config.js";
import { BRAND_NAME } from "../../brand.js";
import { WORDMARK_INK_DATA_URI } from "../../brand-assets.js";
import { FONT_FACE_CSS } from "../fonts.js";
import { orgRole } from "../../permissions/lookup.js";
import { ACCOUNT_READ_ONLY_BODY, refusedForBilling } from "../../permissions/http-gates.js";
import { createResolverCache, effectivePermission } from "../../permissions/resolver.js";
import { Admission } from "../admission.js";
import { getSession } from "../session.js";
import { renderNoteHtml } from "../../render/note-html.js";
import type { DocWriter } from "../../mcp/doc-writer.js";
import { vaultKeysEnabled } from "../../crypto/config.js";
import { vaultCheckState, type VaultCheckState } from "../../crypto/conversion.js";
import { decodeVk, KeyRequiredError, keyRequiredResponse, VK_HEADER } from "../../crypto/transport.js";
import { verifyVk } from "../../crypto/vk-check.js";
import { serverVaultKey } from "../../crypto/server-keys.js";
import {
  linkCrypto,
  linkTokenHash,
  openLinkToken,
  sealLinkToken,
  wrapLinkVk,
} from "../../crypto/link-keys.js";
import {
  NEVER_INLINE_MIME,
  SAFE_INLINE_MIME,
  isAllowedMime,
  normalizeMime,
} from "../../blobs/formats.js";
import { resolveStoreForRow, storageKeyForRow } from "../../blobs/store.js";
import { VERSION_AT } from "../../blobs/versions.js";
import { s3Config, type S3Config } from "../../blobs/config.js";

/**
 * Public note links — the "anyone with the link can view" sibling of the
 * private `/open/note/…` deep link.
 *
 *   POST/GET/DELETE /api/notes/:docId/public-link   mint / inspect / revoke
 *   GET  /p/:token                                  the public read-only page
 *   GET  /p/:token/a/<rel_path>                     images the note embeds
 *
 * Access model: the token IS the capability. 24 random bytes (192 bits) of
 * base64url — entropy is the enumeration defense, so there is deliberately no
 * per-IP rate limiter here (managed deploys can add one at the reverse proxy);
 * the work behind one link is bounded instead (`PAGE_TURNS`, `rendered`).
 * Creation/revocation uses the same authority as share management
 * (`shares.ts` canManage): vault owner/admin or the note's creator.
 *
 * The public page is defensive on every axis: one byte-identical generic 404
 * for malformed/unknown/revoked tokens and deleted notes (nothing to
 * enumerate), `no-store` so revocation is instant, `no-referrer` so the token
 * never leaks via the Referer of an outbound link, and an escape-first
 * renderer (`render/note-html.ts`) so hostile note content can never become
 * markup.
 */

/** base64url of 24 bytes — exactly 32 chars, no padding. */
const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;

function mintToken(): string {
  return randomBytes(24).toString("base64url");
}

function publicOrigin(): string {
  try {
    return new URL(config.betterAuthUrl).origin;
  } catch {
    return "";
  }
}

function linkUrl(token: string): string {
  return `${publicOrigin()}/p/${token}`;
}

interface NoteInfo {
  vaultId: string;
  organizationId: string;
  createdBy: string | null;
}

/** The note, its collection and org — deleted notes are invisible here. */
async function liveNote(docId: string): Promise<NoteInfo | null> {
  const { rows } = await pool.query<{
    vault_id: string;
    organization_id: string;
    created_by: string | null;
  }>(
    `SELECT n.vault_id, v.organization_id, n.created_by
       FROM notes n JOIN vaults v ON v.id = n.vault_id
      WHERE n.id = $1 AND n.deleted_at IS NULL`,
    [docId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    vaultId: row.vault_id,
    organizationId: row.organization_id,
    createdBy: row.created_by,
  };
}

// ── Management API (session-gated) ──────────────────────────────────────────

/**
 * Same authority as `shares.ts` canManage for a file: org owner/admin or the
 * note's creator. Publishing a note to the open web is the widest possible
 * share, so it deliberately uses the share-management gate, not edit access.
 *
 * Read access is required ON TOP of it, and that is not redundant: the role no
 * longer implies read. In a Private vault, or under an item set to Private, an
 * owner can hold the management gate over a note they cannot open — and minting
 * a public link would have published its contents to the open web from a seat
 * that is not allowed to see them. Managing a restriction and reading through
 * it are different powers; only the first one is role-based.
 */
async function gate(
  userId: string,
  docId: string,
  /** Removing a link only narrows who can read: the creator may do it on
   *  Can view too (held to view, or an account lapse capping everyone). */
  forRevoke = false,
): Promise<
  | { ok: true; note: NoteInfo }
  | { ok: false; status: 404 | 403; error: string }
> {
  const note = await liveNote(docId);
  if (!note) return { ok: false, status: 404, error: "Unknown note" };
  const role = await orgRole(note.organizationId, userId);
  const isAdmin = role === "owner" || role === "admin";
  const isCreator = note.createdBy !== null && note.createdBy === userId;
  if (!isAdmin && !isCreator) {
    return { ok: false, status: 403, error: "Not allowed to manage sharing here" };
  }
  const level = await effectivePermission(userId, docId);
  if (level === "none") {
    return { ok: false, status: 403, error: "No access to this note" };
  }
  // A creator held to Can view on their own note may not publish it: that
  // would undo the restriction for the widest possible audience.
  if (!isAdmin && level !== "edit" && !forRevoke) {
    return { ok: false, status: 403, error: "You can only view this note" };
  }
  return { ok: true, note };
}

interface LinkRow {
  id: string;
  doc_id: string;
  /** NULL for a link minted in a keyed vault (W3): read `token_enc` instead. */
  token: string | null;
  token_enc: Buffer | null;
  created_at: string;
}

const LINK_COLS = "id, doc_id, token, token_enc, created_at";

/**
 * W3: the caller's verified VK for this vault, from `X-Baalda-VK`, checked
 * against the keyed (or pending) check. `state` null = the vault has no key in
 * play (or the flag is off): today's path.
 */
async function presentedLinkKey(
  c: Context,
  vaultId: string,
): Promise<{ state: VaultCheckState | null; vk: Buffer | null }> {
  if (!vaultKeysEnabled()) return { state: null, vk: null };
  const state = await vaultCheckState(vaultId, pool);
  if (!state) return { state: null, vk: null };
  const vk = decodeVk(c.req.header(VK_HEADER));
  if (vk && verifyVk(vk, vaultId, state.check)) return { state, vk };
  vk?.fill(0);
  // No key presented: the server's own copy (never for a pending vault).
  if (state.pending) return { state, vk: null };
  return { state, vk: (await serverVaultKey(vaultId, pool))?.key ?? null };
}

/** The link's token for a member: plaintext column, else opened from `token_enc`. */
function readableToken(row: LinkRow, vaultId: string, vk: Buffer | null): string | null {
  if (row.token) return row.token;
  if (row.token_enc && vk) return openLinkToken(vk, vaultId, row.id, row.token_enc);
  return null;
}

export function createPublicLinkApiRoutes(deps: PublicPageDeps): Hono {
const publicLinkApiRoutes = new Hono();

publicLinkApiRoutes.post("/notes/:docId/public-link", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const docId = c.req.param("docId");
  const g = await gate(session.userId, docId);
  if (!g.ok) return c.json({ error: g.error }, g.status);
  // Minting publishes the note: refused while the account is lapsed. Revoking
  // (DELETE below) stays allowed, since it only narrows exposure.
  if (await refusedForBilling(g.note.organizationId)) return c.json(ACCOUNT_READ_ONLY_BODY, 402);

  // W3: a keyed vault needs the caller's VK (refused before anything is
  // written); a pending vault takes it when offered, so the link is wrapped
  // from birth and never holds up the conversion.
  const { state, vk } = await presentedLinkKey(c, g.note.vaultId);
  if (state && !state.pending && !vk) return keyRequiredResponse(c, g.note.vaultId);

  // Create-or-get: repeated copies must return the SAME url. The unique
  // doc_id key makes the race harmless — the loser's insert is a no-op and
  // both callers read back the one surviving row.
  const id = randomUUID();
  const fresh = mintToken();
  const keyed = Boolean(state && !state.pending);
  const inserted = await pool.query<LinkRow>(
    `INSERT INTO public_links
       (id, doc_id, vault_id, org_id, token, token_hash, token_enc, wrapped_vk, wrap_generation, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (doc_id) DO NOTHING
     RETURNING ${LINK_COLS}`,
    [
      id,
      docId,
      g.note.vaultId,
      g.note.organizationId,
      // Keyed: never the plaintext token, only its hash + sealed copy.
      keyed ? null : fresh,
      linkTokenHash(fresh),
      state && vk ? sealLinkToken(vk, g.note.vaultId, id, fresh, state.generation) : null,
      state && vk ? wrapLinkVk(fresh, g.note.vaultId, id, vk, state.generation) : null,
      state && vk ? state.generation : null,
      session.userId,
    ],
  );
  const created = inserted.rows[0] ?? null;
  const row =
    created ??
    (await pool.query<LinkRow>(`SELECT ${LINK_COLS} FROM public_links WHERE doc_id = $1`, [docId])).rows[0];
  if (!row) return c.json({ error: "Unknown note" }, 404);
  const token = created ? fresh : readableToken(row, g.note.vaultId, vk);
  if (!token) return keyRequiredResponse(c, g.note.vaultId);
  // Publishing (or copying the link again) approves the files the note links
  // now, as far as this person may read them.
  const full = await noteForToken(token);
  if (full) {
    await approveLinkedFiles(deps, full, token, session.userId).catch((err) =>
      console.warn(`[public-links] could not settle the files of a link: ${(err as Error).message}`),
    );
  }
  return c.json(
    {
      id: row.id,
      docId: row.doc_id,
      token,
      url: linkUrl(token),
      createdAt: row.created_at,
      existing: created === null,
    },
    created === null ? 200 : 201,
  );
});

publicLinkApiRoutes.get("/notes/:docId/public-link", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const docId = c.req.param("docId");
  const g = await gate(session.userId, docId);
  if (!g.ok) return c.json({ error: g.error }, g.status);

  const { rows } = await pool.query<LinkRow>(`SELECT ${LINK_COLS} FROM public_links WHERE doc_id = $1`, [docId]);
  const row = rows[0];
  if (!row) return c.json({ link: null });
  const { vk } = row.token ? { vk: null } : await presentedLinkKey(c, g.note.vaultId);
  const token = readableToken(row, g.note.vaultId, vk);
  if (!token) return keyRequiredResponse(c, g.note.vaultId);
  return c.json({
    link: {
      id: row.id,
      docId: row.doc_id,
      token,
      url: linkUrl(token),
      createdAt: row.created_at,
    },
  });
});

publicLinkApiRoutes.delete("/notes/:docId/public-link", async (c) => {
  const session = await getSession(c);
  if (!session) return c.json({ error: "Authentication required" }, 401);
  const docId = c.req.param("docId");
  const g = await gate(session.userId, docId, true);
  if (!g.ok) return c.json({ error: g.error }, g.status);

  await pool.query("DELETE FROM public_links WHERE doc_id = $1", [docId]);
  // No disconnectDoc/onAclChanged: viewers are stateless HTTP requests, and no
  // sync-visible ACL changed. The next GET /p/<token> simply misses.
  return c.json({ revoked: true });
});

return publicLinkApiRoutes;
}

// ── Public pages (no auth) ──────────────────────────────────────────────────

export interface PublicPageDeps {
  docWriter: Pick<DocWriter, "peekContent">;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

const PAGE_CSS = `
  /* baalda.com's design system, light only: warm off-white page with the
     violet glow at the top, a white sheet, ink type (Radio Canada Big for
     headings, Inter for text), black pill buttons and the violet accent. */
  :root {
    color-scheme: light;
    --bg-page: #fcf9f7; --bg-sheet: #ffffff; --bg-soft: #f7f4f1;
    --ink: #030302; --ink-soft: #404040; --ink-muted: #737373; --ink-faint: #a3a3a3;
    --border: rgba(3, 3, 2, 0.08); --violet: #7c5cff; --violet-tint: rgba(124, 92, 255, 0.08);
    --display: "Radio Canada Big", "Inter", -apple-system, BlinkMacSystemFont, sans-serif;
    --mono: "JetBrains Mono", "SF Mono", ui-monospace, monospace;
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; background: var(--bg-page); color: var(--ink-soft);
         background-image: radial-gradient(70% 520px at 50% 0%, rgba(124, 92, 255, 0.14), transparent 70%);
         background-repeat: no-repeat;
         font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
         font-size: 16.5px; line-height: 1.75; -webkit-font-smoothing: antialiased; }
  .wrap { max-width: 1040px; margin: 0 auto; padding: 20px 24px 48px; }
  .site-top { display: flex; align-items: center; justify-content: space-between;
              gap: 12px; padding: 10px 4px 24px; }
  a.brand { display: inline-flex; align-items: center; }
  a.brand img { height: 18px; width: auto; display: block; }
  a.open-app { display: inline-flex; align-items: center; height: 40px; padding: 0 20px; border-radius: 999px;
               background: var(--ink); color: #fff; text-decoration: none; font-weight: 500;
               font-size: 14px; white-space: nowrap;
               box-shadow: 0 8px 16px -6px rgba(3, 3, 2, 0.35);
               transition: background .15s, box-shadow .2s, transform .15s; }
  a.open-app:hover { background: #262624; box-shadow: 0 12px 22px -8px rgba(3, 3, 2, 0.4); transform: translateY(-1px); }
  main { background: var(--bg-sheet); border: 1px solid rgba(3, 3, 2, 0.06); border-radius: 24px;
         padding: 72px 96px 80px;
         box-shadow: 0 30px 60px -24px rgba(48, 32, 140, 0.16), 0 2px 6px rgba(3, 3, 2, 0.04); }
  @media (max-width: 720px) {
    .wrap { padding: 12px 16px 36px; }
    main { padding: 36px 22px 40px; border-radius: 18px; }
    a.open-app { height: 36px; padding: 0 16px; font-size: 13px; }
  }
  h1.doc-title { font-family: var(--display); color: var(--ink); font-size: clamp(2rem, 4.5vw, 2.75rem);
                 line-height: 1.1; letter-spacing: -0.03em; margin: 0 0 32px; font-weight: 600; }
  article > :first-child { margin-top: 0; }
  article h1, article h2, article h3, article h4 { font-family: var(--display); color: var(--ink);
                                                  font-weight: 600; line-height: 1.25; letter-spacing: -0.02em;
                                                  margin: 1.9em 0 0.55em; }
  article h1 { font-size: 1.75rem; } article h2 { font-size: 1.4rem; }
  article h3 { font-size: 1.15rem; } article h4 { font-size: 1rem; }
  article strong { color: var(--ink); font-weight: 600; }
  article p, article ul, article ol { margin: 0 0 1.1em; }
  article ul, article ol { padding-left: 1.4em; }
  article li { margin: 0.3em 0; }
  article li::marker { color: var(--ink-faint); }
  article img { display: block; max-width: 100%; height: auto; border-radius: 14px; margin: 0.4em 0 1.1em; }
  article video.media { display: block; max-width: 100%; border-radius: 14px; margin: 0.4em 0 1.1em; background: #000; }
  article audio.media { display: block; width: 100%; max-width: 520px; margin: 0.4em 0 1.1em; }
  a.file-link, .file-chip { display: inline-flex; align-items: center; gap: 6px; padding: 0.15em 0.6em;
                            border: 1px solid var(--border); border-radius: 8px; background: var(--bg-soft);
                            font-size: 0.92em; color: var(--ink); text-decoration: none; }
  a.file-link:hover { border-color: var(--violet); }
  article hr { border: 0; border-top: 1px solid var(--border); margin: 2.4em 0; }
  article a { color: var(--violet); text-decoration: underline; text-decoration-thickness: 1px;
              text-underline-offset: 3px; text-decoration-color: rgba(124, 92, 255, 0.4); }
  article a:hover { text-decoration-color: var(--violet); }
  /* A [[wikilink]] points at a note this page does not carry: the site's
     violet chip, not a link. */
  .wikilink { color: var(--violet); background: var(--violet-tint); padding: 0.1em 0.45em;
              border-radius: 7px; font-weight: 500; }
  article pre { background: var(--bg-soft); border: 1px solid var(--border); padding: 16px 18px;
                border-radius: 14px; overflow-x: auto; font-size: 0.86em; line-height: 1.6; }
  article code { background: var(--bg-soft); padding: 0.14em 0.42em; border-radius: 6px; font-size: 0.86em;
                 font-family: var(--mono); color: var(--ink); }
  article pre code { background: none; padding: 0; }
  article blockquote { margin: 0 0 1.1em; padding: 14px 20px; border-left: 3px solid var(--violet);
                       background: #faf8ff; border-radius: 0 14px 14px 0; color: var(--ink-soft); }
  article blockquote > :last-child { margin-bottom: 0; }
  /* Tables — the editor's exact treatment: natural column widths, cells wrap
     at a readable measure, a wide table scrolls in its wrapper. */
  .md-table { margin: 14px 0 1.1em; overflow-x: auto; contain: inline-size;
              border: 1px solid var(--border); border-radius: 14px; }
  .md-table table { border-collapse: collapse; width: max-content; min-width: 100%; font-size: 0.92em; }
  .md-table th, .md-table td { border-bottom: 1px solid var(--border); padding: 9px 14px;
                               text-align: left; vertical-align: top; max-width: 42ch; }
  .md-table tr:last-child td { border-bottom: 0; }
  .md-table th { font-weight: 600; color: var(--ink); background: var(--bg-soft); }
  .md-table::-webkit-scrollbar { height: 8px; }
  .md-table::-webkit-scrollbar-thumb { background-color: var(--border); border-radius: 4px; }
  .md-table::-webkit-scrollbar-track { background: transparent; }
  footer { text-align: center; margin-top: 28px; font-family: var(--mono); font-size: 11px;
           letter-spacing: 0.12em; text-transform: uppercase; color: var(--ink-faint); }
  footer a { color: var(--ink-muted); text-decoration: none; }
  footer a:hover { color: var(--ink); }
`;

/** The page frame: brand bar (with "Open in Baalda" when there is a note to
 *  open), the white sheet, and a quiet footer under it. */
export function pageShell(title: string, inner: string, openHref?: string): string {
  const open = openHref
    ? `<a class="open-app" href="${esc(openHref)}">Open in ${esc(BRAND_NAME)}</a>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${esc(title)} · ${esc(BRAND_NAME)}</title>
<style>${FONT_FACE_CSS}
${PAGE_CSS}</style>
</head>
<body>
<div class="wrap">
<header class="site-top"><a class="brand" href="https://baalda.com" rel="noopener noreferrer"><img src="${WORDMARK_INK_DATA_URI}" alt="${esc(BRAND_NAME)}" /></a>${open}</header>
<main>
${inner}
</main>
<footer>Shared with ${esc(BRAND_NAME)} · <a href="https://baalda.com" rel="noopener noreferrer">Get ${esc(BRAND_NAME)} →</a></footer>
</div>
</body>
</html>`;
}

/**
 * Where an embedded image's bytes actually come from. On S3/R2 the asset route
 * answers with a 302 to a presigned bucket URL, and a browser applies the
 * page's `img-src` to the redirect target too — with only `'self'` allowed,
 * every image on a shared page rendered as a broken placeholder in production
 * while working on a Postgres-stored self-host. Origins only, derived from the
 * same settings the S3 client signs with (virtual-hosted and path-style).
 */
export function bucketImageOrigins(cfg: S3Config | null = s3Config()): string[] {
  if (!cfg || cfg.proxyDownloads) return [];
  if (cfg.endpoint) {
    let url: URL;
    try {
      url = new URL(cfg.endpoint);
    } catch {
      return [];
    }
    return cfg.forcePathStyle ? [url.origin] : [`${url.protocol}//${cfg.bucket}.${url.host}`, url.origin];
  }
  return cfg.forcePathStyle
    ? [`https://s3.${cfg.region}.amazonaws.com`]
    : [`https://${cfg.bucket}.s3.${cfg.region}.amazonaws.com`, `https://${cfg.bucket}.s3.amazonaws.com`];
}

/** Headers every /p/* response carries — misses included, so 404s don't
 *  differ from hits on anything but the body. */
const PAGE_HEADERS: Record<string, string> = {
  // Revocation must be instant, and the token must never leak via Referer.
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    // data: for the embedded wordmark, the bucket for redirected images (see
    // `bucketImageOrigins`), and the self-hosted fonts (`http/fonts.ts`).
    `default-src 'none'; img-src ${["'self'", "data:", ...bucketImageOrigins()].join(" ")}; ` +
    // Video and audio players fetch through the same route and redirect.
    `media-src ${["'self'", ...bucketImageOrigins()].join(" ")}; ` +
    "style-src 'unsafe-inline'; font-src 'self'",
};

/** One generic page for malformed/unknown/revoked/deleted — byte-identical on
 *  purpose, so the response can't confirm that a link ever existed. */
const NOT_FOUND_HTML = pageShell(
  "Link not found",
  `<h1 class="doc-title">This link doesn&#39;t exist or has been turned off</h1>
<p>The person who shared it can create a new one from ${esc(BRAND_NAME)}.</p>`,
);

interface PublicNoteRow {
  id: string;
  doc_id: string;
  vault_id: string;
  org_id: string;
  title: string | null;
  rel_path: string;
  token_enc: Buffer | null;
  wrapped_vk: Buffer | null;
  wrap_generation: number | null;
  allow_mac: Buffer | null;
  /** Who minted the link (null once that account is deleted). */
  created_by: string | null;
  /** `files` ids this link may show (migration 133); null = not settled yet. */
  approved_files: string[] | null;
}

/** Found by the token's sha256 (migration 076 backfilled every existing row). */
async function noteForToken(token: string): Promise<PublicNoteRow | null> {
  if (!TOKEN_RE.test(token)) return null;
  const { rows } = await pool.query<PublicNoteRow>(
    `SELECT pl.id, pl.doc_id, pl.vault_id, pl.org_id, n.title, n.rel_path,
            pl.token_enc, pl.wrapped_vk, pl.wrap_generation, pl.allow_mac, pl.created_by, pl.approved_files
       FROM public_links pl
       JOIN notes n ON n.id = pl.doc_id AND n.deleted_at IS NULL
      WHERE pl.token_hash = $1
         -- A row an older server minted during a rolling deploy has no hash yet.
         OR (pl.token_hash IS NULL AND pl.token = $2)`,
    [linkTokenHash(token), token],
  );
  return rows[0] ?? null;
}

/**
 * The note's markdown for a view, or null when the link cannot be read (a
 * keyed vault and no usable key): a miss, never an empty page. W3 only: also
 * stamps `last_viewed_at` (hourly at most) for the conversion gate.
 */
async function viewMarkdown(
  deps: PublicPageDeps,
  row: PublicNoteRow,
  token: string,
): Promise<{ md: string | null } | null> {
  const k = await linkCrypto(row, token, pool);
  if (k === "unavailable") return null;
  if (vaultKeysEnabled()) {
    pool
      .query(
        `UPDATE public_links SET last_viewed_at = now()
          WHERE id = $1 AND (last_viewed_at IS NULL OR last_viewed_at < now() - interval '1 hour')`,
        [row.id],
      )
      .catch(() => {});
  }
  try {
    return { md: await deps.docWriter.peekContent(row.vault_id, row.doc_id, k.crypto) };
  } catch (err) {
    // A sealed doc this view could not open is a miss; anything else is the
    // same error as before W3.
    if (err instanceof KeyRequiredError) return null;
    throw err;
  } finally {
    k.crypto?.key.fill(0);
  }
}

/**
 * The heading: the note's FILE NAME without its extension, which is what the
 * app shows as its title (`notePath.ts noteLabel`). The stored `title` is the
 * search title and keeps the name a note was created under: a note made as
 * "Untitled" and renamed in the app still had it, so its page said "Untitled".
 */
export function noteTitle(row: Pick<PublicNoteRow, "title" | "rel_path">): string {
  const name = row.rel_path.slice(row.rel_path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const stem = (dot > 0 ? name.slice(0, dot) : name).trim();
  return stem || row.title?.trim() || "Untitled";
}

/** Candidate paths one lookup asks about at most (a note naming more keeps the rest as text). */
const MAX_ASSET_LOOKUP = 2000;

/**
 * Of `paths`, the ones that name a stored file in this vault: an
 * `attachments/` drop at its upload path, a tree file at its CURRENT path (a
 * rename or a folder move only moves the `files` row, as the blob listing
 * says).
 */
async function storedPaths(vaultId: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const { rows } = await pool.query<{ p: string }>(
    `SELECT b.rel_path AS p FROM blobs b
      WHERE b.vault_id = $1 AND b.status = 'ready' AND b.rel_path = ANY($2::text[])
        AND NOT EXISTS (SELECT 1 FROM files f WHERE f.id = b.doc_id AND f.vault_id = b.vault_id)
     UNION
     SELECT f.path FROM files f
      WHERE f.vault_id = $1 AND f.path = ANY($2::text[])
        AND EXISTS (SELECT 1 FROM blobs b WHERE b.doc_id = f.id AND b.vault_id = f.vault_id AND b.status = 'ready')`,
    [vaultId, paths.slice(0, MAX_ASSET_LOOKUP)],
  );
  return new Set(rows.map((r) => r.p));
}

/** A longer note is cut here: its page would be too heavy to read anyway. */
const MAX_PAGE_CHARS = 2_000_000;
const MAX_APPROVED_AT_ONCE = 200;

interface Rendered {
  bodyHtml: string;
  assets: Set<string>;
  until: number;
}

/**
 * Pages that took a while to draw are kept for some times as long as that, so
 * asking for one again and again takes only a small share of the server. An
 * ordinary note draws in no time and is always drawn from its current text.
 * Who may see the link is checked on every request, before this is read.
 */
const rendered = new Map<string, Rendered>();
const KEEP_FROM_MS = 50;
const KEEP_TIMES = 30;
const KEEP_CHARS = 32_000_000;

/** The work behind these routes takes turns: a few at once, two per link. */
const PAGE_TURNS = () => new Admission(4, 1_000, 20_000, 2, 200);

/**
 * The page body and the exact set of vault paths it links. Two passes: the
 * first learns every path a src could mean, one lookup says which hold a file,
 * the second picks those. The asset route serves only the second pass's set,
 * so the token reaches exactly what the page shows.
 */
async function renderPublicNote(row: PublicNoteRow, token: string, text: string): Promise<Rendered> {
  const key = `${row.id}:${row.rel_path}`;
  const hit = rendered.get(key);
  if (hit && hit.until > performance.now()) return hit;
  rendered.delete(key);
  const long = text.length > MAX_PAGE_CHARS;
  const md = long ? text.slice(0, text.lastIndexOf("\n", MAX_PAGE_CHARS) + 1 || MAX_PAGE_CHARS) : text;
  let spent = -performance.now();
  const assetUrl = (rel: string) => `/p/${token}/a/${rel.split("/").map(encodeURIComponent).join("/")}`;
  const asked = new Set<string>();
  renderNoteHtml(md, {
    assetUrl,
    notePath: row.rel_path,
    pickAsset: (c) => {
      for (const p of c) asked.add(p);
      return c[0] ?? null;
    },
  });
  spent += performance.now();
  const stored = await storedPaths(row.vault_id, [...asked]);
  spent -= performance.now();
  const out = renderNoteHtml(md, {
    assetUrl,
    notePath: row.rel_path,
    pickAsset: (c) => c.find((p) => stored.has(p)) ?? c[0] ?? null,
  });
  spent += performance.now();
  const page: Rendered = {
    bodyHtml: long ? `${out.bodyHtml}<p><em>This note is too long to show in full here.</em></p>` : out.bodyHtml,
    assets: new Set(out.assets),
    until: performance.now() + Math.min(60_000, spent * KEEP_TIMES),
  };
  if (spent > KEEP_FROM_MS) {
    rendered.set(key, page);
    let chars = 0;
    for (const [k, p] of [...rendered].reverse()) {
      chars += p.bodyHtml.length;
      if ((chars > KEEP_CHARS && k !== key) || p.until < performance.now()) rendered.delete(k);
    }
  }
  return page;
}

/** Tree files among the paths the page links (an `attachments/` drop has no id of its own). */
async function linkedFileIds(vaultId: string, paths: Set<string>): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM files WHERE vault_id = $1 AND path = ANY($2::text[])",
    [vaultId, [...paths].slice(0, MAX_ASSET_LOOKUP)],
  );
  return rows.map((r) => r.id);
}

async function addApproved(row: PublicNoteRow, ids: string[]): Promise<void> {
  await pool.query(
    `UPDATE public_links
        SET approved_files = ARRAY(SELECT DISTINCT x FROM unnest(COALESCE(approved_files, '{}') || $2::text[]) x)
      WHERE id = $1`,
    [row.id, ids],
  );
}

/** Let the link show the files the note links now, those `userId` may read. */
async function approveLinkedFiles(deps: PublicPageDeps, row: PublicNoteRow, token: string, userId: string): Promise<void> {
  const md = (await viewMarkdown(deps, row, token))?.md;
  const ids = md ? await linkedFileIds(row.vault_id, (await renderPublicNote(row, token, md)).assets) : [];
  const readable: string[] = [];
  const cache = createResolverCache();
  for (const id of ids.slice(0, MAX_APPROVED_AT_ONCE)) {
    if ((await effectivePermission(userId, id, pool, cache)) !== "none") readable.push(id);
  }
  await addApproved(row, readable);
}

/**
 * May this link show a file added to the note after it was published? The text
 * can be written by anyone who edits the note, so only a file every one of them
 * may read: otherwise a person kept out of a folder could link its file here
 * and read it on the page. Copying the link again approves the rest.
 */
async function everyEditorReads(row: PublicNoteRow, fileId: string): Promise<boolean> {
  const { rows } = await pool.query<{ userId: string }>('SELECT "userId" FROM member WHERE "organizationId" = $1', [row.org_id]);
  for (const { userId } of rows) {
    if (userId === row.created_by) continue;
    const cache = createResolverCache();
    if ((await effectivePermission(userId, row.doc_id, pool, cache)) !== "edit") continue;
    if ((await effectivePermission(userId, fileId, pool, cache)) === "none") return false;
  }
  return true;
}

/**
 * Headers for an ASSET response (not the HTML page).
 *
 * The page's CSP is about what the page may load; this one is about what the
 * asset may DO if a browser ever treats it as a document: `default-src 'none'`
 * plus `sandbox` (no origin, no scripts, no forms) means even a file that slips
 * past the type checks below executes nothing. `nosniff` comes from
 * PAGE_HEADERS and is what stops the browser second-guessing the Content-Type
 * we set.
 */
const ASSET_HEADERS: Record<string, string> = {
  ...PAGE_HEADERS,
  "Content-Security-Policy": "default-src 'none'; sandbox",
};

/** `bytes=<start>-<end?>`, the only form worth honouring here. Anything else
 *  (multi-range, suffix ranges) is ignored and the whole object is served. */
function parseRange(header: string | undefined): { start: number; end?: number } | null {
  if (!header) return null;
  const m = /^bytes=(\d+)-(\d+)?$/.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] === undefined ? undefined : Number(m[2]);
  if (!Number.isFinite(start) || (end !== undefined && (!Number.isFinite(end) || end < start))) {
    return null;
  }
  return end === undefined ? { start } : { start, end };
}

/**
 * A link publishes the note only while the person who made it may still read
 * it: someone removed from the vault, set to No access, or whose account is
 * gone (`created_by` NULL) no longer keeps a live window into what the team
 * writes there. The link answers again if their access comes back.
 */
async function publisherStillReads(row: { created_by: string | null; doc_id: string }): Promise<boolean> {
  if (!row.created_by) return false;
  return (await effectivePermission(row.created_by, row.doc_id)) !== "none";
}

export function createPublicPageRoutes(deps: PublicPageDeps): Hono {
  const app = new Hono();

  const miss = (c: Context) => c.html(NOT_FOUND_HTML, 404, PAGE_HEADERS);
  const turns = PAGE_TURNS();
  const inTurn = async (c: Context, row: PublicNoteRow, work: () => Promise<Response | null>): Promise<Response | null> => {
    const release = await turns.acquire({ key: row.id, signal: c.req.raw.signal });
    if (!release) return c.text("Busy. Try again shortly", 503, { ...PAGE_HEADERS, "Retry-After": "5" });
    try {
      return await work();
    } finally {
      release();
    }
  };

  app.get("/p/:token", async (c) => {
    const token = c.req.param("token");
    const row = await noteForToken(token);
    if (!row || !(await publisherStillReads(row))) return miss(c);

    // null = content never reached this server; render as empty, not a miss —
    // the link is real and the note exists.
    let bodyHtml = "";
    const stopped = await inTurn(c, row, async () => {
      const view = await viewMarkdown(deps, row, token);
      if (!view) return miss(c);
      const page = await renderPublicNote(row, token, view.md ?? "");
      if (row.approved_files === null) await addApproved(row, await linkedFileIds(row.vault_id, page.assets));
      bodyHtml = page.bodyHtml;
      return null;
    });
    if (stopped) return stopped;
    const title = noteTitle(row);
    // The private-link flow, one click away: /open/note bounces into the app,
    // where the viewer's own session and ACL decide what they see — the button
    // grants nothing the ids don't already carry.
    const openHref = `/open/note/${encodeURIComponent(row.org_id)}/${encodeURIComponent(row.doc_id)}`;
    return c.html(
      pageShell(
        title,
        `<h1 class="doc-title">${esc(title)}</h1>\n<article>${bodyHtml}</article>`,
        openHref,
      ),
      200,
      PAGE_HEADERS,
    );
  });

  // Files the note shows, scoped by the same token. The containment check — the
  // page rendered from the note's own current text links this path — is the
  // per-note twin of `canReadAttachment`, but exact rather than index-lagged:
  // the token grants this note, so it grants only what this note shows.
  app.get("/p/:token/a/*", async (c) => {
    const token = c.req.param("token");
    const row = await noteForToken(token);
    if (!row || !(await publisherStillReads(row))) return miss(c);

    const prefix = `/p/${token}/a/`;
    let relPath: string;
    try {
      relPath = decodeURIComponent(c.req.path.slice(prefix.length));
    } catch {
      return miss(c);
    }
    if (
      relPath === "" ||
      relPath.includes("\\") ||
      relPath.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
    ) {
      return miss(c);
    }

    const stopped = await inTurn(c, row, async () => {
      const md = (await viewMarkdown(deps, row, token))?.md;
      if (!md) return miss(c);
      const { assets } = await renderPublicNote(row, token, md);
      if (!assets.has(relPath)) return miss(c);
      if (row.approved_files === null) {
        row.approved_files = await linkedFileIds(row.vault_id, assets);
        await addApproved(row, row.approved_files);
      }
      return null;
    });
    if (stopped) return stopped;

    const { rows } = await pool.query<{
      id: string;
      mime: string | null;
      filename: string | null;
      storage_provider: string | null;
      storage_key: string | null;
      doc_id: string | null;
    }>(
      // A tree file by its CURRENT path (`files.path`), an `attachments/` drop
      // by its upload path and its current version.
      `SELECT * FROM (
         SELECT b.id, b.mime, b.filename, b.storage_provider, b.storage_key, b.doc_id, b.created_at AS version_at, b.id AS tie
           FROM files f JOIN blobs b ON b.doc_id = f.id AND b.vault_id = f.vault_id
          WHERE f.vault_id = $1 AND f.path = $2 AND b.status = 'ready'
         UNION ALL
         SELECT b.id, b.mime, b.filename, b.storage_provider, b.storage_key, b.doc_id, ${VERSION_AT("b")}, b.id
           FROM blobs b
          WHERE b.vault_id = $1 AND b.rel_path = $2 AND b.status = 'ready'
            AND NOT EXISTS (SELECT 1 FROM files f WHERE f.id = b.doc_id AND f.vault_id = b.vault_id)
       ) x ORDER BY version_at DESC, tie DESC LIMIT 1`,
      [row.vault_id, relPath],
    );
    const blob = rows[0];
    if (!blob) return miss(c);
    // A tree file (a `files` row with its own doc id and ACL) is served only
    // while the person who published the link may still read it. Without this
    // a member denied folder X could write "X/plan.pdf" into a note they may
    // edit, publish that note, and fetch the file through the link; and a
    // removed member's link would keep serving files. Hash-named
    // `attachments/` drops (no doc id) keep the containment rule above.
    if (blob.doc_id) {
      if (!row.created_by) return miss(c);
      if ((await effectivePermission(row.created_by, blob.doc_id)) === "none") return miss(c);
      if (!row.approved_files?.includes(blob.doc_id)) {
        const fileId = blob.doc_id;
        const refused = await inTurn(c, row, async () => {
          if (!(await everyEditorReads(row, fileId))) return miss(c);
          await addApproved(row, [fileId]);
          return null;
        });
        if (refused) return refused;
      }
    }

    // The stored mime is uploader-controlled, so it decides only HOW the bytes
    // are served, never whether they are trusted:
    //   · SAFE_INLINE_MIME — passive media (images, PDF, audio, video) — renders
    //     inline with its real type, which is what makes a shared note show its
    //     screenshots and play its clips.
    //   · svg / html — ACTIVE documents. Not served at all, inline or otherwise;
    //     an attachment disposition would still leave a one-click path to
    //     executing uploader-authored script on this origin.
    //   · anything else on the allow-list (docx, zip, csv, …) downloads as
    //     octet-stream, so the browser never picks a handler off our say-so.
    //   · anything not on the allow-list is a miss, as before.
    const mime = normalizeMime(blob.mime);
    if (mime === "" || NEVER_INLINE_MIME.has(mime) || !isAllowedMime(mime)) return miss(c);
    const inline = SAFE_INLINE_MIME.has(mime);

    try {
      const store = await resolveStoreForRow(blob);
      const range = parseRange(c.req.header("range"));
      // The type and disposition decided above are PINNED onto the response by
      // the provider — for S3 that means they are part of the presigned URL's
      // signature, so the redirect below cannot serve an uploader-chosen
      // `text/html` inline just because the object's own metadata says so.
      const result = await store.get(storageKeyForRow(blob), {
        mime: inline ? mime : "application/octet-stream",
        // The name it has now (a renamed tree file keeps its upload name on the blob).
        filename: relPath.slice(relPath.lastIndexOf("/") + 1) || blob.filename,
        disposition: inline ? "inline" : "attachment",
        ...(range ? { range } : {}),
      });
      // s3: a 302 to a short-lived presigned GET. The browser follows it with
      // no credentials of ours attached, and the bucket serves the bytes —
      // which is what keeps a shared page's video off this server's egress.
      if (result.kind === "redirect") return c.redirect(result.url, 302);
      const headers: Record<string, string> = {
        ...ASSET_HEADERS,
        "Content-Type": inline ? mime : "application/octet-stream",
        "Content-Length": String(result.size),
        "Content-Disposition": inline ? "inline" : "attachment",
        // Postgres has to materialize the whole value to reach any byte of it,
        // so it answers `none` and the browser asks for the lot.
        "Accept-Ranges": result.acceptRanges ? "bytes" : "none",
      };
      if (result.range) {
        headers["Content-Range"] =
          `bytes ${result.range.start}-${result.range.end}/${result.totalSize}`;
        return c.body(Readable.toWeb(result.body) as ReadableStream, 206, headers);
      }
      return c.body(Readable.toWeb(result.body) as ReadableStream, 200, headers);
    } catch {
      // A blob whose bytes are gone, or whose provider this build cannot reach,
      // is indistinguishable from a link that never existed — same generic miss
      // the rest of this route uses, so nothing is confirmed either way.
      return miss(c);
    }
  });

  return app;
}
