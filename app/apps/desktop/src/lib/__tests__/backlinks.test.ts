// SPDX-License-Identifier: Apache-2.0
// Backlinks card: one entry per linking note (lib/backlinks.ts, #442).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { backlinkNotes } from "../backlinks";

const row = (id: string, path: string, linkText = "") => ({ id, path, title: path, linkText });

describe("backlinks", () => {
  it("a note that links here five times is one entry", () => {
    const rows = [1, 2, 3, 4, 5].map(() => row("d1", "Daily/2026-11-11.md", "Plan"));
    expect(backlinkNotes([...rows, row("d2", "Daily/2026-10-18.md")], "Plan")).toEqual([
      { id: "d1", path: "Daily/2026-11-11.md", alias: null },
      { id: "d2", path: "Daily/2026-10-18.md", alias: null },
    ]);
  });

  it("keeps the first alias that names this note differently, in any row", () => {
    const rows = [row("d1", "a.md", "plan"), row("d1", "a.md", "the plan"), row("d1", "a.md", "other")];
    expect(backlinkNotes(rows, "Plan")).toEqual([{ id: "d1", path: "a.md", alias: "the plan" }]);
  });

  it("the card is its own, never the account menu (whose rules pushed it off the window)", () => {
    const tsx = readFileSync(fileURLToPath(new URL("../../components/BacklinksPanel.tsx", import.meta.url)), "utf8");
    const css = readFileSync(fileURLToPath(new URL("../../components/BacklinksPanel.css", import.meta.url)), "utf8");
    expect(tsx).not.toContain("account-popover");
    expect(css).toMatch(/\.backlinks-popover \{[^}]*right: 0;[^}]*width: min\(320px, calc\(100vw - 2 \* var\(--sp-4\)\)\);/);
  });
});
