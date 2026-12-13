// SPDX-License-Identifier: Apache-2.0
//
// Server-held vault keys (crypto/master-key.ts, crypto/server-keys.ts): the
// server keeps each vault key wrapped under its master key and opens keyed
// vaults itself, so a request, socket, MCP call or link needs no key of its
// own. Pinned here: the master key's boot rules, the wrap's binding, that only
// a key opening the vault's check is ever kept, that every path behaves the
// same with a presented key or none (and fails without the server's copy, as
// before), what /health shows desktops, and the server keying vaults itself.
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import { vaultKeyCache } from "../src/crypto/key-cache.js";
import {
  MasterKeyError,
  masterKeyFingerprint,
  resolveMasterKeyAtBoot,
  setMasterKeyForTests,
} from "../src/crypto/master-key.js";
import {
  clientHeldKeysAdvertised,
  depositServerKey,
  keyingIdle,
  keyVaultOnServer,
  keyVaultSoon,
  refreshKeyCoverage,
  resetServerKeysForTests,
  rewrapUnderCurrent,
  serverHoldsKeys,
  serverVaultKey,
  startServerKeys,
  stopServerKeys,
  unwrapServer,
  wrapForServer,
} from "../src/crypto/server-keys.js";
import { completeConsent, consentNeedsDesktop } from "../src/mcp/oauth-consent.js";
import { keysForMint } from "../src/mcp/token-keys.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import { appendUpdate, loadDocState } from "../src/yjs/persistence.js";
import { VAULT_KEYS_MIN_DESKTOP } from "../src/http/client-version.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedNote, seedVault } from "./helpers/seed.js";

const app = createApp(testAppDeps());
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

function updateWith(text: string): Uint8Array {
  const d = new Y.Doc();
  d.getText("content").insert(0, text);
  const u = Y.encodeStateAsUpdate(d);
  d.destroy();
  return u;
}
function textOf(state: Uint8Array | null): string {
  const d = new Y.Doc();
  if (state) Y.applyUpdate(d, state);
  const t = d.getText("content").toString();
  d.destroy();
  return t;
}
async function storedBytes(): Promise<Buffer> {
  const { rows } = await pool.query<{ b: Buffer | null }>(
    `SELECT COALESCE(update_enc, update) AS b FROM doc_updates
     UNION ALL SELECT COALESCE(snapshot_enc, snapshot) FROM doc_snapshots`,
  );
  return Buffer.concat(rows.map((r) => r.b).filter((b): b is Buffer => !!b));
}

let seq = 0;
async function setup(opts: { keyed?: boolean } = {}) {
  seq++;
  const owner = await signUp(`owner-${seq}-${Date.now()}@server-keys.test`);
  const org = await createOrg(owner, "Server keys", `server-keys-${seq}-${Date.now()}`);
  const vaultId = await seedVault(org.id);
  const vk = randomBytes(32);
  if (opts.keyed !== false) {
    await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [
      vaultId,
      makeVkCheck(vk, vaultId),
    ]);
  }
  return { owner, orgId: org.id, vaultId, vk };
}

function post(user: TestUser, path: string, body: unknown, vk?: Buffer) {
  return app.request(`/api${path}`, {
    method: "POST",
    headers: {
      ...authHeaders(user),
      "content-type": "application/json",
      "x-baalda-version": VAULT_KEYS_MIN_DESKTOP,
      ...(vk ? { "x-baalda-vk": b64(vk) } : {}),
    },
    body: JSON.stringify(body),
  });
}

/** A seeded pseudo-random generator, so a failing corpus can be replayed. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const WORDS = ["minutes", "budget", "launch", "hiring", "roadmap", "secret", "offsite", "pricing", "ünïcødé", "😀"];

const MASTER = randomBytes(32);

/** What a boot does: record the key in use as the current one (writes need it). */
async function recordMaster(key: Buffer): Promise<void> {
  await pool.query(
    `INSERT INTO server_secret_fingerprints (name, fingerprint) VALUES ('vault_master_key', $1)
     ON CONFLICT (name) DO UPDATE SET fingerprint = EXCLUDED.fingerprint`,
    [masterKeyFingerprint(key)],
  );
}

describe("server-held vault keys", () => {
  beforeEach(async () => {
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    vi.stubEnv("VAULT_KEY_CONVERSION", "on");
    await resetDb();
    vaultKeyCache.clear();
    resetServerKeysForTests();
    setMasterKeyForTests(MASTER);
    await recordMaster(MASTER);
  });
  afterEach(() => {
    stopServerKeys();
    setMasterKeyForTests(null);
    vaultKeyCache.clear();
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    await pool.end();
  });

  describe("master key at boot", () => {
    beforeEach(async () => {
      setMasterKeyForTests(null);
      await pool.query("DELETE FROM server_secret_fingerprints WHERE name = 'vault_master_key'");
    });

    it("never generates one on a server that already has encrypted vaults, or on the managed service", async () => {
      await setup(); // an encrypted vault, no master key set
      await expect(resolveMasterKeyAtBoot(pool)).rejects.toBeInstanceOf(MasterKeyError);
      expect((await pool.query("SELECT 1 FROM server_secrets WHERE name = 'vault_master_key'")).rowCount).toBe(0);
      await resetDb();
      vi.stubEnv("BAALDA_DEPLOYMENT", "cloud");
      await expect(resolveMasterKeyAtBoot(pool)).rejects.toBeInstanceOf(MasterKeyError);
      expect((await pool.query("SELECT 1 FROM server_secrets WHERE name = 'vault_master_key'")).rowCount).toBe(0);
      vi.stubEnv("BAALDA_DEPLOYMENT", "self-hosted");
      expect(await resolveMasterKeyAtBoot(pool)).toBe("generated");
    });

    it("an empty key file stops the start", async () => {
      const dir = mkdtempSync(join(tmpdir(), "mk-"));
      const f = join(dir, "key");
      writeFileSync(f, "\n");
      vi.stubEnv("VAULT_MASTER_KEY_FILE", f);
      await expect(resolveMasterKeyAtBoot(pool)).rejects.toBeInstanceOf(MasterKeyError);
    });

    it("is off while vault keys are off", async () => {
      vi.stubEnv("BAALDA_VAULT_KEYS", "off");
      expect(await resolveMasterKeyAtBoot(pool)).toBe("off");
    });

    it("generates one once when none is set, and keeps using it", async () => {
      expect(await resolveMasterKeyAtBoot(pool)).toBe("generated");
      const first = (await pool.query("SELECT value FROM server_secrets WHERE name = 'vault_master_key'")).rows[0].value;
      expect(await resolveMasterKeyAtBoot(pool)).toBe("stored");
      const fp = (await pool.query("SELECT fingerprint FROM server_secret_fingerprints WHERE name = 'vault_master_key'")).rows[0]
        .fingerprint;
      expect(fp).toBe(masterKeyFingerprint(first));
    });

    it("takes VAULT_MASTER_KEY (or its _FILE), refuses a different key, and moves to a new one only via _PREVIOUS", async () => {
      const a = randomBytes(32);
      const b = randomBytes(32);
      vi.stubEnv("VAULT_MASTER_KEY", a.toString("base64"));
      expect(await resolveMasterKeyAtBoot(pool)).toBe("env");
      // A wrap made under A.
      const s = await setup();
      expect(await depositServerKey(s.vaultId, s.vk, 1, pool)).toBe("stored");

      vi.stubEnv("VAULT_MASTER_KEY", b.toString("base64"));
      await expect(resolveMasterKeyAtBoot(pool)).rejects.toBeInstanceOf(MasterKeyError);

      // Unset entirely after a key was in use: refused too.
      vi.stubEnv("VAULT_MASTER_KEY", "");
      await expect(resolveMasterKeyAtBoot(pool)).rejects.toBeInstanceOf(MasterKeyError);

      // B with A named as previous: accepted, recorded, and the wrap moves to B.
      const dir = mkdtempSync(join(tmpdir(), "mk-"));
      writeFileSync(join(dir, "key"), b.toString("base64") + "\n");
      vi.stubEnv("VAULT_MASTER_KEY_FILE", join(dir, "key"));
      vi.stubEnv("VAULT_MASTER_KEY_PREVIOUS", a.toString("base64"));
      expect(await resolveMasterKeyAtBoot(pool)).toBe("env");
      expect(await rewrapUnderCurrent(pool)).toEqual({ moved: 1, unreadable: 0, unknownKey: 0 });
      const row = (await pool.query("SELECT master_fp FROM vault_server_keys WHERE vault_id = $1", [s.vaultId])).rows[0];
      expect(row.master_fp).toBe(masterKeyFingerprint(b));

      // From now on B alone is enough, and A alone is refused.
      vi.stubEnv("VAULT_MASTER_KEY_PREVIOUS", "");
      expect(await resolveMasterKeyAtBoot(pool)).toBe("env");
      const held = await serverVaultKey(s.vaultId, pool, { hold: false });
      expect(held?.key.equals(s.vk)).toBe(true);
      vi.stubEnv("VAULT_MASTER_KEY_FILE", "");
      vi.stubEnv("VAULT_MASTER_KEY", a.toString("base64"));
      await expect(resolveMasterKeyAtBoot(pool)).rejects.toBeInstanceOf(MasterKeyError);
    });

    it("a key generated before one was set moves to the set key, then leaves the database on the next boot", async () => {
      expect(await resolveMasterKeyAtBoot(pool)).toBe("generated");
      const s = await setup();
      expect(await depositServerKey(s.vaultId, s.vk, 1, pool)).toBe("stored");
      const set = randomBytes(32);
      vi.stubEnv("VAULT_MASTER_KEY", set.toString("base64"));
      expect(await resolveMasterKeyAtBoot(pool)).toBe("env");
      await startServerKeys(pool);
      const row = (await pool.query("SELECT master_fp FROM vault_server_keys WHERE vault_id = $1", [s.vaultId])).rows[0];
      expect(row.master_fp).toBe(masterKeyFingerprint(set));
      // Kept for one more boot: an instance still running on it may have wrapped one meanwhile.
      expect((await pool.query("SELECT 1 FROM server_secrets WHERE name = 'vault_master_key'")).rowCount).toBe(1);
      vaultKeyCache.clear();
      expect((await serverVaultKey(s.vaultId, pool, { hold: false }))?.key.equals(s.vk)).toBe(true);
      stopServerKeys();
      expect(await resolveMasterKeyAtBoot(pool)).toBe("env");
      await startServerKeys(pool);
      expect((await pool.query("SELECT 1 FROM server_secrets WHERE name = 'vault_master_key'")).rowCount).toBe(0);
      // And the next boot, with only the set key, is fine.
      stopServerKeys();
      expect(await resolveMasterKeyAtBoot(pool)).toBe("env");
    });

    it("refuses a malformed key", async () => {
      vi.stubEnv("VAULT_MASTER_KEY", "not-a-key");
      await expect(resolveMasterKeyAtBoot(pool)).rejects.toBeInstanceOf(MasterKeyError);
    });
  });

  it("binds a wrap to its vault and generation", () => {
    const vk = randomBytes(32);
    const { wrapped, fingerprint } = wrapForServer(vk, "vault-a", 1);
    expect(unwrapServer(wrapped, fingerprint, "vault-a", 1)?.equals(vk)).toBe(true);
    expect(unwrapServer(wrapped, fingerprint, "vault-b", 1)).toBeNull();
    expect(unwrapServer(wrapped, fingerprint, "vault-a", 2)).toBeNull();
    expect(unwrapServer(wrapped, "unknown-master", "vault-a", 1)).toBeNull();
  });

  it("keeps only a key that opens the vault's check, and never a moved wrap", async () => {
    const s = await setup();
    const other = await setup();
    expect(await depositServerKey(s.vaultId, randomBytes(32), 1, pool)).toBe("refused");
    expect(await depositServerKey(s.vaultId, s.vk, 2, pool)).toBe("refused");
    expect((await pool.query("SELECT 1 FROM vault_server_keys")).rows).toHaveLength(0);
    expect(await depositServerKey(s.vaultId, s.vk, 1, pool)).toBe("stored");
    expect(await depositServerKey(s.vaultId, s.vk, 1, pool)).toBe("held");
    // A database writer copying the wrap to another vault gains nothing.
    await pool.query(
      `INSERT INTO vault_server_keys (vault_id, generation, master_fp, wrapped)
       SELECT $2, generation, master_fp, wrapped FROM vault_server_keys WHERE vault_id = $1`,
      [s.vaultId, other.vaultId],
    );
    expect(await serverVaultKey(other.vaultId, pool, { hold: false })).toBeNull();
  });

  it("a key a device presents is kept on the server (the cache's acquire event)", async () => {
    await startServerKeys(pool);
    const s = await setup();
    const docId = await seedNote(s.vaultId, null, "n.md", s.owner.userId);
    const res = await post(s.owner, `/vaults/${s.vaultId}/docs/batch`, { items: [{ docId, update: b64(updateWith("x")) }] }, s.vk);
    expect(res.status).toBe(200);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !(await serverHoldsKeys([s.vaultId], pool))) await new Promise((r) => setTimeout(r, 20));
    expect(await serverHoldsKeys([s.vaultId], pool)).toBe(true);
  });

  for (const seed of [1, 7, 42, 2026]) {
    it(`content paths answer the same with a presented key and with none (corpus seed ${seed})`, async () => {
      const r = rng(seed);
      const s = await setup();
      const notes: Array<{ docId: string; text: string; withKey: boolean }> = [];
      const n = 6 + Math.floor(r() * 6);
      for (let i = 0; i < n; i++) {
        const text = Array.from({ length: 3 + Math.floor(r() * 12) }, () => WORDS[Math.floor(r() * WORDS.length)]).join(" ");
        notes.push({ docId: await seedNote(s.vaultId, null, `n${i}.md`, s.owner.userId), text, withKey: r() < 0.5 });
      }

      // Without the server's copy (the old behaviour): no key, no write.
      const before = notes.find((x) => !x.withKey) ?? notes[0]!;
      const refused = await post(s.owner, `/vaults/${s.vaultId}/docs/batch`, {
        items: [{ docId: before.docId, update: b64(updateWith(before.text)) }],
      });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: "key_required" });

      expect(await depositServerKey(s.vaultId, s.vk, 1, pool)).toBe("stored");
      vaultKeyCache.clear(); // nothing held in memory: the stored wrap must do it
      for (const x of notes) {
        const res = await post(
          s.owner,
          `/vaults/${s.vaultId}/docs/batch`,
          { items: [{ docId: x.docId, update: b64(updateWith(x.text)) }] },
          x.withKey ? s.vk : undefined,
        );
        expect(res.status).toBe(200);
        expect((await res.json()).results[0].status).toBe("applied");
      }
      const crypto = { vaultId: s.vaultId, key: s.vk, generation: 1 };
      for (const x of notes) expect(textOf(await loadDocState(x.docId, pool, crypto))).toBe(x.text);
      // Sealed either way: no note's text is in the stored bytes.
      const bytes = await storedBytes();
      for (const x of notes) expect(bytes.includes(Buffer.from(x.text))).toBe(false);
    });
  }

  it("without a master key nothing changes: no key, no write", async () => {
    setMasterKeyForTests(null);
    const s = await setup();
    const docId = await seedNote(s.vaultId, null, "n.md", s.owner.userId);
    const res = await post(s.owner, `/vaults/${s.vaultId}/docs/batch`, { items: [{ docId, update: b64(updateWith("x")) }] });
    expect(res.status).toBe(409);
  });

  it("a build older than vault keys syncs a keyed vault the server holds the key of", async () => {
    const s = await setup();
    const docId = await seedNote(s.vaultId, null, "n.md", s.owner.userId);
    const old = () =>
      app.request(`/api/sync-token?clientVersion=0.1.90`, {
        method: "POST",
        headers: { ...authHeaders(s.owner), "content-type": "application/json" },
        body: JSON.stringify({ docId }),
      });
    expect((await old()).status).toBe(426);
    await depositServerKey(s.vaultId, s.vk, 1, pool);
    expect((await old()).status).not.toBe(426);
  });

  it("/health lists vault-keys only while a keyed vault lacks a server copy, and server-keys while the server holds keys", async () => {
    const s = await setup();
    await refreshKeyCoverage(pool);
    expect(clientHeldKeysAdvertised(pool)).toBe(true);
    let features = ((await (await app.request("/health")).json()) as { features: string[] }).features;
    expect(features).toEqual(expect.arrayContaining(["vault-keys", "server-keys"]));

    await depositServerKey(s.vaultId, s.vk, 1, pool);
    await refreshKeyCoverage(pool);
    features = ((await (await app.request("/health")).json()) as { features: string[] }).features;
    expect(features).toContain("server-keys");
    expect(features).not.toContain("vault-keys");

    // Once every vault had a copy, it never comes back, even for a vault that
    // lacks one later (a vault the server keyed has no wrap for an older app).
    await setup();
    await refreshKeyCoverage(pool);
    expect(clientHeldKeysAdvertised(pool)).toBe(false);
    resetServerKeysForTests(); // another instance, or a restart: read from the database
    await refreshKeyCoverage(pool);
    expect(clientHeldKeysAdvertised(pool)).toBe(false);

    // Forced off even while one lacks a copy (before it was ever complete).
    await pool.query("DELETE FROM server_secrets WHERE name = 'client_held_keys_retired'");
    resetServerKeysForTests();
    await refreshKeyCoverage(pool);
    expect(clientHeldKeysAdvertised(pool)).toBe(true);
    vi.stubEnv("CLIENT_HELD_VAULT_KEYS", "off");
    expect(clientHeldKeysAdvertised(pool)).toBe(false);

    // No master key: the client-held protocol, as before.
    setMasterKeyForTests(null);
    vi.stubEnv("CLIENT_HELD_VAULT_KEYS", "");
    features = ((await (await app.request("/health")).json()) as { features: string[] }).features;
    expect(features).toContain("vault-keys");
    expect(features).not.toContain("server-keys");
  });

  it("keys new and unkeyed vaults itself, but only once no keyed vault lacks a server copy", async () => {
    const waiting = await setup(); // keyed, no server copy yet: older desktops still hold keys
    await refreshKeyCoverage(pool);
    const plain = await setup({ keyed: false });
    expect(await keyVaultOnServer(plain.vaultId, pool)).toBe("off");

    await depositServerKey(waiting.vaultId, waiting.vk, 1, pool);
    await refreshKeyCoverage(pool);
    // Used while unkeyed: keyed soon after, by the server.
    const docId = await seedNote(plain.vaultId, null, "n.md", plain.owner.userId);
    const first = await post(plain.owner, `/vaults/${plain.vaultId}/docs/batch`, {
      items: [{ docId, update: b64(updateWith("before keying")) }],
    });
    expect(first.status).toBe(200);
    await keyingIdle();
    const v = (await pool.query("SELECT vk_check, key_generation FROM vaults WHERE id = $1", [plain.vaultId])).rows[0];
    expect(v.vk_check).not.toBeNull();
    expect(await serverHoldsKeys([plain.vaultId], pool)).toBe(true);
    // Now sealed with no key presented.
    const second = await post(plain.owner, `/vaults/${plain.vaultId}/docs/batch`, {
      items: [{ docId, update: b64(updateWith("after keying")) }],
    });
    expect(second.status).toBe(200);
    expect((await storedBytes()).includes(Buffer.from("after keying"))).toBe(false);

    // A new vault is keyed at creation.
    const created = await app.request("/api/vaults", {
      method: "POST",
      headers: { ...authHeaders(plain.owner), "content-type": "application/json" },
      body: JSON.stringify({ name: "Second", organizationId: plain.orgId }),
    });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { id: string }).id;
    expect(await serverHoldsKeys([id], pool)).toBe(true);
    expect((await pool.query("SELECT vk_check FROM vaults WHERE id = $1", [id])).rows[0].vk_check).not.toBeNull();

    // Never over leftover key material, never twice.
    expect(await keyVaultOnServer(id, pool)).toBe("already");
  });

  it("MCP: a consent and a new token need no key from the app once the server holds it", async () => {
    const s = await setup();
    expect(await consentNeedsDesktop(s.orgId, pool)).toBe(true);
    expect((await keysForMint(s.orgId, undefined, pool)).missing).toEqual([s.vaultId]);
    await depositServerKey(s.vaultId, s.vk, 1, pool);
    expect(await consentNeedsDesktop(s.orgId, pool)).toBe(false);
    expect((await keysForMint(s.orgId, undefined, pool)).missing).toEqual([]);
  });

  it("keys/deposit: a member hands over a held key and learns whether the server has it", async () => {
    const s = await setup();
    const stranger = await signUp(`stranger-${Date.now()}@server-keys.test`);
    expect((await post(stranger, `/vaults/${s.vaultId}/keys/deposit`, {}, s.vk)).status).toBe(404);
    expect(await (await post(s.owner, `/vaults/${s.vaultId}/keys/deposit`, {})).json()).toEqual({ keyed: true, held: false });
    expect(await (await post(s.owner, `/vaults/${s.vaultId}/keys/deposit`, {}, randomBytes(32))).json()).toEqual({
      keyed: true,
      held: false,
    });
    expect(await (await post(s.owner, `/vaults/${s.vaultId}/keys/deposit`, {}, s.vk)).json()).toEqual({ keyed: true, held: true });
    expect(await (await post(s.owner, `/vaults/${s.vaultId}/keys/deposit`, {})).json()).toEqual({ keyed: true, held: true });
  });

  it("an instance whose master key is no longer the current one writes no key (a rolling deploy changing it)", async () => {
    const s = await setup();
    const plain = await setup({ keyed: false });
    vi.stubEnv("CLIENT_HELD_VAULT_KEYS", "off");
    // The new instance recorded another key; this one still runs on MASTER.
    await recordMaster(randomBytes(32));
    expect(await depositServerKey(s.vaultId, s.vk, 1, pool)).not.toBe("stored");
    expect(await keyVaultOnServer(plain.vaultId, pool)).toBe("off");
    expect((await pool.query("SELECT count(*)::int AS n FROM vault_server_keys")).rows[0].n).toBe(0);
    expect((await pool.query("SELECT vk_check FROM vaults WHERE id = $1", [plain.vaultId])).rows[0].vk_check).toBeNull();
  });

  it("a key generated before VAULT_MASTER_KEY was set is deleted only on a boot that finds nothing under it", async () => {
    setMasterKeyForTests(null);
    await pool.query("DELETE FROM server_secret_fingerprints WHERE name = 'vault_master_key'");
    expect(await resolveMasterKeyAtBoot(pool)).toBe("generated");
    const s = await setup();
    expect(await depositServerKey(s.vaultId, s.vk, 1, pool)).toBe("stored"); // under the generated key
    const stored = async () => (await pool.query("SELECT count(*)::int AS n FROM server_secrets WHERE name = 'vault_master_key'")).rows[0].n;

    vi.stubEnv("VAULT_MASTER_KEY", randomBytes(32).toString("base64"));
    expect(await resolveMasterKeyAtBoot(pool)).toBe("env");
    await startServerKeys(pool);
    stopServerKeys();
    // Moved, but the generated key stays one more boot (an old instance may
    // still have wrapped one under it meanwhile).
    expect(await stored()).toBe(1);
    expect((await serverVaultKey(s.vaultId, pool))?.key.equals(s.vk)).toBe(true);

    expect(await resolveMasterKeyAtBoot(pool)).toBe("env");
    await startServerKeys(pool);
    expect(await stored()).toBe(0);
    vaultKeyCache.clear();
    expect((await serverVaultKey(s.vaultId, pool))?.key.equals(s.vk)).toBe(true);
  });

  it("refuses to start rather than lose keys wrapped under a master key it was not given", async () => {
    setMasterKeyForTests(null);
    await pool.query("DELETE FROM server_secret_fingerprints WHERE name = 'vault_master_key'");
    const a = randomBytes(32);
    const b = randomBytes(32);
    vi.stubEnv("VAULT_MASTER_KEY", a.toString("base64"));
    await resolveMasterKeyAtBoot(pool);
    const s = await setup();
    expect(await depositServerKey(s.vaultId, s.vk, 1, pool)).toBe("stored"); // under A
    // Rotation to B recorded, but this row was never moved (written late by
    // an instance still on A), and then A was dropped from _PREVIOUS.
    vi.stubEnv("VAULT_MASTER_KEY", b.toString("base64"));
    vi.stubEnv("VAULT_MASTER_KEY_PREVIOUS", a.toString("base64"));
    await resolveMasterKeyAtBoot(pool);
    vi.stubEnv("VAULT_MASTER_KEY_PREVIOUS", "");
    await resolveMasterKeyAtBoot(pool);
    await expect(startServerKeys(pool)).rejects.toBeInstanceOf(MasterKeyError);
    // With A named again it starts and moves the row.
    stopServerKeys();
    vi.stubEnv("VAULT_MASTER_KEY_PREVIOUS", a.toString("base64"));
    await resolveMasterKeyAtBoot(pool);
    await startServerKeys(pool);
    expect((await pool.query("SELECT master_fp FROM vault_server_keys")).rows[0].master_fp).toBe(masterKeyFingerprint(b));
  });

  it("a stored copy that does not open is replaced by a computer presenting the right key", async () => {
    const s = await setup();
    expect(await depositServerKey(s.vaultId, s.vk, 1, pool)).toBe("stored");
    await pool.query("UPDATE vault_server_keys SET wrapped = $2 WHERE vault_id = $1", [s.vaultId, randomBytes(60)]);
    vaultKeyCache.clear();
    expect(await serverVaultKey(s.vaultId, pool)).toBeNull();
    expect(await depositServerKey(s.vaultId, s.vk, 1, pool)).toBe("stored");
    vaultKeyCache.clear();
    expect((await serverVaultKey(s.vaultId, pool))?.key.equals(s.vk)).toBe(true);
  });

  it("once the server keys vaults itself, no computer makes a key (keys/init, keys/pending, keys/mine)", async () => {
    const plain = await setup({ keyed: false });
    await refreshKeyCoverage(pool); // nothing lacks a copy: the old way is over
    expect(clientHeldKeysAdvertised(pool)).toBe(false);
    const mine = await app.request(`/api/vaults/${plain.vaultId}/keys/mine`, {
      headers: { ...authHeaders(plain.owner), "x-baalda-version": VAULT_KEYS_MIN_DESKTOP },
    });
    expect(((await mine.json()) as { conversionAllowed?: boolean }).conversionAllowed).toBe(false);
    const fake = b64(randomBytes(48));
    const init = await post(plain.owner, `/vaults/${plain.vaultId}/keys/init`, { vkCheck: fake, generation: 1, sealedVkForSelf: fake });
    expect(init.status).toBe(409);
    expect(((await init.json()) as { code: string }).code).toBe("server_keys");
    const pending = await post(plain.owner, `/vaults/${plain.vaultId}/keys/pending`, { vkCheck: fake, generation: 1 }, randomBytes(32));
    expect(pending.status).toBe(409);
    await keyingIdle();
    expect(await serverHoldsKeys([plain.vaultId], pool)).toBe(true);
  });

  it("an AI tool's use of a vault not keyed yet gets it keyed by the server, like an app's", async () => {
    const plain = await setup({ keyed: false });
    const keyed = async () =>
      (await pool.query("SELECT vk_check IS NOT NULL AS k FROM vaults WHERE id = $1", [plain.vaultId])).rows[0].k as boolean;
    await refreshKeyCoverage(pool);
    expect(clientHeldKeysAdvertised(pool)).toBe(false);
    const { token } = await createMcpToken({ userId: plain.owner.userId, organizationId: plain.orgId }, "made before keying", pool, []);
    await keyingIdle();
    expect(await keyed()).toBe(false);
    // An app whose AI writes are stored, as on a real server.
    const writing = createApp(
      testAppDeps({ docWriter: createDocWriter({ hocuspocus: { documents: new Map() } } as unknown as Parameters<typeof createDocWriter>[0]) }),
    );
    const call = await writing.request("/api/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_note", arguments: { vaultId: plain.orgId, relPath: "ai.md", content: "from an AI tool" } } }),
    });
    expect(call.status).toBe(200);
    // The first write itself goes through, already sealed: it never races the keying.
    const body = JSON.stringify(await call.json());
    expect(body).not.toContain("isError\":true");
    expect(body).toContain("ai.md");
    expect(await keyed()).toBe(true);
    expect(await serverHoldsKeys([plain.vaultId], pool)).toBe(true);
    let rows = { rows: [{ plain: 0, sealed: 0 }] } as { rows: { plain: number; sealed: number }[] };
    for (let i = 0; i < 50 && rows.rows[0].plain + rows.rows[0].sealed === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
      rows = await pool.query(
      `SELECT (SELECT count(*) FROM doc_updates u JOIN notes n ON n.id = u.doc_id
                 WHERE n.vault_id = $1 AND u.update IS NOT NULL)::int
             + (SELECT count(*) FROM doc_snapshots s JOIN notes n ON n.id = s.doc_id
                 WHERE n.vault_id = $1 AND s.snapshot IS NOT NULL)::int AS plain,
              (SELECT count(*) FROM doc_updates u JOIN notes n ON n.id = u.doc_id
                 WHERE n.vault_id = $1 AND u.update_enc IS NOT NULL)::int
             + (SELECT count(*) FROM doc_snapshots s JOIN notes n ON n.id = s.doc_id
                 WHERE n.vault_id = $1 AND s.snapshot_enc IS NOT NULL)::int AS sealed`,
      [plain.vaultId],
    );
    }
    expect(rows.rows[0].plain).toBe(0);
    expect(rows.rows[0].sealed).toBeGreaterThan(0);
  });

  it("an AI write right after an app started keying the vault waits for it and goes through sealed", async () => {
    const plain = await setup({ keyed: false });
    const keyed = async () =>
      (await pool.query("SELECT vk_check IS NOT NULL AS k FROM vaults WHERE id = $1", [plain.vaultId])).rows[0].k as boolean;
    await refreshKeyCoverage(pool);
    expect(clientHeldKeysAdvertised(pool)).toBe(false);
    const { token } = await createMcpToken({ userId: plain.owner.userId, organizationId: plain.orgId }, "made before keying", pool, []);
    await keyingIdle();
    expect(await keyed()).toBe(false);
    // An app's request started keying a moment before; the keying is held
    // open (the vault row locked) while the AI write arrives.
    const holder = await pool.connect();
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM vaults WHERE id = $1 FOR UPDATE", [plain.vaultId]);
    keyVaultSoon(plain.vaultId);
    // An app whose AI writes are stored, as on a real server.
    const writing = createApp(
      testAppDeps({ docWriter: createDocWriter({ hocuspocus: { documents: new Map() } } as unknown as Parameters<typeof createDocWriter>[0]) }),
    );
    const pending = writing.request("/api/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_note", arguments: { vaultId: plain.orgId, relPath: "ai.md", content: "from an AI tool" } } }),
    });
    await new Promise((r) => setTimeout(r, 300));
    await holder.query("COMMIT");
    holder.release();
    const call = await pending;
    expect(call.status).toBe(200);
    // The first write itself goes through, already sealed: it never races the keying.
    const body = JSON.stringify(await call.json());
    expect(body).not.toContain("isError\":true");
    expect(body).toContain("ai.md");
    expect(await keyed()).toBe(true);
    expect(await serverHoldsKeys([plain.vaultId], pool)).toBe(true);
    let rows = { rows: [{ plain: 0, sealed: 0 }] } as { rows: { plain: number; sealed: number }[] };
    for (let i = 0; i < 50 && rows.rows[0].plain + rows.rows[0].sealed === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
      rows = await pool.query(
      `SELECT (SELECT count(*) FROM doc_updates u JOIN notes n ON n.id = u.doc_id
                 WHERE n.vault_id = $1 AND u.update IS NOT NULL)::int
             + (SELECT count(*) FROM doc_snapshots s JOIN notes n ON n.id = s.doc_id
                 WHERE n.vault_id = $1 AND s.snapshot IS NOT NULL)::int AS plain,
              (SELECT count(*) FROM doc_updates u JOIN notes n ON n.id = u.doc_id
                 WHERE n.vault_id = $1 AND u.update_enc IS NOT NULL)::int
             + (SELECT count(*) FROM doc_snapshots s JOIN notes n ON n.id = s.doc_id
                 WHERE n.vault_id = $1 AND s.snapshot_enc IS NOT NULL)::int AS sealed`,
      [plain.vaultId],
    );
    }
    expect(rows.rows[0].plain).toBe(0);
    expect(rows.rows[0].sealed).toBeGreaterThan(0);
  });

  it("once the server keyed a vault itself, the old key steps never come back, even after CLIENT_HELD_VAULT_KEYS=off is unset", async () => {
    const lacks = await setup({ keyed: true }); // a vault whose key only computers hold
    const plain = await setup({ keyed: false });
    await refreshKeyCoverage(pool);
    expect(clientHeldKeysAdvertised(pool)).toBe(true);
    process.env.CLIENT_HELD_VAULT_KEYS = "off";
    try {
      expect(clientHeldKeysAdvertised(pool)).toBe(false);
      expect(await keyVaultOnServer(plain.vaultId, pool)).toBe("keyed");
    } finally {
      delete process.env.CLIENT_HELD_VAULT_KEYS;
    }
    // A restart (memory gone) with the setting removed: still over.
    resetServerKeysForTests();
    await refreshKeyCoverage(pool);
    expect(clientHeldKeysAdvertised(pool)).toBe(false);
    expect(lacks.vaultId).toBeTruthy();
  });

  it("a write that looked before the server keyed the vault is sealed with the server's copy, never refused", async () => {
    // Keyed with a server copy (e.g. by another server process between this
    // writer's look and its write): the write goes in sealed.
    const v = await setup({ keyed: false });
    const docId = await seedNote(v.vaultId, null, "race.md", v.owner.userId);
    await refreshKeyCoverage(pool);
    expect(clientHeldKeysAdvertised(pool)).toBe(false);
    expect(await keyVaultOnServer(v.vaultId, pool)).toBe("keyed");
    const doc = new Y.Doc();
    doc.getText("content").insert(0, "written while the keying committed");
    await appendUpdate(docId, Y.encodeStateAsUpdate(doc), pool);
    const r = await pool.query(
      "SELECT count(*) FILTER (WHERE update IS NOT NULL)::int AS plain, count(*) FILTER (WHERE update_enc IS NOT NULL)::int AS sealed FROM doc_updates WHERE doc_id = $1",
      [docId],
    );
    expect(r.rows[0]).toEqual({ plain: 0, sealed: 1 });
    const held = await serverVaultKey(v.vaultId, pool);
    const state = await loadDocState(docId, pool, { vaultId: v.vaultId, key: held!.key, generation: held!.generation });
    const back = new Y.Doc();
    Y.applyUpdate(back, state!);
    expect(back.getText("content").toString()).toBe("written while the keying committed");

    // Keyed with no server copy (a key only computers hold): refused, as before.
    const other = await setup({ keyed: true });
    const otherDoc = await seedNote(other.vaultId, null, "kept.md", other.owner.userId);
    await expect(appendUpdate(otherDoc, Y.encodeStateAsUpdate(doc), pool)).rejects.toThrow();
    const none = await pool.query("SELECT count(*)::int AS n FROM doc_updates WHERE doc_id = $1", [otherDoc]);
    expect(none.rows[0].n).toBe(0);
  });

  it("an AI connection's consent finishes with the server's copies and no key from the app", async () => {
    const s = await setup();
    const id = `consent-${Date.now()}`;
    await pool.query(
      `INSERT INTO oauth_consents (id, user_id, client_id, organization_id, expires_at)
       VALUES ($1, $2, 'client', $3, now() + interval '10 minutes')`,
      [id, s.owner.userId, s.orgId],
    );
    expect(await completeConsent(id, s.owner.userId, "", pool)).toEqual({ ok: false, status: 409, code: "key_required" });
    await depositServerKey(s.vaultId, s.vk, 1, pool);
    expect(await completeConsent(id, s.owner.userId, "", pool)).toEqual({ ok: true });
  });

  it("the recovery import: lists vaults without a server copy and keeps only a key that opens the check", async () => {
    vi.stubEnv("KEY_RECOVERY_PUBLIC_KEY", randomBytes(32).toString("base64"));
    const admin = "a".repeat(40);
    vi.stubEnv("KEY_RECOVERY_ADMIN_TOKEN", admin);
    const s = await setup();
    const list = async () =>
      ((await (await app.request("/api/admin/key-recovery-missing", { headers: { "x-baalda-recovery-admin": admin } })).json()) as {
        vaults: Array<{ vaultId: string }>;
      }).vaults.map((v) => v.vaultId);
    expect(await list()).toEqual([s.vaultId]);
    const put = (vk: Buffer, token = admin) =>
      app.request(`/api/admin/key-recovery/${s.vaultId}/server-key`, {
        method: "POST",
        headers: { "x-baalda-recovery-admin": token, "x-baalda-vk": b64(vk) },
      });
    expect((await put(s.vk, "wrong-token-wrong-token-wrong-token-xx")).status).toBe(404);
    expect((await put(randomBytes(32))).status).toBe(409);
    expect((await put(s.vk)).status).toBe(201);
    expect(await list()).toEqual([]);
  });
});
