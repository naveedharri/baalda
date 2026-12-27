import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageBody, parseMessageBody } from "./body";

const html = (text: string) => renderToStaticMarkup(createElement(MessageBody, { text, onOpenLink: () => {} }));

describe("message body", () => {
  it("splits paragraphs on blank lines and breaks single newlines", () => {
    expect(html("One\ntwo\n\nThree")).toBe("<p>One<br/>two</p><p>Three</p>");
  });

  it("renders bold and https links", () => {
    expect(html("Be **careful**. See https://baalda.com/help.")).toBe(
      '<p>Be <b>careful</b>. See <a href="https://baalda.com/help">https://baalda.com/help</a>.</p>',
    );
  });

  it("never injects HTML", () => {
    const out = html('<img src=x onerror="alert(1)"> **<script>x</script>**');
    expect(out).not.toContain("<img");
    expect(out).not.toContain("<script");
    expect(out).toContain("&lt;img");
  });

  it("a name that looks like a link or bold stays plain words", () => {
    const runs = parseMessageBody("Hi {name}, **{vaultName}** is ready", { name: "https://evil.example/x", vaultName: "**Pay** https://evil.example" }).flat();
    expect(runs.some((r) => r.t === "link")).toBe(false);
    expect(runs.map((r) => ("v" in r ? r.v : "")).join("")).toBe("Hi https://evil.example/x, **Pay** https://evil.example is ready");
  });

  it("a labelled link shows its words and opens its address", () => {
    expect(parseMessageBody("See [the guide](https://x.test/a), please")).toEqual([
      [{ t: "text", v: "See " }, { t: "link", v: "the guide", href: "https://x.test/a" }, { t: "text", v: ", please" }],
    ]);
    expect(parseMessageBody("[bad](javascript:alert)")).toEqual([[{ t: "text", v: "[bad](javascript:alert)" }]]);
  });

  it("links only https", () => {
    const runs = parseMessageBody("http://a.com javascript:alert(1) https://ok.com").flat();
    expect(runs.filter((r) => r.t === "link").map((r) => (r as { v: string }).v)).toEqual(["https://ok.com"]);
  });
});
