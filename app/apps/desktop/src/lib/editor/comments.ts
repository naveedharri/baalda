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
import { EditorSelection, StateEffect, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";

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

/**
 * Faces before each author's name: the app hands the editor a way to draw them
 * (`Editor.tsx`, where the avatar drawing is already loaded). Without one, as
 * in tests, comments show no face.
 */
export interface CommentFaces {
  /** Equal for two names that draw the same face. */
  key(name: string): string;
  /** The face for a name: an element the editor puts before the name. */
  render(name: string): HTMLElement;
  /** Called when what a name draws may have changed (a teammate's picture arrived). */
  subscribe(changed: () => void): () => void;
}

const facesChanged = StateEffect.define<null>();
const liveViews = new Set<EditorView>();
let faces: CommentFaces | null = null;
let unsubscribeFaces: (() => void) | null = null;
let redrawQueued = false;

function redrawFaces(): void {
  if (redrawQueued) return;
  redrawQueued = true;
  // After whatever update is running has unwound (see effectDispatch.ts).
  queueMicrotask(() => {
    redrawQueued = false;
    for (const v of liveViews) v.dispatch({ effects: facesChanged.of(null) });
  });
}

/** Set (or clear) how comment faces are drawn. Returns the undo. */
export function setCommentFaces(next: CommentFaces | null): () => void {
  unsubscribeFaces?.();
  faces = next;
  unsubscribeFaces = next ? next.subscribe(redrawFaces) : null;
  redrawFaces();
  return () => {
    if (faces === next) setCommentFaces(null);
  };
}

class CommentFaceWidget extends WidgetType {
  constructor(
    readonly name: string,
    readonly key: string,
  ) {
    super();
  }
  eq(other: CommentFaceWidget): boolean {
    return other.key === this.key;
  }
  toDOM(): HTMLElement {
    const el = faces?.render(this.name) ?? document.createElement("span");
    el.classList.add("cm-comment-face");
    el.setAttribute("aria-hidden", "true");
    return el;
  }
  ignoreEvent(): boolean {
    return false;
  }
}

const bubble = Decoration.mark({ class: "cm-ofm-comment" });
const authorMark = Decoration.mark({ class: "cm-ofm-comment-author" });

function build(view: EditorView): DecorationSet {
  const b: Range<Decoration>[] = [];
  const { doc } = view.state;
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter: (node) => {
        if (node.name !== "OfmComment") return;
        if (node.to - node.from < 4) return false;
        b.push(bubble.range(node.from, node.to));
        const body = doc.sliceString(node.from + 2, node.to - 2);
        const who = AUTHOR_RE.exec(body);
        if (who) {
          const name = who[1].trim();
          if (faces && name) {
            const face = Decoration.widget({ widget: new CommentFaceWidget(name, faces.key(name)), side: -1 });
            b.push(face.range(node.from + 2));
          }
          b.push(authorMark.range(node.from + 2, node.from + 2 + who[1].length + 1));
        }
        return false;
      },
    });
  }
  return Decoration.set(b, true);
}

/** Comment bubbles with their author's name (markdown notes only). */
export const commentBubbles: Extension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(readonly view: EditorView) {
      liveViews.add(view);
      this.decorations = build(view);
    }
    update(u: ViewUpdate) {
      if (
        u.docChanged ||
        u.viewportChanged ||
        syntaxTree(u.state) !== syntaxTree(u.startState) ||
        u.transactions.some((tr) => tr.effects.some((e) => e.is(facesChanged)))
      ) {
        this.decorations = build(u.view);
      }
    }
    destroy() {
      liveViews.delete(this.view);
    }
  },
  { decorations: (v) => v.decorations },
);
