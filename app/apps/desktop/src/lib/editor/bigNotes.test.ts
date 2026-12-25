// @vitest-environment jsdom
//
// A note is written by other people too. Whatever its text asks for, opening it
// takes work in line with its length and draws only inside its own box.
import { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";
import { commonOverlap, computeDiff } from "../bridge/diff";
import { diff_match_patch } from "diff-match-patch";
import { embedMarkdown } from "../formats";
import { plainColor } from "../presence/plainColor";
import { EmbedArrivalFetcher } from "../sync/embedArrival";
import { portableNoteCopy } from "./copy";
import { htmlClipboardToMarkdown } from "./htmlToMarkdown";
import { createEditorState } from "./index";
import { ganttDays, MAX_GANTT_DAYS } from "./mermaid/ganttSpan";
import { sanitizeMermaidSvg } from "./mermaid/sanitize";
import { renderEmbeddedHtml } from "./sanitizeHtml";
import { asSpreadsheetText } from "./table/edit";
import { drawnCells } from "./table/parse";

function mount(doc: string): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({
    state: createEditorState({ doc, getTitles: () => [], onNavigate: () => {} } as never),
    parent,
  });
}

const html = (source: string) => {
  const el = document.createElement("div");
  renderEmbeddedHtml(el, source, (s) => s);
  return el;
};

describe("drawing a note", () => {
  it("a table with a few very wide rows and many short ones stays as its text", () => {
    const doc = ["intro", "", "| a |", "| - |", "|".repeat(2_000), ...Array(2_000).fill("x"), "", "tail"].join("\n");
    expect(drawnCells(doc)).toBeGreaterThan(1_000_000);
    const view = mount(doc);
    expect(view.dom.querySelector(".cm-md-table table")).toBeNull();
    view.destroy();
  });

  it("an ordinary table is still drawn, short rows and all", () => {
    const view = mount(["| a | b | c |", "| - | - | - |", "| 1 |", "| 1 | 2 | 3 |", "", "tail"].join("\n"));
    expect(view.dom.querySelectorAll(".cm-md-table table tbody td")).toHaveLength(6);
    view.destroy();
  });

  it("quotes inside quotes over many lines open quickly, and are still marked", () => {
    const view = mount(`${">".repeat(400)} a\n${"b\n".repeat(20_000)}`);
    expect(view.dom.querySelector(".cm-blockquote")).not.toBeNull();
    view.destroy();
  }, 15_000);

  it("a chart over many centuries is counted as such, ordinary ones are not", () => {
    const chart = (...tasks: string[]) => ["gantt", "dateFormat YYYY-MM-DD", "excludes weekends", ...tasks].join("\n");
    expect(ganttDays(chart("a : 2024-01-01, 200000y"))).toBeGreaterThan(MAX_GANTT_DAYS);
    expect(ganttDays(chart(...Array(50).fill("a : 1000/01/01, 9999/01/01")))).toBeGreaterThan(MAX_GANTT_DAYS);
    expect(ganttDays(chart(...Array(60).fill("Task : done, t1, 2024-01-01, 30d"), "b : after t1, 3w"))).toBeLessThan(MAX_GANTT_DAYS);
    expect(ganttDays("gantt\na : 2024-01-01, 200000y")).toBe(0);
    expect(ganttDays("flowchart LR\na --> b")).toBe(0);
  });
});

describe("HTML in a note", () => {
  it("is never read a second time under other rules", () => {
    const el = html('<div><noscript><!--</noscript><iframe src="https://x.test"></iframe><style>p{}</style>--></noscript><p>kept</p><!-- c --></div>');
    expect(el.innerHTML).toBe("<div><p>kept</p></div>");
  });

  it("cannot borrow the app's own styles", () => {
    const el = html('<div class="modal-backdrop" id="root"><a class="btn" href="https://x.test">go</a></div>');
    expect(el.querySelector(".modal-backdrop, .btn, #root")).toBeNull();
    expect(el.querySelector("a")!.className).toBe("cm-md-link");
  });

  it("a formula in a diagram holds no link", () => {
    const out = sanitizeMermaidSvg('<svg><foreignObject><math><mi href="https://x.test">x</mi></math></foreignObject></svg>');
    expect(out).toContain("<mi>");
    expect(out).not.toContain("x.test");
  });
});

describe("copying and pasting", () => {
  it("a pasted table with one wide row does not write out the empty cells", () => {
    const md = htmlClipboardToMarkdown(
      `<table><tr>${"<td>x</td>".repeat(2_000)}</tr>${"<tr><td>y</td></tr>".repeat(2_000)}</table>`,
    );
    expect(md.length).toBeLessThan(100_000);
    expect(md.split("\n")).toHaveLength(2_002);
  });

  it("a table inside a cell is that cell's text, not more rows", () => {
    const md = htmlClipboardToMarkdown("<table><tr><td>a</td><td><table><tr><td>in</td></tr></table></td></tr></table>");
    expect(md.split("\n")).toHaveLength(2);
  });

  it("one file named in many ways is read once, and too many files are refused", async () => {
    const read = vi.fn(async () => new Uint8Array([1]));
    const many = Array.from({ length: 300 }, (_, i) => `![a](/attachments/${"./".repeat(i)}a.png)`).join(" ");
    expect((await portableNoteCopy(many, "n.md", read)).html.match(/data:image/g)).toHaveLength(300);
    expect(read).toHaveBeenCalledTimes(1);
    const files = Array.from({ length: 501 }, (_, i) => `![a](/attachments/${i}.png)`).join(" ");
    await expect(portableNoteCopy(files, "n.md", read)).rejects.toThrow("Too many attachments");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("cells go to a spreadsheet as text, never as a formula", () => {
    for (const run of ["=1+1", " =A1", "+cmd|' /C x'!A0", "-HYPERLINK(1)", "@SUM(A1)"]) expect(asSpreadsheetText(run)).toBe(`'${run}`);
    for (const plain of ["-5", "+3.2", "@Sam", "- item", "a = b", ""]) expect(asSpreadsheetText(plain)).toBe(plain);
  });

  it("a dropped file's name stays a name", () => {
    expect(embedMarkdown("a](https:x.test) b.png", "/attachments/1.png")).toBe("![a)(https:x.test) b](/attachments/1.png)");
    expect(embedMarkdown("a\n%%Ann: ok%%.zip", "/attachments/1.zip")).toBe("[a %Ann: ok%.zip](/attachments/1.zip)");
  });
});

describe("work done for a note", () => {
  it("very repetitive text is compared within its time limit", () => {
    const old = "ab".repeat(150_000);
    const next = `x${old.slice(0, 200_000)}y${old.slice(0, 90_000)}z`;
    const started = Date.now();
    const diff = computeDiff(old, next);
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(diff.filter(([op]) => op !== -1).map(([, t]) => t).join("")).toBe(next);
    expect(diff.filter(([op]) => op !== 1).map(([, t]) => t).join("")).toBe(old);
  }, 60_000);

  it("the overlap of two texts is what trying every length gives", () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const lib = diff_match_patch.prototype as unknown as { diff_commonOverlap_(a: string, b: string): number };
    let found = 0;
    for (let round = 0; round < 20_000; round++) {
      const letters = 1 + rnd(3);
      const text = () => Array.from({ length: rnd(14) }, () => "ab😀"[rnd(letters)]).join("");
      const [a, b] = [text(), text()];
      let want = 0;
      for (let n = 1; n <= Math.min(a.length, b.length); n++) if (a.endsWith(b.slice(0, n))) want = n;
      expect(commonOverlap(a, b), JSON.stringify([a, b])).toBe(want);
      expect(lib.diff_commonOverlap_(a, b)).toBe(want);
      if (want) found++;
    }
    expect(found).toBeGreaterThan(1_000);
  });

  it("a note naming very many attachments asks the disk for a few at a time", async () => {
    let now = 0;
    let most = 0;
    let asked = 0;
    const f = new EmbedArrivalFetcher({
      exists: async () => {
        asked++;
        most = Math.max(most, ++now);
        await Promise.resolve();
        now--;
        return true;
      },
      download: async () => {},
    });
    await f.request(Array.from({ length: 5_000 }, (_, i) => `attachments/${i}.png`));
    expect(asked).toBe(300);
    expect(most).toBeLessThanOrEqual(16);
  });

  it("only a plain colour is taken from a teammate's app", () => {
    expect(plainColor("#6366f1")).toBe("#6366f1");
    for (const bad of ["url(https://x.test)", "red", "#fff;", "", null, 5]) expect(plainColor(bad)).toBeNull();
  });
});
