// SPDX-License-Identifier: Apache-2.0
//
// Keeps the app's window on the app. The window has no address bar, so a web
// page loaded into it looks exactly like Baalda: a link in a note that moved it
// to a stranger's page could show a fake "sign in again" screen. Note HTML is
// sanitized first (`editor/sanitizeHtml.ts`, `editor/mermaid/sanitize.ts`);
// this refuses whatever still tries, and the Rust side (`src-tauri/src/nav_guard.rs`)
// is the last layer.
//
// A click on a link (`<a>` in HTML or SVG, `<area>`) that would leave the page
// is always refused. A web or mail link then opens in the browser, unless the
// app's own handler took the click (called preventDefault: MessageBody's links),
// so nothing opens twice. Form submits are refused: every form in the app
// handles its own submit, and a real one would reload or leave the app.

export type OpenOutside = (url: string) => void;

const OUTSIDE = new Set(["http:", "https:", "mailto:"]);
// In a formula any element can be a link.
const MATHML = "http://www.w3.org/1998/Math/MathML";
const XLINK = "http://www.w3.org/1999/xlink";

interface Pending {
  url: string;
  claimed: boolean;
}

function linkOf(event: Event): Element | null {
  for (const node of event.composedPath()) {
    const el = node as Element;
    if (el?.nodeType !== 1) continue;
    const name = el.localName;
    if ((name === "a" || name === "area" || el.namespaceURI === MATHML) && (el.hasAttribute("href") || el.hasAttributeNS(XLINK, "href"))) return el;
  }
  return null;
}

/** Same scheme and host (`new URL("tauri://localhost").origin` is "null"). */
function sameApp(a: URL, b: Location | URL): boolean {
  return a.protocol === b.protocol && a.host === b.host;
}

function withoutHash(u: URL | Location): string {
  const s = u.href;
  const at = s.indexOf("#");
  return at < 0 ? s : s.slice(0, at);
}

export function installLinkGuard(win: Window, openOutside: OpenOutside): () => void {
  const pending = new WeakMap<Event, Pending>();

  const onClickCapture = (event: MouseEvent) => {
    const link = linkOf(event);
    if (!link) return;
    const raw = (link.getAttribute("href") ?? link.getAttributeNS(XLINK, "href") ?? "").trim();
    let url: URL;
    try {
      url = new URL(raw, win.document.baseURI);
    } catch {
      event.preventDefault();
      return;
    }
    // A jump within this page (`#section`) is not leaving it.
    if (sameApp(url, win.location) && withoutHash(url) === withoutHash(win.location) && raw.includes("#")) return;
    event.preventDefault();
    if (event.type !== "click" || sameApp(url, win.location) || !OUTSIDE.has(url.protocol)) return;
    const entry: Pending = { url: url.href, claimed: false };
    pending.set(event, entry);
    // A later handler that calls preventDefault has opened the link itself.
    const native = Event.prototype.preventDefault;
    Object.defineProperty(event, "preventDefault", {
      configurable: true,
      value: function (this: Event) {
        entry.claimed = true;
        native.call(this);
      },
    });
  };

  const onClickBubble = (event: MouseEvent) => {
    const entry = pending.get(event);
    if (!entry) return;
    pending.delete(event);
    if (!entry.claimed) openOutside(entry.url);
  };

  const onSubmit = (event: Event) => {
    const form = event.target as HTMLFormElement | null;
    const submitter = (event as SubmitEvent).submitter;
    const method = (submitter?.getAttribute("formmethod") ?? form?.getAttribute?.("method") ?? "").toLowerCase();
    if (method !== "dialog") event.preventDefault();
  };

  win.addEventListener("click", onClickCapture, true);
  win.addEventListener("auxclick", onClickCapture, true);
  win.addEventListener("click", onClickBubble);
  win.addEventListener("submit", onSubmit, true);
  return () => {
    win.removeEventListener("click", onClickCapture, true);
    win.removeEventListener("auxclick", onClickCapture, true);
    win.removeEventListener("click", onClickBubble);
    win.removeEventListener("submit", onSubmit, true);
  };
}
