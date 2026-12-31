// SPDX-License-Identifier: Apache-2.0
//
// Which vault a call acts in, for a connection that reaches several.
//
// Everything below this file knows one vault per call (`McpAuth.organizationId`)
// and checks it on every item, so a connection to several vaults is settled
// here, once, before a tool runs: the vault the call names, else the one its
// item is in. Never guessed: with neither, the call is refused with the choices.
// An item outside the connection's vaults answers like one that doesn't exist.
import { pool } from "../db/pool.js";
import { McpToolError, whoami, type McpContext } from "./service.js";
import type { McpAuth } from "./tokens.js";
import type { McpTool } from "./tools.js";

type Args = Record<string, unknown>;
type Collection = { id: string; name: string; organization_id: string; org_name: string };

/** Arguments that name an item, the one a tool is about first. */
const ITEM_KEYS = ["docId", "fileId", "folderId", "resourceId", "groupId", "parentId"] as const;
/** A tool that needs one of these is about that item, not about a vault. */
const ITEM_REQUIRED: ReadonlySet<string> = new Set(["docId", "fileId", "folderId", "resourceId", "resources"]);

/** The connection's vaults: every one of them, or its only one. */
export function vaultsOf(auth: McpAuth): readonly string[] {
  return auth.organizationIds ?? [auth.organizationId];
}

/** The same call, acting in one of the connection's vaults and no other. */
function actingIn(ctx: McpContext, organizationId: string): McpContext {
  const { organizationIds: _all, ...auth } = ctx.auth;
  return { ...ctx, auth: { ...auth, organizationId } };
}

async function collections(orgs: readonly string[]): Promise<Collection[]> {
  const { rows } = await pool.query<Collection>(
    `SELECT v.id, v.name, v.organization_id, o.name AS org_name
       FROM vaults v JOIN organization o ON o.id = v.organization_id
      WHERE v.organization_id = ANY ($1::text[])`,
    [orgs],
  );
  const at = new Map(orgs.map((id, i) => [id, i]));
  return rows.sort((a, b) => at.get(a.organization_id)! - at.get(b.organization_id)!);
}

const choices = (all: Collection[]): string =>
  all.map((v) => `${v.id} (${v.name === v.org_name ? v.name : `${v.org_name}: ${v.name}`})`).join(", ");

function whichVault(all: Collection[]): McpToolError {
  return new McpToolError(
    `This connection reaches several vaults. Say which one with vaultId: ${choices(all)}`,
    "vault_required",
  );
}

/** The collections `vaultId` names: by id, by the vault's own id, else by name. */
function named(all: Collection[], vaultId: string): Collection[] {
  const byId = all.filter((v) => v.id === vaultId);
  if (byId.length > 0) return byId;
  const byOrg = all.filter((v) => v.organization_id === vaultId);
  if (byOrg.length > 0) return byOrg;
  const said = vaultId.trim().toLowerCase();
  const byName = all.filter((v) => v.name.trim().toLowerCase() === said);
  return byName.length > 0 ? byName : all.filter((v) => v.org_name.trim().toLowerCase() === said);
}

function itemIds(args: Args): string[] {
  const ids: unknown[] = ITEM_KEYS.map((k) => args[k]);
  if (Array.isArray(args.resources)) ids.push(...args.resources.map((r) => (r as Args | null)?.resourceId));
  const audience = args.audience as Args | null | undefined;
  if (audience && typeof audience === "object") ids.push(audience.groupId);
  return ids.filter((id): id is string => typeof id === "string" && id.length > 0);
}

/** The vault the first of these items is in, among the connection's own. */
async function vaultOfItems(ids: string[], orgs: readonly string[]): Promise<string | null> {
  if (ids.length === 0) return null;
  const { rows } = await pool.query<{ id: string; organization_id: string }>(
    `SELECT x.id, v.organization_id FROM (
        SELECT id, vault_id FROM notes WHERE id = ANY ($1::text[])
        UNION ALL SELECT id, vault_id FROM folders WHERE id = ANY ($1::text[])
        UNION ALL SELECT id, vault_id FROM files WHERE id = ANY ($1::text[])
        UNION ALL SELECT id, vault_id FROM folder_tombstones WHERE id = ANY ($1::text[])
        UNION ALL SELECT id, vault_id FROM file_tombstones WHERE id = ANY ($1::text[])
      ) x JOIN vaults v ON v.id = x.vault_id
      WHERE v.organization_id = ANY ($2::text[])
     UNION ALL SELECT id, organization_id FROM vaults WHERE id = ANY ($1::text[]) AND organization_id = ANY ($2::text[])
     UNION ALL SELECT id, organization_id FROM access_groups WHERE id = ANY ($1::text[]) AND organization_id = ANY ($2::text[])`,
    [ids, orgs],
  );
  const orgOf = new Map(rows.map((r) => [r.id, r.organization_id]));
  for (const id of ids) {
    const org = orgOf.get(id) ?? (orgs.includes(id) ? id : undefined);
    if (org) return org;
  }
  return null;
}

/**
 * Settle which vault a tool call acts in. A connection with one vault passes
 * through untouched.
 */
export async function scopeCall(
  ctx: McpContext,
  tool: McpTool,
  args: Args,
): Promise<{ ctx: McpContext; args: Args }> {
  const orgs = ctx.auth.organizationIds;
  if (!orgs) return { ctx, args };

  const asked = args.vaultId;
  if (asked !== undefined && asked !== null && asked !== "") {
    if (typeof asked !== "string") throw new McpToolError("Argument vaultId must be a string", "invalid_argument");
    const all = await collections(orgs);
    const hits = named(all, asked);
    if (hits.length === 0) {
      throw new McpToolError(
        `Unknown vault, or it is outside the scope of this token: ${asked}. Use a vaultId from list_vaults: ${choices(all)}`,
        "not_found",
      );
    }
    if (new Set(hits.map((v) => v.organization_id)).size > 1) throw whichVault(all);
    return {
      ctx: actingIn(ctx, hits[0].organization_id),
      args: hits.length === 1 ? { ...args, vaultId: hits[0].id } : args,
    };
  }

  const org = await vaultOfItems(itemIds(args), orgs);
  if (org) return { ctx: actingIn(ctx, org), args };
  const required = (tool.inputSchema as { required?: string[] }).required ?? [];
  // Nothing of the connection's: the tool itself says so, the same for an item
  // in another vault as for one that was never there.
  if (required.some((k) => ITEM_REQUIRED.has(k))) return { ctx: actingIn(ctx, orgs[0]), args };
  throw whichVault(await collections(orgs));
}

/** `list_vaults` and `whoami` answer for all of the connection's vaults. */
export const ACROSS_VAULTS: Readonly<Record<string, (ctx: McpContext) => Promise<unknown>>> = {
  list_vaults: async (ctx) => {
    const all = await collections(vaultsOf(ctx.auth));
    return all.map((v) => ({ vaultId: v.id, name: v.name, vault: v.org_name }));
  },
  whoami: async (ctx) => {
    const each = [];
    for (const org of vaultsOf(ctx.auth)) each.push(await whoami(actingIn(ctx, org)));
    const { vault: _v, role: _r, rules: _u, ...me } = each[0];
    return { ...me, vaults: each.map(({ vault, role, rules }) => ({ ...vault, role, rules })) };
  },
};
