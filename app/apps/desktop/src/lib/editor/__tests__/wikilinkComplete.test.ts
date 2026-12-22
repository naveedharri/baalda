import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { wikilinkCompletions } from "../wikilinks";

const complete = wikilinkCompletions({
  getTitles: () => [{ id: "1", title: "Plan", path: "a/Plan.md" }] as never,
  onNavigate: () => {},
});

/** The line after picking the first suggestion, with the cursor at `|`. */
function pick(text: string): string {
  const pos = text.indexOf("|");
  const state = EditorState.create({ doc: text.replace("|", "") });
  const r = complete(new CompletionContext(state, pos, false))!;
  const insert = r.options[0].apply as string;
  return state.update({ changes: { from: r.from, to: r.to ?? pos, insert } }).state.doc.toString();
}

describe("picking a note after [[", () => {
  it.each([
    ["[[Pl|", "[[Plan]]"],
    ["[[Pl|]]", "[[Plan]]"], // the editor closed the brackets by itself
    ["[[Pl|]", "[[Plan]]"],
    ["[[Pl| and more", "[[Plan]] and more"],
    ["see [[|]], then", "see [[Plan]], then"],
  ])("%s", (before, after) => expect(pick(before)).toBe(after));
});
