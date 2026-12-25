// SPDX-License-Identifier: Apache-2.0
import { beforeEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { allowedVersions, allowVersions, codeFromTheWeb, dashboardReadGate, NOT_ALLOWED, pageVersion, resetDashboardConsent } from "../consent";

beforeEach(() => resetDashboardConsent());

function gate(served: string[][], answers: Array<boolean | null>, owner = "me", docId = "page") {
  let round = 0;
  const ask = vi.fn(async () => answers.shift() ?? null);
  const allow = dashboardReadGate({ owner, docId, served: async () => served[Math.min(round++, served.length - 1)], ask });
  return { allow, ask };
}

describe("dashboard read consent", () => {
  it("asks once for a version, then remembers it on this computer", async () => {
    const first = gate([["h1"]], [true]);
    await first.allow();
    expect(first.ask).toHaveBeenCalledTimes(1);
    const again = gate([["h1"]], []);
    await again.allow();
    expect(again.ask).not.toHaveBeenCalled();
    expect(allowedVersions("me", "page")).toEqual(["h1"]);
  });

  it("asks again when the page changed, even if an older version was allowed", async () => {
    allowVersions("me", "page", ["h1"]);
    const { allow, ask } = gate([["h1", "h2"]], [false]);
    await expect(allow()).rejects.toThrow(NOT_ALLOWED);
    expect(ask).toHaveBeenCalledTimes(1);
    // Declined: the same open page does not ask again…
    await expect(allow()).rejects.toThrow(NOT_ALLOWED);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(allowedVersions("me", "page")).toEqual(["h1"]);
    // …opening it again does.
    const reopened = gate([["h2"]], [true]);
    await reopened.allow();
    expect(reopened.ask).toHaveBeenCalledTimes(1);
  });

  it("is per account and per page", async () => {
    allowVersions("me", "page", ["h1"]);
    const other = gate([["h1"]], [false], "someone-else");
    await expect(other.allow()).rejects.toThrow(NOT_ALLOWED);
    const otherPage = gate([["h1"]], [false], "me", "other-page");
    await expect(otherPage.allow()).rejects.toThrow(NOT_ALLOWED);
  });

  it("a question closed without an answer allows nothing and is not a refusal", async () => {
    const { allow, ask } = gate([["h1"]], [null, true]);
    await expect(allow()).rejects.toThrow(NOT_ALLOWED);
    await allow();
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("refuses a view that loaded nothing, or too many versions", async () => {
    await expect(gate([[]], [true]).allow()).rejects.toThrow(NOT_ALLOWED);
    const many = gate([["h1", "too-many-versions"]], [true]);
    await expect(many.allow()).rejects.toThrow(NOT_ALLOWED);
    expect(many.ask).not.toHaveBeenCalled();
  });

  it("a version loaded while the question was open is asked about too", async () => {
    const { allow, ask } = gate([["h1"], ["h1", "h2"], ["h1", "h2"]], [true, true]);
    await allow();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(allowedVersions("me", "page")).toEqual(["h1", "h2"]);
  });

  it("two views of one page share one question", async () => {
    let answer!: (ok: boolean) => void;
    const ask = vi.fn(() => new Promise<boolean | null>((r) => { answer = r; }));
    const a = dashboardReadGate({ owner: "me", docId: "page", served: async () => ["h1"], ask });
    const b = dashboardReadGate({ owner: "me", docId: "page", served: async () => ["h1"], ask });
    const both = Promise.all([a(), b()]);
    await new Promise((r) => setTimeout(r, 0));
    answer(true);
    await both;
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("keeps a few versions per page", async () => {
    for (let n = 0; n < 20; n++) allowVersions("me", "page", [`h${n}`]);
    expect(allowedVersions("me", "page")).toEqual(Array.from({ length: 8 }, (_, i) => `h${12 + i}`));
    allowVersions("me", "page", ["too-many-versions"]);
    expect(allowedVersions("me", "page")).not.toContain("too-many-versions");
  });

  it("names a version by the SHA-256 of its UTF-8 text, like the Rust side", async () => {
    expect(await pageVersion("one")).toBe("7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed");
  });
});

describe("code a page fetches each time", () => {
  it("is named, unless the page says exactly which file it expects", () => {
    vi.stubGlobal("DOMParser", new JSDOM().window.DOMParser);
    const cdn = "https://cdn.jsdelivr.net/npm/x@1/x.js";
    expect(codeFromTheWeb("<script>1</script>")).toBe(false);
    expect(codeFromTheWeb(`<a href="${cdn}">x</a>`)).toBe(false);
    expect(codeFromTheWeb(`<script src="${cdn}"></script>`)).toBe(true);
    expect(codeFromTheWeb(`<script src="${cdn}" integrity="sha384-x" crossorigin></script>`)).toBe(false);
    expect(codeFromTheWeb(`<script>s.src = "${cdn}"</script>`)).toBe(true);
    vi.unstubAllGlobals();
  });
});
