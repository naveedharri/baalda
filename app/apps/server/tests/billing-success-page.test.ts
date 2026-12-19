import { describe, expect, it } from "vitest";
import { successPageHtml } from "../src/http/routes/billing-success.js";

// The page a browser lands on after paying (decided 2026-12-19: light, in the
// app's own look, with what the plan gives on the right).
describe("checkout success page", () => {
  const ben = ["Your files sync too, not just notes", "Up to 100,000 notes", "<b>x</b>"];
  const html = successPageHtml({ deepLink: "baalda://billing/upgraded?org=o1", plan: { kind: "plus" }, benefits: ben });

  it("is light only and loads nothing from the network", () => {
    expect(html).not.toContain("prefers-color-scheme");
    expect(html).toContain("color-scheme: light");
    expect(html).not.toMatch(/(src|href)="https?:/);
    expect(html).not.toMatch(/url\((?!data:)/);
    expect(html).toContain('font-family: "Open Sauce Two"');
  });

  it("names the plan, lists what it gives and escapes each line", () => {
    expect(html).toContain("You&rsquo;re on Plus");
    expect(html).toContain("What Plus gives you");
    expect(html).toContain("Up to 100,000 notes");
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(html).not.toContain("<b>x</b>");
  });

  it("hands back with a square-cornered button like the app's", () => {
    expect(html).toContain('<a class="cta" href="baalda://billing/upgraded?org=o1">Open Baalda');
    expect(html).toMatch(/\.cta \{[^}]*border-radius: 10px;/);
  });

  it("leaves the list out when there is nothing to list", () => {
    expect(successPageHtml({ deepLink: null, plan: { kind: "vault" } })).not.toContain("gives you");
  });
});
