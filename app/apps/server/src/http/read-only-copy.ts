import type { Context, MiddlewareHandler } from "hono";
import { routeKey } from "./token-sync.js";

/**
 * A read-only copy (#435, `baalda sync --mode mirror`): a request that says
 * `X-Baalda-Read-Only: 1` changes nothing on the server. The command line
 * sends it on every request of such a run; the server, not the program, is
 * the judge. It can only take rights away, never add any.
 *
 * Reads go through, and so do the few POST routes that only read (socket
 * tokens, which are then minted read-only, the first download, access and
 * membership checks). Everything else is refused with the codes the sync code
 * already treats as "view-only here": a create with `no_write_access` (the
 * new file stays on that computer), anything else with `no_edit_permission`
 * (the change is put back).
 */

export const READ_ONLY_HEADER = "x-baalda-read-only";
export const READ_ONLY_COPY_FEATURE = "read-only-copy";

/** Did this request ask to change nothing? Any value but "0" counts. */
export function wantsReadOnly(c: Context): boolean {
  const v = c.req.header(READ_ONLY_HEADER);
  return v !== undefined && v.trim() !== "" && v.trim() !== "0";
}

/** POST routes that only read. */
export const READ_ONLY_POSTS: ReadonlySet<string> = new Set([
  "POST /api/vault-sync-token",
  "POST /api/sync-token",
  "POST /api/vaults/:vaultId/bootstrap",
  "POST /api/vaults/:vaultId/access-check",
  // Its download addresses only read; the steps that write are refused on
  // their own routes, which each one goes through.
  "POST /api/vaults/:vaultId/blobs/batch",
  "POST /api/vaults/:vaultId/blobs/texts",
  "POST /api/orgs/membership-check",
  // Asks whether the server holds the vault's key (no key is sent).
  "POST /api/vaults/:vaultId/keys/deposit",
  // Names this sign-in's computer in the person's list.
  "POST /api/me/computers/seen",
]);

/** Routes that make something new: refused as "may not create here". */
const CREATES: ReadonlySet<string> = new Set([
  "POST /api/vaults",
  "POST /api/folders",
  "POST /api/notes",
  "POST /api/files",
  "POST /api/vaults/:vaultId/folders/batch",
  "POST /api/vaults/:vaultId/notes/batch",
  "POST /api/vaults/:vaultId/files/batch",
  "POST /api/vaults/:vaultId/blobs/intent",
]);

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function readOnlyCopy(): MiddlewareHandler {
  return async (c, next) => {
    if (!wantsReadOnly(c) || READ_METHODS.has(c.req.method)) return next();
    const key = routeKey(c);
    if (key && READ_ONLY_POSTS.has(key)) return next();
    const create = key != null && CREATES.has(key);
    return c.json(
      {
        error: "This is a read-only copy: nothing is changed on the server.",
        code: create ? "no_write_access" : "no_edit_permission",
      },
      403,
    );
  };
}
