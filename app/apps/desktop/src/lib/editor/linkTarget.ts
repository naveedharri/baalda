// What a click on a Markdown link does (#448). One answer for the editor's
// live preview, table cells and rendered HTML blocks:
//   - a web or mail address opens in the browser. That includes the shapes a
//     person types without a scheme (`www.example.com`, `example.com/page`,
//     `name@example.com`), `<...>` destinations and a capitalised scheme,
//     which the opener's allow list (lowercase http, https, mailto, tel)
//     refused without a word;
//   - a relative path is a link to another note, opened in the app like a
//     `[[wiki-link]]` (it used to be handed to the browser, which refused it);
//   - anything else (`javascript:`, `file:`, an in-note `#heading`, an
//     unknown scheme) does nothing and never reaches the browser.
import { SURFACED_EXTS } from "../formats";

export type LinkAction =
  | { kind: "web"; url: string }
  | { kind: "note"; target: string }
  | { kind: "none" };

const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const EMAIL = /^[^\s@/:<>()]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i;
/** A host name with a dotted top-level label, an optional port, then a path. */
const HOST_FIRST = /^((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+([a-z]{2,24}))(:\d{1,5})?(?:[/?#]|$)/i;
const FILE_EXTS = new Set(SURFACED_EXTS.map((e) => e.toLowerCase()));
/** Common web endings beyond the two-letter country ones: a dotted first part
 *  ending in one of these is a site, never a folder. */
const WEB_ENDINGS = new Set([
  "com", "net", "org", "edu", "gov", "mil", "int", "info", "biz", "io", "ai", "app", "dev", "xyz", "tech", "site",
  "online", "cloud", "page", "blog", "shop", "store", "so", "me", "tv", "fm", "gg", "sh", "news", "wiki", "pro",
  "art", "design", "live", "world", "today", "space", "website", "link", "email", "systems", "tools", "software",
]);

function web(candidate: string): LinkAction {
  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") return { kind: "none" };
    if (!url.hostname) return { kind: "none" };
    return { kind: "web", url: url.href };
  } catch {
    return { kind: "none" };
  }
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * `John.Smith/notes.md`: a folder with a dot in its name, then a file this
 * vault holds. A web page rarely ends in a note's own file type, so a path
 * like this is the note, unless it starts with `www.`.
 */
function intoFolder(s: string): boolean {
  if (/^www\./i.test(s)) return false;
  // `github.com/org/repo/README.md` is a web page: its first part ends in a
  // real web ending. `John.Smith/…` does not.
  const tld = HOST_FIRST.exec(s)?.[2]?.toLowerCase() ?? "";
  if (tld.length === 2 || WEB_ENDINGS.has(tld)) return false;
  const path = s.split(/[?#]/)[0];
  if (!path.includes("/")) return false;
  const last = path.slice(path.lastIndexOf("/") + 1);
  const dot = last.lastIndexOf(".");
  return dot > 0 && FILE_EXTS.has(last.slice(dot + 1).toLowerCase());
}

/** Classify a link destination exactly as written in the note. */
export function linkAction(raw: string): LinkAction {
  let s = raw.trim();
  if (s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1).trim();
  if (!s || s.startsWith("#")) return { kind: "none" };

  let scheme = SCHEME.exec(s)?.[1]?.toLowerCase();
  // `example.com:8080/a` is a host and port, not a scheme named "example.com".
  if (scheme?.includes(".") && /^\d/.test(s.slice(scheme.length + 1))) scheme = undefined;
  if (scheme) {
    if (scheme === "http" || scheme === "https") return web(s);
    if (scheme === "mailto" || scheme === "tel") {
      const rest = s.slice(scheme.length + 1).trim();
      return rest ? { kind: "web", url: `${scheme}:${rest}` } : { kind: "none" };
    }
    // `javascript:`, `file:`, `data:`, a Windows drive (`C:\\…`), another
    // app's scheme: never handed to the browser.
    return { kind: "none" };
  }

  if (s.startsWith("//")) return web(`https:${s}`);
  if (/^www\./i.test(s)) return web(`https://${s}`);
  if (EMAIL.test(s)) return { kind: "web", url: `mailto:${s}` };

  // `example.com` or `example.com/page`: a host, unless its last label is a
  // file type the vault holds (`notes.md`, `report.pdf`, `archive.zip`).
  const host = HOST_FIRST.exec(s);
  if (host && !FILE_EXTS.has(host[2].toLowerCase()) && !/\s/.test(s) && !intoFolder(s)) return web(`https://${s}`);

  // A note in this vault, written relative to this note or to the vault root.
  let path = decode(s.split("#")[0].split("?")[0]).replace(/\\/g, "/").trim();
  for (;;) {
    if (path.startsWith("./")) path = path.slice(2);
    else if (path.startsWith("../")) path = path.slice(3);
    else break;
  }
  path = path.replace(/^\/+/, "");
  // An encoded scheme (`%20javascript:…`) is not a note either.
  if (!path || SCHEME.test(path)) return { kind: "none" };
  return { kind: "note", target: path };
}
