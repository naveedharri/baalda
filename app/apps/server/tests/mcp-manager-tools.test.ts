// SPDX-License-Identifier: Apache-2.0
// The tools only owners and admins can use are marked in the catalog the
// desktop reads, so a member's and an agent's tool list can leave them out.
import { describe, expect, it } from "vitest";
import { MANAGER_ONLY_TOOLS, TOOLS } from "../src/mcp/tools.js";

describe("manager-only MCP tools", () => {
  it("names only real tools", () => {
    const names = new Set(TOOLS.map((t) => t.name));
    for (const n of MANAGER_ONLY_TOOLS) expect(names.has(n), n).toBe(true);
  });

  it("covers every tool whose description says owners/admins only", () => {
    const said = TOOLS.filter((t) => /owners?\/admins? only/i.test(t.description)).map((t) => t.name);
    expect(said.length).toBeGreaterThan(0);
    for (const n of said) expect(MANAGER_ONLY_TOOLS.has(n), n).toBe(true);
  });

  it("leaves the everyday tools for everyone", () => {
    for (const n of ["read_note", "search_notes", "create_note", "edit_note", "delete_note", "list_groups", "list_skills"]) {
      expect(MANAGER_ONLY_TOOLS.has(n), n).toBe(false);
    }
  });
});
