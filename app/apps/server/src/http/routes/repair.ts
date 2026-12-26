import { Hono } from "hono";
import { pool } from "../../db/pool.js";
import { config } from "../../config.js";
import { canEditDoc } from "../../permissions/http-gates.js";
import { docHistoryMark, DocMovedError, docStoredBytes, loadDocState, resetDocCrdt } from "../../yjs/persistence.js";
import { KeyRequiredError } from "../../crypto/transport.js";
import { orgRole } from "../../permissions/lookup.js";
import { recordVersion } from "../../versions/capture.js";
import * as Y from "yjs";
import { getSession } from "../session.js";

/**
 * Repair endpoints for docs the sync layer cannot fix on its own.
 *
 *   GET  /api/notes/:id/crdt-size    how big this doc is, and whether it is stuck
 *   POST /api/notes/:id/reset-crdt   discard its history and re-seed it (edit)
 *
 * ── Why this has to exist ────────────────────────────────────────────────────
 * A doc whose Yjs state exceeds `MAX_NOTE_MB` is refused by the sync server on
 * every connect. That makes it unfixable through the product's normal surfaces:
 * you cannot edit it down, because editing requires a connection, and every
 * connection is closed before a single update is applied. The client-side size
 * guard stops the resulting reconnect storm but cannot un-stick the note — only
 * discarding the history can, and only the server owns the canonical copy.
 *
 * Resetting is destructive in a specific and bounded way: the note's TEXT is
 * preserved (the caller sends what it should be), its edit HISTORY is not. That
 * is the trade being made deliberately — in every case seen so far the history
 * was duplication garbage from a past fork, and the text was the salvageable
 * part.
 */

export interface RepairRouteDeps {
  /** Close every socket on a doc and drop the server's cached copy, so clients
   *  re-pull the reset doc instead of merging the old one back in. */
  evictDoc: (vaultId: string, docId: string) => Promise<void> | void;
}

/** Live note → its collection id, or null when the note is gone. */
async function noteVaultId(docId: string): Promise<string | null> {
  const { rows } = await pool.query<{ vault_id: string }>(
    "SELECT vault_id FROM notes WHERE id = $1 AND deleted_at IS NULL",
    [docId],
  );
  return rows[0]?.vault_id ?? null;
}

/** Times a reset reads the note again because someone's edit landed meanwhile. */
const RESET_TRIES = 5;

export function createRepairRoutes(deps: RepairRouteDeps): Hono {
  const routes = new Hono();
  const capBytes = config.maxNoteMb * 1024 * 1024;

  routes.get("/notes/:id/crdt-size", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("id");
    const vaultId = await noteVaultId(docId);
    if (!vaultId) return c.json({ error: "Note not found" }, 404);
    // Size is an edit-level fact here: it is only actionable by someone who
    // could reset the doc, and it leaks how much content a doc holds.
    if (!(await canEditDoc(session.userId, docId))) {
      return c.json({ error: "Forbidden" }, 403);
    }
    const bytes = await docStoredBytes(docId);
    return c.json({ docId, bytes, capBytes, overCap: bytes > capBytes });
  });

  routes.post("/notes/:id/reset-crdt", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("id");
    const vaultId = await noteVaultId(docId);
    if (!vaultId) return c.json({ error: "Note not found" }, 404);
    if (!(await canEditDoc(session.userId, docId))) {
      return c.json({ error: "Forbidden" }, 403);
    }

    let body: { content?: unknown } = {};
    try {
      body = await c.req.json();
    } catch {
      body = {}; // no body ⇒ reset to empty
    }
    const content = typeof body.content === "string" ? body.content : "";
    // The replacement must itself fit, or the reset would hand back a doc that
    // is stuck in exactly the same way.
    if (Buffer.byteLength(content, "utf8") > capBytes) {
      return c.json(
        { error: "content_too_large", capBytes },
        413,
      );
    }

    try {
    for (let attempt = 1; ; attempt++) {
      const before = await docStoredBytes(docId);
      // Read, judged and replaced as one: a teammate's edit stored in between is
      // never dropped with the old history; the note is read again instead.
      const seen = await docHistoryMark(docId);
      // The text a reset replaces is always kept as a version first, stuck or
      // not: a reset that changes the text is otherwise a way for any editor to
      // wipe a teammate's note with nothing to bring it back. A doc too broken
      // to read has no text to keep, and the reset is its only repair.
      let current: string | null = null;
      try {
        const state = await loadDocState(docId);
        const doc = new Y.Doc();
        if (state) Y.applyUpdate(doc, state);
        current = doc.getText("content").toString();
        doc.destroy();
      } catch (err) {
        console.warn(`[repair] could not read note ${docId} before its reset:`, (err as Error).name);
      }
      if (before > capBytes && current && current !== content) {
        await recordVersion({ vaultId, docId, content: current, cause: "pre-revert", authorId: session.userId });
      }
      // A doc under the cap is not stuck. Below the cap a reset keeps the text as
      // it is (it is a history repair), unless an owner or admin asks.
      if (before <= capBytes) {
        if (current !== content) {
          const { rows } = await pool.query<{ organization_id: string }>(
            "SELECT organization_id FROM vaults WHERE id = $1",
            [vaultId],
          );
          const role = rows[0] ? await orgRole(rows[0].organization_id, session.userId) : null;
          if (role !== "owner" && role !== "admin") {
            return c.json(
              { error: "This note is not stuck; edit it instead.", code: "not_stuck", capBytes },
              409,
            );
          }
          if (current) {
            await recordVersion({ vaultId, docId, content: current, cause: "pre-revert", authorId: session.userId });
          }
        }
      }
      let after: number;
      try {
        after = (await resetDocCrdt(docId, content, pool, seen)).bytes;
      } catch (err) {
        if (!(err instanceof DocMovedError)) throw err;
        if (attempt < RESET_TRIES) continue;
        return c.json({ error: "Someone is editing this note. Try again in a moment.", code: "note_changed" }, 409);
      }
      // Evict AFTER the write: a client that reconnects in between must find the
      // new state, never the old cached doc.
      await deps.evictDoc(vaultId, docId);
      return c.json({ docId, bytesBefore: before, bytesAfter: after });
    }
    } catch (err) {
      if (err instanceof KeyRequiredError) {
        // An encrypted vault has no sealed-reset path yet, so the write — and
        // the pre-revert version it would first save — fails closed. Surface
        // that as a terminal 409 rather than letting it escape as a 500. Not
        // `key_required`: the reset ignores a presented key, so telling the
        // client to fetch one and retry would only loop.
        return c.json({ error: "This note can't be reset right now.", code: "reset_unavailable" }, 409);
      }
      throw err;
    }
  });

  return routes;
}
