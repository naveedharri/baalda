import { describe, expect, it } from "vitest";
import { relAssetPath, renderNoteHtml, stripFrontmatter, assetCandidates } from "../src/render/note-html.js";

/**
 * The public page's renderer is escape-FIRST: every entity is escaped before
 * any markdown transform runs, so the only tags in the output are the ones the
 * renderer itself generates. These tests pin that property — they are the
 * reason the server can render hostile note content without a sanitizer dep.
 */

const noAssets = { assetUrl: () => null };
const passAssets = { assetUrl: (rel: string) => `/p/tok/a/${rel}` };

describe("renderNoteHtml — line breaks of every kind", () => {
  // A heading with one of these in it matched no block and was never moved past.
  it.each(["\r", "\u2028", "\u2029"])("ends a line at %j", (nl) => {
    const { bodyHtml } = renderNoteHtml(`# Title${nl}text${nl}#${nl}- a${nl}`, noAssets);
    expect(bodyHtml).toContain("<h1>Title</h1>");
    expect(bodyHtml).toContain("<p>text");
    expect(bodyHtml).toContain("<li>a</li>");
  });
  it("draws quotes nested without end", () => {
    expect(renderNoteHtml("> ".repeat(20_000) + "deep", noAssets).bodyHtml).toContain("deep");
  });
  it("answers any mix of markers, quickly", () => {
    const atoms = ["#", "# ", "\r", "\n", "\u2028", "\u0085", "\u000b", "- ", "1. ", "> ", "|", "---", "```", "%%", "a", " ", "\t", "***"];
    const t0 = Date.now();
    for (const a of atoms) for (const b of atoms) for (const c of atoms) renderNoteHtml((a + b + c).repeat(40), noAssets);
    // A table separator with a long run of spaces was read every way there is.
    renderNoteHtml(`a | b\n---|${" ".repeat(20_000)}x`, noAssets);
    expect(Date.now() - t0).toBeLessThan(20_000);
  });
});

describe("renderNoteHtml — hostile input", () => {
  it("escapes raw HTML — a script tag renders as literal text", () => {
    const { bodyHtml } = renderNoteHtml(`<script>alert(1)</script>`, noAssets);
    expect(bodyHtml).not.toContain("<script>");
    expect(bodyHtml).toContain("&#60;script&#62;");
  });

  it("keeps HTML escaped inside code fences and code spans", () => {
    const { bodyHtml } = renderNoteHtml(
      "```\n<img src=x onerror=alert(1)>\n```\nand `<b>inline</b>`",
      noAssets,
    );
    expect(bodyHtml).not.toContain("<img");
    expect(bodyHtml).not.toContain("<b>");
    expect(bodyHtml).toContain("<pre><code>");
  });

  it("refuses javascript:/data: link targets — they stay plain text", () => {
    const { bodyHtml } = renderNoteHtml(
      "[x](javascript:alert(1)) and [y](data:text/html,hi)",
      noAssets,
    );
    expect(bodyHtml).not.toContain("<a ");
    expect(bodyHtml).not.toContain("javascript:alert(1)\" ");
  });

  it("quotes in a link url cannot break out of the href attribute", () => {
    const { bodyHtml } = renderNoteHtml(`[x](https://e.com/"onmouseover="alert(1))`, noAssets);
    expect(bodyHtml).not.toContain('" onmouseover');
  });

  it("digit-bracketed text is not confused with internal placeholders", () => {
    const { bodyHtml } = renderNoteHtml("call `x` at 555 1234 5", noAssets);
    expect(bodyHtml).toContain("555 1234 5");
    expect(bodyHtml).toContain("<code>x</code>");
  });
});

describe("renderNoteHtml — markdown subset", () => {
  it("renders headings, emphasis, lists, quotes, hr", () => {
    const { bodyHtml } = renderNoteHtml(
      "# Title\n\n**bold** and *it* and ~~gone~~\n\n- one\n- two\n  1. nested\n\n> quoted\n\n---",
      noAssets,
    );
    expect(bodyHtml).toContain("<h1>Title</h1>");
    expect(bodyHtml).toContain("<strong>bold</strong>");
    expect(bodyHtml).toContain("<em>it</em>");
    expect(bodyHtml).toContain("<del>gone</del>");
    expect(bodyHtml).toContain("<ul>");
    expect(bodyHtml).toContain("<ol>");
    expect(bodyHtml).toContain("<li>nested</li>");
    expect(bodyHtml).toContain("<blockquote><p>quoted</p></blockquote>");
    expect(bodyHtml).toContain("<hr />");
  });

  it("https links render as anchors with noopener/noreferrer", () => {
    const { bodyHtml } = renderNoteHtml("[site](https://example.com/a?b=1&c=2)", noAssets);
    expect(bodyHtml).toContain('rel="noopener noreferrer"');
    expect(bodyHtml).toContain(">site</a>");
  });

  it("wikilinks (incl. alias and embeds) are inert spans, never anchors", () => {
    const { bodyHtml } = renderNoteHtml("[[Secret Note]] [[a|Alias]] ![[embed.md]]", noAssets);
    expect(bodyHtml).toContain('<span class="wikilink">Secret Note</span>');
    expect(bodyHtml).toContain('<span class="wikilink">Alias</span>');
    expect(bodyHtml).toContain('<span class="wikilink">embed.md</span>');
    expect(bodyHtml).not.toContain("<a ");
  });

  it("renders GFM tables with alignment, header, and safe cells", () => {
    const md = [
      "| Part | Points |",
      "|---|:---:|",
      "| **one** | a · b |",
      "| <script>x</script> | [s](https://e.com) |",
    ].join("\n");
    const { bodyHtml } = renderNoteHtml(md, noAssets);
    expect(bodyHtml).toContain('<div class="md-table"><table>');
    expect(bodyHtml).toContain("<th>Part</th>");
    expect(bodyHtml).toContain('<th style="text-align:center">Points</th>');
    expect(bodyHtml).toContain("<td><strong>one</strong></td>");
    expect(bodyHtml).not.toContain("<script>");
    expect(bodyHtml).toContain('href="https://e.com"');
  });

  it("a table straight after prose is a table, and a lone pipe line is prose", () => {
    const { bodyHtml } = renderNoteHtml("intro line\n| a | b |\n|---|---|\n| 1 | 2 |", noAssets);
    expect(bodyHtml).toContain("<p>intro line</p>");
    expect(bodyHtml).toContain("<td>1</td>");
    const lone = renderNoteHtml("just a | pipe in prose", noAssets).bodyHtml;
    expect(lone).toContain("<p>just a | pipe in prose</p>");
    expect(lone).not.toContain("<table>");
  });

  it("strips frontmatter", () => {
    const { bodyHtml } = renderNoteHtml("---\ntags: [x]\n---\nBody here", noAssets);
    expect(bodyHtml).not.toContain("tags:");
    expect(bodyHtml).toContain("Body here");
  });

  it("rewrites vault-relative images through assetUrl (leading slash included)", () => {
    const { bodyHtml } = renderNoteHtml(
      "![pic](/attachments/ab12.png) ![two](attachments/cd34.jpg)",
      passAssets,
    );
    expect(bodyHtml).toContain('src="/p/tok/a/attachments/ab12.png"');
    expect(bodyHtml).toContain('src="/p/tok/a/attachments/cd34.jpg"');
  });

  it("refuses traversal image paths and renders external images as links", () => {
    const { bodyHtml } = renderNoteHtml(
      "![up](../etc/passwd) ![ext](https://evil.com/x.png)",
      passAssets,
    );
    expect(bodyHtml).not.toContain("<img");
    expect(bodyHtml).toContain('<a href="https://evil.com/x.png"');
  });
});

describe("files a note shows (#434)", () => {
  const assets = { assetUrl: (rel: string) => `/p/tok/a/${rel.split("/").map(encodeURIComponent).join("/")}` };

  it("plays video and audio, links a PDF and a document, never draws them as broken images", () => {
    const { bodyHtml, assets: used } = renderNoteHtml(
      [
        "![clip](/attachments/c.mp4)",
        "![song](/attachments/s.mp3)",
        "![paper](/attachments/p.pdf)",
        "[report.docx](/attachments/r.docx)",
        "![pic](/attachments/i.png)",
      ].join("\n\n"),
      assets,
    );
    expect(bodyHtml).toContain('<video class="media" src="/p/tok/a/attachments/c.mp4" controls preload="metadata"');
    expect(bodyHtml).toContain('<audio class="media" src="/p/tok/a/attachments/s.mp3" controls preload="metadata"');
    expect(bodyHtml).toContain('<a class="file-link" href="/p/tok/a/attachments/p.pdf"');
    expect(bodyHtml).toContain('<a class="file-link" href="/p/tok/a/attachments/r.docx" target="_blank" rel="noopener noreferrer">report.docx</a>');
    expect(bodyHtml).toContain('<img src="/p/tok/a/attachments/i.png" alt="pic"');
    expect(bodyHtml.match(/<img /g)).toHaveLength(1);
    expect(used.sort()).toEqual([
      "attachments/c.mp4",
      "attachments/i.png",
      "attachments/p.pdf",
      "attachments/r.docx",
      "attachments/s.mp3",
    ]);
  });

  it("shows a file it may never serve (svg, html, a note) by name only, and asks for nothing", () => {
    const { bodyHtml, assets: used } = renderNoteHtml(
      "![d](/attachments/d.svg) ![p](/attachments/page.html) ![n](Other.md) [plan](Plan.md)",
      assets,
    );
    expect(bodyHtml).toContain('<span class="file-chip">d.svg</span>');
    expect(bodyHtml).toContain('<span class="file-chip">page.html</span>');
    expect(bodyHtml).toContain("[plan](Plan.md)");
    expect(bodyHtml).not.toContain("<img");
    expect(bodyHtml).not.toContain("/p/tok/");
    expect(used).toEqual([]);
  });

  it("reads the app's image width and keeps it out of the alt text", () => {
    const { bodyHtml } = renderNoteHtml("![wide|300](/attachments/i.png) ![tall | 120x80](/attachments/j.png)", assets);
    expect(bodyHtml).toContain('alt="wide" width="300"');
    expect(bodyHtml).toContain('alt="tall" width="120"');
  });

  it("reads a bare path from the note's folder first, then the vault root", () => {
    expect(assetCandidates("side.png", "Trips/Day 1/Note.md")).toEqual(["Trips/Day 1/side.png", "side.png"]);
    expect(assetCandidates("/attachments/a.png", "Trips/Note.md")).toEqual(["attachments/a.png"]);
    expect(assetCandidates("../shared/a.png", "Trips/Day 1/Note.md")).toEqual(["Trips/shared/a.png"]);
    expect(assetCandidates("./a.png", "Note.md")).toEqual(["a.png"]);
    // The page picks the one that holds a file.
    const { bodyHtml, assets: used } = renderNoteHtml("![x](attachments/a.png)", {
      ...assets,
      notePath: "Trips/Note.md",
      pickAsset: (c) => c.find((p) => p === "attachments/a.png") ?? null,
    });
    expect(bodyHtml).toContain('src="/p/tok/a/attachments/a.png"');
    expect(used).toEqual(["attachments/a.png"]);
  });

  it("reads names with spaces written either way the editors write them", () => {
    expect(assetCandidates("<attachments/a b.png>")).toEqual(["attachments/a b.png"]);
    expect(assetCandidates("attachments/a%20b.png")).toEqual(["attachments/a%20b.png", "attachments/a b.png"]);
    expect(assetCandidates("attachments/100%.png")).toEqual(["attachments/100%.png"]);
    const { bodyHtml } = renderNoteHtml("![s](</attachments/a b.png>)", assets);
    expect(bodyHtml).toContain('src="/p/tok/a/attachments/a%20b.png"');
  });

  it("names nothing outside the vault or on another host", () => {
    for (const src of ["../x.png", "a/../../x.png", "//host/x.png", "https://e.com/x.png", "a\\b.png", "javascript:alert(1)", "<>"]) {
      expect([src, assetCandidates(src, "Note.md")]).toEqual([src, []]);
    }
    expect(assetCandidates("../../x.png", "A/Note.md")).toEqual([]);
  });

  it("a quote or angle bracket in a src can never leave its attribute", () => {
    const { bodyHtml } = renderNoteHtml(
      '![a](https://e.com/x".png) ![b](</attachments/"onerror=alert(1) x.png>) [c](</attachments/<b>.pdf>)',
      assets,
    );
    expect(bodyHtml).not.toMatch(/<[a-z]+[^>]*\sonerror=/i);
    expect(bodyHtml).not.toContain("<b>");
    expect(bodyHtml).toContain('href="https://e.com/x&#34;.png"');
  });
});

describe("stripFrontmatter / relAssetPath", () => {
  it("leaves notes without frontmatter alone", () => {
    expect(stripFrontmatter("no frontmatter\n---\nlater")).toBe("no frontmatter\n---\nlater");
  });

  it("relAssetPath normalizes and refuses", () => {
    expect(relAssetPath("/attachments/x.png")).toBe("attachments/x.png");
    expect(relAssetPath("attachments/x.png")).toBe("attachments/x.png");
    expect(relAssetPath("../x.png")).toBeNull();
    expect(relAssetPath("a/../x.png")).toBeNull();
    expect(relAssetPath("https://e.com/x.png")).toBeNull();
    expect(relAssetPath("//host/x.png")).toBeNull();
    expect(relAssetPath("a\\b.png")).toBeNull();
  });
});
