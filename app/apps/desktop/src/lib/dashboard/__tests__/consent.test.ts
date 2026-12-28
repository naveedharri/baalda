// SPDX-License-Identifier: Apache-2.0
import { beforeEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { allowPage, codeFromTheWeb, dashboardReadGate, isPageAllowed, NOT_ALLOWED, resetDashboardConsent } from "../consent";

beforeEach(() => resetDashboardConsent());

function gate(answers: Array<boolean | null>, owner = "me", docId = "page", declined = { current: false }) {
  const ask = vi.fn(async () => answers.shift() ?? null);
  return { allow: dashboardReadGate({ owner, docId, declined, ask }), ask };
}

describe("dashboard read consent", () => {
  it("asks once per page and never again, however often the page changes or reopens", async () => {
    const first = gate([true]);
    await first.allow();
    await first.allow();
    expect(first.ask).toHaveBeenCalledTimes(1);
    const again = gate([]);
    await again.allow();
    expect(again.ask).not.toHaveBeenCalled();
    expect(isPageAllowed("me", "page")).toBe(true);
  });

  it("Don't allow lasts while the page stays open, reloads included; opening it again asks", async () => {
    const view = { current: false };
    const { allow, ask } = gate([false], "me", "page", view);
    await expect(allow()).rejects.toThrow(NOT_ALLOWED);
    await expect(allow()).rejects.toThrow(NOT_ALLOWED);
    expect(ask).toHaveBeenCalledTimes(1);
    const reloaded = gate([true], "me", "page", view);
    await expect(reloaded.allow()).rejects.toThrow(NOT_ALLOWED);
    expect(reloaded.ask).not.toHaveBeenCalled();
    const reopened = gate([true]);
    await reopened.allow();
    expect(reopened.ask).toHaveBeenCalledTimes(1);
  });

  it("is per account and per page", async () => {
    allowPage("me", "page");
    await expect(gate([false], "someone-else").allow()).rejects.toThrow(NOT_ALLOWED);
    await expect(gate([false], "me", "other-page").allow()).rejects.toThrow(NOT_ALLOWED);
  });

  it("a question closed without an answer allows nothing and is not a refusal", async () => {
    const { allow, ask } = gate([null, true]);
    await expect(allow()).rejects.toThrow(NOT_ALLOWED);
    expect(isPageAllowed("me", "page")).toBe(false);
    await allow();
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("two views of one page share one question", async () => {
    let answer!: (ok: boolean) => void;
    const ask = vi.fn(() => new Promise<boolean | null>((r) => { answer = r; }));
    const view = () => dashboardReadGate({ owner: "me", docId: "page", declined: { current: false }, ask });
    const both = Promise.all([view()(), view()()]);
    await new Promise((r) => setTimeout(r, 0));
    answer(true);
    await both;
    expect(ask).toHaveBeenCalledTimes(1);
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
