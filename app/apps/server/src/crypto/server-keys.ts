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
import {
  forgetSupersededStoredKey,
  currentMasterKey,
  knownMasterFingerprints,
  masterKeyFor,
  MasterKeyError,
  MASTER_FINGERPRINT_NAME,
  supersededStoredFingerprint,
} from "./master-key.js";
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

/**
 * Only the instance whose master key the database records as current may
 * write a wrap. During a rolling deploy that changes the key, the instance
 * still running on the old one would otherwise wrap keys under a key the new
 * one is about to delete (unreadable for good once it is gone). `FOR SHARE`
 * holds the record while the write runs, so the new instance's switch waits
 * for a write in flight and its re-wrap then sees it.
 */
const CURRENT_KEY_GUARD = `EXISTS (SELECT 1 FROM server_secret_fingerprints
                                   WHERE name = '${MASTER_FINGERPRINT_NAME}' AND fingerprint = $3 FOR SHARE)`;

export type DepositResult = "stored" | "held" | "refused" | "off" | "error";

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
    // A stored copy counts only when it opens the vault's check: one a known
    // master key cannot open, or that opens to another key, is replaced.
    const { rows } = await db.query<{ wrapped: Buffer; master_fp: string }>(
      "SELECT wrapped, master_fp FROM vault_server_keys WHERE vault_id = $1 AND generation = $2",
      [vaultId, generation],
    );
    const have = rows[0];
    if (have) {
      const opened = unwrapServer(have.wrapped, have.master_fp, vaultId, generation);
      const good = opened !== null && verifyVk(opened, vaultId, state.vkCheck);
      opened?.fill(0);
      if (good) {
        deposited.add(memo);
        return "held";
      }
    }
    const { rowCount } = have
      ? await db.query(
          `UPDATE vault_server_keys SET master_fp = $3, wrapped = $4, created_at = now()
            WHERE vault_id = $1 AND generation = $2 AND master_fp = $5 AND wrapped = $6 AND ${CURRENT_KEY_GUARD}`,
          [vaultId, generation, fingerprint, wrapped, have.master_fp, have.wrapped],
        )
      : await db.query(
          `INSERT INTO vault_server_keys (vault_id, generation, master_fp, wrapped)
           SELECT $1, $2, $3, $4 WHERE ${CURRENT_KEY_GUARD}
           ON CONFLICT (vault_id, generation) DO NOTHING`,
          [vaultId, generation, fingerprint, wrapped],
        );
    if ((rowCount ?? 0) > 0) {
      deposited.add(memo);
      coverageMayHaveChanged();
      return "stored";
    }
    // Lost a race with another writer, or this instance's key is no longer
    // the current one: say what the database holds now.
    return (await serverHoldsKeys([vaultId], db)) ? "held" : "refused";
  } catch (err) {
    console.error(`[server-keys] deposit for vault ${vaultId} failed: ${(err as Error).message}`);
    return "error";
  }
}

/** The key cache just received a verified key for `vaultId`: keep a server copy. */
async function depositFromCache(vaultId: string, db: Queryable = defaultPool, attempt = 0): Promise<void> {
  const held = vaultKeyCache.get(vaultId);
  if (!held) return;
  let result: DepositResult;
  try {
    result = await depositServerKey(vaultId, held.key, held.generation, db);
  } finally {
    held.key.fill(0);
  }
  // A database error (a deploy, a blip): try again while the key is still in
  // the cache. The acquire event fires only when the cache entry is created,
  // and a vault kept open by older desktops would otherwise never get its copy.
  if (result === "error" && attempt < DEPOSIT_RETRIES && unsubscribe) {
    const t = setTimeout(() => void depositFromCache(vaultId, db, attempt + 1), DEPOSIT_RETRY_MS * (attempt + 1));
    t.unref?.();
  }
}
const DEPOSIT_RETRIES = 5;
const DEPOSIT_RETRY_MS = 60_000;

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
  if (!row) {
    forgetDeposits(vaultId);
    return null;
  }
  const vk = unwrapServer(row.wrapped, row.master_fp, vaultId, state.generation);
  if (!vk) {
    forgetDeposits(vaultId);
    return null;
  }
  if (!verifyVk(vk, vaultId, state.vkCheck)) {
    vk.fill(0);
    forgetDeposits(vaultId); // a computer presenting the right key replaces it
    console.error(`[server-keys] the stored key of vault ${vaultId} does not open its check`);
    return null;
  }
  const m = currentMasterKey();
  if (m && row.master_fp !== m.fingerprint) {
    // Under a previous master key (written by an instance still on it during
    // a rotation): move it now rather than at the next boot.
    const next = wrapForServer(vk, vaultId, state.generation);
    void db
      .query(
        `UPDATE vault_server_keys SET master_fp = $3, wrapped = $4
          WHERE vault_id = $1 AND generation = $2 AND master_fp = $5 AND ${CURRENT_KEY_GUARD}`,
        [vaultId, state.generation, next.fingerprint, next.wrapped, row.master_fp],
      )
      .catch(() => undefined);
  }
  if (opts.hold !== false) vaultKeyCache.holdForRequest(vaultId, vk, state.generation);
  return { key: vk, generation: state.generation };
}

function forgetDeposits(vaultId: string): void {
  for (const m of deposited) if (m.startsWith(`${vaultId}|`)) deposited.delete(m);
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
/**
 * Once every keyed vault had a server copy, the client-held protocol is over
 * for good (recorded in `server_secrets`, so every instance and every later
 * boot agrees). It never comes back: a vault this server keyed itself has no
 * wrap for any computer, so an older app that saw `vault-keys` again would
 * wait for a key nobody can give it.
 */
const RETIRED_NAME = "client_held_keys_retired";
let retired = false;
let lackingLoggedAt = 0;
const LACKING_LOG_MS = 10 * 60_000;

/** A deposit or keying changed what the server holds: recount on the next ask. */
function coverageMayHaveChanged(): void {
  if (lacking) lacking = { at: 0, value: lacking.value };
}

/** Recount whether some keyed vault (of a live org) lacks a server copy. */
export async function refreshKeyCoverage(db: Queryable = defaultPool): Promise<boolean> {
  if (!retired) {
    const { rows: r } = await db.query("SELECT 1 FROM server_secrets WHERE name = $1", [RETIRED_NAME]);
    if (r.length > 0) retired = true;
  }
  if (retired) {
    lacking = { at: Date.now(), value: false };
    return false;
  }
  const { rows } = await db.query<{ id: string }>(
    `SELECT v.id FROM vaults v JOIN organization o ON o.id = v.organization_id
      WHERE v.vk_check IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM vault_server_keys k
                         WHERE k.vault_id = v.id AND k.generation = coalesce(v.key_generation, 1)
                           AND k.master_fp = ANY($1::text[]))
      LIMIT 21`,
    [knownMasterFingerprints()],
  );
  const value = rows.length > 0;
  if (!value && serverKeysOn()) {
    await db.query(
      "INSERT INTO server_secrets (name, value) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING",
      [RETIRED_NAME, Buffer.from("1")],
    );
    retired = true;
    console.info("[server-keys] every encrypted vault's key is on the server: older apps stop the key steps for good");
  } else if (value && Date.now() - lackingLoggedAt > LACKING_LOG_MS) {
    // Which vaults keep the old key steps on, so they can be looked at.
    lackingLoggedAt = Date.now();
    const shown = rows.slice(0, 20).map((r) => r.id).join(", ");
    console.info(`[server-keys] vaults without a server copy yet (${rows.length > 20 ? "more than 20" : rows.length}): ${shown}`);
  }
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
 * it regardless, and so does full coverage once reached (for good). Answers
 * from a count at most a minute old; a failed count keeps the last answer;
 * never counted yet = yes.
 */
export function clientHeldKeysAdvertised(db: Queryable = defaultPool): boolean {
  if (!vaultKeysEnabled()) return false;
  if (!serverKeysOn()) return true;
  if (clientModeForcedOff() || retired) return false;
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
    const m = currentMasterKey();
    const { rows: cur } = await client.query(
      "SELECT 1 FROM server_secret_fingerprints WHERE name = $1 AND fingerprint = $2 FOR SHARE",
      [MASTER_FINGERPRINT_NAME, m?.fingerprint ?? ""],
    );
    // An instance whose master key is no longer the current one (a rolling
    // deploy that changes it) keys nothing: its wrap could outlive its key.
    if (cur.length === 0) return await answer("off");
    if (!v.encryption_requested_at && !conversionFlagOn()) return await answer("not-requested");
    if (await vaultHasKeyMaterial(vaultId, client)) return await answer("key-material");
    const check = makeVkCheck(vk, vaultId, 1);
    const { wrapped, fingerprint } = wrapForServer(vk, vaultId, 1);
    await client.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, check]);
    const stored = await client.query(
      `INSERT INTO vault_server_keys (vault_id, generation, master_fp, wrapped) VALUES ($1, 1, $2, $3)
       ON CONFLICT (vault_id, generation) DO NOTHING`,
      [vaultId, fingerprint, wrapped],
    );
    // A leftover copy for a vault with no check: never replaced (it may be
    // the only copy of a key some rows are sealed under).
    if ((stored.rowCount ?? 0) === 0) return await answer("key-material");
    await client.query(
      `INSERT INTO vault_crypto_state (vault_id, phase, generation) VALUES ($1, 'keyed', 1)
       ON CONFLICT (vault_id) DO UPDATE SET phase = 'keyed', generation = 1, updated_at = now()`,
      [vaultId],
    );
    await client.query("DELETE FROM vault_pending_keys WHERE vault_id = $1", [vaultId]);
    await client.query("DELETE FROM vault_pending_key_shares WHERE vault_id = $1", [vaultId]);
    // From the first vault keyed here, the client-held protocol is over for
    // good, recorded with the key.
    await client.query(
      "INSERT INTO server_secrets (name, value) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING",
      [RETIRED_NAME, Buffer.from("1")],
    );
    await client.query("COMMIT");
    retired = true;
    lacking = { at: Date.now(), value: false };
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
let keyingCurrent: string | null = null;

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

/**
 * Like {@link keyVaultSoon}, but waits for the keying itself (one short
 * transaction; the sealing of older rows still runs later in the background).
 * For a caller about to write that should write sealed at once instead of
 * racing the keying (an AI tool's call). Same 10-minute spacing per vault.
 */
export async function keyVaultNow(vaultId: string, db: ClientSource = defaultPool): Promise<void> {
  if (!serverKeyingAllowed(db)) return;
  const at = keyingTried.get(vaultId);
  if (at !== undefined && Date.now() - at < KEYING_RETRY_MS) {
    // Tried a moment ago by an app's request: if that keying is still queued
    // or running, wait for it, so the caller reads the vault as it ends up
    // (skipped, its write would race the keying all the same).
    while (keyingCurrent === vaultId || keyingQueue.includes(vaultId)) await new Promise((r) => setTimeout(r, 10));
    return;
  }
  keyingTried.set(vaultId, Date.now());
  if (keyingTried.size > 50_000) keyingTried.clear();
  const r = await keyVaultOnServer(vaultId, db);
  if (r === "keyed") console.info(`[server-keys] vault ${vaultId} keyed on the server`);
}

async function drainKeying(db: ClientSource): Promise<void> {
  if (keyingRunning) return;
  keyingRunning = true;
  try {
    for (let id = keyingQueue.shift(); id !== undefined; id = keyingQueue.shift()) {
      keyingCurrent = id;
      const r = await keyVaultOnServer(id, db);
      keyingCurrent = null;
      if (r === "keyed") console.info(`[server-keys] vault ${id} keyed on the server`);
    }
  } finally {
    keyingCurrent = null;
    keyingRunning = false;
  }
}

/** Resolves once no keying is queued or running (tests). */
export async function keyingIdle(): Promise<void> {
  while (keyingRunning || keyingQueue.length > 0) await new Promise((r) => setTimeout(r, 10));
}

// ── master key rotation ────────────────────────────────────────────────────

/** Move every wrap made under a previous master key to the current one. */
export async function rewrapUnderCurrent(
  db: Queryable = defaultPool,
): Promise<{ moved: number; unreadable: number; unknownKey: number }> {
  const m = currentMasterKey();
  if (!m) return { moved: 0, unreadable: 0, unknownKey: 0 };
  const { rows } = await db.query<{ vault_id: string; generation: number; master_fp: string; wrapped: Buffer }>(
    "SELECT vault_id, generation, master_fp, wrapped FROM vault_server_keys WHERE master_fp <> $1",
    [m.fingerprint],
  );
  let moved = 0;
  let unreadable = 0;
  let unknownKey = 0;
  for (const r of rows) {
    if (!masterKeyFor(r.master_fp)) {
      unknownKey++;
      continue;
    }
    const vk = unwrapServer(r.wrapped, r.master_fp, r.vault_id, r.generation);
    if (!vk) {
      unreadable++;
      continue;
    }
    try {
      const next = wrapForServer(vk, r.vault_id, r.generation);
      const { rowCount } = await db.query(
        `UPDATE vault_server_keys SET master_fp = $4, wrapped = $5
          WHERE vault_id = $1 AND generation = $2 AND master_fp = $3
            AND EXISTS (SELECT 1 FROM server_secret_fingerprints
                         WHERE name = '${MASTER_FINGERPRINT_NAME}' AND fingerprint = $4 FOR SHARE)`,
        [r.vault_id, r.generation, r.master_fp, next.fingerprint, next.wrapped],
      );
      moved += rowCount ?? 0;
    } finally {
      vk.fill(0);
    }
  }
  if (unreadable > 0) {
    console.error(`[server-keys] ${unreadable} stored vault keys do not open under their master key; a computer holding the key replaces them`);
  }
  return { moved, unreadable, unknownKey };
}

// ── lifecycle ──────────────────────────────────────────────────────────────

let unsubscribe: (() => void) | null = null;

/** Started only from `index.ts`, after the master key is settled. */
export async function startServerKeys(db: Queryable = defaultPool): Promise<void> {
  if (!serverKeysOn() || unsubscribe) return;
  // The generated key goes only on a boot that finds nothing under it BEFORE
  // moving anything (see forgetSupersededStoredKey).
  const superseded = supersededStoredFingerprint();
  let underSuperseded = 0;
  if (superseded) {
    const { rows } = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM vault_server_keys WHERE master_fp = $1",
      [superseded],
    );
    underSuperseded = rows[0]?.n ?? 0;
  }
  const r = await rewrapUnderCurrent(db);
  if (r.unknownKey > 0) {
    // Starting would lose these keys for good: a master key they were wrapped
    // under is no longer named (VAULT_MASTER_KEY_PREVIOUS dropped too early).
    throw new MasterKeyError(
      `${r.unknownKey} stored vault keys are wrapped under a master key this server was not given: name it again in VAULT_MASTER_KEY_PREVIOUS`,
    );
  }
  if (r.moved > 0) console.info(`[server-keys] moved ${r.moved} stored vault keys to the current master key`);
  if (superseded && underSuperseded === 0 && r.unreadable === 0 && (await forgetSupersededStoredKey(db))) {
    console.info("[server-keys] VAULT_MASTER_KEY is set: the key generated before it was deleted from the database");
  }
  unsubscribe = vaultKeyCache.onAcquire((vaultId) => void depositFromCache(vaultId, db));
  await refreshKeyCoverage(db).catch(() => undefined);
}

/** The client-held protocol is over for good on this server (every key on the server once). */
export function clientHeldKeysRetired(): boolean {
  return retired;
}

export function stopServerKeys(): void {
  unsubscribe?.();
  unsubscribe = null;
}

/** Tests: forget per-process memos. */
export function resetServerKeysForTests(): void {
  deposited.clear();
  lacking = null;
  retired = false;
  lackingLoggedAt = 0;
  keyingTried.clear();
  keyingQueue.length = 0;
}
