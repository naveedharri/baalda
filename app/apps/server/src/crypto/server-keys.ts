// SPDX-License-Identifier: Apache-2.0
//
// Server-held vault keys (decided 2026-12-12). Each vault key is kept wrapped
// under the server's master key (`vault_server_keys`, master-key.ts), so the
// server opens a keyed vault's rows by itself: no computer has to bring the
// key, approve another computer or wait for a teammate, and MCP connections,
// public links and background work need nobody online. The vault key is the
// SAME one members' devices held, so no sealed row is re-encrypted.
//
// How the server first gets an existing vault's key:
// - Any verified key that reaches it (a request's `X-Baalda-VK`, a socket, a
//   vault channel hello, an MCP or OAuth token's own wrap, keys/init) passes
//   through the key cache; its acquire event deposits a wrap here.
// - A desktop hands over the keys it still holds (`keys/deposit`).
// - The owner's offline recovery copies, once (scripts/key-recovery.ts
//   `import-all`, through the admin route).
// A key is stored only after it opens the vault's `vk_check`: a wrong key is
// never kept.
//
// While some keyed vault still lacks a server copy, `/health` keeps listing
// `vault-keys`, so older desktops keep presenting their keys (and depositing
// them). Once every keyed vault has one, it stops: older desktops then behave
// as on a server without vault keys and simply sync, and the server keys new
// and unkeyed vaults itself (`keyVaultOnServer`).
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { vaultKeysEnabled } from "./config.js";
import { aadFor, KEY_BYTES, open, seal } from "./envelope.js";
import { vaultKeyCache } from "./key-cache.js";
import { forgetSupersededStoredKey, currentMasterKey, knownMasterFingerprints, masterKeyFor } from "./master-key.js";
import { loadVkCheck } from "./transport.js";
import { makeVkCheck, verifyVk } from "./vk-check.js";
import { conversionFlagOn, vaultHasKeyMaterial } from "./conversion.js";

type Queryable = Pick<pg.Pool, "query">;
type ClientSource = Queryable & { connect: () => Promise<pg.PoolClient> };

export const SERVER_KEYS_FEATURE = "server-keys";
const TABLE = "vault_server_keys";
const COLUMN = "wrapped";

export interface HeldKey {
  key: Buffer;
  generation: number;
}

/** Vault keys on and a master key settled at boot. */
export function serverKeysOn(): boolean {
  try {
    return vaultKeysEnabled() && currentMasterKey() !== null;
  } catch {
    return false;
  }
}

function aad(vaultId: string, generation: number): Buffer {
  return aadFor(TABLE, COLUMN, vaultId, String(generation));
}

/** `vk` wrapped under the current master key, bound to this vault and generation. */
export function wrapForServer(vk: Buffer, vaultId: string, generation: number): { wrapped: Buffer; fingerprint: string } {
  const m = currentMasterKey();
  if (!m) throw new Error("server-keys: no master key");
  return { wrapped: seal(m.key, aad(vaultId, generation), vk), fingerprint: m.fingerprint };
}

/** The vault key a wrap holds, or null (unknown master key, moved or altered wrap). */
export function unwrapServer(wrapped: Buffer, fingerprint: string, vaultId: string, generation: number): Buffer | null {
  const master = masterKeyFor(fingerprint);
  if (!master) return null;
  try {
    const vk = open(master, aad(vaultId, generation), wrapped);
    if (vk.length === KEY_BYTES) return vk;
    vk.fill(0);
    return null;
  } catch {
    return null;
  }
}

/** Deposits made this process lifetime: a busy vault costs one query, not one per request. */
const deposited = new Set<string>();

export type DepositResult = "stored" | "held" | "refused" | "off";

/**
 * Keep `vk` (generation `generation`) for `vaultId`, wrapped under the
 * master key. Only a key that opens the vault's current `vk_check` is kept.
 * An existing row is replaced only when no known master key opens it.
 * "held": the server already had it. Never throws.
 */
export async function depositServerKey(
  vaultId: string,
  vk: Buffer,
  generation: number,
  db: Queryable = defaultPool,
): Promise<DepositResult> {
  if (!serverKeysOn()) return "off";
  try {
    const state = await loadVkCheck(vaultId, db);
    if (!state || state.generation !== generation || !verifyVk(vk, vaultId, state.vkCheck)) return "refused";
    const { wrapped, fingerprint } = wrapForServer(vk, vaultId, generation);
    const memo = `${vaultId}|${generation}|${fingerprint}`;
    if (deposited.has(memo)) return "held";
    const { rowCount } = await db.query(
      `INSERT INTO vault_server_keys (vault_id, generation, master_fp, wrapped) VALUES ($1, $2, $3, $4)
       ON CONFLICT (vault_id, generation) DO UPDATE
         SET master_fp = EXCLUDED.master_fp, wrapped = EXCLUDED.wrapped, created_at = now()
       WHERE NOT (vault_server_keys.master_fp = ANY($5::text[]))`,
      [vaultId, generation, fingerprint, wrapped, knownMasterFingerprints()],
    );
    deposited.add(memo);
    if ((rowCount ?? 0) > 0) {
      lacking = null; // the advertised features may change now
      return "stored";
    }
    return "held";
  } catch (err) {
    console.error(`[server-keys] deposit for vault ${vaultId} failed: ${(err as Error).message}`);
    return "refused";
  }
}

/** The key cache just received a verified key for `vaultId`: keep a server copy. */
async function depositFromCache(vaultId: string, db: Queryable = defaultPool): Promise<void> {
  const held = vaultKeyCache.get(vaultId);
  if (!held) return;
  try {
    await depositServerKey(vaultId, held.key, held.generation, db);
  } finally {
    held.key.fill(0);
  }
}

/**
 * The key for `vaultId` at its current generation, from the cache or the
 * server's wrap; null when the vault is unkeyed or the server has no copy yet.
 * The caller owns (and zeroes) the returned copy. `hold` (default on) keeps
 * the vault keyed for background work for a while, as a request with its own
 * key would; read-only public views pass false.
 */
export async function serverVaultKey(
  vaultId: string,
  db: Queryable = defaultPool,
  opts: { hold?: boolean; state?: { vkCheck: Buffer; generation: number } | null } = {},
): Promise<HeldKey | null> {
  if (!serverKeysOn()) return null;
  const state = opts.state === undefined ? await loadVkCheck(vaultId, db) : opts.state;
  if (!state || state.vkCheck.length === 0) return null;
  const cached = vaultKeyCache.get(vaultId);
  if (cached) {
    if (cached.generation === state.generation && verifyVk(cached.key, vaultId, state.vkCheck)) {
      if (opts.hold !== false) vaultKeyCache.holdForRequest(vaultId, cached.key, cached.generation);
      return cached;
    }
    cached.key.fill(0);
  }
  const { rows } = await db.query<{ wrapped: Buffer; master_fp: string }>(
    "SELECT wrapped, master_fp FROM vault_server_keys WHERE vault_id = $1 AND generation = $2",
    [vaultId, state.generation],
  );
  const row = rows[0];
  if (!row) return null;
  const vk = unwrapServer(row.wrapped, row.master_fp, vaultId, state.generation);
  if (!vk) return null;
  if (!verifyVk(vk, vaultId, state.vkCheck)) {
    vk.fill(0);
    console.error(`[server-keys] the stored key of vault ${vaultId} does not open its check`);
    return null;
  }
  if (opts.hold !== false) vaultKeyCache.holdForRequest(vaultId, vk, state.generation);
  return { key: vk, generation: state.generation };
}

/** Whether the server holds the current key of every one of `vaultIds` that is keyed. */
export async function serverHoldsKeys(vaultIds: string[], db: Queryable = defaultPool): Promise<boolean> {
  if (!serverKeysOn()) return false;
  if (vaultIds.length === 0) return true;
  const { rows } = await db.query<{ missing: number }>(
    `SELECT count(*)::int AS missing FROM vaults v
      WHERE v.id = ANY($1::text[]) AND v.vk_check IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM vault_server_keys k
                         WHERE k.vault_id = v.id AND k.generation = coalesce(v.key_generation, 1)
                           AND k.master_fp = ANY($2::text[]))`,
    [vaultIds, knownMasterFingerprints()],
  );
  return (rows[0]?.missing ?? 1) === 0;
}

// ── which mode the server shows desktops ───────────────────────────────────

const LACKING_TTL_MS = 60_000;
let lacking: { at: number; value: boolean } | null = null;
let lackingRefresh: Promise<void> | null = null;

/** Recount whether some keyed vault (of a live org) lacks a server copy. */
export async function refreshKeyCoverage(db: Queryable = defaultPool): Promise<boolean> {
  const { rows } = await db.query<{ lacking: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM vaults v JOIN organization o ON o.id = v.organization_id
        WHERE v.vk_check IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM vault_server_keys k
                           WHERE k.vault_id = v.id AND k.generation = coalesce(v.key_generation, 1)
                             AND k.master_fp = ANY($1::text[]))) AS lacking`,
    [knownMasterFingerprints()],
  );
  const value = rows[0]?.lacking === true;
  lacking = { at: Date.now(), value };
  return value;
}

function clientModeForcedOff(): boolean {
  return (process.env.CLIENT_HELD_VAULT_KEYS ?? "").trim().toLowerCase() === "off";
}

/**
 * Should `/health` still list `vault-keys` (the client-held protocol older
 * desktops follow)? Yes while vault keys are on and either the server holds no
 * master key or some keyed vault has no server copy yet (so their devices keep
 * presenting, and depositing, their keys). `CLIENT_HELD_VAULT_KEYS=off` ends
 * it regardless. Answers from a count at most a minute old; unknown = yes.
 */
export function clientHeldKeysAdvertised(db: Queryable = defaultPool): boolean {
  if (!vaultKeysEnabled()) return false;
  if (!serverKeysOn()) return true;
  if (clientModeForcedOff()) return false;
  if ((!lacking || Date.now() - lacking.at > LACKING_TTL_MS) && !lackingRefresh) {
    lackingRefresh = refreshKeyCoverage(db)
      .then(() => undefined)
      .catch((err) => console.error("[server-keys] coverage count failed:", (err as Error).message))
      .finally(() => {
        lackingRefresh = null;
      });
  }
  return lacking?.value ?? true;
}

/** May the server key a vault itself (new vaults, unkeyed vaults)? Only once
 *  older desktops no longer follow the client-held protocol: a vault keyed
 *  here has no wrap for them, and they would wait for one. */
export function serverKeyingAllowed(db: Queryable = defaultPool): boolean {
  return serverKeysOn() && !clientHeldKeysAdvertised(db);
}

// ── keying a vault on the server ───────────────────────────────────────────

export type ServerKeyingResult = "keyed" | "already" | "not-requested" | "key-material" | "off" | "unknown";

/**
 * Give an unkeyed vault a key here: a fresh key, its `vk_check`, generation
 * 1 and the server's wrap, in one transaction under the vault row lock (the
 * same rules as keys/init: never a vault nobody asked to encrypt, never over
 * leftover key material). The existing background pass then seals its older
 * rows. Never throws.
 */
export async function keyVaultOnServer(vaultId: string, db: ClientSource = defaultPool): Promise<ServerKeyingResult> {
  if (!serverKeyingAllowed(db)) return "off";
  const vk = randomBytes(KEY_BYTES);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ vk_check: Buffer | null; encryption_requested_at: Date | null }>(
      "SELECT vk_check, encryption_requested_at FROM vaults WHERE id = $1 FOR UPDATE",
      [vaultId],
    );
    const v = rows[0];
    const answer = async (r: ServerKeyingResult) => {
      await client.query("ROLLBACK");
      return r;
    };
    if (!v) return await answer("unknown");
    if (v.vk_check) return await answer("already");
    if (!v.encryption_requested_at && !conversionFlagOn()) return await answer("not-requested");
    if (await vaultHasKeyMaterial(vaultId, client)) return await answer("key-material");
    const check = makeVkCheck(vk, vaultId, 1);
    const { wrapped, fingerprint } = wrapForServer(vk, vaultId, 1);
    await client.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, check]);
    await client.query(
      `INSERT INTO vault_server_keys (vault_id, generation, master_fp, wrapped) VALUES ($1, 1, $2, $3)
       ON CONFLICT (vault_id, generation) DO UPDATE SET master_fp = EXCLUDED.master_fp, wrapped = EXCLUDED.wrapped`,
      [vaultId, fingerprint, wrapped],
    );
    await client.query(
      `INSERT INTO vault_crypto_state (vault_id, phase, generation) VALUES ($1, 'keyed', 1)
       ON CONFLICT (vault_id) DO UPDATE SET phase = 'keyed', generation = 1, updated_at = now()`,
      [vaultId],
    );
    await client.query("DELETE FROM vault_pending_keys WHERE vault_id = $1", [vaultId]);
    await client.query("DELETE FROM vault_pending_key_shares WHERE vault_id = $1", [vaultId]);
    await client.query("COMMIT");
    // Seal the older rows and index from now on (the acquire event books it).
    vaultKeyCache.holdForRequest(vaultId, vk, 1);
    return "keyed";
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(`[server-keys] keying vault ${vaultId} failed: ${(err as Error).message}`);
    return "unknown";
  } finally {
    client.release();
    vk.fill(0);
  }
}

/** Least time between two keying attempts of one vault. */
export const KEYING_RETRY_MS = 10 * 60_000;
const keyingTried = new Map<string, number>();
const keyingQueue: string[] = [];
let keyingRunning = false;

/**
 * Something used an unkeyed vault: key it on the server soon, one vault at a
 * time across the process (a vault's first sealing pass reads its whole
 * history, so many at once would compete for memory). Cheap when not allowed.
 */
export function keyVaultSoon(vaultId: string, db: ClientSource = defaultPool): void {
  if (!serverKeyingAllowed(db)) return;
  const at = keyingTried.get(vaultId);
  if (at !== undefined && Date.now() - at < KEYING_RETRY_MS) return;
  keyingTried.set(vaultId, Date.now());
  if (keyingTried.size > 50_000) keyingTried.clear();
  if (!keyingQueue.includes(vaultId)) keyingQueue.push(vaultId);
  void drainKeying(db);
}

async function drainKeying(db: ClientSource): Promise<void> {
  if (keyingRunning) return;
  keyingRunning = true;
  try {
    for (let id = keyingQueue.shift(); id !== undefined; id = keyingQueue.shift()) {
      const r = await keyVaultOnServer(id, db);
      if (r === "keyed") console.info(`[server-keys] vault ${id} keyed on the server`);
    }
  } finally {
    keyingRunning = false;
  }
}

/** Resolves once no keying is queued or running (tests). */
export async function keyingIdle(): Promise<void> {
  while (keyingRunning || keyingQueue.length > 0) await new Promise((r) => setTimeout(r, 10));
}

// ── master key rotation ────────────────────────────────────────────────────

/** Move every wrap made under a previous master key to the current one. */
export async function rewrapUnderCurrent(db: Queryable = defaultPool): Promise<{ moved: number; unreadable: number }> {
  const m = currentMasterKey();
  if (!m) return { moved: 0, unreadable: 0 };
  const { rows } = await db.query<{ vault_id: string; generation: number; master_fp: string; wrapped: Buffer }>(
    "SELECT vault_id, generation, master_fp, wrapped FROM vault_server_keys WHERE master_fp <> $1",
    [m.fingerprint],
  );
  let moved = 0;
  let unreadable = 0;
  for (const r of rows) {
    const vk = unwrapServer(r.wrapped, r.master_fp, r.vault_id, r.generation);
    if (!vk) {
      unreadable++;
      continue;
    }
    try {
      const next = wrapForServer(vk, r.vault_id, r.generation);
      const { rowCount } = await db.query(
        `UPDATE vault_server_keys SET master_fp = $4, wrapped = $5
          WHERE vault_id = $1 AND generation = $2 AND master_fp = $3`,
        [r.vault_id, r.generation, r.master_fp, next.fingerprint, next.wrapped],
      );
      moved += rowCount ?? 0;
    } finally {
      vk.fill(0);
    }
  }
  if (unreadable > 0) {
    console.error(`[server-keys] ${unreadable} stored vault keys open with no known master key; their vaults need a key again`);
  }
  return { moved, unreadable };
}

// ── lifecycle ──────────────────────────────────────────────────────────────

let unsubscribe: (() => void) | null = null;

/** Started only from `index.ts`, after the master key is settled. */
export async function startServerKeys(db: Queryable = defaultPool): Promise<void> {
  if (!serverKeysOn() || unsubscribe) return;
  const r = await rewrapUnderCurrent(db);
  if (r.moved > 0) console.info(`[server-keys] moved ${r.moved} stored vault keys to the current master key`);
  if (r.unreadable === 0 && (await forgetSupersededStoredKey(db))) {
    console.info("[server-keys] VAULT_MASTER_KEY is set: the key generated before it was deleted from the database");
  }
  unsubscribe = vaultKeyCache.onAcquire((vaultId) => void depositFromCache(vaultId, db));
  await refreshKeyCoverage(db).catch(() => undefined);
}

export function stopServerKeys(): void {
  unsubscribe?.();
  unsubscribe = null;
}

/** Tests: forget per-process memos. */
export function resetServerKeysForTests(): void {
  deposited.clear();
  lacking = null;
  keyingTried.clear();
  keyingQueue.length = 0;
}
