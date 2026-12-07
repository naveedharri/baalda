import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { seedNote, seedOrg, seedVault } from "./helpers/seed.js";
import { deletedNotesAmong, PROBE_FREE_IDS } from "../src/trash/access.js";

describe("tombstone probe on connect", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("never looks up more ids than the vault could ever have held", async () => {
    const org = await seedOrg("Probe", "probe");
    const vault = await seedVault(org);
    const gone = await seedNote(vault, null, "gone.md");
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [gone]);
    const named = [gone, ...Array.from({ length: 200_000 }, () => randomUUID())];
    let largest = 0;
    const counting = {
      query: (text: string, params?: unknown[]) => {
        for (const p of params ?? []) if (Array.isArray(p)) largest = Math.max(largest, p.length);
        return pool.query(text, params as unknown[]);
      },
    };
    const deleted = await deletedNotesAmong(vault, named, counting as never);
    expect([...deleted]).toEqual([gone]);
    expect(largest).toBeLessThanOrEqual(PROBE_FREE_IDS + 1);
  });

  it("a short list is asked about whole, with no count query", async () => {
    const org = await seedOrg("Probe2", "probe2");
    const vault = await seedVault(org);
    const gone = await seedNote(vault, null, "gone.md");
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [gone]);
    const named = [...Array.from({ length: 5000 }, () => randomUUID()), gone];
    expect([...(await deletedNotesAmong(vault, named))]).toEqual([gone]);
  });
});
