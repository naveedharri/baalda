// SPDX-License-Identifier: Apache-2.0
// Getting started shows its steps as a timeline: a hollow dot per step, filled
// once done, with the line down to the next dot filled after it. No progress
// bar and no step icons. Its top button folds the list (a minus), never a cross:
// "Hide for good" is the way to end it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const src = (p: string) => readFileSync(join(__dirname, "..", p), "utf8");
const tsx = src("onboarding/GettingStarted.tsx");
const css = src("../styles/onboarding.css");

describe("Getting started timeline", () => {
  it("each step has a dot, and there is no bar or icon tile", () => {
    expect(tsx).toMatch(/className="gsp-dot"/);
    expect(tsx).not.toMatch(/gsp-meter|gsp-tile|CheckMark/);
    expect(css).not.toMatch(/\.gsp-meter|\.gsp-tile/);
  });

  it("a finished step's dot is labelled for screen readers", () => {
    expect(tsx).toMatch(/d \? \{ role: "img", "aria-label": "Done" \}/);
  });

  it("a finished dot fills and its line to the next dot fills; the last step has no line", () => {
    expect(css).toMatch(/\.gsp-step\.is-done \.gsp-dot \{[^}]*background: var\(--accent\)/);
    expect(css).toMatch(/\.gsp-step\.is-done::after \{ transform: scaleY\(1\); \}/);
    expect(css).toMatch(/\.gsp-step:last-child::before, \.gsp-step:last-child::after \{ display: none; \}/);
  });

  it("only one step shows its words and button; the others show their title, which opens them", () => {
    expect(tsx).toMatch(/!d && st\.id === shownId && <span className="gsp-text">/);
    expect(tsx).toMatch(/!d && st\.id === shownId && \(\s*<button/);
    expect(tsx).toMatch(/className="gsp-step-title"[^>]*onClick=\{\(\) => setOpenId\(st\.id\)\}/);
    // Its own class: `gsp-title` is the heading's, and their styles must not mix.
    expect(tsx.match(/className="gsp-title"/g)).toHaveLength(1);
    expect(css).not.toMatch(/\.gsp-title[^{]*\{[^}]*cursor/);
    // A step opened and then done hands the place back to the next one to do.
    expect(tsx).toMatch(/const shownId = openId !== null && steps\.some\(\(s\) => s\.id === openId\) && !isDone\(openId\) \? openId : nextId;/);
  });

  it("the step that is open carries the mark and the filled button", () => {
    expect(tsx).toMatch(/const now = st\.id === shownId;/);
  });

  it("the top button folds the list with a minus", () => {
    expect(tsx).toMatch(/className="icon-btn gsp-icon" onClick=\{fold\} aria-label="Minimize" title="Minimize"/);
    expect(tsx).toMatch(/<path d="M6 12h12" \/>/);
    expect(tsx).not.toMatch(/aria-label="Close"/);
  });
});
