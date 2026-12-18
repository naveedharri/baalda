// SPDX-License-Identifier: Apache-2.0
// Every template vault opens onto a connected graph: each [[link]] in what a
// template writes points at a note it writes, and no note is left unlinked.
import { describe, expect, it, vi } from "vitest";

const written = new Map<string, string>();
vi.mock("../../ipc", () => ({
  writeNoteIfMissing: vi.fn(async (path: string, body: string) => { written.set(path, body); return true; }),
}));
import { VAULT_TEMPLATES, writeTemplate } from "../templates";
import { TEMPLATE_EXAMPLES } from "../templateExamples";

const stem = (p: string) => p.replace(/^.*\//, "").replace(/\.md$/, "");
const linksOf = (body: string) =>
  [...body.matchAll(/\[\[([^\]\n]+)\]\]/g)]
    .map((m) => m[1].split("|")[0].split("#")[0].trim())
    .filter((t) => t !== "" && !/^wikilinks?$/i.test(t));

describe("template links", () => {
  for (const t of VAULT_TEMPLATES) {
    it(`${t.id}: every link resolves, and every note is linked`, async () => {
      written.clear();
      await writeTemplate(t, "Test vault");
      const names = new Set([...written.keys()].map(stem));
      const linked = new Set<string>();
      let edges = 0;
      for (const [path, body] of written) {
        for (const target of linksOf(body)) {
          expect(names, `${path} → [[${target}]]`).toContain(target);
          linked.add(target);
          linked.add(stem(path));
          edges++;
        }
      }
      // AGENTS.md files share one name, so nothing links TO them, but each links out.
      for (const path of written.keys()) expect(linked, path).toContain(stem(path));
      expect(edges).toBeGreaterThanOrEqual(written.size * 2);
    });
  }

  it("every template folder has an example, with a name used once", () => {
    for (const t of VAULT_TEMPLATES) {
      const ex = TEMPLATE_EXAMPLES[t.id];
      expect(ex, t.id).toBeTruthy();
      for (const f of t.folders) expect(ex[f.name], `${t.id}/${f.name}`).toBeTruthy();
      const all = [...t.folders.map((f) => f.note.name), ...t.folders.map((f) => ex[f.name].name), "Welcome", "AGENTS"];
      expect(new Set(all).size, t.id).toBe(all.length);
    }
  });
});
