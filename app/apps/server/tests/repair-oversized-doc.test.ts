import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { config } from "../src/config.js";
import { pool } from "../src/db/pool.js";
import { addStateSize, CLOSE_NOTE_TOO_LARGE, noteSizeRefusal, noteStateCapBytes, noteStateRefusal, trackStateSize } from "../src/sync/hocuspocus.js";
import { appendUpdate, docStoredBytes, loadDocState, resetDocCrdt } from "../src/yjs/persistence.js";
import { recordingAppDeps, type RecordingAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import { seedMember, seedNote, seedOrg, seedShare, seedVault } from "./helpers/seed.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import { randomBytes } from "node:crypto";

/**
 * Repairing a doc that has grown past `MAX_NOTE_MB`.
 *
 * Such a doc is stuck in a way nothing else can undo: `beforeHandleMessage`
 * refuses it before a single update is applied, so no client can edit it back
 * down, and its bulk is edit HISTORY rather than text, so compaction cannot
 * shrink it either. A production vault had four (10–17 MB each, behind 0-byte
 * files), and each one cost a rejected socket on every reconnect of every
 * member — about one a second.
 */

let rec: RecordingAppDeps;
let app: ReturnType<typeof createApp>;

function api(user: TestUser | null, path: string, init: RequestInit = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
  return app.fetch(new Request(`http://local${path}`, { ...init, headers }));
}

/** A doc carrying `chars` of text, persisted the way a client's updates arrive. */
async function seedDocContent(docId: string, text: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Buffer.from(Y.encodeStateAsUpdate(doc)));
  doc.destroy();
}

describe("oversized-doc repair", () => {
  beforeEach(async () => {
    await resetDb();
    rec = recordingAppDeps();
    app = createApp(rec.deps);
  });
  afterAll(async () => {
    await pool.end();
  });

  it("pins the close code the desktop client keys its terminal state on", () => {
    // Mirrored as `CLOSE_NOTE_TOO_LARGE` in
    // apps/desktop/src/lib/sync/syncManager.ts. Separate packages, no shared
    // module — this literal is the only thing holding them in lockstep, and a
    // drift silently restores the infinite reconnect loop.
    expect(CLOSE_NOTE_TOO_LARGE).toBe(4413);
  });

  it("a doc's whole state has a limit too, whatever part of it the bytes went to", () => {
    const CAP = 10_000;
    const doc = new Y.Doc();
    trackStateSize(doc, 0);
    doc.on("update", (u: Uint8Array) => addStateSize(doc, u.byteLength));
    let sent = 0;
    while (noteStateRefusal(doc, CAP) === null && sent < 100) {
      doc.getMap("other").set(`k${sent++}`, "x".repeat(1_000));
    }
    expect(sent).toBeLessThan(15);
    expect(noteStateRefusal(doc, CAP)).toMatch(/oversized doc state/);
    doc.destroy();
  });

  it("a note typed and deleted for a long time is measured by what it holds, not by all that was ever sent", () => {
    const CAP = 10_000;
    const doc = new Y.Doc();
    trackStateSize(doc, 0);
    doc.on("update", (u: Uint8Array) => addStateSize(doc, u.byteLength));
    const text = doc.getText("content");
    for (let i = 0; i < 100; i++) {
      text.insert(0, "x".repeat(1_000));
      text.delete(0, 1_000);
      expect(noteStateRefusal(doc, CAP)).toBeNull();
    }
    expect(noteStateCapBytes()).toBeGreaterThanOrEqual(4 * config.maxNoteMb * 1024 * 1024);
    doc.destroy();
  });

  describe("the size gate", () => {
    const CAP = 1000;

    it("lets an ordinary message through", () => {
      expect(noteSizeRefusal(500, "x".repeat(400), CAP)).toBeNull();
    });

    it("refuses a single message bigger than the cap", () => {
      expect(noteSizeRefusal(CAP + 1, "", CAP)).toMatch(/oversized sync message/);
    });

    it("refuses any write to a doc already over the cap", () => {
      // The half that experience added. A note that doubles doubles from small:
      // every message in the cascade that took a customer's `Map of Content.md`
      // from 276 bytes to 16 MB was comfortably under the message cap, so the
      // message cap alone never fired. The doc cap turns the limit into a wall.
      expect(noteSizeRefusal(10, "x".repeat(CAP + 1), CAP)).toMatch(/oversized doc/);
    });

    it("still accepts one more message from a doc at the cap, so it can be edited down", () => {
      expect(noteSizeRefusal(10, "x".repeat(CAP), CAP)).toBeNull();
    });

    it("measures the doc in BYTES, not UTF-16 units", () => {
      // 400 CJK characters are 400 `Y.Text` units and 1200 bytes. Compared as
      // units this sails under a 1000-byte cap the doc is already 20% past —
      // which is how a vault of non-Latin notes walks straight through the wall
      // the cap is supposed to be.
      const cjk = "漢".repeat(400);
      expect(cjk.length).toBeLessThan(CAP);
      expect(Buffer.byteLength(cjk, "utf8")).toBeGreaterThan(CAP);
      expect(noteSizeRefusal(10, cjk, CAP)).toMatch(/oversized doc/);
    });

    describe("given the live Y.Text (the per-message path)", () => {
      const ytext = (s: string): Y.Text => {
        const t = new Y.Doc().getText("content");
        t.insert(0, s);
        return t;
      };

      it("answers exactly as the string form at, under and over the cap", () => {
        for (const s of [
          "",
          "x".repeat(400),
          "x".repeat(CAP),
          "x".repeat(CAP + 1),
          "漢".repeat(333),
          "漢".repeat(334),
          "😀".repeat(250),
          "😀".repeat(251),
        ]) {
          expect(noteSizeRefusal(10, ytext(s), CAP)).toEqual(noteSizeRefusal(10, s, CAP));
        }
      });

      it("refuses a CJK doc over the cap in bytes though under it in units", () => {
        expect(noteSizeRefusal(10, ytext("漢".repeat(400)), CAP)).toMatch(/oversized doc/);
      });

      it("never stringifies a doc that provably fits", () => {
        const t = ytext("x".repeat(100));
        const spy = vi.spyOn(t, "toString");
        expect(noteSizeRefusal(10, t, CAP)).toBeNull();
        expect(spy).not.toHaveBeenCalled();
      });
    });
  });

  it("resets a doc's history and re-seeds it from the supplied text", async () => {
    const user = await signUp("reset@t.com");
    const org = await seedOrg("Acme", "acme-r1");
    await seedMember(org, user.userId, "owner");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "fat.md", user.userId);

    await seedDocContent(docId, "x".repeat(200_000));
    const before = await docStoredBytes(docId);
    expect(before).toBeGreaterThan(100_000);

    const res = await api(user, `/api/notes/${docId}/reset-crdt`, {
      method: "POST",
      body: JSON.stringify({ content: "# Recovered\n" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { bytesBefore: number; bytesAfter: number };
    expect(body.bytesBefore).toBe(before);
    expect(body.bytesAfter).toBeLessThan(1_000);

    // The text survives, the history does not — that is the whole trade.
    const state = await loadDocState(docId);
    const doc = new Y.Doc();
    if (state) Y.applyUpdate(doc, state);
    expect(doc.getText("content").toString()).toBe("# Recovered\n");
    expect(await docStoredBytes(docId)).toBeLessThan(1_000);
    // …and an owner's reset keeps the text it replaced as a version.
    const { rows } = await pool.query<{ cause: string; content: string }>(
      `SELECT v.cause, COALESCE(v.content, t.content) AS content FROM note_versions v
         LEFT JOIN note_texts t ON t.doc_id = v.doc_id AND t.sha256 = v.sha256 WHERE v.doc_id = $1`,
      [docId],
    );
    expect(rows).toContainEqual({ cause: "pre-revert", content: "x".repeat(200_000) });
  });

  it("returns a clear 409, not a 500, when the vault is encrypted and no key is presented", async () => {
    // resetLocked fails closed on a keyed vault (no sealed-reset path yet). That
    // refusal must surface as a terminal 409, never escape as an unhandled 500.
    vi.stubEnv("BAALDA_VAULT_KEYS", "on");
    try {
      const user = await signUp("reset-keyed@t.com");
      const org = await seedOrg("Acme", "acme-keyed");
      await seedMember(org, user.userId, "owner");
      const vault = await seedVault(org);
      const docId = await seedNote(vault, null, "keyed.md", user.userId);
      await seedDocContent(docId, "x".repeat(200_000));
      // Mark the vault keyed; the request presents no key, so the write refuses.
      const vk = randomBytes(32);
      await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vault, makeVkCheck(vk, vault)]);

      const res = await api(user, `/api/notes/${docId}/reset-crdt`, {
        method: "POST",
        body: JSON.stringify({ content: "# Recovered\n" }),
      });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code?: string }).code).toBe("reset_unavailable");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("EVICTS the doc, not merely disconnecting it", async () => {
    // `disconnectDoc` closes sockets but leaves Hocuspocus holding the loaded
    // Y.Doc, which it would then serve to the next client — re-materialising
    // the exact state the reset just deleted.
    const user = await signUp("evict@t.com");
    const org = await seedOrg("Acme", "acme-r2");
    await seedMember(org, user.userId, "owner");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", user.userId);
    await seedDocContent(docId, "hello");

    const res = await api(user, `/api/notes/${docId}/reset-crdt`, {
      method: "POST",
      body: JSON.stringify({ content: "hello" }),
    });
    expect(res.status).toBe(200);
    expect(rec.evicted).toEqual([{ vaultId: vault, docId }]);
  });

  it("an editor cannot empty a note that is not stuck; an owner can, and the old text is kept as a version", async () => {
    const owner = await signUp("own-ns@t.com");
    const editor = await signUp("ed-ns@t.com");
    const org = await seedOrg("Acme", "acme-ns");
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, editor.userId, "member");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "team.md", owner.userId);
    await seedDocContent(docId, "the team's plan");
    await seedShare(org, "file", docId, editor.userId, "edit");
    const textOf = async () => {
      const state = await loadDocState(docId);
      const doc = new Y.Doc();
      if (state) Y.applyUpdate(doc, state);
      return doc.getText("content").toString();
    };

    const wipe = await api(editor, `/api/notes/${docId}/reset-crdt`, { method: "POST", body: JSON.stringify({ content: "" }) });
    expect(wipe.status).toBe(409);
    expect(await textOf()).toBe("the team's plan");
    // Same text: a history repair, allowed.
    const same = await api(editor, `/api/notes/${docId}/reset-crdt`, {
      method: "POST",
      body: JSON.stringify({ content: "the team's plan" }),
    });
    expect(same.status).toBe(200);

    const byOwner = await api(owner, `/api/notes/${docId}/reset-crdt`, { method: "POST", body: JSON.stringify({ content: "new" }) });
    expect(byOwner.status).toBe(200);
    expect(await textOf()).toBe("new");
    const { rows } = await pool.query<{ cause: string; content: string }>(
      `SELECT v.cause, COALESCE(v.content, t.content) AS content FROM note_versions v
         LEFT JOIN note_texts t ON t.doc_id = v.doc_id AND t.sha256 = v.sha256 WHERE v.doc_id = $1`,
      [docId],
    );
    expect(rows).toContainEqual({ cause: "pre-revert", content: "the team's plan" });
  });

  it("a teammate's reset of a STUCK note keeps the text it replaces as a version", async () => {
    const owner = await signUp("own-stuck@t.com");
    const editor = await signUp("ed-stuck@t.com");
    const org = await seedOrg("Acme", "acme-stuck");
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, editor.userId, "member");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "huge.md", owner.userId);
    const huge = "y".repeat(config.maxNoteMb * 1024 * 1024 + 64);
    await seedDocContent(docId, huge);
    await seedShare(org, "file", docId, editor.userId, "edit");
    expect(await docStoredBytes(docId)).toBeGreaterThan(config.maxNoteMb * 1024 * 1024);

    const res = await api(editor, `/api/notes/${docId}/reset-crdt`, {
      method: "POST",
      body: JSON.stringify({ content: "short" }),
    });
    expect(res.status).toBe(200);
    const { rows } = await pool.query<{ cause: string; len: number; head: string }>(
      `SELECT v.cause, length(COALESCE(v.content, t.content)) AS len, left(COALESCE(v.content, t.content), 3) AS head
         FROM note_versions v LEFT JOIN note_texts t ON t.doc_id = v.doc_id AND t.sha256 = v.sha256 WHERE v.doc_id = $1`,
      [docId],
    );
    expect(rows).toContainEqual({ cause: "pre-revert", len: huge.length, head: "yyy" });
  }, 120_000);

  it("refuses a replacement that is itself over the cap", async () => {
    // Otherwise the repair hands back a doc stuck in exactly the same way.
    const user = await signUp("big@t.com");
    const org = await seedOrg("Acme", "acme-r3");
    await seedMember(org, user.userId, "owner");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", user.userId);

    const res = await api(user, `/api/notes/${docId}/reset-crdt`, {
      method: "POST",
      body: JSON.stringify({ content: "z".repeat(config.maxNoteMb * 1024 * 1024 + 1) }),
    });
    expect(res.status).toBe(413);
  });

  it("is gated by the same per-doc ACL as every other write", async () => {
    const owner = await signUp("owner-r@t.com");
    const viewer = await signUp("viewer-r@t.com");
    const stranger = await signUp("stranger-r@t.com");
    const org = await seedOrg("Acme", "acme-r4");
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, viewer.userId, "member");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", owner.userId);
    await seedDocContent(docId, "secret");
    await seedShare(org, "file", docId, viewer.userId, "view");

    // A view grant may not reset history...
    const asViewer = await api(viewer, `/api/notes/${docId}/reset-crdt`, {
      method: "POST",
      body: JSON.stringify({ content: "" }),
    });
    expect(asViewer.status).toBe(403);
    // ...nor may a non-member, and size is an edit-level fact too.
    expect((await api(stranger, `/api/notes/${docId}/crdt-size`)).status).toBe(403);
    expect((await api(null, `/api/notes/${docId}/crdt-size`)).status).toBe(401);

    // The content is untouched by the refusals.
    expect(await docStoredBytes(docId)).toBeGreaterThan(0);
  });

  it("reports whether a doc is over the cap", async () => {
    const user = await signUp("size@t.com");
    const org = await seedOrg("Acme", "acme-r5");
    await seedMember(org, user.userId, "owner");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", user.userId);
    await seedDocContent(docId, "small");

    const res = await api(user, `/api/notes/${docId}/crdt-size`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { bytes: number; capBytes: number; overCap: boolean };
    expect(body.overCap).toBe(false);
    expect(body.capBytes).toBe(config.maxNoteMb * 1024 * 1024);
    expect(body.bytes).toBeGreaterThan(0);
  });

  it("resetDocCrdt drops the update log, not just the snapshot", async () => {
    // Compaction merges updates INTO a snapshot and keeps every tombstone,
    // which is why a 44 MB doc stays 44 MB however often it compacts. Discarding
    // is the point here, so both halves must go.
    const docId = "00000000-0000-4000-8000-00000000dead";
    await seedDocContent(docId, "a".repeat(50_000));
    await seedDocContent(docId, "b".repeat(50_000));
    expect(await docStoredBytes(docId)).toBeGreaterThan(50_000);

    await resetDocCrdt(docId, "tiny");

    const { rows } = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM doc_updates WHERE doc_id = $1",
      [docId],
    );
    expect(Number(rows[0].n)).toBe(0);
    expect(await docStoredBytes(docId)).toBeLessThan(1_000);
  });
});
