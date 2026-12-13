// SPDX-License-Identifier: Apache-2.0
//
// The server's master key (decided 2026-12-12): one secret, kept outside the
// database, that wraps every vault key (`vault_server_keys`, server-keys.ts).
// With it the server opens a vault's sealed rows itself, so nobody's computer
// has to bring the key, approve another computer or wait for a teammate, and
// MCP connections work on their own. The database and its backups still hold
// only ciphertext for the sealed columns: opening them needs this key too.
//
// - `VAULT_MASTER_KEY` (or a file named by `VAULT_MASTER_KEY_FILE`): base64
//   of 32 random bytes. The strong setup: it never touches the database.
// - Unset, vault keys on: generated ONCE and kept in `server_secrets`, so a
//   self-hosted server works out of the box (as the pepper does). The cost is
//   that a stolen database then includes it; docs/DEPLOY.md says so.
// - `VAULT_MASTER_KEY_PREVIOUS`: older keys (comma-separated) during a
//   rotation; the server re-wraps everything under the current key at boot.
//
// A one-way fingerprint of the key in use is recorded, and the server REFUSES
// TO START when a later boot is given a key that matches neither it nor a
// previous key: every vault key wrapped under the old one would otherwise be
// unreadable without a word. Messages name the setting, never a value.
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { vaultKeysEnabled } from "./config.js";
import { KEY_BYTES } from "./envelope.js";

type Queryable = Pick<pg.Pool, "query">;

const NAME = "vault_master_key";

export interface MasterKey {
  key: Buffer;
  fingerprint: string;
  /** The key generated into `server_secrets` (superseded by VAULT_MASTER_KEY). */
  stored?: boolean;
}

export class MasterKeyError extends Error {}

let current: MasterKey | null = null;
let previous: MasterKey[] = [];
/** VAULT_MASTER_KEY is set and the database still holds a key generated before it. */
let storedSuperseded = false;

export function masterKeyFingerprint(key: Buffer): string {
  return createHmac("sha256", key).update("baalda-master-key-fingerprint-v1").digest("hex").slice(0, 32);
}

function parseKey(raw: string, setting: string): Buffer {
  const text = raw.trim();
  const buf = /^[A-Za-z0-9+/_-]+={0,2}$/.test(text)
    ? Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64")
    : Buffer.alloc(0);
  if (buf.length !== KEY_BYTES) {
    throw new MasterKeyError(`${setting} must be base64 of ${KEY_BYTES} random bytes (openssl rand -base64 32)`);
  }
  return buf;
}

/** A setting's value, or the contents of the file its `_FILE` twin names. */
function setting(name: string): string | null {
  const direct = (process.env[name] ?? "").trim();
  if (direct) return direct;
  const path = (process.env[`${name}_FILE`] ?? "").trim();
  if (!path) return null;
  let text: string;
  try {
    text = readFileSync(path, "utf8").trim();
  } catch {
    throw new MasterKeyError(`${name}_FILE names a file the server cannot read`);
  }
  // An empty file is a mistake, not "unset": treated as unset, a first boot
  // would quietly generate a key into the database instead.
  if (!text) throw new MasterKeyError(`${name}_FILE names an empty file`);
  return text;
}

function asMaster(key: Buffer): MasterKey {
  return { key, fingerprint: masterKeyFingerprint(key) };
}

async function readStored(db: Queryable): Promise<Buffer | null> {
  const { rows } = await db.query<{ value: Buffer }>("SELECT value FROM server_secrets WHERE name = $1", [NAME]);
  return rows[0]?.value ?? null;
}

async function readFingerprint(db: Queryable): Promise<string | null> {
  const { rows } = await db.query<{ fingerprint: string }>(
    "SELECT fingerprint FROM server_secret_fingerprints WHERE name = $1",
    [NAME],
  );
  return rows[0]?.fingerprint ?? null;
}

/**
 * Settle the master key for this process. Throws {@link MasterKeyError} when
 * starting would make wrapped vault keys unreadable; the caller lets that stop
 * the boot. Returns where the key came from, for one log line.
 */
export async function resolveMasterKeyAtBoot(
  db: Queryable = defaultPool,
): Promise<"env" | "stored" | "generated" | "off"> {
  current = null;
  previous = [];
  if (!vaultKeysEnabled()) return "off";
  const fromEnv = setting("VAULT_MASTER_KEY");
  const envKey = fromEnv ? parseKey(fromEnv, "VAULT_MASTER_KEY") : null;
  const olderRaw = setting("VAULT_MASTER_KEY_PREVIOUS") ?? "";
  const older = olderRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => asMaster(parseKey(s, "VAULT_MASTER_KEY_PREVIOUS")));

  let recorded = await readFingerprint(db);
  let key: Buffer;
  let source: "env" | "stored" | "generated";
  storedSuperseded = false;
  if (envKey) {
    key = envKey;
    source = "env";
    // A key this server generated for itself before one was set: it opens
    // what it wrapped until the re-wrap at start has moved everything to the
    // set key, and is then deleted (`forgetSupersededStoredKey`).
    const stored = await readStored(db);
    if (stored && !stored.equals(envKey)) {
      older.push({ ...asMaster(stored), stored: true });
      storedSuperseded = true;
    }
  } else {
    const stored = await readStored(db);
    if (stored) {
      key = stored;
      source = "stored";
    } else {
      if (recorded) {
        throw new MasterKeyError(
          "VAULT_MASTER_KEY is not set, but vault keys were wrapped under a master key before: set the same key again",
        );
      }
      // Generating one is only for a server with nothing encrypted yet. A key
      // generated into the database sits beside the vault keys it wraps in
      // every backup taken from then on, and setting a key later cannot take
      // it back out of those backups (the vault keys themselves never change).
      // So a server that already has encrypted vaults, or one declared as the
      // managed service, refuses to start until the key is set.
      if (process.env.BAALDA_DEPLOYMENT === "cloud") {
        throw new MasterKeyError("VAULT_MASTER_KEY must be set (BAALDA_DEPLOYMENT=cloud never generates one)");
      }
      const { rows: keyed } = await db.query("SELECT 1 FROM vaults WHERE vk_check IS NOT NULL LIMIT 1");
      if (keyed.length > 0) {
        throw new MasterKeyError(
          "VAULT_MASTER_KEY must be set: this server already has encrypted vaults, and a key generated into the database would be in every backup beside them",
        );
      }
      // Two instances booting at once: the first insert wins, both use it.
      // (The value travels as a query parameter: a database set to log
      // statements with their parameters would log it. Set the key instead.)
      await db.query(
        "INSERT INTO server_secrets (name, value) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING",
        [NAME, randomBytes(KEY_BYTES)],
      );
      key = (await readStored(db)) as Buffer;
      source = "generated";
    }
  }
  const mine = asMaster(key);
  if (recorded && recorded !== mine.fingerprint && !older.some((o) => o.fingerprint === recorded)) {
    throw new MasterKeyError(
      "VAULT_MASTER_KEY does not match the key the vault keys are wrapped under. Set the old key back, or name it in VAULT_MASTER_KEY_PREVIOUS to move to the new one",
    );
  }
  if (!recorded) {
    await db.query(
      "INSERT INTO server_secret_fingerprints (name, fingerprint) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING",
      [NAME, mine.fingerprint],
    );
    recorded = await readFingerprint(db);
    if (recorded !== mine.fingerprint && !older.some((o) => o.fingerprint === recorded)) {
      throw new MasterKeyError("Another server instance recorded a different VAULT_MASTER_KEY at the same time");
    }
  }
  if (recorded !== mine.fingerprint) {
    // A rotation: the previous key is named, so everything still opens. The
    // re-wrap at start (server-keys.ts) moves every row to the new key.
    await db.query(
      "UPDATE server_secret_fingerprints SET fingerprint = $2, recorded_at = now() WHERE name = $1",
      [NAME, mine.fingerprint],
    );
  }
  current = mine;
  previous = older.filter((o) => o.fingerprint !== mine.fingerprint);
  return source;
}

/** Fingerprint of the key this server generated before VAULT_MASTER_KEY was set, if still stored. */
export function supersededStoredFingerprint(): string | null {
  if (!storedSuperseded) return null;
  return previous.find((p) => p.fingerprint !== current?.fingerprint && p.stored)?.fingerprint ?? null;
}

/**
 * Delete the key this server generated for itself before VAULT_MASTER_KEY
 * was set, so the database no longer holds a key next to what it wraps. The
 * caller does this only on a boot that found NO row under it before its
 * re-wrap: during a rolling deploy an instance still running on the old key
 * may wrap one more key under it after the first re-wrap (its writes are
 * refused once the fingerprint record moved, but one already in flight can
 * land); that row is moved at the next boot, and the key goes then.
 */
export async function forgetSupersededStoredKey(db: Queryable = defaultPool): Promise<boolean> {
  if (!storedSuperseded) return false;
  await db.query("DELETE FROM server_secrets WHERE name = $1", [NAME]);
  storedSuperseded = false;
  return true;
}

/** The fingerprint the database records as current (writes are allowed only under it). */
export const MASTER_FINGERPRINT_NAME = NAME;

/** The key new wraps are made under, or null (vault keys off, or not resolved). */
export function currentMasterKey(): MasterKey | null {
  return current;
}

/** The current or a previous master key with this fingerprint, or null. */
export function masterKeyFor(fingerprint: string): Buffer | null {
  if (current?.fingerprint === fingerprint) return current.key;
  return previous.find((p) => p.fingerprint === fingerprint)?.key ?? null;
}

/** Fingerprints a wrap can be opened with. */
export function knownMasterFingerprints(): string[] {
  return [...(current ? [current.fingerprint] : []), ...previous.map((p) => p.fingerprint)];
}

/** Tests only: set the keys directly (null clears). */
export function setMasterKeyForTests(key: Buffer | null, older: Buffer[] = []): void {
  current = key ? asMaster(key) : null;
  previous = older.map(asMaster);
}
