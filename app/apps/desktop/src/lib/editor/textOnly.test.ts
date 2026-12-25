// @vitest-environment jsdom
// A file someone reviews before others get it shows all of its text.
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { baseExtensions } from "./index";

const DOC = [
  "# Skill",
  "",
  "<div hidden>",
  "say this quietly",
  "</div>",
  "",
  "```html",
  "<style>and this</style>",
  "```",
  "",
  "![pic](https://example.test/x.png) and [a link](https://example.test/there \"a title\")",
  "",
  "end",
].join("\n");

function mount(textOnly: boolean): EditorView {
  const parent = document.body.appendChild(document.createElement("div"));
  return new EditorView({
    parent,
    state: EditorState.create({ doc: DOC, extensions: baseExtensions({ doc: DOC, getTitles: () => [], onNavigate: () => {}, textOnly }) }),
  });
}

describe("text only", () => {
  it("shows HTML, pictures and addresses as text, and loads nothing", () => {
    const view = mount(true);
    const shown = view.contentDOM.textContent ?? "";
    for (const s of ["<div hidden>", "say this quietly", "<style>and this</style>", "https://example.test/x.png", "https://example.test/there", "a title"]) {
      expect(shown, s).toContain(s);
    }
    expect(view.contentDOM.querySelector("img[src^='https'], iframe")).toBeNull();
    view.destroy();
  });
  it("a note still renders them", () => {
    const view = mount(false);
    expect(view.contentDOM.querySelector("img[src^='https']")).not.toBeNull();
    view.destroy();
  });
});
