// SPDX-License-Identifier: Apache-2.0
//
// Sign-in tokens are kept as hashes, like MCP and connector tokens: a copy of
// the database opens nobody's account. Better Auth writes and looks sessions up
// through one database adapter, so the change is made there: a new row stores
// `h1.<sha256 hex>`, a lookup by token matches that or a row from before (the
// token itself), and what comes back carries the token the caller presented. A
// stored value is never accepted as a token.
//
// Rows from before are converted a while after start (`hashOldSessions`), once
// no older process that reads only plain tokens is still finishing up.
import { createHash } from "node:crypto";
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";

const PREFIX = "h1.";
const MODEL = "session";

export const storedSessionToken = (token: string): string =>
  PREFIX + createHash("sha256").update(token, "utf8").digest("hex");

interface Where {
  field: string;
  value: unknown;
  operator?: string;
  connector?: string;
}
type Row = Record<string, unknown>;
type Args = { model: string; where?: Where[]; data?: Row; update?: Row };
type Method = (args: Args) => Promise<unknown>;

/** The lookup as stored, and the plain tokens it was asked with. */
function lookup(where: Where[] | undefined): { where: Where[] | undefined; asked: Map<string, string> } {
  const asked = new Map<string, string>();
  const out = where?.map((w) => {
    if (w.field !== "token") return w;
    const op = w.operator ?? "eq";
    if (op !== "eq" && op !== "in") throw new Error(`sessions can't be looked up by token with ${op}`);
    const stored: string[] = [];
    for (const v of Array.isArray(w.value) ? w.value : [w.value]) {
      const token = String(v);
      const hash = storedSessionToken(token);
      asked.set(hash, token);
      stored.push(hash);
      if (!token.startsWith(PREFIX)) {
        asked.set(token, token);
        stored.push(token);
      }
    }
    return { ...w, operator: "in", value: stored };
  });
  return { where: out, asked };
}

function giveBack(result: unknown, asked: Map<string, string>): unknown {
  if (Array.isArray(result)) return result.map((r) => giveBack(r, asked));
  if (!result || typeof result !== "object") return result;
  const row = result as Row;
  const token = typeof row.token === "string" ? asked.get(row.token) : undefined;
  return token === undefined ? result : { ...row, token };
}

const LOOKUPS = ["findOne", "findMany", "count", "update", "updateMany", "delete", "deleteMany", "consumeOne"] as const;

/** Make an adapter keep session tokens hashed (changes it in place). */
export function hashSessionTokens(adapter: Record<string, unknown>): void {
  for (const name of LOOKUPS) {
    const original = adapter[name] as Method | undefined;
    if (typeof original !== "function") continue;
    adapter[name] = async (args: Args) => {
      if (args.model !== MODEL) return original.call(adapter, args);
      const { where, asked } = lookup(args.where);
      const next: Args = { ...args, ...(where ? { where } : {}) };
      if (typeof args.update?.token === "string") {
        const hash = storedSessionToken(args.update.token);
        asked.set(hash, args.update.token);
        next.update = { ...args.update, token: hash };
      }
      return giveBack(await original.call(adapter, next), asked);
    };
  }
  const create = adapter.create as Method;
  adapter.create = async (args: Args) => {
    if (args.model !== MODEL || typeof args.data?.token !== "string") return create.call(adapter, args);
    const token = args.data.token;
    const hash = storedSessionToken(token);
    return giveBack(await create.call(adapter, { ...args, data: { ...args.data, token: hash } }), new Map([[hash, token]]));
  };
  const transaction = adapter.transaction as ((cb: (trx: Record<string, unknown>) => unknown) => Promise<unknown>) | undefined;
  if (typeof transaction === "function") {
    adapter.transaction = (cb: (trx: Record<string, unknown>) => unknown) =>
      transaction.call(adapter, (trx) => {
        // An adapter without transactions hands itself back, already changed.
        if (trx !== adapter) hashSessionTokens(trx);
        return cb(trx);
      });
  }
}

/** The Better Auth plugin that puts this in place. */
export const hashedSessions = () => ({
  id: "hashed-sessions" as const,
  init: (ctx: { adapter: unknown }) => {
    hashSessionTokens(ctx.adapter as Record<string, unknown>);
  },
});

/** How long after start old rows are converted (a stopping process has gone). */
export const HASH_OLD_SESSIONS_AFTER_MS = 10 * 60_000;

/** Convert rows from before. They keep working all along. */
export async function hashOldSessions(db: Pick<pg.Pool, "query"> = defaultPool): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE session SET token = $1 || encode(sha256(convert_to(token, 'UTF8')), 'hex') WHERE left(token, 3) <> $1`,
    [PREFIX],
  );
  return rowCount ?? 0;
}
