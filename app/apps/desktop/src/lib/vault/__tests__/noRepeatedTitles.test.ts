// SPDX-License-Identifier: Apache-2.0
// A note's title is its file name, shown above its text. A note this app
// writes (a template's or the starter notes) never opens with a heading that
// says its name again.
import { expect, it } from "vitest";
import { VAULT_TEMPLATES, templateFiles } from "../templates";
import { STARTER_NOTES } from "../seed";

const words = (s: string): string[] => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];

function repeatsTitle(path: string, body: string): string | null {
  const stem = path.split("/").pop()!.replace(/\.md$/, "");
  const text = body.replace(/^---\n[\s\S]*?\n---\n/, "");
  const first = text.split("\n").find((l) => l.trim()) ?? "";
  const m = first.match(/^#{1,6}\s+(.*)$/);
  if (!m) return null;
  const head = words(m[1]);
  // The heading holds every word of the file name ("Welcome" in "Welcome to …").
  return words(stem).every((w) => head.includes(w)) ? first : null;
}

it("no template note opens with a heading that repeats its title", () => {
  const bad: string[] = [];
  for (const t of VAULT_TEMPLATES) {
    for (const name of ["My vault", "Welcome", "Acme"]) {
      for (const f of templateFiles(t, name)) {
        const hit = repeatsTitle(f.path, f.body);
        if (hit) bad.push(`${t.id}:${f.path} → ${hit}`);
      }
    }
  }
  expect(bad).toEqual([]);
});

it("no starter note opens with a heading that repeats its title", () => {
  const bad = STARTER_NOTES.map((n) => [n.path, repeatsTitle(n.path, n.body)]).filter(([, hit]) => hit);
  expect(bad).toEqual([]);
});

it("the welcome note still names the vault", () => {
  for (const t of VAULT_TEMPLATES) {
    const w = templateFiles(t, "Acme").find((f) => f.path === "Welcome.md")!;
    expect(w.body.startsWith("This is Acme, set up for")).toBe(true);
  }
});
