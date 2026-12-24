import { describe, expect, it } from "vitest";
import fixtures from "../fixtures.json";
import { MAX_PATTERN_LINES, SyncRuleSet, globToRegex, patternsProblem } from "../match";

type Fixture = { name: string; patterns: string; cases: Array<[string, boolean, boolean]> };

describe("sync rules matcher", () => {
  // The SAME fixtures Rust's `sync_rules.rs` runs: a drift between the two
  // implementations fails one side or the other, never silently.
  for (const f of fixtures as Fixture[]) {
    it(f.name, () => {
      const rules = new SyncRuleSet(f.patterns);
      for (const [path, isDir, want] of f.cases) {
        expect(rules.excludes(path, isDir), `${path} (dir=${isDir})`).toBe(want);
      }
    });
  }

  // JavaScript's regular expressions try every split between the wildcards: one
  // such line and one long name froze the app of everyone in the vault.
  it("a line full of wildcards never stalls on a long name", () => {
    const rules = new SyncRuleSet(`${"*a".repeat(12)}*b\n${"**/a*".repeat(6)}b\n`);
    const t = performance.now();
    expect(rules.excludes(`${"a".repeat(240)}/${"a".repeat(240)}.md`, false)).toBe(false);
    expect(performance.now() - t).toBeLessThan(200);
  });

  it("a very long line costs no more than a short one, and a folder is judged once", () => {
    const rules = new SyncRuleSet(`a*${"b".repeat(60_000)}?\n${"*b".repeat(1_000)}?z`);
    const deep = Array.from({ length: 40 }, () => "bbbb").join("/");
    const began = performance.now();
    for (let i = 0; i < 2_000; i++) expect(rules.excludes(`${deep}/note ${i}.md`, false)).toBe(false);
    expect(performance.now() - began).toBeLessThan(5_000);
  });

  it("gives the regular expression's answer on random lines and paths", () => {
    let seed = 11;
    const pick = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const text = (alphabet: string[], max: number) =>
      Array.from({ length: 1 + pick(max) }, () => alphabet[pick(alphabet.length)]).join("");
    for (let k = 0; k < 20_000; k++) {
      const line = text(["a", "B", "/", "*", "**", "**/", "?", "."], 7).replace(/\/+$/, "");
      const body = line.replace(/^\/+/, "");
      if (!body) continue;
      const re = new RegExp(line.includes("/") ? `^${globToRegex(body)}$` : `^(?:.*/)?${globToRegex(body)}$`, "i");
      const path = text(["a", "b", "/", "."], 8).replace(/^\/+|\/+$/g, "");
      if (!path) continue;
      expect(new SyncRuleSet(line).excludesEntry(path, false), `${line} on ${path}`).toBe(re.test(path));
    }
  });

  it("refuses lists past the caps instead of truncating them", () => {
    expect(patternsProblem("code/\n")).toBeNull();
    expect(patternsProblem("a\n".repeat(MAX_PATTERN_LINES + 1))).toMatch(/too many/);
    expect(patternsProblem("a".repeat(64 * 1024 + 1))).toMatch(/too long/);
    // Comments and blank lines do not count towards the line cap.
    expect(patternsProblem("# c\n\n".repeat(MAX_PATTERN_LINES + 5))).toBeNull();
  });
});
