// @vitest-environment jsdom
// A teammate's note with a thousand nested tags or brackets could not be opened
// by anyone: the grammar ran out of stack while the editor was being made.
import { ensureSyntaxTree, LanguageDescription } from "@codemirror/language";
import { describe, expect, it } from "vitest";
import { codeLanguages } from "../codeLanguages";
import { createEditorState } from "../index";

const open = (doc: string) => {
  const state = createEditorState({
    doc,
    getTitles: () => [],
    onNavigate: () => {},
    resolveAsset: async () => null,
  } as never);
  return ensureSyntaxTree(state, state.doc.length, 5000);
};
const names = (doc: string) => {
  const out = new Set<string>();
  open(doc)?.iterate({ enter: (n) => void out.add(n.name) });
  return out;
};

describe("notes nested far too deep", () => {
  it("open, with the rest of the note still read as markdown", () => {
    expect(names("# Title\n\n" + "<div>\n".repeat(5000)).has("ATXHeading1")).toBe(true);
  });

  it("ordinary HTML in a note is still read as HTML", () => {
    expect(open('<div class="a"><b>x</b></div>\n')!.resolveInner(2, 1).name).toBe("TagName");
  });

  it("the same holds in a code block, and ordinary code keeps its colours", async () => {
    const yaml = LanguageDescription.matchLanguageName(codeLanguages, "yaml")!;
    await yaml.load();
    expect(names("```yaml\n" + "[".repeat(20000) + "\n```\n").has("FencedCode")).toBe(true);
    expect(open("```yaml\na: [1]\n```\n")!.resolveInner(9, 1).parent!.name).toBe("Pair");
  });
});
