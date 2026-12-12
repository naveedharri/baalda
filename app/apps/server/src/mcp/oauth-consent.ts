// SPDX-License-Identifier: Apache-2.0
//
// Connector consent for a keyed vault. Since 2026-12-12 the server holds each
// vault's key itself (crypto/server-keys.ts), so the browser consent finishes
// on its own and the connection uses the server's copy on every call:
// `consentNeedsDesktop` is true only for a keyed vault the server has no copy
// of yet. For that case the old hand-off remains: an `oauth_consents` row, a
// "Open Baalda on your computer to finish connecting" page with a
// `<scheme>://oauth-consent?id=…` deep link, the desktop presenting the key,
// held in memory (`holdConsentKeys`) until `rewrapOnIssue` wraps it under
// the connector's new tokens.
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { vaultKeysEnabled } from "../crypto/config.js";
import { decodeVk } from "../crypto/transport.js";
import { verifyVk } from "../crypto/vk-check.js";
import { CONSENT_TTL_MS, hasConsentKeys, holdConsentKeys } from "./oauth-grant-keys.js";
import { orgVaultChecks } from "./token-keys.js";
import { serverHoldsKeys, serverVaultKey } from "../crypto/server-keys.js";

type Queryable = Pick<pg.Pool, "query">;

/** Keyed vaults of the org. A converting (pending) vault is still plaintext:
 *  a new grant there connects as before and is allow-listed and upgraded like
 *  any existing one, so it never waits for a device holding the pending key. */
async function keyedChecks(orgId: string, db: Queryable) {
  return (await orgVaultChecks(orgId, db)).filter((c) => !c.pending);
}

/** Does connecting this vault need the desktop step? */
export async function consentNeedsDesktop(orgId: string, db: Queryable = defaultPool): Promise<boolean> {
  if (!vaultKeysEnabled()) return false;
  const keyed = await keyedChecks(orgId, db);
  if (keyed.length === 0) return false;
  // The server holds every one of these keys: the browser consent finishes on
  // its own, and the connection uses the server's copy on each call.
  return !(await serverHoldsKeys(keyed.map((k) => k.vaultId), db));
}

/** An approved consent whose keys this process still holds, or null. */
export async function readyConsent(
  userId: string,
  clientId: string,
  orgId: string,
  db: Queryable = defaultPool,
): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM oauth_consents
      WHERE user_id = $1 AND client_id = $2 AND organization_id = $3
        AND approved_at IS NOT NULL AND consumed_at IS NULL AND expires_at > now()
      ORDER BY approved_at DESC`,
    [userId, clientId, orgId],
  );
  return rows.find((r) => hasConsentKeys(r.id))?.id ?? null;
}

/** The open (unapproved, unexpired) consent for this triple, or a new one. */
export async function openConsent(
  userId: string,
  clientId: string,
  orgId: string,
  redirectHost: string | null = null,
  db: Queryable = defaultPool,
): Promise<string> {
  // Reused only for the same destination: a consent opened for one site is
  // never shown to the app as another's.
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM oauth_consents
      WHERE user_id = $1 AND client_id = $2 AND organization_id = $3
        AND approved_at IS NULL AND expires_at > now()
        AND redirect_host IS NOT DISTINCT FROM $4
      ORDER BY created_at DESC LIMIT 1`,
    [userId, clientId, orgId, redirectHost],
  );
  if (rows[0]) return rows[0].id;
  const id = randomBytes(18).toString("base64url");
  await db.query(
    `INSERT INTO oauth_consents (id, user_id, client_id, organization_id, expires_at, redirect_host)
     VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5), $6)`,
    [id, userId, clientId, orgId, CONSENT_TTL_MS / 1000, redirectHost],
  );
  return id;
}

export interface ConsentView {
  id: string;
  clientId: string;
  app: string;
  organizationId: string;
  vaultName: string;
  /** The org's note collections (`vaults.id`) the desktop must present keys for. */
  vaultIds: string[];
  approved: boolean;
  /** Where the connector sends people back (its registered redirect hosts).
   *  The display name is chosen by whoever registered the client; the host is
   *  what the desktop prompt shows so a look-alike "Claude" can be told apart. */
  redirectHosts: string[];
}

/** The host a redirect URI points at (lowercase), or its scheme for a URI
 *  with no host (an app's own `scheme:/path`), or null when it is no URL. */
export function redirectHostOf(value: string): string | null {
  try {
    const u = new URL(value.trim());
    return u.host ? u.host.toLowerCase() : u.protocol;
  } catch {
    return null;
  }
}

/** Hosts of a client's registered redirect URIs (comma-separated), deduped.
 *  Never cut short: a list that stopped at five hid a sixth host, the one a
 *  look-alike client really sent the code to. */
export function redirectHostsOf(raw: string | null | undefined): string[] {
  const out: string[] = [];
  for (const part of (raw ?? "").split(",")) {
    const value = part.trim();
    if (!value) continue;
    let label: string;
    try {
      const u = new URL(value);
      label = u.host ? u.host.toLowerCase() : `${u.protocol}`;
    } catch {
      continue;
    }
    if (!out.includes(label)) out.push(label);
  }
  return out;
}

/** A live consent of THIS user, for the desktop's confirm prompt / the page's poll. */
export async function consentFor(id: string, userId: string, db: Queryable = defaultPool): Promise<ConsentView | null> {
  const { rows } = await db.query<{
    id: string;
    client_id: string;
    organization_id: string;
    approved_at: Date | null;
    app: string | null;
    vault_name: string | null;
    vault_ids: string[] | null;
    redirect_urls: string | null;
    redirect_host: string | null;
  }>(
    `SELECT c.id, c.client_id, c.organization_id, c.approved_at, a.name AS app, o.name AS vault_name,
            a."redirectUrls" AS redirect_urls, c.redirect_host,
            (SELECT array_agg(v.id ORDER BY v.id) FROM vaults v WHERE v.organization_id = c.organization_id) AS vault_ids
       FROM oauth_consents c
       LEFT JOIN "oauthApplication" a ON a."clientId" = c.client_id
       LEFT JOIN organization o ON o.id = c.organization_id
      WHERE c.id = $1 AND c.user_id = $2 AND c.consumed_at IS NULL AND c.expires_at > now()`,
    [id, userId],
  );
  const r = rows[0];
  // Approved but the keys are gone (server restarted): nothing can finish it,
  // so it reads as expired and the page tells the person to start again.
  if (!r || (r.approved_at && !hasConsentKeys(r.id))) return null;
  return {
    id: r.id,
    clientId: r.client_id,
    app: r.app?.trim() || "An application",
    organizationId: r.organization_id,
    vaultName: r.vault_name ?? "",
    vaultIds: r.vault_ids ?? [],
    approved: !!r.approved_at && hasConsentKeys(r.id),
    // Where THIS consent's code goes; a consent from before that was recorded
    // shows every host the client registered.
    redirectHosts: r.redirect_host ? [r.redirect_host] : redirectHostsOf(r.redirect_urls),
  };
}

export type CompleteResult = { ok: true } | { ok: false; status: 404 | 409; code: string };

/**
 * The desktop finishes a consent: every keyed vault of the org
 * must be covered by a presented key that verifies (`X-Baalda-VK`: one bare
 * base64 key, or `vaultId=<b64>` pairs) or by the server's own copy (a
 * desktop sends none for a vault the server holds). Nothing is stored unless
 * every vault is covered.
 */
export async function completeConsent(
  id: string,
  userId: string,
  vkHeader: string | undefined,
  db: Queryable = defaultPool,
): Promise<CompleteResult> {
  const view = await consentFor(id, userId, db);
  if (!view) return { ok: false, status: 404, code: "not_found" };
  const checks = await keyedChecks(view.organizationId, db);
  const offered: Array<{ vaultId: string | null; key: Buffer }> = [];
  for (const part of (vkHeader ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=", 1);
    const named = eq > 0 && !/^[A-Za-z0-9+/_-]+={1,2}$/.test(part);
    const key = decodeVk(named ? part.slice(eq + 1) : part);
    if (key) offered.push({ vaultId: named ? part.slice(0, eq) : null, key });
  }
  const keys: Array<{ vaultId: string; key: Buffer; generation: number }> = [];
  const ownCopies: Buffer[] = [];
  for (const v of checks) {
    const hit = offered.find((o) => (o.vaultId === null || o.vaultId === v.vaultId) && verifyVk(o.key, v.vaultId, v.check));
    if (hit) {
      keys.push({ vaultId: v.vaultId, key: hit.key, generation: v.generation });
      continue;
    }
    const held = await serverVaultKey(v.vaultId, db, { hold: false });
    if (held && held.generation === v.generation) {
      ownCopies.push(held.key);
      keys.push({ vaultId: v.vaultId, key: held.key, generation: v.generation });
      continue;
    }
    held?.key.fill(0);
    for (const o of offered) o.key.fill(0);
    for (const k of ownCopies) k.fill(0);
    return { ok: false, status: 409, code: "key_required" };
  }
  holdConsentKeys(id, keys); // copies
  for (const o of offered) o.key.fill(0);
  for (const k of ownCopies) k.fill(0);
  await db.query("UPDATE oauth_consents SET approved_at = now() WHERE id = $1 AND user_id = $2", [id, userId]);
  return { ok: true };
}
