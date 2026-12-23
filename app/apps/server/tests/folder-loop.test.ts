// SPDX-License-Identifier: Apache-2.0
//
// A folder whose parent chain loops back on itself must never make a
// permission check run without end, and a restore that would make such a loop
// is refused.
import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { ancestorFolderIds } from "../src/permissions/resolver.js";
import { findFolderLoop } from "../src/versions/revert.js";
import { resetDb } from "./helpers/db.js";
import { createOrg, signUp } from "./helpers/auth.js";
import { seedVault } from "./helpers/seed.js";

describe("folder parent loops", () => {
  beforeEach(async () => {
    await resetDb();
  });
  afterAll(async () => {
    await pool.end();
  });

  it("finds a loop, and none in a plain tree", () => {
    expect(findFolderLoop([{ id: "a", parent_id: null }, { id: "b", parent_id: "a" }, { id: "c", parent_id: "b" }])).toBeNull();
    expect(findFolderLoop([{ id: "a", parent_id: "a" }])).toBe("a");
    expect(findFolderLoop([{ id: "a", parent_id: null }, { id: "b", parent_id: "c" }, { id: "c", parent_id: "b" }])).not.toBeNull();
  });

  it("the ancestor walk ends on a folder that is its own parent", async () => {
    const owner = await signUp(`loop-${randomBytes(3).toString("hex")}@loop.test`);
    const org = await createOrg(owner, "Loop", `loop-${Date.now()}`);
    const vaultId = await seedVault(org.id);
    await pool.query("INSERT INTO folders (id, vault_id, parent_id, name, path, sort) VALUES ('fa', $1, NULL, 'a', 'a', 0)", [vaultId]);
    await pool.query("INSERT INTO folders (id, vault_id, parent_id, name, path, sort) VALUES ('fb', $1, 'fa', 'b', 'a/b', 0)", [vaultId]);
    await pool.query("UPDATE folders SET parent_id = 'fb' WHERE id = 'fb'");
    const started = Date.now();
    expect(await ancestorFolderIds(pool, "fb")).toEqual(["fb"]);
    await pool.query("UPDATE folders SET parent_id = 'fb' WHERE id = 'fa'");
    await pool.query("UPDATE folders SET parent_id = 'fa' WHERE id = 'fb'");
    expect(await ancestorFolderIds(pool, "fb")).toEqual(["fb", "fa"]);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
