import { describe, expect, it } from "vitest";
import { escapedInlineLinks, rawLinks, refDefs, wikiTargets, wikilinkTitles } from "../src/text/md-scan.js";

// Each scanner must give EXACTLY what the regex it replaced gave (the regexes
// below are the plain definitions, copied from the code before the change),
// on text built from the characters these patterns care about. The reference
// scanner decides which pictures are still used, so a single missed match
// could delete a file for everyone.

const OLD = {
  escImage: /!\[([^\]\n]*)\]\((&#60;[^\n]*?&#62;|[^)\s]+)(?:\s+[^)]*)?\)/g,
  escLink: /\[([^\]\n]+)\]\((&#60;[^\n]*?&#62;|[^)\s]+)(?:\s+[^)]*)?\)/g,
  rawImage: new RegExp(
    String.raw`!\[[^\]\n]*\]\(` +
      String.raw`\s*(?:<([^<>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))(?:\s+[^)]*)?\)`,
    "g",
  ),
  rawLink: new RegExp(
    String.raw`\[[^\]\n]+\]\(` +
      String.raw`\s*(?:<([^<>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))(?:\s+[^)]*)?\)`,
    "g",
  ),
  wiki: /\[\[([^\]\n|#^]+)(?:[|#^][^\]\n]*)?\]\]/g,
  refDef: /^[ ]{0,3}\[[^\]\n]+\]:[ \t]*(?:<([^<>\n]+)>|(\S+))/gm,
  wikilink: /\[\[([^\]|#\r\n]+)(?=\]\]|\||#)/g,
};

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOKENS = [
  "!", "[", "]", "(", ")", "[[", "]]", "](", "![", " ", "  ", "\t", "\n", "\r", "\u00a0",
  "a", "b", "x.png", "attachments/", "&#60;", "&#62;", "&#6", "<", ">", "]:", "\n[", "\r[", "\u2028", "|", "#", "^",
  "%20", "\"", "/", "..", "\u0000", "😀",
];

function sample(r: () => number): string {
  const n = 1 + Math.floor(r() * 40);
  let s = "";
  for (let i = 0; i < n; i++) s += TOKENS[Math.floor(r() * TOKENS.length)];
  return s;
}

const SEEDS = [1, 7, 42, 2026, 90210];
const PER_SEED = 40_000;

describe.each(SEEDS)("scanners equal the regexes they replaced (seed %i)", (seed) => {
  it("escaped image and link (public page)", () => {
    const r = rng(seed);
    for (let n = 0; n < PER_SEED; n++) {
      const s = sample(r);
      for (const [re, image] of [[OLD.escImage, true], [OLD.escLink, false]] as const) {
        const want = [...s.matchAll(re)].map((m) => [m.index, m.index! + m[0].length, m[1], m[2]]);
        const got = escapedInlineLinks(s, image).map((l) => [l.index, l.end, l.text, l.dest]);
        if (JSON.stringify(got) !== JSON.stringify(want)) expect({ s, image, got }).toEqual({ s, image, got: want });
      }
    }
  });

  it("raw image and link (attachment references)", () => {
    const r = rng(seed + 1);
    for (let n = 0; n < PER_SEED; n++) {
      const s = sample(r);
      for (const [re, image] of [[OLD.rawImage, true], [OLD.rawLink, false]] as const) {
        const want = [...s.matchAll(re)].map((m) => [m.index, m.index! + m[0].length, m[1], m[2]]);
        const got = rawLinks(s, image).map((l) => [l.index, l.end, l.angle, l.bare]);
        if (JSON.stringify(got) !== JSON.stringify(want)) expect({ s, image, got }).toEqual({ s, image, got: want });
      }
    }
  });

  it("reference definitions (attachment references)", () => {
    const r = rng(seed + 3);
    let found = 0;
    for (let n = 0; n < PER_SEED; n++) {
      const s = sample(r);
      const want = [...s.matchAll(OLD.refDef)].map((m) => m[1] ?? m[2]);
      found += want.length;
      const got = refDefs(s).map((l) => l.angle ?? l.bare);
      if (JSON.stringify(got) !== JSON.stringify(want)) expect({ s, got }).toEqual({ s, got: want });
    }
    expect(found).toBeGreaterThan(1_000);
  });

  it("wiki targets and wikilink titles", () => {
    const r = rng(seed + 2);
    for (let n = 0; n < PER_SEED; n++) {
      const s = sample(r);
      const w1 = [...s.matchAll(OLD.wiki)].map((m) => m[1]);
      expect(wikiTargets(s)).toEqual(w1);
      const w2 = [...s.matchAll(OLD.wikilink)].map((m) => m[1]);
      expect(wikilinkTitles(s)).toEqual(w2);
    }
  });
});

describe("real-looking notes match too", () => {
  const notes = [
    "# Plan\n![chart](attachments/chart%201.png)\nSee [report](attachments/q3.pdf \"Q3\") and [[Other note]].",
    "![a](<attachments/with space.png>) ![b](attachments/pic(1).png) [c](  attachments/x.docx  )",
    "Link [x](https://example.com/a_(b)) and ![](attachments/a.png 'title') and [[attachments/x.pdf|alias]]",
    "[[Note#Heading]] [[Note^block]] [[a|b]] [[unclosed [[x]] [] ]( ![]() [x]()",
    "&#60;b&#62; ![p](&#60;attachments/a b.png&#62;) [l](&#60;x&#62; \"t\")",
  ];
  it.each(notes)("%s", (s) => {
    for (const [re, image] of [[OLD.escImage, true], [OLD.escLink, false]] as const) {
      expect(escapedInlineLinks(s, image).map((l) => [l.index, l.end, l.text, l.dest])).toEqual(
        [...s.matchAll(re)].map((m) => [m.index, m.index! + m[0].length, m[1], m[2]]),
      );
    }
    for (const [re, image] of [[OLD.rawImage, true], [OLD.rawLink, false]] as const) {
      expect(rawLinks(s, image).map((l) => [l.index, l.end, l.angle, l.bare])).toEqual(
        [...s.matchAll(re)].map((m) => [m.index, m.index! + m[0].length, m[1], m[2]]),
      );
    }
    expect(wikiTargets(s)).toEqual([...s.matchAll(OLD.wiki)].map((m) => m[1]));
    expect(wikilinkTitles(s)).toEqual([...s.matchAll(OLD.wikilink)].map((m) => m[1]));
  });
});

describe("the scanners stay fast on the inputs that froze the regexes", () => {
  const shapes = [
    "[".repeat(300_000),
    "![](&#60;".repeat(60_000),
    "[a](&#60;".repeat(60_000),
    "[a](b ".repeat(60_000),
    "![a](b ".repeat(60_000),
    "](a".repeat(100_000),
    "[a](a".repeat(60_000),
    "[a](a(".repeat(50_000),
    "![[".repeat(100_000),
    "[[a|".repeat(80_000),
    "&#62; ".repeat(60_000) + "[a](&#60;",
    "[a](&#60;&#62;x".repeat(30_000),
    ("[a](" + " ".repeat(50)).repeat(5_000),
    "[\r".repeat(150_000),
    "\r[".repeat(150_000),
    "[a]:<b\r".repeat(50_000),
    "[a]: \r".repeat(60_000),
  ];
  it.each(shapes.map((s, i) => [i, s] as const))("shape %i", (_i, s) => {
    const t = Date.now();
    escapedInlineLinks(s, true);
    escapedInlineLinks(s, false);
    rawLinks(s, true);
    rawLinks(s, false);
    wikiTargets(s);
    wikilinkTitles(s);
    refDefs(s);
    expect(Date.now() - t).toBeLessThan(500);
  });

  it("a very long line of unfinished links", () => {
    const s = "[a](&#60;".repeat(600_000);
    const t = Date.now();
    escapedInlineLinks(s, false);
    escapedInlineLinks(s, true);
    expect(Date.now() - t).toBeLessThan(3_000);
  });
});
