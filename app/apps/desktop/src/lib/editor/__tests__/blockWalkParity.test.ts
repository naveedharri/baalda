// @vitest-environment jsdom
//
// Parity: the block-widget walk (livePreview.ts buildBlockDecorations) and the
// table atomic-range walk (table/atomic.ts) skip the children of
// INLINE_ONLY_BLOCKS. Their results must be exactly what a walk that enters
// every node produces, over a generated corpus built with the app's real
// markdown configuration (createEditorState), and no node they act on may ever
// sit under a skipped block.
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { type EditorState, RangeSet, RangeValue } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import { describe, expect, it, vi } from "vitest";
import { fenceRenderKind } from "../fenceKind";
import { createEditorState } from "../index";
import { frontmatterField } from "../frontmatter";
import { INLINE_ONLY_BLOCKS, tableAtomicRanges } from "../table/atomic";

const ACTED_ON = new Set(["HTMLBlock", "FencedCode", "Table"]);

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const INLINE = [
  "plain words",
  "`inline | code`",
  "[a link](https://example.com)",
  "[[Wiki link]]",
  "**strong** and *em*",
  "==highlight==",
  "%%aside%%",
  "#tag",
  "~~gone~~",
  "<span>tag</span>",
  "<table>",
  "<!-- note -->",
  "![img](attachments/a.png)",
  "a | b | c",
];

function inline(r: () => number): string {
  const n = 1 + Math.floor(r() * 4);
  return Array.from({ length: n }, () => INLINE[Math.floor(r() * INLINE.length)]).join(" ");
}

const BLOCKS: Array<(r: () => number) => string[]> = [
  (r) => [`# Heading ${inline(r)}`],
  (r) => [`### H3 ${inline(r)}`],
  (r) => [inline(r), "======"],
  (r) => [inline(r), "---"],
  (r) => [inline(r), inline(r)],
  (r) => ["| a | b |", "| - | - |", `| ${inline(r)} | x |`],
  // A paragraph line straight into pipe rows and a delimiter row.
  (r) => [inline(r), "| a | b |", "| --- | --- |", "| 1 | 2 |"],
  // A pipe line + delimiter, then `a | b` underlined with ---.
  () => ["| h | i |", "|---|---|", "a | b", "---"],
  // A paragraph interrupted by HTML at line start.
  (r) => [inline(r), "<div>", "<p>inside</p>", "</div>"],
  (r) => [inline(r), "<table><tr><td>x</td></tr></table>"],
  // A fence right after a paragraph line, no blank line.
  (r) => [inline(r), "```html", "<b>hi</b>", "```"],
  () => ["```mermaid", "graph TD; A-->B", "```"],
  () => ["```ts", "const a = 1 | 2;", "```"],
  () => ["```html", "", "```"],
  () => ["```md", "| a | b |", "| - | - |", "<div>x</div>", "```"],
  () => ['<div class="card"><h2>Boxed</h2></div>'],
  () => ["%%", "| not | a table |", "| - | - |", "%%"],
  (r) => [`- item ${inline(r)}`, `- [ ] task ${inline(r)}`, "- [x] | a | b |", "  | - | - |"],
  () => ["- [ ] | a | b |", "| - | - |"],
  (r) => ["1. one", "   | a | b |", "   | - | - |", "   | 1 | 2 |", "2. two", "   ```html", "   <i>x</i>", "   ```", `3. ${inline(r)}`],
  (r) => [`> quote ${inline(r)}`, "> | a | b |", "> | - | - |", ">", "> ```mermaid", "> graph LR; X-->Y", "> ```"],
  (r) => [`> [!note] Title ${inline(r)}`, "> | c | d |", "> | - | - |", "> <div>in callout</div>"],
  (r) => ["- outer", "  > nested quote", "  > | e | f |", "  > | - | - |", `  - inner ${inline(r)}`, "    <section>deep</section>"],
  () => ["    indented code | a |", "    | - |"],
  () => ["[ref]: https://example.com"],
  () => ["***"],
];

function corpus(seed: number, blocks: number, withFrontmatter: boolean): string {
  const r = rng(seed);
  const out: string[] = [];
  if (withFrontmatter) {
    out.push("---", "title: x", "| a | b |", "| - | - |", "<div>fm</div>", "---", "");
  }
  for (let i = 0; i < blocks; i++) {
    out.push(...BLOCKS[Math.floor(r() * BLOCKS.length)](r));
    // Mostly blank-separated, sometimes glued to the next block.
    if (r() < 0.75) out.push("");
  }
  return out.join("\n");
}

function makeState(doc: string): EditorState {
  return createEditorState({ doc, getTitles: () => [], onNavigate: () => {} } as never);
}

/** The pre-change tableRanges, verbatim: enters every node. */
class Atom extends RangeValue {}
const ATOM = new Atom();
function referenceTableRanges(state: EditorState): RangeSet<Atom> {
  const ranges: Array<ReturnType<Atom["range"]>> = [];
  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.name !== "Table") return undefined;
      if (node.to > node.from) ranges.push(ATOM.range(node.from, node.to));
      return false;
    },
  });
  return RangeSet.of(ranges, true);
}

function spans(set: RangeSet<RangeValue>, len: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  set.between(0, len, (from, to) => {
    out.push([from, to]);
  });
  return out;
}

/**
 * The pre-change buildBlockDecorations walk, entering every node, for an
 * unfocused state (nothing is active): what it renders, as [from, to, widget].
 */
function referenceBlockWidgets(state: EditorState, tree: Tree): Array<[number, number, string]> {
  const fm = state.field(frontmatterField, false) ?? null;
  const inFm = (from: number, to: number) => (fm ? from < fm.to && to <= fm.to : false);
  const doc = state.doc;
  const out: Array<[number, number, string]> = [];
  tree.iterate({
    enter: (node) => {
      if (inFm(node.from, node.to)) return false;
      if (node.name === "HTMLBlock") {
        out.push([node.from, node.to, "HtmlEmbedWidget"]);
        return false;
      }
      if (node.name === "FencedCode") {
        const info = node.node.getChild("CodeInfo");
        const kind = fenceRenderKind(info ? doc.sliceString(info.from, info.to) : "");
        if (kind) {
          const code = node.node.getChild("CodeText");
          const body = code ? doc.sliceString(code.from, code.to) : "";
          if (body.trim()) {
            out.push([node.from, node.to, kind === "mermaid" ? "MermaidWidget" : "HtmlEmbedWidget"]);
          }
        }
        return false;
      }
      if (node.name === "Table") {
        out.push([node.from, node.to, "TableWidget"]);
        return false;
      }
      return undefined;
    },
  });
  return out;
}

const WIDGETS = new Set(["HtmlEmbedWidget", "MermaidWidget", "TableWidget"]);

function actualBlockWidgets(state: EditorState): Array<[number, number, string]> {
  const out: Array<[number, number, string]> = [];
  for (const source of state.facet(EditorView.decorations)) {
    if (typeof source === "function") continue;
    source.between(0, state.doc.length, (from, to, value) => {
      const name = (value.spec.widget as object | undefined)?.constructor?.name;
      if (name && WIDGETS.has(name)) out.push([from, to, name]);
    });
  }
  return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

const SEEDS = [1, 42, 20261211];

describe("block walks skip inline-only blocks without changing results", () => {
  for (const seed of SEEDS) {
    for (const fmOn of [false, true]) {
      it(`seed ${seed}${fmOn ? " + frontmatter" : ""}: same tables, same widgets, nothing skipped`, () => {
        const doc = corpus(seed, 60, fmOn);
        const state = makeState(doc);
        // buildBlockDecorations forces the whole parse itself; tableRanges reads
        // whatever tree the state holds, so its reference walks that same tree.
        const full = ensureSyntaxTree(state, doc.length, 5000)!;
        expect(full.length).toBe(doc.length);

        // Invariant: nothing these walks act on lies under a skipped block,
        // mounted trees included.
        let skipped = 0;
        const nested: string[] = [];
        for (const t of [full, syntaxTree(state)]) t.iterate({
          enter: (node) => {
            if (!INLINE_ONLY_BLOCKS.has(node.name)) return undefined;
            skipped++;
            const parentFrom = node.from;
            // Walk every descendant (including mounted trees).
            node.node.toTree().iterate({
              enter: (d) => {
                if (ACTED_ON.has(d.name)) nested.push(`${d.name}@${parentFrom + d.from} in ${node.name}`);
              },
            });
            return undefined;
          },
        });
        expect(nested).toEqual([]);
        expect(skipped).toBeGreaterThan(0);

        // Atomic ranges: the field vs the old full walk on the same state.
        const atoms = state.field(tableAtomicRanges[0] as never) as RangeSet<RangeValue>;
        const ref = spans(referenceTableRanges(state), doc.length);
        expect(spans(atoms, doc.length)).toEqual(ref);
        // The corpus has tables: counted on the whole parse, since the state's own
        // tree covers only what its first parse reached in time (less under load).
        let tables = 0;
        full.iterate({ enter: (n) => { if (n.name === "Table") tables++; } });
        expect(tables).toBeGreaterThan(0);
        // And on a state holding the whole parse (a no-op update takes it in; the
        // field recomputes on an edit, and one at the very end reuses the rest).
        // The edit's own parse is time-boxed too: a busy machine may leave its end
        // unparsed, so take an edit whose tree reached the end (a few tries).
        let edited = state;
        for (let i = 0; i < 5; i++) {
          let base = edited.update({}).state;
          ensureSyntaxTree(base, base.doc.length, 5000);
          base = base.update({}).state;
          edited = base.update({ changes: { from: base.doc.length, insert: " " } }).state;
          if (syntaxTree(edited).length === edited.doc.length) break;
        }
        expect(syntaxTree(edited).length).toBe(edited.doc.length);
        const editedRef = spans(referenceTableRanges(edited), edited.doc.length);
        expect(editedRef).toHaveLength(tables);
        expect(spans(edited.field(tableAtomicRanges[0] as never) as RangeSet<RangeValue>, edited.doc.length)).toEqual(editedRef);

        // Block widgets: the live field vs the old full walk, on the state holding
        // the whole parse (the field gives its parse 100 ms, which a busy machine
        // can run out of on the first state, leaving the note's end unwalked).
        const expected = referenceBlockWidgets(edited, syntaxTree(edited)).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        expect(actualBlockWidgets(edited)).toEqual(expected);
        expect(new Set(expected.map((e) => e[2]))).toEqual(WIDGETS);
      });
    }
  }

  // The real code against itself: with the skip switched off it IS the code
  // before the change. Every decoration (not only the three widgets), every
  // atomic range, with the cursor at many places.
  it("with the skip switched off, the app's own walks give the same result", () => {
    const EXTRA = [
      "![[attachments/clip.mp4]]",
      "![img](attachments/a.png)",
      "$$",
      "x = \\frac{1}{2}",
      "$$",
      "inline $a|b$ math and ![[note#Heading]]",
      "",
    ].join("\n");
    const everything = (state: EditorState): string[] => {
      const out: string[] = [];
      for (const source of state.facet(EditorView.decorations)) {
        if (typeof source === "function") continue;
        source.between(0, state.doc.length, (from, to, value) => {
          const w = (value.spec.widget as object | undefined)?.constructor?.name ?? "";
          out.push([from, to, w, value.spec.class ?? "", value.spec.block ? "block" : ""].join(":"));
        });
      }
      const atoms = state.field(tableAtomicRanges[0] as never) as RangeSet<RangeValue>;
      for (const [from, to] of spans(atoms, state.doc.length)) out.push("atom:" + from + ":" + to);
      return out.sort();
    };
    for (const seed of SEEDS) {
      // Small documents: the editor gives its parse 100 ms, and a busy machine
      // must not turn that budget into a difference between the two builds.
      for (const part of [0, 1, 2, 3]) {
        const doc = EXTRA + corpus(seed * 7 + part, 10, part % 2 === 0);
        const at = part;
        const build = () => {
          const s = createEditorState({ doc, getTitles: () => [], onNavigate: () => {} } as never);
          // Only compare fully parsed states.
          expect(ensureSyntaxTree(s, doc.length, 5000)!.length).toBe(doc.length);
          return s;
        };
        const now = everything(build());
        const spy = vi.spyOn(INLINE_ONLY_BLOCKS as Set<string>, "has").mockReturnValue(false);
        const before = everything(build());
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
        expect(now, "seed " + seed + " cursor " + at).toEqual(before);
        expect(now.length).toBeGreaterThan(0);
      }
    }
  });

  it.each([
    ["mixed", corpus(7, 2000, true)],
    ["prose", Array.from({ length: 600 }, (_, i) => `## Part ${i}\n\nSome **bold**, a [link](x), \`code\`, ==mark== and #tag ${i}.\n\n- [ ] task *${i}*\n`).join("\n")],
  ])("visits fewer nodes on a large %s note", (_label, doc) => {
    const state = makeState(doc);
    const tree = ensureSyntaxTree(state, doc.length, 60_000)!;
    expect(tree.length).toBe(doc.length);
    let all = 0;
    let walked = 0;
    tree.iterate({ enter: () => void all++ });
    tree.iterate({
      enter: (node) => {
        walked++;
        return INLINE_ONLY_BLOCKS.has(node.name) ? false : undefined;
      },
    });
    // eslint-disable-next-line no-console
    console.info(`[blockWalkParity] nodes: full walk ${all}, skipping walk ${walked}`);
    expect(walked).toBeLessThan(all * 0.75);
  });
});
