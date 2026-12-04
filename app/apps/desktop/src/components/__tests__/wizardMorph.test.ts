// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { MORPH_MS, measureBox, morphBox, stopMorph } from "../wizardMorph";

type Call = { el: Element; frames: Keyframe[]; opts: KeyframeAnimationOptions };

function fakeAnimate(calls: Call[]) {
  return function (this: Element, frames: Keyframe[], opts: KeyframeAnimationOptions) {
    const listeners: Record<string, () => void> = {};
    const anim = {
      id: "",
      cancel: vi.fn(() => listeners.cancel?.()),
      finish: () => listeners.finish?.(),
      addEventListener: (k: string, f: () => void) => { listeners[k] = f; },
    };
    calls.push({ el: this, frames, opts });
    return anim as unknown as Animation;
  };
}

function box(width: number, height: number) {
  const el = document.createElement("div");
  el.getBoundingClientRect = () => ({ width, height } as DOMRect);
  return el;
}

function setReducedMotion(on: boolean) {
  window.matchMedia = ((q: string) => ({ matches: on && q.includes("reduce"), media: q })) as unknown as typeof window.matchMedia;
}

describe("wizard dialog morph", () => {
  afterEach(() => {
    delete (HTMLElement.prototype as Partial<HTMLElement>).animate;
    setReducedMotion(false);
  });

  it("grows the dialog from its old size to the new one, then fades the new step up in order", () => {
    const calls: Call[] = [];
    HTMLElement.prototype.animate = fakeAnimate(calls) as HTMLElement["animate"];
    setReducedMotion(false);
    const modal = box(1040, 760);
    const body = document.createElement("div");
    const foot = document.createElement("div");
    const anim = morphBox(modal, { width: 640, height: 404 }, [body, foot]);
    expect(anim).not.toBeNull();
    const size = calls.find((c) => c.el === modal)!;
    expect(size.frames).toEqual([{ width: "640px", height: "404px" }, { width: "1040px", height: "760px" }]);
    expect(size.opts.duration).toBe(MORPH_MS);
    expect(modal.style.overflow).toBe("hidden");
    const fades = calls.filter((c) => c.el !== modal);
    expect(fades.map((c) => c.el)).toEqual([body, foot]);
    expect((fades[1].opts.delay as number) > (fades[0].opts.delay as number)).toBe(true);
    expect(fades[0].opts.fill).toBe("backwards");
    (anim as unknown as { finish: () => void }).finish();
    expect(modal.style.overflow).toBe("");
  });

  it("shrinks too (back to the name step)", () => {
    const calls: Call[] = [];
    HTMLElement.prototype.animate = fakeAnimate(calls) as HTMLElement["animate"];
    const modal = box(640, 404);
    morphBox(modal, { width: 1040, height: 760 }, []);
    expect(calls[0].frames).toEqual([{ width: "1040px", height: "760px" }, { width: "640px", height: "404px" }]);
  });

  it("only fades when the size is the same, or when the computer asks for less motion", () => {
    const calls: Call[] = [];
    HTMLElement.prototype.animate = fakeAnimate(calls) as HTMLElement["animate"];
    const body = document.createElement("div");
    expect(morphBox(box(640, 404), { width: 640.4, height: 404 }, [body])).toBeNull();
    expect(calls.map((c) => c.el)).toEqual([body]);
    calls.length = 0;
    setReducedMotion(true);
    const modal = box(1040, 760);
    expect(morphBox(modal, { width: 640, height: 404 }, [body])).toBeNull();
    expect(calls.map((c) => c.el)).toEqual([body]);
    expect(calls[0].frames).toEqual([{ opacity: 0 }, { opacity: 1 }]);
    expect(modal.style.overflow).toBe("");
  });

  it("does nothing where animations don't exist or nothing was measured", () => {
    const body = document.createElement("div");
    expect(morphBox(box(1040, 760), { width: 640, height: 404 }, [body])).toBeNull();
    HTMLElement.prototype.animate = fakeAnimate([]) as HTMLElement["animate"];
    expect(morphBox(box(1040, 760), null, [body])).toBeNull();
    expect(morphBox(box(0, 0), { width: 640, height: 404 }, [body])).toBeNull();
    expect(measureBox(box(0, 0))).toBeNull();
    expect(measureBox(null)).toBeNull();
  });

  it("a switch mid-morph cancels only the morph's own animations", () => {
    const modal = box(800, 600);
    const mine = { id: "wizard-morph", cancel: vi.fn() };
    const content = { id: "wizard-morph-content", cancel: vi.fn() };
    const other = { id: "", cancel: vi.fn() };
    modal.getAnimations = (() => [mine, content, other]) as unknown as HTMLElement["getAnimations"];
    stopMorph(modal);
    expect(mine.cancel).toHaveBeenCalled();
    expect(content.cancel).toHaveBeenCalled();
    expect(other.cancel).not.toHaveBeenCalled();
  });
});
