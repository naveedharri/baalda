// SPDX-License-Identifier: Apache-2.0
// The rules that keep Settings readable in a narrow or zoomed window
// (styles/narrow.css, skills.css, McpTab.css). Node has no layout, so this pins
// the rules themselves; the look is checked by hand in the app at 100% and 150%.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const narrow = read("../../styles/narrow.css");
const skills = read("../../components/skills/skills.css");
const mcp = read("../../components/McpTab.css");
const app = read("../../App.tsx");

describe("narrow and zoomed windows", () => {
  it("narrow.css loads after redesign.css, so it wins ties", () => {
    expect(app.indexOf('import "./styles/narrow.css"')).toBeGreaterThan(app.indexOf('import "./styles/redesign.css"'));
  });

  it("Settings is capped to the window", () => {
    expect(narrow).toMatch(/\.settings-page\.settings-modal \{[^}]*max-width: calc\(100vw - 24px\);[^}]*max-height: calc\(100vh - 24px\);/);
  });

  it("a settings row puts its control under the label when it would get under 280px", () => {
    expect(narrow).toMatch(/\.profile-row \{[^}]*flex-wrap: wrap;/);
    expect(narrow).toMatch(/\.profile-row-control \{[^}]*flex: 1 1 280px;/);
  });

  it("only the people table loses Last active, never seats or group tables", () => {
    expect(narrow).toContain(".members-people-table.has-select tr > :nth-last-child(2)");
    expect(narrow).not.toMatch(/^\s*\.members-table[.:]/m);
  });

  it("skill cards go to two per row under 900px of panel and keep a one-line byline", () => {
    expect(skills).toContain("@container skills-panel (max-width: 900px)");
    expect(skills).toContain("@container skills-panel (max-width: 560px)");
    expect(skills).toMatch(/html \.skills-card-byline \.skills-meta-line \{[^}]*white-space: nowrap;/);
  });

  it("an MCP token row wraps rather than overlapping", () => {
    expect(mcp).toMatch(/\.mcp-conn-head \{[^}]*flex-wrap: wrap;/);
    expect(mcp).toMatch(/\.mcp-conn-title \{[^}]*flex-wrap: wrap;/);
  });
});
