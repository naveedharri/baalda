/**
 * Linear-time scanners for the markdown link shapes the server reads.
 *
 * Each one returns EXACTLY the matches of the regular expression named in its
 * doc comment (same positions, same groups); `tests/md-scan.test.ts` checks
 * that against the regex on generated text. The regexes themselves backtracked:
 * a line of `[`, or `](` with no closing `)`, made every start scan to the end
 * of the line (or the note), so one note of a few hundred KB held the single
 * server process for minutes on every index or public-page view.
 *
 * Two facts make a single pass possible:
 * - Every quantifier in these patterns is followed by a character its class
 *   excludes, so backtracking into it can never succeed; each run is taken
 *   whole, once.
 * - Starts that share a run share its outcome: after a failed start, the scan
 *   resumes where the run ended, never one character later.
 */

const WS = /\s/;
const isWs = (c: string): boolean => WS.test(c);

/** First index of `)` at or after p, or -1, by binary search over every `)`. */
class Closes {
  private pos: number[] | null = null;
  constructor(private readonly s: string) {}
  next(p: number): number {
    if (!this.pos) {
      const a: number[] = [];
      for (let i = this.s.indexOf(")"); i !== -1; i = this.s.indexOf(")", i + 1)) a.push(i);
      this.pos = a;
    }
    return firstAtLeast(this.pos, p);
  }
}

function firstAtLeast(a: number[], p: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] < p) lo = mid + 1;
    else hi = mid;
  }
  return lo < a.length ? a[lo] : -1;
}

/** End of `(?:\s+[^)]*)?\)` matched at p, or -1. */
function titleClose(s: string, p: number, closes: Closes): number {
  if (p >= s.length) return -1;
  const c = s[p];
  if (c === ")") return p + 1;
  if (!isWs(c)) return -1;
  const q = closes.next(p);
  return q < 0 ? -1 : q + 1;
}

/**
 * First index at or after `from` holding `]` or a newline (or s.length).
 * Remembers its last answer: every index between a query and its answer has the
 * same answer, so overlapping queries (one per start) never rescan.
 */
function labelEnds(s: string): (from: number) => number {
  let lo = -1;
  let hi = -1;
  return (from) => {
    if (from >= lo && from <= hi) return hi;
    let j = from;
    while (j < s.length && s[j] !== "]" && s[j] !== "\n") j++;
    lo = from;
    hi = j;
    return j;
  };
}

export interface InlineLink {
  /** Start of the match (the `!` or `[`) and the index just past its `)`. */
  index: number;
  end: number;
  /** The bracket text, as group 1. */
  text: string;
  /** The destination, as group 2 (with its `&#60;…&#62;` wrapper when present). */
  dest: string;
}

const LT = "&#60;";
const GT = "&#62;";

/**
 * Matches of, on ALREADY-ESCAPED text (render/note-html.ts):
 *   image: /!\[([^\]\n]*)\]\((&#60;[^\n]*?&#62;|[^)\s]+)(?:\s+[^)]*)?\)/g
 *   link:  /\[([^\]\n]+)\]\((&#60;[^\n]*?&#62;|[^)\s]+)(?:\s+[^)]*)?\)/g
 */
export function escapedInlineLinks(s: string, image: boolean): InlineLink[] {
  const out: InlineLink[] = [];
  const prefix = image ? "![" : "[";
  const closes = new Closes(s);
  const labelEnd = labelEnds(s);
  let goodGt: number[] | null = null;
  let runFrom = -1;
  let runTo = -1;
  /** First index at or after k holding `)` or whitespace. */
  const runEnd = (k: number): number => {
    if (runFrom >= 0 && k >= runFrom && k <= runTo) return runTo;
    let p = k;
    while (p < s.length && s[p] !== ")" && !isWs(s[p])) p++;
    runFrom = k;
    runTo = p;
    return p;
  };
  let nextNl = -1;
  /** First newline at or after k (or s.length); k only grows, so it is looked for once per line. */
  const newlineAfter = (k: number): number => {
    if (nextNl < k) {
      nextNl = s.indexOf("\n", k);
      if (nextNl < 0) nextNl = s.length;
    }
    return nextNl;
  };
  let i = 0;
  while (i < s.length) {
    const st = s.indexOf(prefix, i);
    if (st < 0) break;
    const t0 = st + prefix.length;
    const j = labelEnd(t0);
    i = j; // a failed start: every start before j ends its label at j too
    if ((!image && j === t0) || s[j] !== "]" || s[j + 1] !== "(") continue;
    const k = j + 2;
    let dest: string | null = null;
    let end = -1;
    if (s.startsWith(LT, k)) {
      if (!goodGt) {
        goodGt = [];
        for (let e = s.indexOf(GT); e !== -1; e = s.indexOf(GT, e + 1)) {
          if (titleClose(s, e + GT.length, closes) >= 0) goodGt.push(e);
        }
      }
      const e = firstAtLeast(goodGt, k + LT.length);
      if (e >= 0 && e < newlineAfter(k)) {
        dest = s.slice(k, e + GT.length);
        end = titleClose(s, e + GT.length, closes);
      }
    }
    if (dest === null) {
      const p = runEnd(k);
      if (p > k) {
        end = titleClose(s, p, closes);
        if (end >= 0) dest = s.slice(k, p);
      }
    }
    if (dest === null || end < 0) continue;
    out.push({ index: st, end, text: s.slice(t0, j), dest });
    i = end;
  }
  return out;
}

/** `s.replace(regex, fn)` for matches found by one of the scanners here. */
export function replaceLinks(
  s: string,
  links: InlineLink[],
  fn: (match: string, text: string, dest: string) => string,
): string {
  if (links.length === 0) return s;
  let out = "";
  let last = 0;
  for (const l of links) {
    out += s.slice(last, l.index) + fn(s.slice(l.index, l.end), l.text, l.dest);
    last = l.end;
  }
  return out + s.slice(last);
}

export interface RawLink {
  index: number;
  end: number;
  /** Group 1: the inside of a `<…>` destination. */
  angle?: string;
  /** Group 2: a bare destination. */
  bare?: string;
}

/**
 * Matches of, on raw markdown (blobs/refs.ts), with DEST =
 *   \s*(?:<([^<>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))(?:\s+[^)]*)?\)
 *   image: /!\[[^\]\n]*\]\(DEST/g
 *   link:  /\[[^\]\n]+\]\(DEST/g
 */
export function rawLinks(s: string, image: boolean): RawLink[] {
  const out: RawLink[] = [];
  const prefix = image ? "![" : "[";
  const closes = new Closes(s);
  const labelEnd = labelEnds(s);
  let i = 0;
  while (i < s.length) {
    const st = s.indexOf(prefix, i);
    if (st < 0) break;
    const t0 = st + prefix.length;
    const j = labelEnd(t0);
    i = j;
    if ((!image && j === t0) || s[j] !== "]" || s[j + 1] !== "(") continue;
    let w = j + 2;
    while (w < s.length && isWs(s[w])) w++;
    let link: RawLink | null = null;
    if (s[w] === "<") {
      let q = w + 1;
      while (q < s.length && s[q] !== "<" && s[q] !== ">" && s[q] !== "\n") q++;
      if (q > w + 1 && s[q] === ">") {
        const end = titleClose(s, q + 1, closes);
        if (end >= 0) link = { index: st, end, angle: s.slice(w + 1, q) };
      }
    }
    if (!link) {
      let p = w;
      for (;;) {
        const c = s[p];
        if (p >= s.length) break;
        if (c !== "(" && c !== ")" && !isWs(c)) {
          p++;
          continue;
        }
        if (c !== "(") break;
        let r = p + 1;
        while (r < s.length && s[r] !== "(" && s[r] !== ")" && !isWs(s[r])) r++;
        if (s[r] !== ")") break;
        p = r + 1;
      }
      if (p > w) {
        const end = titleClose(s, p, closes);
        if (end >= 0) link = { index: st, end, bare: s.slice(w, p) };
      }
    }
    if (!link) continue;
    out.push(link);
    i = link.end;
  }
  return out;
}

/**
 * Matches of /^[ ]{0,3}\[[^\]\n]+\]:[ \t]*(?:<([^<>\n]+)>|(\S+))/gm (a
 * reference definition). A line start is also what follows a lone `\r`, which
 * a label may hold, so many starts can share one label end: judged once.
 */
export function refDefs(s: string): Array<Pick<RawLink, "angle" | "bare">> {
  const out: Array<Pick<RawLink, "angle" | "bare">> = [];
  const open = /^[ ]{0,3}\[/gm;
  const dest = /[ \t]*(?:<([^<>\n]+)>|(\S+))/y;
  const labelEnd = labelEnds(s);
  while (open.exec(s)) {
    const t0 = open.lastIndex;
    const j = labelEnd(t0);
    open.lastIndex = j;
    if (j === t0 || s[j] !== "]" || s[j + 1] !== ":") continue;
    dest.lastIndex = j + 2;
    const m = dest.exec(s);
    if (!m) continue;
    out.push(m[1] !== undefined ? { angle: m[1] } : { bare: m[2] });
    open.lastIndex = dest.lastIndex;
  }
  return out;
}

/** Targets of /\[\[([^\]\n|#^]+)(?:[|#^][^\]\n]*)?\]\]/g (group 1). */
export function wikiTargets(s: string): string[] {
  const out: string[] = [];
  const labelEnd = labelEnds(s);
  let i = 0;
  while (i < s.length) {
    const st = s.indexOf("[[", i);
    if (st < 0) break;
    let q = st + 2;
    while (q < s.length && !"]\n|#^".includes(s[q])) q++;
    i = q;
    if (q === st + 2) continue;
    let close = q;
    if (s[q] === "|" || s[q] === "#" || s[q] === "^") close = labelEnd(q + 1);
    if (s[close] !== "]" || s[close + 1] !== "]") continue;
    out.push(s.slice(st + 2, q));
    i = close + 2;
  }
  return out;
}

/** Group 1 of /\[\[([^\]|#\r\n]+)(?=\]\]|\||#)/g (the indexer's wikilinks). */
export function wikilinkTitles(s: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    const st = s.indexOf("[[", i);
    if (st < 0) break;
    let q = st + 2;
    while (q < s.length && !"]|#\r\n".includes(s[q])) q++;
    i = q;
    if (q === st + 2) continue;
    if ((s[q] === "]" && s[q + 1] === "]") || s[q] === "|" || s[q] === "#") out.push(s.slice(st + 2, q));
  }
  return out;
}
