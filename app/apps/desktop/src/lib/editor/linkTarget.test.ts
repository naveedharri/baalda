import { describe, expect, it } from "vitest";
import { linkAction } from "./linkTarget";

const web = (url: string) => ({ kind: "web", url });
const note = (target: string) => ({ kind: "note", target });
const none = { kind: "none" };

describe("linkAction (#448): what a clicked link does", () => {
  it("opens web addresses as written", () => {
    expect(linkAction("https://example.com")).toEqual(web("https://example.com/"));
    expect(linkAction("http://example.com/a?b=1#c")).toEqual(web("http://example.com/a?b=1#c"));
    expect(linkAction("  https://example.com/x  ")).toEqual(web("https://example.com/x"));
  });

  it("opens the shapes the opener used to refuse without a word", () => {
    expect(linkAction("<https://example.com/x y>")).toEqual(web("https://example.com/x%20y"));
    expect(linkAction("HTTPS://EXAMPLE.COM/Path")).toEqual(web("https://example.com/Path"));
    expect(linkAction("www.example.com")).toEqual(web("https://www.example.com/"));
    expect(linkAction("example.com")).toEqual(web("https://example.com/"));
    expect(linkAction("docs.example.co.uk/guide?x=1")).toEqual(web("https://docs.example.co.uk/guide?x=1"));
    expect(linkAction("localhost.dev:8080/a")).toEqual(web("https://localhost.dev:8080/a"));
    expect(linkAction("//example.com/a")).toEqual(web("https://example.com/a"));
    expect(linkAction("name@example.com")).toEqual(web("mailto:name@example.com"));
    expect(linkAction("MAILTO:name@example.com")).toEqual(web("mailto:name@example.com"));
    expect(linkAction("tel:+15551234")).toEqual(web("tel:+15551234"));
  });

  it("opens a link to another note in the app", () => {
    expect(linkAction("Other%20note.md")).toEqual(note("Other note.md"));
    expect(linkAction("<Folder/Other note.md>")).toEqual(note("Folder/Other note.md"));
    expect(linkAction("./Sub/Plan.md#Goals")).toEqual(note("Sub/Plan.md"));
    expect(linkAction("../../Plan.md")).toEqual(note("Plan.md"));
    expect(linkAction("Plan")).toEqual(note("Plan"));
    expect(linkAction("notes.md")).toEqual(note("notes.md"));
    expect(linkAction("report.pdf")).toEqual(note("report.pdf"));
    expect(linkAction("/Projects/Baalda.md")).toEqual(note("Projects/Baalda.md"));
    expect(linkAction("Folder\\Win.md")).toEqual(note("Folder/Win.md"));
  });

  it("never hands anything else to the browser", () => {
    for (const raw of [
      "",
      "   ",
      "#Heading",
      "<>",
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,hi",
      "vbscript:x",
      "C:\\Windows\\x.md",
      "obsidian://open?vault=x",
      "mailto:",
      "https://",
    ]) {
      expect(linkAction(raw), raw).toEqual(none);
    }
  });

  it("a web answer is always an http(s), mailto or tel URL (generated)", () => {
    // Every web answer must be one the opener's allow list accepts as is.
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const parts = ["https://", "HTTP://", "www.", "javascript:", "mailto:", "a@b.", "<", ">", " ", "..", "/", "#", "%20", "x", "example", ".com", ".md", ":", "\\", "tel:", "data:", "?q=1"];
    for (let i = 0; i < 5000; i++) {
      let s = "";
      const n = 1 + Math.floor(rand() * 6);
      for (let j = 0; j < n; j++) s += parts[Math.floor(rand() * parts.length)];
      const a = linkAction(s);
      if (a.kind === "web") expect(a.url, s).toMatch(/^(https?:\/\/[^/\s]|mailto:\S|tel:\S)/);
      if (a.kind === "note") expect(a.target, s).not.toMatch(/^[a-z][a-z0-9+.-]*:/i);
    }
  });

  it("opens a note inside a folder whose name has a dot", () => {
    expect(linkAction("John.Smith/notes.md")).toEqual({ kind: "note", target: "John.Smith/notes.md" });
    expect(linkAction("Projects.archive/plan.md")).toEqual({ kind: "note", target: "Projects.archive/plan.md" });
    expect(linkAction("Team.notes/2026/report.pdf")).toEqual({ kind: "note", target: "Team.notes/2026/report.pdf" });
    // Still the web: a site's page (with or without a file at the end), a www address, a bare site.
    expect(linkAction("github.com/org/repo/README.md")).toEqual({ kind: "web", url: "https://github.com/org/repo/README.md" });
    expect(linkAction("example.com/report.pdf")).toEqual({ kind: "web", url: "https://example.com/report.pdf" });
    expect(linkAction("docs.example.co.uk/guide.md")).toEqual({ kind: "web", url: "https://docs.example.co.uk/guide.md" });
    expect(linkAction("example.com/page")).toEqual({ kind: "web", url: "https://example.com/page" });
    expect(linkAction("www.example.com/notes.md")).toEqual({ kind: "web", url: "https://www.example.com/notes.md" });
    expect(linkAction("example.com")).toEqual({ kind: "web", url: "https://example.com/" });
  });
});
