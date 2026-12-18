// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { dropFolderOfRow } from "../treeDrop";

describe("dropFolderOfRow", () => {
  it("a folder row takes the drop, at any depth", () => {
    expect(dropFolderOfRow("Projects", "Projects")).toBe("Projects");
    expect(dropFolderOfRow("Projects/2026/Q4", "Projects/2026/Q4")).toBe("Projects/2026/Q4");
  });
  it("a note row is the vault root, wherever the note lives", () => {
    expect(dropFolderOfRow("", "Readme.md")).toBe("");
    expect(dropFolderOfRow("Projects", "Projects/Plan.md")).toBe("");
    expect(dropFolderOfRow("Projects/2026", "Projects/2026/Notes.md")).toBe("");
  });
  it("no row under the pointer is the vault root", () => {
    expect(dropFolderOfRow(undefined, undefined)).toBe("");
    expect(dropFolderOfRow("", "")).toBe("");
  });
  it("generated rows: only a row whose dir is itself is a folder", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const names = ["A", "b c", "Ünï", "x.md", "deep", "Notes"];
    for (let i = 0; i < 2000; i++) {
      const depth = Math.floor(rnd() * 4);
      const parts = Array.from({ length: depth + 1 }, () => names[Math.floor(rnd() * names.length)]);
      const path = parts.join("/");
      const parent = parts.slice(0, -1).join("/");
      const isDir = rnd() < 0.5;
      expect(dropFolderOfRow(isDir ? path : parent, path)).toBe(isDir ? path : "");
    }
  });
});
