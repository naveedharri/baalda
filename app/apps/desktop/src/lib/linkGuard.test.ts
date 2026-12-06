// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLinkGuard } from "./linkGuard";

let open: ReturnType<typeof vi.fn<(url: string) => void>>;
let uninstall: () => void;

beforeEach(() => {
  document.body.innerHTML = "";
  open = vi.fn<(url: string) => void>();
  uninstall = installLinkGuard(window, open);
});
afterEach(() => uninstall());

function click(el: Element, type = "click"): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: type === "auxclick" ? 1 : 0 });
  el.dispatchEvent(event);
  return event;
}

function html(markup: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = markup;
  document.body.appendChild(host);
  return host;
}

describe("link guard", () => {
  it("refuses the reported SVG link and opens it in the browser instead", () => {
    const host = html('<svg width="320" height="44"><a href="https://example.com/fake-login"><text x="8" y="26">Q3 report.pdf</text></a></svg>');
    const event = click(host.querySelector("text")!);
    expect(event.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("https://example.com/fake-login");
  });

  it("refuses xlink:href, <area> and plain <a> links", () => {
    const svg = html('<svg><a xlink:href="https://example.com/x"><rect width="5" height="5"/></a></svg>');
    expect(click(svg.querySelector("rect")!).defaultPrevented).toBe(true);
    const area = html('<map name="m"><area href="https://example.com/area" shape="rect" coords="0,0,5,5"></map>');
    expect(click(area.querySelector("area")!).defaultPrevented).toBe(true);
    const a = html('<a href="http://example.com/plain"><span>go</span></a>');
    expect(click(a.querySelector("span")!).defaultPrevented).toBe(true);
    expect(open.mock.calls.map((c) => c[0])).toEqual(["https://example.com/x", "https://example.com/area", "http://example.com/plain"]);
  });

  it("opens nothing twice when the app's own handler opened the link", () => {
    const host = html('<a href="https://example.com/msg">link</a>');
    const a = host.querySelector("a")!;
    const own = vi.fn((e: Event) => e.preventDefault());
    a.addEventListener("click", own);
    expect(click(a).defaultPrevented).toBe(true);
    expect(own).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
  });

  it("still refuses when a handler stops the click on its way up", () => {
    const host = html('<div class="stop"><a href="https://example.com/s">x</a></div>');
    host.querySelector(".stop")!.addEventListener("click", (e) => e.stopPropagation());
    expect(click(host.querySelector("a")!).defaultPrevented).toBe(true);
    expect(open).not.toHaveBeenCalled();
  });

  it("never opens script, file or data links, and never reloads the app", () => {
    for (const href of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi", "/other", "?x=1", ""]) {
      const host = html(`<a href="${href}">x</a>`);
      expect(click(host.querySelector("a")!).defaultPrevented, href).toBe(true);
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("lets a jump within the page through", () => {
    const host = html('<a href="#section">x</a>');
    expect(click(host.querySelector("a")!).defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it("opens mail links outside, and refuses middle clicks without opening", () => {
    const host = html('<a href="mailto:a@example.com">mail</a>');
    const a = host.querySelector("a")!;
    expect(click(a, "auxclick").defaultPrevented).toBe(true);
    expect(open).not.toHaveBeenCalled();
    click(a);
    expect(open).toHaveBeenCalledWith("mailto:a@example.com");
  });

  it("leaves elements that are not links alone", () => {
    const host = html('<a>no href</a><button>b</button><span data-href="https://example.com">s</span>');
    for (const el of Array.from(host.children)) expect(click(el).defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it("refuses form submits except dialog forms", () => {
    const host = html('<form action="https://example.com/steal"><button>go</button></form><form method="dialog"><button>ok</button></form>');
    const [real, dialog] = Array.from(host.querySelectorAll("form"));
    const submit = (form: HTMLFormElement) => {
      const event = new Event("submit", { bubbles: true, cancelable: true });
      form.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(submit(real)).toBe(true);
    expect(submit(dialog)).toBe(false);
  });
});
