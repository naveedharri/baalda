// docs/FILE_TYPES.md lists every type Baalda syncs. It is written from the one
// table the app uses, so it can't fall behind: after a change to formats.ts run
// UPDATE_DOCS=1 npx vitest run src/lib/__tests__/fileTypesDoc.test.ts
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FORMATS, type FormatCategory, type FormatDef } from "../formats";

const DOC = join(__dirname, "../../../../../../docs/FILE_TYPES.md");
const HEADINGS: Array<[string, (f: FormatDef) => boolean]> = [
  ["Notes (edited together, live)", (f) => f.syncAs === "note"],
  ["Pictures and design", by("image")],
  ["PDF", by("pdf")],
  ["Documents", by("office-doc")],
  ["Spreadsheets", by("spreadsheet")],
  ["Presentations", by("presentation")],
  ["Video", by("video")],
  ["Audio", by("audio")],
  ["Archives", by("archive")],
  ["Data, fonts and scripts", (f) => f.optIn !== "code" && f.category === "data"],
  ["Code, settings and plain text", (f) => f.optIn === "code" || f.category === "text" || f.category === "note"],
];
function by(c: FormatCategory) {
  return (f: FormatDef) => f.category === c && f.optIn !== "code";
}

function page(): string {
  const left = new Set(FORMATS.filter((f) => f.surface || f.optIn));
  const parts = HEADINGS.map(([title, is]) => {
    const exts = [...left].filter(is).flatMap((f) => { left.delete(f); return f.exts; });
    return `## ${title}\n\n${[...new Set(exts)].sort().map((e) => `\`.${e}\``).join(" ")}\n`;
  });
  expect([...left].map((f) => f.exts[0])).toEqual([]);
  return `# File types that sync

Baalda syncs these types, in any folder of the vault. Capital letters in the ending make no difference.

A file of any other type, or with no ending, can sit in the folder but stays on that computer: it is not shown in
Baalda and nobody else gets it. To share one, put it in a \`.zip\`. When you copy files in with Baalda, it tells you which ones
these are.

On the Free plan of the managed service, only files placed inside a note sync. A vault can also leave types or folders out with its
\`.baaldaignore\` file; hidden files and build folders such as \`node_modules\` are left out from the start.

${parts.join("\n")}`;
}

it("docs/FILE_TYPES.md lists exactly the types the app syncs", () => {
  if (process.env.UPDATE_DOCS) writeFileSync(DOC, page());
  expect(readFileSync(DOC, "utf8")).toBe(page());
});
