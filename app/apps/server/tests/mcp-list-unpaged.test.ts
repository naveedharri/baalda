// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import {
  LIST_NOTES_UNPAGED_MAX,
  listNotes,
  McpToolError,
  setUnpagedListBoundsForTests,
  type McpContext,
} from "../src/mcp/service.js";
import { memoryDocWriter } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { seedFolder, seedMember, seedNote, seedOrg, seedShare, seedUser, seedUserVaultGrant, seedVault } from "./helpers/seed.js";

/**
 * An unpaged list_notes is read in chunks (2026-12 load test) and refused past
 * a bound. Chunked, it must answer exactly what one read did: same notes, same
 * order, same permissions, for an owner and for a member who sees only shared
 * folders (hidden notes falling on chunk edges), with and without filters.
 */

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const ctxFor = (userId: string, organizationId: string): McpContext =>
  ({
    auth: { userId, organizationId },
    docWriter: memoryDocWriter() as never,
    disconnectDoc: () => {},
    announceRegistryChange: () => {},
  }) as unknown as McpContext;

afterEach(() => setUnpagedListBoundsForTests(5000, LIST_NOTES_UNPAGED_MAX));
afterAll(async () => {
  await pool.end();
});

describe("unpaged list_notes", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it.each([2, 13, 31])("chunked equals one read (seed %i)", async (seed) => {
    const r = rng(seed);
    const org = await seedOrg("L", `list-${seed}-${randomUUID().slice(0, 6)}`);
    const vault = await seedVault(org);
    const owner = await seedUser(`o${seed}@list.test`);
    const member = await seedUser(`m${seed}@list.test`);
    await seedMember(org, owner, "owner");
    await seedMember(org, member, "member");
    await seedUserVaultGrant(org, owner, "edit");
    const folders: { id: string | null; path: string }[] = [{ id: null, path: "" }];
    for (let i = 0; i < 6; i++) {
      const name = `F${i}${r() < 0.5 ? "b" : "A"}`;
      const id = await seedFolder(vault, null, name, name);
      folders.push({ id, path: name });
      if (r() < 0.5) await seedShare(org, "folder", id, member, r() < 0.5 ? "view" : "edit");
    }
    for (let i = 0; i < 90; i++) {
      const f = folders[Math.floor(r() * folders.length)]!;
      const id = await seedNote(vault, f.id, `${f.path ? f.path + "/" : ""}${["a", "B", "c", "Ä"][i % 4]}${Math.floor(r() * 50)}-${i}.md`);
      if (r() < 0.1) await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
    }
    const variants: Array<[string | null | undefined, string | undefined]> = [
      [undefined, undefined],
      [folders[1]!.id, undefined],
      [undefined, folders[2]!.path + "/"],
    ];
    for (const user of [owner, member]) {
      const ctx = ctxFor(user, org);
      for (const [folderId, pathPrefix] of variants) {
        setUnpagedListBoundsForTests(1_000_000, LIST_NOTES_UNPAGED_MAX);
        const whole = (await listNotes(ctx, vault, folderId, { pathPrefix })) as unknown[];
        if (user === owner && folderId === undefined && pathPrefix === undefined) expect(whole.length).toBeGreaterThan(60);
        if (user === member && folderId === undefined && pathPrefix === undefined) expect(whole.length).toBeGreaterThan(0);
        for (const chunk of [1, 3, 7, 50]) {
          setUnpagedListBoundsForTests(chunk, LIST_NOTES_UNPAGED_MAX);
          expect(await listNotes(ctx, vault, folderId, { pathPrefix })).toEqual(whole);
        }
      }
    }
  });

  it("refuses past the bound, and only past it", async () => {
    const org = await seedOrg("L", `cap-${randomUUID().slice(0, 6)}`);
    const vault = await seedVault(org);
    const owner = await seedUser("o@cap.test");
    await seedMember(org, owner, "owner");
    await seedUserVaultGrant(org, owner, "edit");
    const f = await seedFolder(vault, null, "F", "F");
    for (let i = 0; i < 12; i++) await seedNote(vault, i < 4 ? f : null, i < 4 ? `F/n${i}.md` : `n${i}.md`);
    const ctx = ctxFor(owner, org);
    setUnpagedListBoundsForTests(3, 12);
    expect((await listNotes(ctx, vault)) as unknown[]).toHaveLength(12);
    setUnpagedListBoundsForTests(3, 11);
    const err = await listNotes(ctx, vault).catch((e) => e);
    expect(err).toBeInstanceOf(McpToolError);
    expect((err as McpToolError).code).toBe("too_many_to_list");
    // A filter under the bound, and paging, still answer.
    expect((await listNotes(ctx, vault, f)) as unknown[]).toHaveLength(4);
    const page = (await listNotes(ctx, vault, undefined, { limit: 5 })) as { results: unknown[]; nextCursor: string | null };
    expect(page.results).toHaveLength(5);
    expect(page.nextCursor).not.toBeNull();
  });
});
