import { describe, expect, it } from "vitest";
import { renderNoteHtml } from "../src/render/note-html.js";
import { assetRefsFromMarkdown } from "../src/blobs/refs.js";
import { parseWikilinks } from "../src/index/indexer.js";
import { refText } from "../src/blobs/ref-windows.js";
import { embed } from "../src/index/embedder.js";
import { sealedTokenSet } from "../src/index/search-tokens.js";

// Every pass the server runs over a note's text on its own (the indexer on each
// edit, the public page on each view) must take time in proportion to the text.
// One note of a few hundred KB written to stall these used to hold the single
// server process for minutes, for everyone.
const shapes: Record<string, string> = {
  brackets: "[".repeat(400_000),
  imageAngle: "![](<".repeat(80_000),
  linkAngle: "[a](<".repeat(80_000),
  linkSpace: "[a](b ".repeat(70_000),
  imageSpace: "![a](b ".repeat(60_000),
  closeOpen: "](a".repeat(130_000),
  bareParen: "[a](a(".repeat(70_000),
  wikiPipes: "[[a|".repeat(100_000),
  wikiBang: "![[".repeat(130_000),
  angles: "> [a](<".repeat(60_000),
  stars: "*a".repeat(200_000),
  unders: "_a".repeat(200_000),
  ticks: "`a".repeat(200_000),
  tildes: "~~a".repeat(130_000),
  pipes: "|a".repeat(200_000) + "\n|-|-|\n",
  hashes: "#".repeat(400_000),
  listy: "- [ ] ".repeat(70_000),
  src: "src=\"".repeat(80_000) + "src='".repeat(80_000),
  spaces: "[a](" + " ".repeat(400_000),
  manyLines: "[a](b c\n".repeat(50_000),
  mixed: "![x](attachments/a b [[c|d ](e (f) ".repeat(12_000),
};

const opts = { assetUrl: () => null, notePath: "n.md" };

describe("text passes stay fast on hostile notes", () => {
  it.each(Object.entries(shapes))("%s", (_name, md) => {
    const t = Date.now();
    renderNoteHtml(md, opts as never);
    assetRefsFromMarkdown(md);
    parseWikilinks(md);
    refText(md, ["attachments/"]);
    embed(md);
    sealedTokenSet(md);
    expect(Date.now() - t).toBeLessThan(3000);
  });
});
