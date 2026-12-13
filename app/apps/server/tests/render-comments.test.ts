// Public pages leave `%%comments%%` out (#391); code keeps its %%.
import { describe, expect, it } from "vitest";
import { renderNoteHtml, stripComments } from "../src/render/note-html.js";

describe("stripComments", () => {
  it("drops inline comments and replies, keeps the sentence", () => {
    expect(stripComments("Launch in May. %%Mia: ready?%% %%Claude: yes%% Then ship.")).toBe("Launch in May.   Then ship.");
  });
  it("drops a line that held only a comment", () => {
    expect(stripComments("a\n%%Mia: hidden%%\nb")).toBe("a\nb");
  });
  it("drops a block comment, and an unclosed one to the end", () => {
    expect(stripComments("a\n%%\nsecret\n%%\nb")).toBe("a\nb");
    expect(stripComments("a\n%%\nsecret\nmore")).toBe("a");
  });
  it("drops an inline comment that spans lines of one paragraph", () => {
    expect(stripComments("a %%one\ntwo%% b")).toBe("a  b");
  });
  it("an unpaired %% stays as text and hides nothing after it", () => {
    const md = "Sale: 50%% off\n\nNext paragraph.\n\nAnd more %%x%%.";
    expect(stripComments(md)).toBe("Sale: 50%% off\n\nNext paragraph.\n\nAnd more .");
    expect(stripComments("a %%one\n\ntwo%% b")).toBe("a %%one\n\ntwo%% b");
    expect(stripComments("%%a%% then 50%% off")).toBe(" then 50%% off");
  });
  it("a backtick inside a comment doesn't break it", () => {
    expect(stripComments("x %%use `git` here%% y")).toBe("x  y");
    expect(stripComments("x %%it`s fine%% y")).toBe("x  y");
  });
  it("keeps %% inside code", () => {
    const md = "```mermaid\n%%{init: {}}%%\nflowchart TD\n```\nuse `%%x%%` here";
    expect(stripComments(md)).toBe(md);
  });
  it("never reaches the public page", () => {
    const { bodyHtml } = renderNoteHtml("Plan %%Mia Chen: private thought%% done", { assetUrl: () => null });
    expect(bodyHtml).not.toContain("private thought");
    expect(bodyHtml).not.toContain("Mia Chen");
    expect(bodyHtml).toContain("Plan");
  });

  // Generated notes built from pieces whose public text is known by
  // construction: what remains must be exactly the public pieces.
  it("matches its definition on generated notes", () => {
    let s = 7;
    const r = () => ((s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32);
    const words = ["alpha", "beta", "plan", "ship", "May", "Q3"];
    const w = () => words[Math.floor(r() * words.length)];
    for (let n = 0; n < 2000; n++) {
      const pubLines: string[] = [];
      const srcLines: string[] = [];
      const count = 1 + Math.floor(r() * 6);
      for (let l = 0; l < count; l++) {
        const kind = r();
        if (kind < 0.15) {
          srcLines.push("%%", `secret ${w()}`, "%%");
        } else if (kind < 0.3) {
          const code = ["```", `%%{x}%% ${w()}`, "```"];
          srcLines.push(...code);
          pubLines.push(...code);
        } else {
          let src = "";
          let pub = "";
          const parts = 1 + Math.floor(r() * 4);
          for (let p = 0; p < parts; p++) {
            const t = r();
            if (t < 0.25) src += `%%Name ${w()}: hidden ${w()}%%`;
            else if (t < 0.35) src += `%%Name ${w()}: see \`${w()}\` here%%`;
            else if (t < 0.5) { const c = `\`%%${w()}%%\``; src += c; pub += c; }
            else { const x = ` ${w()} `; src += x; pub += x; }
          }
          if (r() < 0.2) { src += " 50%% off"; pub += " 50%% off"; } // unpaired: stays
          srcLines.push(src);
          if (pub.trim() !== "" || src.trim() === "") pubLines.push(pub);
        }
      }
      // Each piece its own paragraph; a dropped one leaves its blank line.
      const got = stripComments(srcLines.join("\n\n")).split("\n").filter((x) => x !== "").join("\n");
      if (got !== pubLines.filter((x) => x !== "").join("\n")) {
        throw new Error(`case ${n}:\n${srcLines.join("\n")}\n--- got\n${got}\n--- want\n${pubLines.join("\n")}`);
      }
      expect(got.replace(/`[^`]*`/g, "").replace(/50%% off/g, "").split("\n").filter((x) => !x.startsWith("%%{")).join("\n")).not.toContain("%%");
    }
  });
});
