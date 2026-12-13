// Comments people and AI tools leave in a note (#391), in the `%%…%%` form
// Obsidian already uses for comments (`ofm/comment.ts` parses it):
//
//   The launch moves to May. %%Mia Chen: Is marketing ready for that?%% %%Claude: Their plan says late May.%%
//
// A comment is `%%Name: text%%`; a reply is another one right after it.
// Added with Mod-Shift-m (formatting.ts) or `/Comment` (slash.ts). It is
// plain text in the note, so it syncs and merges like any edit, and an AI tool
// reads and answers it by editing the file (`.context/whoami.md` says how).
// The editor shows each one as a bubble with its author's name; the public
// page leaves comments out (server `render/note-html.ts stripComments`).

import { syntaxTree } from "@codemirror/language";
import { EditorSelection, RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";

/** `Name: ` at the start of a comment's text: who wrote it. */
const AUTHOR_RE = /^([^:%\n]{1,60}):\s/;

let authorSource: () => string | null | undefined = () => null;

/** The app tells the editor whose name a new comment carries. */
export function setCommentAuthorSource(fn: () => string | null | undefined): void {
  authorSource = fn;
}

/** A name safe inside `%%Name: …%%` (no `%`, `:` or line breaks). */
export function cleanAuthor(name: string | null | undefined): string {
  return (name ?? "").replace(/[%:\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
}

export function commentAuthor(): string {
  return cleanAuthor(authorSource()) || "Me";
}

/** Who wrote a comment, from its text between the `%%`s; null when unsigned. */
export function commentAuthorOf(body: string): string | null {
  const m = AUTHOR_RE.exec(body);
  return m ? m[1].trim() || null : null;
}

/** What to insert at a position: a space first unless one is already there. */
export function commentInsert(charBefore: string, author: string): { insert: string; caret: number } {
  const pre = charBefore === "" || /\s/.test(charBefore) ? "" : " ";
  const head = `${pre}%%${author}: `;
  return { insert: `${head}%%`, caret: head.length };
}

/**
 * Add a comment after the selection (or at the caret). Inside a comment the
 * new one goes right after it, as a reply. The caret lands where the text goes.
 */
export function addComment(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  let pos = state.selection.main.to;
  for (let n: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) {
    if ((n.name === "OfmComment" || n.name === "OfmCommentBlock") && n.from < pos && pos < n.to) {
      pos = n.to;
      break;
    }
  }
  const { insert, caret } = commentInsert(pos > 0 ? state.doc.sliceString(pos - 1, pos) : "", commentAuthor());
  view.dispatch({
    changes: { from: pos, insert },
    selection: EditorSelection.cursor(pos + caret),
    scrollIntoView: true,
    userEvent: "input.comment",
  });
  view.focus();
  return true;
}

const bubble = Decoration.mark({ class: "cm-ofm-comment" });
const authorMark = Decoration.mark({ class: "cm-ofm-comment-author" });

function build(view: EditorView): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  const { doc } = view.state;
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter: (node) => {
        if (node.name !== "OfmComment") return;
        if (node.to - node.from < 4) return false;
        b.add(node.from, node.to, bubble);
        const body = doc.sliceString(node.from + 2, node.to - 2);
        const who = AUTHOR_RE.exec(body);
        if (who) b.add(node.from + 2, node.from + 2 + who[1].length + 1, authorMark);
        return false;
      },
    });
  }
  return b.finish();
}

/** Comment bubbles with their author's name (markdown notes only). */
export const commentBubbles: Extension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.state) !== syntaxTree(u.startState)) {
        this.decorations = build(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);
