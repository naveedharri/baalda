// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// The window moves by its top while a pop-up is open (lib/backdropDrag.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installBackdropDrag } from "../backdropDrag";

describe("moving the window with a pop-up open", () => {
  const start = vi.fn(async () => {});
  const closed = vi.fn();
  let stop: () => void;
  let backdrop: HTMLElement;
  let card: HTMLElement;

  const layer = (cls = "") => {
    const el = document.createElement("div");
    el.className = cls;
    el.style.position = "fixed";
    el.getBoundingClientRect = () => ({ left: 0, top: 0, right: innerWidth, bottom: innerHeight }) as DOMRect;
    el.addEventListener("click", closed);
    document.body.append(el);
    return el;
  };
  const fire = (el: Element, type: string, x: number, y: number, buttons = 1) =>
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons }));

  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = "";
    stop = installBackdropDrag(window, start);
    backdrop = layer("modal-backdrop");
    card = document.createElement("div");
    backdrop.append(card);
  });
  afterEach(() => stop());

  it("a press at the top that moves moves the window, once, and never closes the pop-up", () => {
    fire(backdrop, "mousedown", 300, 20);
    fire(backdrop, "mousemove", 302, 21);
    expect(start).not.toHaveBeenCalled();
    fire(backdrop, "mousemove", 310, 24);
    fire(backdrop, "mousemove", 330, 30);
    expect(start).toHaveBeenCalledTimes(1);
    fire(backdrop, "mouseup", 330, 30, 0);
    fire(backdrop, "click", 330, 30, 0);
    expect(closed).not.toHaveBeenCalled();
  });

  it("a plain click there still closes it, also right after a drag whose release never came", () => {
    fire(backdrop, "mousedown", 300, 20);
    fire(backdrop, "mousemove", 320, 20);
    fire(backdrop, "mousedown", 300, 20);
    fire(backdrop, "mouseup", 300, 20, 0);
    fire(backdrop, "click", 300, 20, 0);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("not lower down, not from the pop-up itself, not once the button is up", () => {
    fire(backdrop, "mousedown", 300, 200);
    fire(backdrop, "mousemove", 340, 200);
    fire(card, "mousedown", 300, 20);
    fire(card, "mousemove", 340, 20);
    fire(backdrop, "mousedown", 300, 20);
    fire(backdrop, "mousemove", 340, 20, 0);
    expect(start).not.toHaveBeenCalled();
  });

  it("the image viewer keeps its own drag", () => {
    const viewer = layer("image-lightbox");
    fire(viewer, "mousedown", 300, 20);
    fire(viewer, "mousemove", 340, 20);
    expect(start).not.toHaveBeenCalled();
  });
});
