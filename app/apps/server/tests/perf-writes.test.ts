// SPDX-License-Identifier: Apache-2.0
import * as Y from "yjs";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "../src/db/pool.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { indexDoc, parseWikilinks } from "../src/index/indexer.js";
import {
  bumpMcpTokenUsage,
  createMcpToken,
  flushMcpTokenUsage,
  listMcpTokens,
  verifyMcpToken,
} from "../src/mcp/tokens.js";
import { resetDb } from "./helpers/db.js";
import { seedMember, seedNote, seedOrg, seedUser, seedVault } from "./helpers/seed.js";

/**
 * Write paths made cheaper (2026-12 efficiency pass). Each is checked against
 * its plain definition: what the rows must say, not how many statements ran.
 */

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

afterAll(async () => {
  await pool.end();
});

describe("note links follow the note's wikilinks exactly", () => {
  beforeEach(async () => {
    await resetDb();
  });

  for (const seed of [3, 11, 99]) {
    it(`seed ${seed}: after every re-index the rows are the note's links`, async () => {
      const r = rng(seed);
      const org = await seedOrg("L", `links-${seed}-${Date.now()}`);
      const vault = await seedVault(org);
      const doc = await seedNote(vault, null, "links.md");
      const other = await seedNote(vault, null, "other.md");
      const pool10 = ["Alpha", "Beta", "Gamma", "Delta", "Épsilon", "zeta", "Zeta", "a|b", "Theta#h", "  Iota  "];
      const ydoc = new Y.Doc();
      const text = ydoc.getText("content");
      let sv = Y.encodeStateVector(ydoc);
      // A second note's links must never be touched.
      const od = new Y.Doc();
      od.getText("content").insert(0, "[[Alpha]] [[Beta]]");
      await appendUpdate(other, Y.encodeStateAsUpdate(od));
      await indexDoc(other);
      for (let round = 0; round < 25; round++) {
        const picked = pool10.filter(() => r() < 0.4);
        const body = picked.map((t) => (r() < 0.5 ? `[[${t}]]` : `see [[${t}|label]] and [[${t}]]`)).join("\n");
        text.delete(0, text.length);
        text.insert(0, body);
        await appendUpdate(doc, Y.encodeStateAsUpdate(ydoc, sv));
        sv = Y.encodeStateVector(ydoc);
        await indexDoc(doc);
        const { rows } = await pool.query<{ to_title: string; vault_id: string }>(
          "SELECT to_title, vault_id FROM note_links WHERE from_doc = $1",
          [doc],
        );
        expect(new Set(rows.map((x) => x.to_title))).toEqual(new Set(parseWikilinks(body)));
        expect(rows.every((x) => x.vault_id === vault)).toBe(true);
        expect(rows.length).toBe(new Set(rows.map((x) => x.to_title)).size);
      }
      const { rows: others } = await pool.query("SELECT to_title FROM note_links WHERE from_doc = $1 ORDER BY 1", [other]);
      expect(others.map((x) => x.to_title)).toEqual(["Alpha", "Beta"]);
    });
  }

  it("an edit that keeps the links rewrites no link row", async () => {
    const org = await seedOrg("L", `links-keep-${Date.now()}`);
    const vault = await seedVault(org);
    const doc = await seedNote(vault, null, "keep.md");
    const ydoc = new Y.Doc();
    ydoc.getText("content").insert(0, "[[One]] [[Two]]");
    await appendUpdate(doc, Y.encodeStateAsUpdate(ydoc));
    await indexDoc(doc);
    const before = (await pool.query("SELECT ctid::text AS c FROM note_links WHERE from_doc = $1 ORDER BY to_title", [doc])).rows;
    const sv = Y.encodeStateVector(ydoc);
    ydoc.getText("content").insert(0, "more words ");
    await appendUpdate(doc, Y.encodeStateAsUpdate(ydoc, sv));
    await indexDoc(doc);
    const after = (await pool.query("SELECT ctid::text AS c FROM note_links WHERE from_doc = $1 ORDER BY to_title", [doc])).rows;
    expect(after).toEqual(before);
  });
});

describe("MCP token usage is gathered and written together", () => {
  let auth: { userId: string; organizationId: string };

  beforeEach(async () => {
    await resetDb();
    const user = await seedUser(`mcp-${Date.now()}@usage.test`);
    const org = await seedOrg("M", `mcp-usage-${Date.now()}`);
    await seedMember(org, user, "owner");
    await seedVault(org);
    auth = { userId: user, organizationId: org };
  });

  it("calls write nothing until a flush; a reader sees exact numbers; one statement for all", async () => {
    const { token, row } = await createMcpToken(auth, "usage");
    const second = await createMcpToken(auth, "second");
    const spy = vi.spyOn(pool, "query");
    for (let i = 0; i < 5; i++) await verifyMcpToken(token, pool, { client: `client-${i}` });
    await verifyMcpToken(second.token, pool, { client: "other" });
    bumpMcpTokenUsage(row.id, 2);
    bumpMcpTokenUsage(row.id, 1);
    bumpMcpTokenUsage(second.row.id, 4);
    const writes = () => spy.mock.calls.filter(([sql]) => typeof sql === "string" && /UPDATE mcp_tokens/.test(sql)).length;
    expect(writes()).toBe(0);
    const raw = (await pool.query("SELECT use_count, last_used_at FROM mcp_tokens WHERE id = $1", [row.id])).rows[0];
    expect(raw.use_count).toBe(0);
    expect(raw.last_used_at).toBeNull();
    const listed = await listMcpTokens(auth);
    expect(writes()).toBe(1);
    const mine = listed.find((t) => t.id === row.id)!;
    const theirs = listed.find((t) => t.id === second.row.id)!;
    expect(mine.useCount).toBe(3);
    expect(mine.lastClient).toBe("client-4");
    expect(mine.lastUsedAt).not.toBeNull();
    expect(theirs.useCount).toBe(4);
    expect(theirs.lastClient).toBe("other");
    // Nothing pending: a second flush writes nothing.
    await flushMcpTokenUsage();
    expect(writes()).toBe(1);
    spy.mockRestore();
  });

  it("a flush that fails keeps the counts for the next one", async () => {
    const { row } = await createMcpToken(auth, "kept");
    bumpMcpTokenUsage(row.id, 3);
    const broken = { query: async () => Promise.reject(new Error("pool timeout")) } as unknown as typeof pool;
    await flushMcpTokenUsage(broken);
    bumpMcpTokenUsage(row.id, 2); // calls go on while the database is away
    await flushMcpTokenUsage();
    const { rows } = await pool.query("SELECT use_count FROM mcp_tokens WHERE id = $1", [row.id]);
    expect(rows[0].use_count).toBe(5);
  });

  it("an older stamp never moves last_used_at back", async () => {
    const { token, row } = await createMcpToken(auth, "clock");
    await pool.query("UPDATE mcp_tokens SET last_used_at = now() + interval '1 hour' WHERE id = $1", [row.id]);
    await verifyMcpToken(token, pool);
    await flushMcpTokenUsage();
    const { rows } = await pool.query("SELECT last_used_at > now() + interval '50 minutes' AS kept FROM mcp_tokens WHERE id = $1", [row.id]);
    expect(rows[0].kept).toBe(true);
  });
});
