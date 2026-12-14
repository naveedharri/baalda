// @vitest-environment jsdom
//
// Clicking a rendered link in the editor (#448): a web address opens in the
// browser, a note link opens the note, anything else places the caret.
import { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";

const open = vi.fn(async (_url: string) => {});
vi.mock("../ipc", () => ({ openExternal: (u: string) => open(u), fileStat: vi.fn(), readBinaryFile: vi.fn() }));

import { createEditorState } from "./index";

// A click no link takes falls through to CodeMirror's caret placement, which
// measures text; jsdom has no layout.
const emptyRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= emptyRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

function click(doc: string) {
  open.mockClear();
  const navigate = vi.fn();
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    state: createEditorState({ doc, getTitles: () => [], onNavigate: navigate } as never),
    parent,
  });
  view.dispatch({ selection: { anchor: doc.length } });
  const el = view.contentDOM.querySelector(".cm-md-link");
  const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 });
  el?.dispatchEvent(ev);
  const out = { rendered: !!el, prevented: ev.defaultPrevented, navigate: navigate.mock.calls };
  view.destroy();
  return out;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("clicking a link in a note", () => {
  it("opens an inline https link (the report's exact steps)", async () => {
    const r = click("Intro\n\n[Example link](https://example.com).\n\nEnd");
    await settle();
    expect(r.rendered).toBe(true);
    expect(r.prevented).toBe(true);
    expect(open.mock.calls).toEqual([["https://example.com/"]]);
  });

  it("opens the shapes that used to do nothing", async () => {
    for (const [md, url] of [
      ["[a](<https://example.com/x y>)", "https://example.com/x%20y"],
      ["[a](www.example.com)", "https://www.example.com/"],
      ["[a](HTTPS://EXAMPLE.COM)", "https://example.com/"],
      ["<https://example.com/auto>", "https://example.com/auto"],
      ["see https://example.com/bare here", "https://example.com/bare"],
      ["[https://baalda.com]", "https://baalda.com/"],
      ["pasted www.baalda.com/pricing", "https://www.baalda.com/pricing"],
    ] as const) {
      const r = click("Intro\n\n" + md + "\n\nEnd");
      await settle();
      expect(r.rendered, md).toBe(true);
      expect(open.mock.calls, md).toEqual([[url]]);
    }
  });

  it("opens a note link in the app, not the browser", async () => {
    const r = click("Intro\n\n[Plan](Sub/Other%20note.md)\n\nEnd");
    await settle();
    expect(r.navigate).toEqual([["Sub/Other note.md"]]);
    expect(open).not.toHaveBeenCalled();
  });

  it("hands a link that may also be a web address to the app with its site", async () => {
    const r = click("Intro\n\n[Plan](Team.QA/plan.md)\n\nEnd");
    await settle();
    // The app opens Team.QA/plan.md if that exact note exists, else the site.
    expect(r.navigate).toEqual([["Team.QA/plan.md", "https://team.qa/plan.md"]]);
    expect(open).not.toHaveBeenCalled();
  });

  it("leaves a link nothing can follow to the caret", async () => {
    const r = click("Intro\n\n[x](javascript:alert(1))\n\nEnd");
    await settle();
    expect(open).not.toHaveBeenCalled();
    expect(r.navigate).toEqual([]);
  });

  it("never turns an image's source into a link", () => {
    const r = click("Intro\n\n![pic](https://example.com/a.png)\n\nEnd");
    expect(r.rendered).toBe(false);
  });

  it("hides an autolink's angle brackets, like a link's", () => {
    const doc = "Intro\n\nsee <https://example.com/auto> end\n\nEnd";
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({
      state: createEditorState({ doc, getTitles: () => [], onNavigate: vi.fn() } as never),
      parent,
    });
    view.dispatch({ selection: { anchor: doc.length } });
    const text = view.contentDOM.textContent ?? "";
    view.destroy();
    expect(text).toContain("https://example.com/auto");
    expect(text).not.toContain("<https");
    expect(text).not.toContain("auto>");
  });
});
