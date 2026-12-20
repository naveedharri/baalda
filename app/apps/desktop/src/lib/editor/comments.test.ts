// @vitest-environment jsdom
// Comments (#391): `%%Name: text%%`, added with Mod-Alt-m or /Comment.
import { beforeAll, describe, expect, it } from "vitest";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { createEditorState } from "./index";
import { addComment, cleanAuthor, commentAuthorOf, commentInsert, setCommentAuthorSource, setCommentFaces, type CommentFaces } from "./comments";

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

describe("comment faces", () => {
  function fakeFaces(): CommentFaces & { fire(): void; rendered: string[] } {
    let listener: (() => void) | null = null;
    const rendered: string[] = [];
    return {
      rendered,
      key: (name) => name.toLowerCase(),
      render: (name) => {
        rendered.push(name);
        const el = document.createElement("span");
        el.dataset.face = name;
        return el;
      },
      subscribe: (l) => {
        listener = l;
        return () => {
          listener = null;
        };
      },
      fire: () => listener?.(),
    };
  }
  const faceNames = (view: EditorView) =>
    [...view.contentDOM.querySelectorAll(".cm-comment-face")].map((e) => (e as HTMLElement).dataset.face);

  it("draws one face before each signed comment's name, inside its bubble", () => {
    const off = setCommentFaces(fakeFaces());
    try {
    const view = mount("Plan %%Mia Chen: ready?%% %%Claude: yes%% %%no name here%% end", 0);
    expect(faceNames(view)).toEqual(["Mia Chen", "Claude"]);
    for (const el of view.contentDOM.querySelectorAll(".cm-comment-face")) {
      expect(el.closest(".cm-ofm-comment")).not.toBeNull();
      expect(el.getAttribute("aria-hidden")).toBe("true");
      // The face comes before its author's name within the bubble.
      const bubbleText = el.closest(".cm-ofm-comment")!.textContent ?? "";
      expect(bubbleText).toContain(`${(el as HTMLElement).dataset.face}:`);
    }
    // The face is drawn, never typed: the note's text is unchanged.
    expect(view.state.doc.toString()).toBe("Plan %%Mia Chen: ready?%% %%Claude: yes%% %%no name here%% end");
    // Before the name: the face's position is the comment's start + 2.
    const at = view.posAtDOM(view.contentDOM.querySelector(".cm-comment-face")!);
    expect(at).toBe("Plan %%".length);
    view.destroy();
    } finally {
      off();
    }
  });

  it("shows no faces when the app gave no way to draw them", () => {
    const view = mount("Plan %%Mia: ready?%% end", 0);
    expect(faceNames(view)).toEqual([]);
    view.destroy();
  });

  it("keeps a drawn face while typing, and redraws when what it shows changes", async () => {
    const faces = fakeFaces();
    const off = setCommentFaces(faces);
    await Promise.resolve();
    const view = mount("Plan %%Mia: ready?%% end", 0);
    const before = faces.rendered.length;
    view.dispatch({ changes: { from: 18, insert: " now" } });
    expect(faces.rendered.length).toBe(before);
    faces.fire();
    await Promise.resolve();
    expect(faceNames(view)).toEqual(["Mia"]);
    view.destroy();
    off();
    await Promise.resolve();
  });
});
