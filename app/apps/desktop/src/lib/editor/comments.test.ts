// @vitest-environment jsdom
// Comments (#391): `%%Name: text%%`, added with Mod-Alt-m or /Comment.
import { beforeAll, describe, expect, it } from "vitest";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { createEditorState } from "./index";
import { addComment, cleanAuthor, commentAuthorOf, commentInsert, setCommentAuthorSource } from "./comments";

beforeAll(() => {
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
});

function mount(doc: string, from: number, to = from): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    state: createEditorState({ doc, getTitles: () => [], onNavigate: () => {} } as never),
    parent,
  });
  view.dispatch({ selection: EditorSelection.range(from, to) });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  return view;
}

describe("comments", () => {
  it("reads the author, and only a signed comment has one", () => {
    expect(commentAuthorOf("Mia Chen: is this ready?")).toBe("Mia Chen");
    expect(commentAuthorOf("just an aside")).toBeNull();
    expect(commentAuthorOf("see http://x")).toBeNull();
  });

  it("keeps a name safe inside the comment", () => {
    expect(cleanAuthor("  Ana: %Lopez\n ")).toBe("Ana Lopez");
    expect(cleanAuthor(null)).toBe("");
  });

  it("adds a space before the comment only when needed", () => {
    expect(commentInsert("d", "Mia")).toEqual({ insert: " %%Mia: %%", caret: 8 });
    expect(commentInsert(" ", "Mia")).toEqual({ insert: "%%Mia: %%", caret: 7 });
    expect(commentInsert("", "Mia")).toEqual({ insert: "%%Mia: %%", caret: 7 });
  });

  it("comments after the selection, the caret where the text goes", () => {
    setCommentAuthorSource(() => "Mia Chen");
    const view = mount("Launch in May.", 0, 6);
    expect(addComment(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("Launch %%Mia Chen: %% in May.");
    view.dispatch(view.state.replaceSelection("ready?"));
    expect(view.state.doc.toString()).toBe("Launch %%Mia Chen: ready?%% in May.");
  });

  it("inside a comment, adds a reply right after it", () => {
    setCommentAuthorSource(() => "Claude");
    const doc = "Plan %%Mia: ready?%% end";
    const view = mount(doc, doc.indexOf("ready"));
    addComment(view);
    expect(view.state.doc.toString()).toBe("Plan %%Mia: ready?%% %%Claude: %% end");
  });

  it("Mod-Shift-m adds a comment", () => {
    setCommentAuthorSource(() => "Mia");
    const view = mount("Plan", 4);
    const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "M", code: "KeyM", keyCode: 77, shiftKey: true, metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true }));
    expect(view.state.doc.toString()).toBe("Plan %%Mia: %%");
  });

  it("falls back to Me without a name", () => {
    setCommentAuthorSource(() => null);
    const view = mount("x", 1);
    addComment(view);
    expect(view.state.doc.toString()).toBe("x %%Me: %%");
  });
});
