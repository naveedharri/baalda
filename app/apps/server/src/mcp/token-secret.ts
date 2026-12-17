// SPDX-License-Identifier: Apache-2.0
//
// The token itself, kept so it can be copied again later: by the person it
// belongs to, and for an agent's token by the vault's owners and admins. It
// is sealed with the key of the org's first keyed vault, which the server
// holds; where the server holds no key, nothing is kept and the token is
// shown only once, as before.
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { aadFor, generationOf, open, seal } from "../crypto/envelope.js";
import { serverVaultKey } from "../crypto/server-keys.js";

type Queryable = Pick<pg.Pool, "query">;

export const TOKEN_COPY_FEATURE = "token-copy";

const TABLE = "mcp_tokens";
const COLUMN = "secret";

async function sealingVault(orgId: string, db: Queryable): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM vaults WHERE organization_id = $1 AND vk_check IS NOT NULL
      ORDER BY created_at, id LIMIT 1`,
    [orgId],
  );
  return rows[0]?.id ?? null;
}

/**
 * Keep a freshly minted token so it can be copied again. `offered` are keys
 * the minting request presented (used before the server's own copy). Returns
 * whether it was kept; never throws (a token that can't be kept still works).
 */
export async function keepTokenSecret(
  tokenId: string,
  orgId: string,
  token: string,
  db: Queryable = defaultPool,
  offered: ReadonlyArray<{ vaultId: string; key: Buffer; generation: number }> = [],
): Promise<boolean> {
  let own: Buffer | null = null;
  try {
    const vaultId = await sealingVault(orgId, db);
    if (!vaultId) return false;
    let held: { key: Buffer; generation: number } | undefined = offered.find((k) => k.vaultId === vaultId);
    if (!held) {
      const s = await serverVaultKey(vaultId, db);
      if (!s) return false;
      own = s.key;
      held = s;
    }
    const sealed = seal(held.key, aadFor(TABLE, COLUMN, vaultId, tokenId), Buffer.from(token, "utf8"), held.generation);
    const { rowCount } = await db.query(
      "UPDATE mcp_tokens SET secret_enc = $2, secret_vault_id = $3 WHERE id = $1",
      [tokenId, sealed, vaultId],
    );
    return (rowCount ?? 0) > 0;
  } catch (e) {
    console.warn(`[mcp] token ${tokenId} could not be kept for copying: ${(e as Error).message}`);
    return false;
  } finally {
    own?.fill(0);
  }
}

export type SecretLookup = { token: string } | { missing: "token" } | { missing: "secret" };

/**
 * A token to copy again, when it belongs to `userId` in `orgId`.
 * `missing: "token"` = no such token there; `missing: "secret"` = it was
 * made before tokens were kept, or its key can no longer open it.
 */
export async function readTokenSecret(
  tokenId: string,
  userId: string,
  orgId: string,
  db: Queryable = defaultPool,
): Promise<SecretLookup> {
  const { rows } = await db.query<{ secret_enc: Buffer | null; secret_vault_id: string | null }>(
    "SELECT secret_enc, secret_vault_id FROM mcp_tokens WHERE id = $1 AND user_id = $2 AND organization_id = $3",
    [tokenId, userId, orgId],
  );
  const row = rows[0];
  if (!row) return { missing: "token" };
  if (!row.secret_enc || !row.secret_vault_id) return { missing: "secret" };
  const held = await serverVaultKey(row.secret_vault_id, db);
  if (!held) return { missing: "secret" };
  try {
    if (generationOf(row.secret_enc) !== held.generation) return { missing: "secret" };
    const plain = open(held.key, aadFor(TABLE, COLUMN, row.secret_vault_id, tokenId), row.secret_enc);
    return { token: plain.toString("utf8") };
  } catch {
    return { missing: "secret" };
  } finally {
    held.key.fill(0);
  }
}
