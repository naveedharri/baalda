import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import {
  createVersionCapture,
  MAX_VERSIONS_PER_NOTE,
  recordVersion,
  sha256Hex,
} from "../src/versions/capture.js";
import {
  applyDocPushBatch,
  BULK_ORIGIN,
  BULK_SEED_ORIGIN,
  setDocBatchRuntime,
  type DocApplyItem,
} from "../src/sync/doc-batch.js";
import { recordingAppDeps, type RecordingAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
import { loadEditStamps } from "../src/sync/edit-stamps.js";
import { resetDb } from "./helpers/db.js";
import * as Y from "yjs";
import { flushIndexQueue } from "../src/index/indexer.js";
import {
  seedFolder,
  seedLock,
  seedMember,
  seedNote,
  seedOrg,
  seedShare,
  seedVault,
} from "./helpers/seed.js";

/**
 * Per-note version history: automatic capture at the end of an edit session,
 * the "last edited by" stamp that rides the same signal, and the HTTP surface
 * (which is gated by the SAME per-doc ACL as sync — a `locked` share caps at
 * view, so listing works and reverting 403s).
 */

let rec: RecordingAppDeps;
let app: ReturnType<typeof createApp>;

/** A Yjs update that sets a note's body to `text` — the wire shape a batch
 *  push carries, built the same way `tests/bulk-docs-batch.test.ts` builds it. */
function updateFor(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}

/** A `vi.waitFor` callback: passes once `docId` holds exactly `n` versions. */
function versionCount(docId: string, n: number) {
  return async () => {
    const { rowCount } = await pool.query("SELECT id FROM note_versions WHERE doc_id = $1", [docId]);
    expect(rowCount).toBe(n);
  };
}

function api(user: TestUser | null, path: string, init: RequestInit = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
  return app.fetch(new Request(`http://local${path}`, { ...init, headers }));
}

describe("per-note versions", () => {
  beforeEach(async () => {
    await resetDb();
    rec = recordingAppDeps();
    app = createApp(rec.deps);
  });
  afterEach(() => setDocBatchRuntime(null));
  afterAll(async () => {
    await pool.end();
  });

  // ── capture ──────────────────────────────────────────────────────────────

  it("captures one version when a doc's edit session goes idle", async () => {
    const user = await signUp("cap@t.com");
    const org = await seedOrg("Acme", "acme-v1");
    await seedMember(org, user.userId, "owner");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", user.userId);
    rec.docWriter.store.set(docId, "# Draft\n\nbody");

    const capture = createVersionCapture({
      docWriter: rec.docWriter,
      onRegistryChanged: rec.deps.onRegistryChanged,
      // Long idle window: the flush hook is what ends the session here, exactly
      // as the timer would 10 minutes later.
      idleMs: 60_000,
    });
    capture.touch(vault, docId, user.userId);
    capture.touch(vault, docId, user.userId);
    await capture.flush(docId);
    capture.stop();

    const { rows } = await pool.query(
      `SELECT v.doc_id, v.vault_id, COALESCE(v.content, t.content) AS content, v.sha256, v.cause, v.author_id FROM note_versions v LEFT JOIN note_texts t ON t.doc_id = v.doc_id AND t.sha256 = v.sha256`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].doc_id).toBe(docId);
    expect(rows[0].vault_id).toBe(vault);
    expect(rows[0].content).toBe("# Draft\n\nbody");
    expect(rows[0].sha256).toBe(sha256Hex("# Draft\n\nbody"));
    expect(rows[0].cause).toBe("idle");
    expect(rows[0].author_id).toBe(user.userId);
  });

  it("skips a capture whose content is identical to the newest version", async () => {
    const user = await signUp("dedupe@t.com");
    const org = await seedOrg("Acme", "acme-v2");
    await seedMember(org, user.userId, "owner");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", user.userId);
    rec.docWriter.store.set(docId, "same text");

    const capture = createVersionCapture({ docWriter: rec.docWriter, idleMs: 60_000 });
    capture.touch(vault, docId, user.userId);
    await capture.flush(docId);
    capture.touch(vault, docId, user.userId);
    await capture.flush(docId);
    expect(await countVersions(docId)).toBe(1);

    rec.docWriter.store.set(docId, "changed");
    capture.touch(vault, docId, user.userId);
    await capture.flush(docId);
    capture.stop();
    expect(await countVersions(docId)).toBe(2);
  });

  it("attributes an unauthenticated (pre-attribution token) edit to nobody", async () => {
    const org = await seedOrg("Acme", "acme-v3");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md");
    rec.docWriter.store.set(docId, "anonymous work");

    const capture = createVersionCapture({ docWriter: rec.docWriter, idleMs: 60_000 });
    capture.touch(vault, docId, null);
    await capture.flush(docId);
    capture.stop();

    const { rows } = await pool.query("SELECT author_id FROM note_versions WHERE doc_id = $1", [
      docId,
    ]);
    expect(rows[0].author_id).toBeNull();
  });

  it(`keeps at most ${MAX_VERSIONS_PER_NOTE} versions per note and the hour's first, dropping the others`, async () => {
    const org = await seedOrg("Acme", "acme-v4");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md");

    for (let i = 0; i < MAX_VERSIONS_PER_NOTE + 7; i++) {
      await recordVersion({ vaultId: vault, docId, content: `v${i}`, cause: "idle", authorId: null });
    }
    const { rows } = await pool.query<{ content: string }>(
      `SELECT COALESCE(v.content, t.content) AS content FROM note_versions v LEFT JOIN note_texts t ON t.doc_id = v.doc_id AND t.sha256 = v.sha256 WHERE v.doc_id = $1 ORDER BY v.id ASC`,
      [docId],
    );
    const texts = rows.map((r) => r.content);
    expect(rows.length).toBeLessThanOrEqual(MAX_VERSIONS_PER_NOTE + 4);
    expect(texts[0]).toBe("v0");
    expect(texts).toContain("v7");
    expect(texts).not.toContain("v1");
    expect(rows[rows.length - 1].content).toBe(`v${MAX_VERSIONS_PER_NOTE + 6}`);
  });

  it("a burst of new versions never pushes out the earlier hours and days", async () => {
    const org = await seedOrg("Acme", "acme-v5");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md");
    for (const [text, ago] of [["last week", "7 days"], ["yesterday", "1 day"], ["earlier", "3 hours"]] as const) {
      await recordVersion({ vaultId: vault, docId, content: text, cause: "idle", authorId: null });
      await pool.query(
        "UPDATE note_versions SET created_at = now() - $2::interval WHERE id = (SELECT max(id) FROM note_versions WHERE doc_id = $1)",
        [docId, ago],
      );
    }
    for (let i = 0; i < MAX_VERSIONS_PER_NOTE + 20; i++) {
      await recordVersion({ vaultId: vault, docId, content: `b${i}`, cause: "idle", authorId: null });
    }
    const { rows } = await pool.query<{ content: string }>(
      `SELECT COALESCE(v.content, t.content) AS content FROM note_versions v LEFT JOIN note_texts t ON t.doc_id = v.doc_id AND t.sha256 = v.sha256 WHERE v.doc_id = $1 ORDER BY v.id ASC`,
      [docId],
    );
    expect(rows.slice(0, 3).map((r) => r.content)).toEqual(["last week", "yesterday", "earlier"]);
    expect(rows.length).toBeLessThanOrEqual(MAX_VERSIONS_PER_NOTE + 8);
  });

  it("stamps last_edited_by/at on the first touch and broadcasts it", async () => {
    const user = await signUp("stamp@t.com");
    const org = await seedOrg("Acme", "acme-v5");
    await seedMember(org, user.userId, "owner");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", user.userId);
    rec.docWriter.store.set(docId, "hello");

    const capture = createVersionCapture({
      docWriter: rec.docWriter,
      onRegistryChanged: rec.deps.onRegistryChanged,
      idleMs: 60_000,
    });
    capture.touch(vault, docId, user.userId);
    // The stamp is fire-and-forget inside touch(); let it land.
    await capture.drain();
    capture.stop();

    const { rows } = await pool.query<{ last_edited_by: string; last_edited_at: Date | null }>(
      "SELECT last_edited_by, last_edited_at FROM notes WHERE id = $1",
      [docId],
    );
    expect(rows[0].last_edited_by).toBe(user.userId);
    expect(rows[0].last_edited_at).not.toBeNull();
    expect(rec.registryBroadcasts).toContainEqual({ vaultId: vault, originId: null });
  });

  // The row and the broadcast are on different clocks on purpose (#104): a
  // script or an agent polls `notes.updated_at` to learn whether its write
  // landed, so every stored change has to move it (at once for the first, then
  // within the gap) — while the vault-wide `registry-changed` re-pull it
  // triggers stays throttled to once a minute.
  it("stamps the row for every touch but broadcasts at most once a minute", async () => {
    const user = await signUp("stamp2@t.com");
    const org = await seedOrg("Acme", "acme-v5b");
    await seedMember(org, user.userId, "owner");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", user.userId);
    rec.docWriter.store.set(docId, "hello");

    const capture = createVersionCapture({
      docWriter: rec.docWriter,
      onRegistryChanged: rec.deps.onRegistryChanged,
      idleMs: 60_000,
      stampGapMs: 300,
    });
    const stampedAt = async (): Promise<{ updated: number; edited: number }> => {
      const { rows } = await pool.query<{ updated_at: Date; last_edited_at: Date | null }>(
        "SELECT updated_at, last_edited_at FROM notes WHERE id = $1",
        [docId],
      );
      return { updated: rows[0].updated_at.getTime(), edited: rows[0].last_edited_at?.getTime() ?? 0 };
    };
    // The stamp is fire-and-forget: wait for the row itself, not for a fixed
    // time a busy machine can overrun.
    const stampedAfter = async (before: number) => {
      for (const end = Date.now() + 10_000; ; ) {
        const at = await stampedAt();
        if (at.edited > before || Date.now() > end) return at;
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    capture.touch(vault, docId, user.userId);
    const first = await stampedAfter(0);
    expect(first.edited).toBeGreaterThan(0);
    await vi.waitFor(() => expect(rec.registryBroadcasts).toHaveLength(1), 5_000);

    capture.touch(vault, docId, user.userId); // same editor, well inside the 60 s window
    const second = await stampedAfter(first.edited); // …written when the gap ends
    capture.stop();

    expect(second.updated).toBeGreaterThan(first.updated);
    expect(second.edited).toBeGreaterThan(first.edited);
    expect(rec.registryBroadcasts).toHaveLength(1); // …and still only one fan-out
  });

  it("one note's stamps land in the order they were made, even when the first is slow", async () => {
    const user = await signUp("stamp-order@t.com");
    const other = await signUp("stamp-order2@t.com");
    const org = await seedOrg("Acme", "acme-order");
    await seedMember(org, user.userId, "owner");
    await seedMember(org, other.userId, "admin");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", user.userId);
    rec.docWriter.store.set(docId, "hello");
    // The first row write is held back, as on a busy connection.
    let held = true;
    const slowFirst = {
      query: (async (text: string, params?: unknown[]) => {
        if (held && /UPDATE notes\s+SET last_edited_by/.test(text)) {
          held = false;
          await new Promise((r) => setTimeout(r, 300));
        }
        return pool.query(text, params as unknown[]);
      }) as typeof pool.query,
    };
    const capture = createVersionCapture({
      docWriter: rec.docWriter,
      onRegistryChanged: rec.deps.onRegistryChanged,
      idleMs: 60_000,
      stampGapMs: 60_000,
      db: slowFirst as never,
    });
    capture.touch(vault, docId, user.userId); // written at once (slowly)
    capture.touch(vault, docId, other.userId); // another editor's first edit: at once too
    await capture.drain();
    capture.stop();
    await new Promise((r) => setTimeout(r, 500)); // past the held write
    const { rows } = await pool.query<{ last_edited_by: string }>("SELECT last_edited_by FROM notes WHERE id = $1", [docId]);
    expect(rows[0].last_edited_by).toBe(other.userId);
  });

  it("a clean stop writes the owed stamp and the open session's version at once", async () => {
    const user = await signUp("stamp-drain@t.com");
    const other = await signUp("stamp-drain2@t.com");
    const org = await seedOrg("Acme", "acme-drain");
    await seedMember(org, user.userId, "owner");
    await seedMember(org, other.userId, "admin");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", user.userId);
    rec.docWriter.store.set(docId, "hello");
    const capture = createVersionCapture({
      docWriter: rec.docWriter,
      onRegistryChanged: rec.deps.onRegistryChanged,
      idleMs: 60_000,
      stampGapMs: 60_000,
    });
    capture.touch(vault, docId, user.userId);
    await new Promise((r) => setTimeout(r, 100));
    // Inside the gap: owed one write when the gap ends, a minute from now.
    capture.touch(vault, docId, other.userId);
    capture.touch(vault, docId, user.userId);
    await capture.drain();
    capture.stop();
    const { rows } = await pool.query<{ last_edited_by: string }>("SELECT last_edited_by FROM notes WHERE id = $1", [docId]);
    expect(rows[0].last_edited_by).toBe(user.userId);
    await versionCount(docId, 1)();
  });

  it("typing writes the row at once, then once per gap, and once more after the last key", async () => {
    const GAP = 1_000;
    const user = await signUp("stamp-burst@t.com");
    const other = await signUp("stamp-burst2@t.com");
    const org = await seedOrg("Acme", "acme-v5c");
    await seedMember(org, user.userId, "owner");
    await seedMember(org, other.userId, "admin");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", user.userId);
    const quiet = await seedNote(vault, null, "quiet.md", user.userId);
    rec.docWriter.store.set(docId, "hello");

    // Count the row writes themselves.
    const writes: string[] = [];
    const counting = {
      query: ((text: string, params?: unknown[]) => {
        if (/UPDATE notes\s+SET last_edited_by/.test(text)) writes.push(String(params?.[1]));
        return pool.query(text, params as unknown[]);
      }) as typeof pool.query,
    };
    const capture = createVersionCapture({
      docWriter: rec.docWriter,
      onRegistryChanged: rec.deps.onRegistryChanged,
      idleMs: 60_000,
      stampGapMs: GAP,
      db: counting as never,
    });
    const row = async (id = docId) =>
      (
        await pool.query<{ last_edited_by: string | null; last_edited_at: Date | null }>(
          "SELECT last_edited_by, last_edited_at FROM notes WHERE id = $1",
          [id],
        )
      ).rows[0];
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    // A write that is due is waited for (a busy machine runs timers late).
    const until = async (ok: () => Promise<boolean> | boolean, ms = 5_000) => {
      const end = Date.now() + ms;
      while (!(await ok()) && Date.now() < end) await wait(20);
    };

    // A key every 25 ms for one and a half gaps: the first is written at once…
    const began = Date.now();
    capture.touch(vault, docId, user.userId);
    await until(async () => (await row()).last_edited_at != null);
    expect(writes).toEqual([user.userId]);
    const first = (await row()).last_edited_at!.getTime();
    while (Date.now() - began < GAP * 1.5) {
      capture.touch(vault, docId, user.userId);
      await wait(25);
    }
    const typedFor = Date.now() - began;
    // …the rest once per gap, not once per key…
    expect(writes.length).toBeLessThanOrEqual(Math.ceil(typedFor / GAP) + 1);
    expect(writes.length).toBeGreaterThanOrEqual(2);
    // …and the row is exact one gap after the last key.
    await until(async () => (await row()).last_edited_at!.getTime() > first + typedFor - GAP);
    expect((await row()).last_edited_at!.getTime()).toBeGreaterThan(first + typedFor - GAP);
    await wait(GAP + 100);
    const settled = writes.length;
    await wait(GAP + 100);
    expect(writes.length).toBe(settled); // nothing owed, nothing written

    // Another editor's first edit is written at once, even inside the gap…
    capture.touch(vault, docId, user.userId);
    capture.touch(vault, docId, other.userId);
    await until(async () => (await row()).last_edited_by === other.userId);
    expect((await row()).last_edited_by).toBe(other.userId);
    // …and after that the two share the gap: the last one typing is on the row.
    capture.touch(vault, docId, user.userId);
    await wait(60);
    expect((await row()).last_edited_by).toBe(other.userId);
    await until(async () => (await row()).last_edited_by === user.userId);
    expect((await row()).last_edited_by).toBe(user.userId);

    // One note's gap never delays another note.
    capture.touch(vault, quiet, user.userId);
    await until(async () => (await row(quiet)).last_edited_by === user.userId, GAP / 2);
    expect((await row(quiet)).last_edited_by).toBe(user.userId);

    // What a gap still owes is written when the server stops.
    capture.touch(vault, quiet, user.userId);
    const before = writes.length;
    capture.stop();
    await until(() => writes.length > before);
    expect(writes.length).toBe(before + 1);
    await wait(GAP + 100);
    expect(writes.length).toBe(before + 1);
  });

  /**
   * The #98 shape, re-run for the version machinery: a bulk push is ONE editor
   * touching ONE vault in one second, and it used to fire a null-origin
   * `registry-changed` PER DOC. A null origin marks the channel's 120 ms
   * coalescing window anonymous, which forces `origins = []` — so every frame
   * landed on every subscriber INCLUDING the pushing client, and each one cost a
   * whole-vault ACL recompute plus a registry re-pull. At ~8/s for the length of
   * an import.
   *
   * The throttle is now keyed by vault rather than by doc: same rule ("announce
   * when the editor changes hands, else at most once a minute"), applied at the
   * scope the broadcast actually has.
   */
  it("two people typing in one note: one notice each, a row write per gap, the last one typing is on the row", async () => {
    const a = await signUp("co-a@t.com");
    const b = await signUp("co-b@t.com");
    const org = await seedOrg("Acme", "acme-v5co");
    await seedMember(org, a.userId, "owner");
    await seedMember(org, b.userId, "admin");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "shared.md", a.userId);
    const writes: string[] = [];
    const counting = {
      query: ((text: string, params?: unknown[]) => {
        if (/UPDATE notes\s+SET last_edited_by/.test(text)) writes.push(String(params?.[1]));
        return pool.query(text, params as unknown[]);
      }) as typeof pool.query,
    };
    const heard: Array<string | undefined> = [];
    const capture = createVersionCapture({
      docWriter: rec.docWriter,
      onRegistryChanged: (_v, _o, id) => heard.push(id),
      idleMs: 60_000,
      stampGapMs: 300,
      db: counting as never,
    });
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const began = Date.now();
    for (let i = 0; i < 30; i++) {
      capture.touch(vault, docId, i % 2 === 0 ? a.userId : b.userId);
      await wait(20);
    }
    capture.touch(vault, docId, a.userId); // A types last
    const typedFor = Date.now() - began;
    await wait(450);
    capture.stop();
    await wait(100);
    // Before: 31 row writes and 31 notices (each one a notes listing by every reader's app).
    expect(heard).toEqual([docId, docId]);
    expect(writes.length).toBeLessThanOrEqual(Math.ceil(typedFor / 300) + 2);
    const { rows } = await pool.query<{ last_edited_by: string }>("SELECT last_edited_by FROM notes WHERE id = $1", [docId]);
    expect(rows[0].last_edited_by).toBe(a.userId);
  });

  it("a person's edit names its note in the notice; a bulk push names none, so everyone hears it", async () => {
    const user = await signUp("notice-named@t.com");
    const org = await seedOrg("Acme", "acme-v5n");
    await seedMember(org, user.userId, "owner");
    const vault = await seedVault(org);
    const live = await seedNote(vault, null, "live.md", user.userId);
    const pushed = [await seedNote(vault, null, "p1.md", user.userId), await seedNote(vault, null, "p2.md", user.userId)];
    const heard: Array<string | undefined> = [];
    const capture = createVersionCapture({
      docWriter: rec.docWriter,
      onRegistryChanged: (_vaultId, _origin, docId) => heard.push(docId),
      idleMs: 60_000,
    });
    capture.touch(vault, live, user.userId);
    await new Promise((r) => setTimeout(r, 150));
    expect(heard).toEqual([live]);
    for (const id of pushed) capture.touch(vault, id, user.userId, BULK_ORIGIN);
    await new Promise((r) => setTimeout(r, 150));
    capture.stop();
    // One notice for the push, and it must not single out one of its notes:
    // someone who reads p2 but not p1 has to hear it too.
    expect(heard).toEqual([live, undefined]);
  });

  it("a 50-doc batch from one editor is at most ONE broadcast", async () => {
    const user = await signUp("batch-stamp@t.com");
    const org = await seedOrg("Acme", "acme-v5d");
    await seedMember(org, user.userId, "owner");
    const vault = await seedVault(org);
    const docIds: string[] = [];
    for (let i = 0; i < 50; i++) {
      const id = await seedNote(vault, null, `n${i}.md`, user.userId);
      rec.docWriter.store.set(id, "hello");
      docIds.push(id);
    }

    const capture = createVersionCapture({
      docWriter: rec.docWriter,
      onRegistryChanged: rec.deps.onRegistryChanged,
      idleMs: 60_000,
    });
    for (const docId of docIds) capture.touch(vault, docId, user.userId, BULK_SEED_ORIGIN);
    // The stamps are fire-and-forget inside touch(); wait for all 50 to land.
    const stamped = async (): Promise<number> =>
      (
        await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM notes WHERE vault_id = $1 AND last_edited_by = $2",
          [vault, user.userId],
        )
      ).rows[0].n;
    for (let i = 0; i < 100 && (await stamped()) < 50; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    capture.stop();

    expect(rec.registryBroadcasts.length).toBeLessThanOrEqual(1);
    // Every row is still stamped — attribution is not what was throttled (#104).
    expect(await stamped()).toBe(50);

    // …and the coalescing is BULK-only. The same person hand-editing one of the
    // notes they just imported announces at once: keying the live throttle by
    // vault too meant an import swallowed the human's very next edit — and every
    // teammate's "edited by X, <time>" — for up to 60 s.
    const before = rec.registryBroadcasts.length;
    const live = createVersionCapture({
      docWriter: rec.docWriter,
      onRegistryChanged: rec.deps.onRegistryChanged,
      idleMs: 60_000,
    });
    live.touch(vault, docIds[0], user.userId);
    await new Promise((r) => setTimeout(r, 100));
    live.stop();
    expect(rec.registryBroadcasts.length).toBe(before + 1);
  });

  /**
   * …and a bulk seed arms no ten-minute idle timer. 5,000 of those were 5,000
   * live timers and 5,000 `Session` objects that later fired at once, each a
   * SELECT plus a full `loadDocState` + `Y.Doc` rebuild — for a doc that had
   * just received its FIRST copy of its own `.md` and so had no prior state a
   * version could preserve.
   */
  it("a bulk SEED captures no idle version — but a plain bulk merge does", async () => {
    const user = await signUp("bulk-noversion@t.com");
    const org = await seedOrg("Acme", "acme-v5e");
    await seedMember(org, user.userId, "owner");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", user.userId);
    rec.docWriter.store.set(docId, "seeded from disk");

    const capture = createVersionCapture({
      docWriter: rec.docWriter,
      onRegistryChanged: rec.deps.onRegistryChanged,
      idleMs: 10,
    });
    capture.touch(vault, docId, user.userId, BULK_SEED_ORIGIN);
    await new Promise((r) => setTimeout(r, 120));
    capture.stop();
    const seedOnly = await pool.query("SELECT id FROM note_versions WHERE doc_id = $1", [docId]);
    expect(seedOnly.rowCount).toBe(0);

    // A NON-seed batch write to the same doc does capture: `docs/batch` also
    // carries the live local-change drain, which is a merge into prior state.
    const bulk = createVersionCapture({
      docWriter: rec.docWriter,
      onRegistryChanged: rec.deps.onRegistryChanged,
      idleMs: 10,
    });
    rec.docWriter.store.set(docId, "rewritten in bulk");
    bulk.touch(vault, docId, user.userId, BULK_ORIGIN);
    // The idle timer fires after 10 ms, but the capture behind it is three
    // sequential queries; on a slow runner they outlast any fixed sleep, and a
    // capture still in flight then lands in the NEXT test's freshly reset DB.
    // Wait for the row itself instead.
    await vi.waitFor(versionCount(docId, 1), { timeout: 5_000, interval: 20 });
    bulk.stop();

    // A human edit to the same doc still does, so this is a source filter and
    // not a switch that turned versions off.
    const human = createVersionCapture({
      docWriter: rec.docWriter,
      onRegistryChanged: rec.deps.onRegistryChanged,
      idleMs: 10,
    });
    rec.docWriter.store.set(docId, "and then typed on");
    human.touch(vault, docId, user.userId);
    await vi.waitFor(versionCount(docId, 2), { timeout: 5_000, interval: 20 });
    human.stop();
  });

  /**
   * H1: the skip is a SEED filter, not a "came in through the batch route"
   * filter. The desktop routes its live local-change drain through the same
   * `docs/batch` endpoint once enough notes changed at once — `expectEmpty:
   * false`, a real diff-merge into docs that already hold text. Tagging those
   * `bulk` too meant an AI rewriting 40 existing notes captured ZERO versions
   * while 24 captured 24: history that depended on how many files a tool
   * touched in one go, in exactly the case a restore point matters most.
   *
   * Driven through `applyDocPushBatch` (not `touch` directly) so what is pinned
   * is the wiring: which source the batch applier hands the hook for a seed and
   * for a merge.
   */
  it("a batch SEED captures nothing; a batch MERGE captures one version per doc", async () => {
    const user = await signUp("batch-versions@t.com");
    const org = await seedOrg("Acme", "acme-v5f");
    await seedMember(org, user.userId, "owner");
    const vault = await seedVault(org);

    const capture = createVersionCapture({
      docWriter: rec.docWriter,
      onRegistryChanged: rec.deps.onRegistryChanged,
      idleMs: 60_000, // `flush` ends each session, exactly as the timer would
    });
    setDocBatchRuntime({
      // No live docs in this test: every item takes the detached path, which is
      // the one that calls `onDocWritten`.
      server: { hocuspocus: { documents: new Map() } } as never,
      hooks: {
        onDocWritten: (v, d, u, src) => capture.touch(v, d, u, src),
      },
    });

    const seeded: string[] = [];
    for (let i = 0; i < 50; i++) {
      const id = await seedNote(vault, null, `seed${i}.md`, user.userId);
      rec.docWriter.store.set(id, `first copy ${i}`);
      seeded.push(id);
    }
    const seedItems: DocApplyItem[] = seeded.map((docId, i) => ({
      docId,
      update: updateFor(`first copy ${i}`),
      expectEmpty: true,
    }));
    const seedOut = await applyDocPushBatch(vault, seedItems, { userId: user.userId });
    expect(seedOut.every((r) => r.outcome === "applied")).toBe(true);
    for (const id of seeded) await capture.flush(id);
    expect(await pool.query("SELECT id FROM note_versions")).toMatchObject({ rowCount: 0 });

    // Now the merge: 30 of those docs already hold text, and a tool rewrites
    // them in one drain. `expectEmpty` is false — there IS prior state.
    const merged = seeded.slice(0, 30);
    for (const [i, id] of merged.entries()) rec.docWriter.store.set(id, `rewritten ${i}`);
    const mergeItems: DocApplyItem[] = merged.map((docId, i) => ({
      docId,
      update: updateFor(`rewritten ${i}`),
    }));
    const mergeOut = await applyDocPushBatch(vault, mergeItems, { userId: user.userId });
    expect(mergeOut.every((r) => r.outcome === "applied")).toBe(true);
    for (const id of merged) await capture.flush(id);
    capture.stop();

    // One per doc — exactly what 30 single writes down the live path produce.
    const { rows } = await pool.query<{ doc_id: string; content: string }>(
      `SELECT v.doc_id, COALESCE(v.content, t.content) AS content FROM note_versions v LEFT JOIN note_texts t ON t.doc_id = v.doc_id AND t.sha256 = v.sha256`,
    );
    expect(rows).toHaveLength(30);
    expect(new Set(rows.map((r) => r.doc_id))).toEqual(new Set(merged));
    // …and the untouched 20 still have none.
    expect(rows.some((r) => seeded.slice(30).includes(r.doc_id))).toBe(false);
    // The batch path defers its re-index; drain it so no timer fires after the
    // suite closes the pool.
    await flushIndexQueue();
  });

  it("broadcasts immediately when the editor changes hands", async () => {
    const owner = await signUp("hands-a@t.com");
    const mate = await signUp("hands-b@t.com");
    const org = await seedOrg("Acme", "acme-v5c");
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, mate.userId, "member");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", owner.userId);
    rec.docWriter.store.set(docId, "hello");

    const capture = createVersionCapture({
      docWriter: rec.docWriter,
      onRegistryChanged: rec.deps.onRegistryChanged,
      idleMs: 60_000,
    });
    capture.touch(vault, docId, owner.userId);
    await new Promise((r) => setTimeout(r, 100));
    expect(rec.registryBroadcasts).toHaveLength(1);

    capture.touch(vault, docId, mate.userId); // different editor → no throttle
    await new Promise((r) => setTimeout(r, 100));
    capture.stop();

    expect(rec.registryBroadcasts).toHaveLength(2);
    const { rows } = await pool.query<{ last_edited_by: string }>(
      "SELECT last_edited_by FROM notes WHERE id = $1",
      [docId],
    );
    expect(rows[0].last_edited_by).toBe(mate.userId);
  });

  it("surfaces the stamp on GET /api/notes (name joined in)", async () => {
    const user = await signUp("surf@t.com");
    const org = await seedOrg("Acme", "acme-v6");
    await seedMember(org, user.userId, "owner");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", user.userId);
    await pool.query(
      "UPDATE notes SET last_edited_by = $2, last_edited_at = now() WHERE id = $1",
      [docId, user.userId],
    );

    const res = await api(user, `/api/notes?vaultId=${vault}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      notes: Array<{
        id: string;
        last_edited_by: string | null;
        last_edited_by_name: string | null;
        last_edited_at: string | null;
      }>;
    };
    const note = body.notes.find((n) => n.id === docId)!;
    expect(note.last_edited_by).toBe(user.userId);
    expect(note.last_edited_by_name).toBe("surf");
    expect(note.last_edited_at).not.toBeNull();

    // The line a meta frame carries is the listing's own, and only this vault's.
    const never = await seedNote(vault, null, "never.md", user.userId);
    const stamps = await loadEditStamps(vault, [docId, never]);
    expect([...stamps.values()]).toEqual([
      { docId, by: note.last_edited_by, name: note.last_edited_by_name, at: note.last_edited_at },
    ]);
    expect((await loadEditStamps(await seedVault(org, "Other"), [docId])).size).toBe(0);
  });

  // ── HTTP surface ─────────────────────────────────────────────────────────

  it("lists versions newest-first, without content", async () => {
    const owner = await signUp("list@t.com");
    const org = await seedOrg("Acme", "acme-v7");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", owner.userId);
    const first = await recordVersion({
      vaultId: vault,
      docId,
      content: "one",
      cause: "idle",
      authorId: owner.userId,
    });
    const second = await recordVersion({
      vaultId: vault,
      docId,
      content: "two",
      cause: "idle",
      authorId: owner.userId,
    });

    const res = await api(owner, `/api/notes/${docId}/versions`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      versions: Array<Record<string, unknown>>;
    };
    expect(body.versions.map((v) => v.id)).toEqual([second, first]);
    expect(body.versions[0]).toMatchObject({
      cause: "idle",
      authorId: owner.userId,
      authorName: "list",
      sha256: sha256Hex("two"),
      size: 3,
    });
    expect(body.versions[0].content).toBeUndefined();

    const detail = await api(owner, `/api/notes/${docId}/versions/${second}`);
    expect(detail.status).toBe(200);
    expect(((await detail.json()) as { content: string }).content).toBe("two");
  });

  it("404s a version id that belongs to another note", async () => {
    const owner = await signUp("cross@t.com");
    const org = await seedOrg("Acme", "acme-v8");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    const a = await seedNote(vault, null, "a.md", owner.userId);
    const b = await seedNote(vault, null, "b.md", owner.userId);
    const versionOfA = await recordVersion({
      vaultId: vault,
      docId: a,
      content: "secret",
      cause: "idle",
      authorId: owner.userId,
    });

    const res = await api(owner, `/api/notes/${b}/versions/${versionOfA}`);
    expect(res.status).toBe(404);
  });

  it("a viewer may list versions but may not revert; a stranger sees nothing", async () => {
    const owner = await signUp("owner8@t.com");
    const viewer = await signUp("viewer8@t.com");
    const stranger = await signUp("stranger8@t.com");
    const org = await seedOrg("Acme", "acme-v9");
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, viewer.userId, "member");
    await seedMember(org, stranger.userId, "member");
    const vault = await seedVault(org);
    const folder = await seedFolder(vault, null, "Shared", "Shared");
    const docId = await seedNote(vault, folder, "Shared/n.md", owner.userId);
    await seedShare(org, "folder", folder, viewer.userId, "view");
    const version = await recordVersion({
      vaultId: vault,
      docId,
      content: "old",
      cause: "idle",
      authorId: owner.userId,
    });
    rec.docWriter.store.set(docId, "new");

    expect((await api(viewer, `/api/notes/${docId}/versions`)).status).toBe(200);
    expect((await api(stranger, `/api/notes/${docId}/versions`)).status).toBe(403);
    const revert = await api(viewer, `/api/notes/${docId}/versions/${version}/revert`, {
      method: "POST",
    });
    expect(revert.status).toBe(403);
    expect(rec.docWriter.store.get(docId)).toBe("new");
  });

  it("a locked share caps an editor at view, so revert 403s", async () => {
    const owner = await signUp("owner9@t.com");
    const editor = await signUp("editor9@t.com");
    const org = await seedOrg("Acme", "acme-v10");
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, editor.userId, "member");
    const vault = await seedVault(org);
    const folder = await seedFolder(vault, null, "Locked", "Locked");
    const docId = await seedNote(vault, folder, "Locked/n.md", owner.userId);
    await seedShare(org, "folder", folder, editor.userId, "edit");
    await seedLock(org, "folder", folder, { type: "org" });
    const version = await recordVersion({
      vaultId: vault,
      docId,
      content: "old",
      cause: "idle",
      authorId: owner.userId,
    });

    expect((await api(editor, `/api/notes/${docId}/versions`)).status).toBe(200);
    const revert = await api(editor, `/api/notes/${docId}/versions/${version}/revert`, {
      method: "POST",
    });
    expect(revert.status).toBe(403);
  });

  it("reverting captures a pre-revert version, writes forward, and re-stamps", async () => {
    const owner = await signUp("revert@t.com");
    const org = await seedOrg("Acme", "acme-v11");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", owner.userId);
    const version = await recordVersion({
      vaultId: vault,
      docId,
      content: "the good version",
      cause: "idle",
      authorId: owner.userId,
    });
    // Live text has moved on since that version — so it must be saved first.
    rec.docWriter.store.set(docId, "a regrettable rewrite");
    rec.registryBroadcasts.length = 0;

    const res = await api(owner, `/api/notes/${docId}/versions/${version}/revert`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; preRevertVersionId: number | null };
    expect(body.ok).toBe(true);
    expect(body.preRevertVersionId).toBeTypeOf("number");

    const pre = await pool.query<{ content: string; cause: string; author_id: string }>(
      `SELECT COALESCE(v.content, t.content) AS content, v.cause, v.author_id FROM note_versions v LEFT JOIN note_texts t ON t.doc_id = v.doc_id AND t.sha256 = v.sha256 WHERE v.id = $1`,
      [body.preRevertVersionId],
    );
    expect(pre.rows[0]).toMatchObject({
      content: "a regrettable rewrite",
      cause: "pre-revert",
      author_id: owner.userId,
    });

    // Forward write, attributed to the reverter.
    expect(rec.docWriter.store.get(docId)).toBe("the good version");
    expect(rec.docWriter.writes.at(-1)).toMatchObject({
      docId,
      actor: { userId: owner.userId },
    });
    const stamped = await pool.query<{ last_edited_by: string }>(
      "SELECT last_edited_by FROM notes WHERE id = $1",
      [docId],
    );
    expect(stamped.rows[0].last_edited_by).toBe(owner.userId);
    expect(rec.registryBroadcasts).toContainEqual({ vaultId: vault, originId: null });
  });

  it("skips the pre-revert version when the live text is already the newest one", async () => {
    const owner = await signUp("nopre@t.com");
    const org = await seedOrg("Acme", "acme-v12");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", owner.userId);
    const older = await recordVersion({
      vaultId: vault,
      docId,
      content: "older",
      cause: "idle",
      authorId: owner.userId,
    });
    await recordVersion({
      vaultId: vault,
      docId,
      content: "current",
      cause: "idle",
      authorId: owner.userId,
    });
    rec.docWriter.store.set(docId, "current");

    const res = await api(owner, `/api/notes/${docId}/versions/${older}/revert`, {
      method: "POST",
    });
    const body = (await res.json()) as { preRevertVersionId: number | null };
    expect(body.preRevertVersionId).toBeNull();
    expect(rec.docWriter.store.get(docId)).toBe("older");
  });

  it("401s without a session and 404s an unknown note", async () => {
    const owner = await signUp("gate@t.com");
    expect((await api(null, "/api/notes/whatever/versions")).status).toBe(401);
    expect((await api(owner, "/api/notes/no-such-note/versions")).status).toBe(404);
  });
});

async function countVersions(docId: string): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM note_versions WHERE doc_id = $1",
    [docId],
  );
  return Number(rows[0].n);
}
