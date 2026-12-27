// A message body as React nodes. The body is plain text with three
// affordances: a blank line starts a paragraph, a single newline breaks the
// line, `**bold**` is bold, and a bare `https://` URL or `[words](https://…)` is a link. Everything is a
// React text node (escaped by React), never HTML: no dangerouslySetInnerHTML.

import type { ReactNode } from "react";
import { fillPlaceholders, type PlaceholderVars } from "./select";

export type Inline = { t: "text"; v: string } | { t: "bold"; v: string } | { t: "link"; v: string; href?: string } | { t: "br" };

/** Paragraphs of inline runs. Pure, for tests. The names in `vars` go into the
 *  finished runs, so one that looks like a link or bold stays plain words. */
export function parseMessageBody(text: string, vars?: PlaceholderVars): Inline[][] {
  const paragraphs = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  return paragraphs.map((p) => {
    const out: Inline[] = [];
    p.split("\n").forEach((line, i) => {
      if (i > 0) out.push({ t: "br" });
      out.push(...parseInline(line));
    });
    if (!vars) return out;
    return out.map((r) => (r.t === "text" || r.t === "bold" ? { ...r, v: fillPlaceholders(r.v, vars) } : r));
  });
}

const TOKEN = /\*\*([^*\n]+?)\*\*|\[([^\][\n]+)\]\((https:\/\/[^\s<>"'()]+)\)|(https:\/\/[^\s<>"']+)/g;

function parseInline(line: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const m of line.matchAll(TOKEN)) {
    const start = m.index ?? 0;
    let end = start + m[0].length;
    let run: Inline;
    if (m[1] != null) {
      run = { t: "bold", v: m[1] };
    } else if (m[2] != null) {
      run = { t: "link", v: m[2], href: m[3] };
    } else {
      // Sentence punctuation after a URL is not part of it.
      const url = m[4].replace(/[.,;:!?)\]]+$/, "");
      end = start + url.length;
      if (url.length <= "https://".length) continue;
      run = { t: "link", v: url };
    }
    if (start > last) out.push({ t: "text", v: line.slice(last, start) });
    out.push(run);
    last = end;
  }
  if (last < line.length) out.push({ t: "text", v: line.slice(last) });
  return out;
}

/** Render a body. `onOpenLink` opens a link outside the app (ipc.openExternal). */
export function MessageBody({ text, vars, onOpenLink }: { text: string; vars?: PlaceholderVars; onOpenLink: (url: string) => void }): ReactNode {
  return parseMessageBody(text, vars).map((runs, pi) => (
    <p key={pi}>
      {runs.map((r, i) => {
        if (r.t === "br") return <br key={i} />;
        if (r.t === "bold") return <b key={i}>{r.v}</b>;
        if (r.t === "link")
          return (
            <a
              key={i}
              href={r.href ?? r.v}
              onClick={(e) => {
                e.preventDefault();
                onOpenLink(r.href ?? r.v);
              }}
            >
              {r.v}
            </a>
          );
        return r.v;
      })}
    </p>
  ));
}
