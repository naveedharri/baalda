// SPDX-License-Identifier: Apache-2.0
import { pool } from "../db/pool.js";
import { folderShown, folderVisibility } from "../permissions/vault-docs.js";

type Pin = { kind?: unknown; path?: unknown };

/**
 * The shared look as one person may see it: a pinned folder is stored by its
 * path, so one they can't see is left out. Owners and admins get all of it
 * (they choose the pins, and what they save must not lose any).
 */
export async function appearanceFor(
  userId: string,
  orgId: string,
  role: string | null,
  settings: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const pins = settings.pinnedItems;
  if (role === "owner" || role === "admin" || !Array.isArray(pins)) return settings;
  const paths = (pins as Pin[]).filter((p) => p?.kind === "folder").map((p) => String(p.path));
  if (paths.length === 0) return settings;
  const { rows } = await pool.query<{ id: string; vault_id: string; path: string }>(
    `SELECT f.id, f.vault_id, p.path
       FROM unnest($2::text[]) AS p(path)
       JOIN vaults v ON v.organization_id = $1
       JOIN folders f ON f.vault_id = v.id AND vault_path_key(f.path) = vault_path_key(p.path)`,
    [orgId, paths],
  );
  const shown = new Set<string>();
  for (const vaultId of new Set(rows.map((r) => r.vault_id))) {
    const visible = await folderVisibility(userId, vaultId);
    if (!visible) continue;
    for (const r of rows) if (r.vault_id === vaultId && folderShown(visible, r.id)) shown.add(r.path);
  }
  return {
    ...settings,
    pinnedItems: (pins as Pin[]).filter((p) => p?.kind !== "folder" || shown.has(String(p.path))),
  };
}
