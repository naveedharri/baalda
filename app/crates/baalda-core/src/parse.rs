//! Markdown parsing: frontmatter, title, inline `#tags`, frontmatter `tags:`,
//! and `[[wiki-links]]`. This is the derivation layer — the `.md` bytes remain
//! the source of truth; everything here is recomputed from them.

use once_cell::sync::Lazy;
use regex::Regex;
use std::collections::BTreeSet;

/// One `[[wiki-link]]` occurrence in a note body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedLink {
    /// The resolution target — the text before any `|alias` or `#heading`.
    pub target: String,
    /// The raw text inside the brackets (target plus alias/heading).
    pub raw: String,
    /// Byte offset of the link in the full file content.
    pub position: i64,
    /// A standard markdown link (`[text](notes/x.md)`): `target` is a file
    /// path relative to the linking note (or to the vault root when it starts
    /// with `/`), resolved by [`stored_target`]. `false` for `[[wikilinks]]`,
    /// whose target is a name.
    pub relative: bool,
}

/// Everything we derive from a single note's bytes.
#[derive(Debug, Clone)]
pub struct ParsedNote {
    pub title: String,
    pub tags: Vec<String>,
    pub links: Vec<ParsedLink>,
    /// Parsed YAML frontmatter re-serialized as JSON (None when absent/invalid).
    pub frontmatter_json: Option<String>,
    /// The body used to feed FTS (frontmatter stripped).
    pub body: String,
}

// `#tag`. This rule is shared, character for character, with the editor's
// hashtag parser (`src/lib/editor/ofm/hashtag.ts`) — a word the editor draws as
// a pill but this regex ignores is a tag that does not exist when you search
// for it. Three parts:
//   • the `#` is not preceded by `[\p{L}\p{N}_/]`  → `foo#bar` is not a tag,
//     while `(#tag)` and a tag at the start of a line are;
//   • the body is `[\p{L}\p{N}_/-]+`               → `#nested/tag`, `#a-b`;
//   • the body holds at least one NON-DIGIT         → `#2026goals` is a tag,
//     the issue number `#2026` is not.
// The leading rule is written as "a character that is not one of those" rather
// than as a lookbehind because the `regex` crate has none; the capture group is
// the tag body, so the extra character is discarded either way.
static TAG_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?:^|[^\p{L}\p{N}_/])#(\d*[\p{L}_/-][\p{L}\p{N}_/-]*)").unwrap());

// `[[target]]`, `[[target|alias]]`, `[[target#heading]]`.
static WIKILINK_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\[\[([^\]\n]+)\]\]").unwrap());

// `[text](destination)` and `[text](<destination with spaces>)`, with an
// optional "title". Images (`![…](…)`) are excluded by the caller, which checks
// the byte before the match (the `regex` crate has no lookbehind).
static MDLINK_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r#"\[([^\]\n]*)\]\(\s*(<[^<>\n]+>|[^<)\s][^)\s]*)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)"#).unwrap()
});

// A URL scheme (`https:`, `mailto:`, `baalda:`) or a Windows drive: not a note
// in this vault.
static SCHEME_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z][A-Za-z0-9+.-]*:").unwrap());

/// The note a markdown link points at, as a percent-decoded path without its
/// `#fragment`/`?query`, or `None` when it is not a link to a note in this
/// vault (a web URL, an anchor in the same note, an image or other file).
fn markdown_note_target(dest: &str) -> Option<String> {
    let dest = dest.trim();
    let dest = dest
        .strip_prefix('<')
        .and_then(|d| d.strip_suffix('>'))
        .unwrap_or(dest)
        .trim();
    if dest.is_empty() || dest.starts_with('#') || dest.starts_with("//") || SCHEME_RE.is_match(dest) {
        return None;
    }
    let path = dest.split(['#', '?']).next().unwrap_or("");
    let path = percent_decode(path);
    let lower = path.to_lowercase();
    if !(lower.ends_with(".md") || lower.ends_with(".markdown") || lower.ends_with(".mdx")) {
        return None;
    }
    Some(path)
}

/// `%20` → space, `%C3%A9` → `é`. Anything that does not decode to UTF-8 is
/// kept as written.
fn percent_decode(s: &str) -> String {
    if !s.contains('%') {
        return s.to_string();
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push(hi * 16 + lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| s.to_string())
}

/// What the index stores as a link's target (`links.dst_path_raw`). A
/// wikilink keeps its name; a markdown link becomes a vault-relative path,
/// resolved against the folder of the note at `src_rel` (`./`, `../`, and a
/// leading `/` for the vault root). A path that climbs out of the vault keeps
/// only its file name, which still resolves by name.
pub fn stored_target(src_rel: &str, link: &ParsedLink) -> String {
    if !link.relative {
        return link.target.clone();
    }
    let mut parts: Vec<&str> = if link.target.starts_with('/') {
        Vec::new()
    } else {
        src_rel.rsplit_once('/').map(|(dir, _)| dir.split('/').collect()).unwrap_or_default()
    };
    for seg in link.target.trim_start_matches('/').split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if parts.pop().is_none() {
                    return link.target.rsplit('/').next().unwrap_or(&link.target).to_string();
                }
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

// First ATX H1 (`# Title`) on its own line.
static H1_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?m)^#\s+(.+?)\s*$").unwrap());

/// Byte mask for literal Markdown code and comments. Link offsets remain unchanged.
fn literal_mask(text: &str) -> Vec<bool> {
    let bytes = text.as_bytes();
    let mut mask = vec![false; bytes.len()];
    let mut fence: Option<(u8, usize)> = None;
    let mut offset = 0;
    // Where masked lines start, in order.
    let mut masked_lines: Vec<usize> = Vec::new();
    for line in text.split_inclusive('\n') {
        let trimmed = line.trim_start_matches(' ');
        let indent = line.len() - trimmed.len();
        let first = trimmed.as_bytes().first().copied().unwrap_or(0);
        let run = trimmed.bytes().take_while(|b| *b == first).count();
        let delimiter = indent <= 3 && (first == b'`' || first == b'~') && run >= 3;
        if let Some((ch, len)) = fence {
            mask[offset..offset + line.len()].fill(true);
            if delimiter && ch == first && run >= len && trimmed[run..].trim().is_empty() {
                fence = None;
            }
        } else if delimiter {
            fence = Some((first, run));
            mask[offset..offset + line.len()].fill(true);
        } else if line.starts_with("    ") || line.starts_with('\t') {
            mask[offset..offset + line.len()].fill(true);
        }
        if mask.get(offset).copied().unwrap_or(false) {
            masked_lines.push(offset);
        }
        offset += line.len();
    }
    // Every run of backticks once, by length: the closing run of an opener is
    // looked up, never searched for again from each opener.
    let mut runs: std::collections::HashMap<usize, Vec<usize>> = std::collections::HashMap::new();
    let mut at = 0;
    while let Some(n) = bytes[at..].iter().position(|b| *b == b'`') {
        let start = at + n;
        let len = bytes[start..].iter().take_while(|b| **b == b'`').count();
        runs.entry(len).or_default().push(start);
        at = start + len;
    }
    let first_from = |list: &[usize], from: usize| list.get(list.partition_point(|s| *s < from)).copied();
    let mut i = 0;
    while i < bytes.len() {
        if mask[i] {
            i += 1;
            continue;
        }
        if bytes[i..].starts_with(b"<!--") {
            let end = text[i + 4..]
                .find("-->")
                .map(|n| i + 4 + n + 3)
                .unwrap_or(bytes.len());
            mask[i..end].fill(true);
            i = end;
            continue;
        }
        if bytes[i] != b'`' {
            i += 1;
            continue;
        }
        let escaped = bytes[..i].iter().rev().take_while(|b| **b == b'\\').count() % 2 == 1;
        if escaped {
            i += 1;
            continue;
        }
        let run = bytes[i..].iter().take_while(|b| **b == b'`').count();
        // The next run of the same length, unless a masked line comes first.
        let stop = first_from(&masked_lines, i + run).unwrap_or(bytes.len());
        let end = runs
            .get(&run)
            .and_then(|list| first_from(list, i + run))
            .filter(|start| *start < stop)
            .map(|start| start + run);
        if let Some(end) = end {
            mask[i..end].fill(true);
            i = end;
        } else {
            i += run;
        }
    }
    mask
}

/// Split leading YAML frontmatter (`---\n … \n---`) from the body.
/// Returns `(Some(yaml), body)` or `(None, whole_content)`.
///
/// `pub` so the Health page's `bad-frontmatter` check asks THIS function whether
/// a file's block closes, rather than re-deriving the fence rules and drifting
/// from what the indexer actually parsed.
pub fn split_frontmatter(content: &str) -> (Option<&str>, &str) {
    // Frontmatter must be the very first thing in the file.
    let rest = match content.strip_prefix("---\n") {
        Some(r) => r,
        None => match content.strip_prefix("---\r\n") {
            Some(r) => r,
            None => return (None, content),
        },
    };
    // Find the closing fence at the start of a line.
    for (idx, _) in rest.match_indices("---") {
        let at_line_start = idx == 0 || rest[..idx].ends_with('\n');
        let after = &rest[idx + 3..];
        let ends_line = after.is_empty() || after.starts_with('\n') || after.starts_with('\r');
        if at_line_start && ends_line {
            let yaml = &rest[..idx];
            // Body begins after the closing fence's newline.
            let body_start = idx + 3;
            let body = rest[body_start..].trim_start_matches(['\r', '\n']);
            return (Some(yaml), body);
        }
    }
    (None, content)
}

/// Frontmatter above this size is ignored — real metadata is tiny, and a large
/// blob is either junk or an attack. Bounds the bytes serde_yaml ever sees.
///
/// `pub` for the same reason as `split_frontmatter`: the `bad-frontmatter` check
/// reports a block this cap silences, and must read the cap rather than repeat
/// the number.
pub const MAX_FRONTMATTER_BYTES: usize = 64 * 1024;
/// Max YAML anchor/alias sigils (`&`/`*`) tolerated before we refuse to parse:
/// legitimate frontmatter uses none, or a few.
const MAX_FRONTMATTER_SIGILS: usize = 32;
/// What frontmatter may grow to once its aliases are written out. An alias
/// repeats whatever it names, so the size of the text alone bounds nothing.
/// Above what a block of [`MAX_FRONTMATTER_BYTES`] without aliases can hold.
const MAX_FRONTMATTER_COST: usize = 2 * MAX_FRONTMATTER_BYTES;

/// Reads a YAML value as `serde_json::Value` does, counting one per value plus
/// its text, and stops at the budget instead of building the rest.
struct Budgeted<'a>(&'a std::cell::Cell<usize>);

impl Budgeted<'_> {
    fn spend<E: serde::de::Error>(&self, n: usize) -> Result<(), E> {
        match self.0.get().checked_sub(n) {
            Some(left) => {
                self.0.set(left);
                Ok(())
            }
            None => Err(E::custom("frontmatter is too large")),
        }
    }
}

impl<'de> serde::de::DeserializeSeed<'de> for Budgeted<'_> {
    type Value = serde_json::Value;
    fn deserialize<D: serde::Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
        self.spend(1)?;
        d.deserialize_any(self)
    }
}

impl<'de> serde::de::Visitor<'de> for Budgeted<'_> {
    type Value = serde_json::Value;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("a frontmatter value")
    }
    fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
        Ok(v.into())
    }
    fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
        Ok(v.into())
    }
    fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
        Ok(v.into())
    }
    fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E> {
        Ok(v.into())
    }
    fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
        self.spend(v.len())?;
        Ok(v.into())
    }
    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(serde_json::Value::Null)
    }
    fn visit_none<E>(self) -> Result<Self::Value, E> {
        Ok(serde_json::Value::Null)
    }
    fn visit_some<D: serde::Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
        d.deserialize_any(self)
    }
    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let mut out = Vec::new();
        while let Some(v) = seq.next_element_seed(Budgeted(self.0))? {
            out.push(v);
        }
        Ok(out.into())
    }
    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut out = serde_json::Map::new();
        while let Some(key) = map.next_key::<String>()? {
            self.spend(key.len())?;
            out.insert(key, map.next_value_seed(Budgeted(self.0))?);
        }
        Ok(out.into())
    }
}

/// Links and tags kept per note. Far more than a person writes; a generated
/// note past it keeps its first ones and stays searchable.
const MAX_LINKS: usize = 20_000;
const MAX_TAGS: usize = 1_000;

/// Convert parsed YAML frontmatter into a compact JSON string.
fn frontmatter_to_json(yaml: &str) -> Option<(String, serde_json::Value)> {
    if yaml.trim().is_empty() {
        return None;
    }
    // Guard against YAML alias bombs before deserializing (see the consts).
    if yaml.len() > MAX_FRONTMATTER_BYTES {
        return None;
    }
    let sigils = yaml.bytes().filter(|&b| b == b'&' || b == b'*').count();
    if sigils > MAX_FRONTMATTER_SIGILS {
        return None;
    }
    let budget = std::cell::Cell::new(MAX_FRONTMATTER_COST);
    let parsed = serde::de::DeserializeSeed::deserialize(
        Budgeted(&budget),
        serde_yaml::Deserializer::from_str(yaml),
    );
    match parsed {
        Ok(v) if !v.is_null() => serde_json::to_string(&v).ok().map(|s| (s, v)),
        _ => None,
    }
}

/// Extract `tags:` from parsed frontmatter — supports a YAML list or a
/// whitespace/comma-separated string.
fn frontmatter_tags(fm: &serde_json::Value) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(tags) = fm.get("tags") {
        match tags {
            serde_json::Value::Array(arr) => {
                for t in arr {
                    if let Some(s) = t.as_str() {
                        push_tag(&mut out, s);
                    }
                }
            }
            serde_json::Value::String(s) => {
                for part in s.split([',', ' ']) {
                    push_tag(&mut out, part);
                }
            }
            _ => {}
        }
    }
    out
}

fn push_tag(out: &mut Vec<String>, raw: &str) {
    let t = raw.trim().trim_start_matches('#');
    if !t.is_empty() {
        out.push(t.to_string());
    }
}

/// Derive a display title: frontmatter `title:`, else first H1, else the
/// filename stem (passed in by the caller).
fn derive_title(fm: Option<&serde_json::Value>, body: &str, fallback_stem: &str) -> String {
    if let Some(fm) = fm {
        if let Some(t) = fm.get("title").and_then(|v| v.as_str()) {
            if !t.trim().is_empty() {
                return t.trim().to_string();
            }
        }
    }
    if let Some(cap) = H1_RE.captures(body) {
        return cap[1].trim().to_string();
    }
    fallback_stem.to_string()
}

/// Parse a note's full content. `stem` is the filename without extension,
/// used as the title fallback.
pub fn parse_note(content: &str, stem: &str) -> ParsedNote {
    let (fm_yaml, body) = split_frontmatter(content);
    let fm = fm_yaml.and_then(frontmatter_to_json);
    let (fm_json, fm_val) = match fm {
        Some((j, v)) => (Some(j), Some(v)),
        None => (None, None),
    };

    // Tags: frontmatter + inline, deduped, order-stable-ish via BTreeSet.
    let mut tag_set: BTreeSet<String> = BTreeSet::new();
    if let Some(fm) = fm_val.as_ref() {
        for t in frontmatter_tags(fm) {
            tag_set.insert(t);
        }
    }
    for cap in TAG_RE.captures_iter(body) {
        tag_set.insert(cap[1].to_string());
    }
    let tags: Vec<String> = tag_set.into_iter().take(MAX_TAGS).collect();

    // Wiki-links — positions are offsets into the *full* content.
    let offset = content.len() - body.len();
    let mut links = Vec::new();
    let literals = literal_mask(body);
    for cap in WIKILINK_RE.captures_iter(body) {
        let m = cap.get(0).unwrap();
        if literals[m.start()..m.end()].iter().any(|literal| *literal) {
            continue;
        }
        let raw = cap[1].trim().to_string();
        // target = strip alias (`|`) and heading (`#`).
        let target = raw
            .split('|')
            .next()
            .unwrap_or("")
            .split('#')
            .next()
            .unwrap_or("")
            .trim()
            .to_string();
        if target.is_empty() {
            continue;
        }
        links.push(ParsedLink {
            target,
            raw,
            position: (offset + m.start()) as i64,
            relative: false,
        });
    }
    // Standard markdown links to notes (#402), the form most editors and AI
    // tools write. Same literal rule: nothing inside code or comments.
    let bytes = body.as_bytes();
    for cap in MDLINK_RE.captures_iter(body) {
        let m = cap.get(0).unwrap();
        if literals[m.start()..m.end()].iter().any(|literal| *literal) {
            continue;
        }
        // `![alt](x)` is an image; `\[x](y)` is escaped text.
        if m.start() > 0 && matches!(bytes[m.start() - 1], b'!' | b'\\') {
            continue;
        }
        let Some(target) = markdown_note_target(&cap[2]) else { continue };
        let text = cap[1].trim();
        links.push(ParsedLink {
            target,
            raw: if text.is_empty() { cap[2].to_string() } else { text.to_string() },
            position: (offset + m.start()) as i64,
            relative: true,
        });
    }
    links.sort_by_key(|l| l.position);
    links.truncate(MAX_LINKS);

    let title = derive_title(fm_val.as_ref(), body, stem);

    ParsedNote {
        title,
        tags,
        links,
        frontmatter_json: fm_json,
        body: body.to_string(),
    }
}

/// The `ParsedNote` a NON-markdown member of the note family gets.
///
/// The note family (`vault::NOTE_EXTS`) is md/markdown/mdx + txt/html/htm/canvas.
/// Only the first three are markdown, and running {@link parse_note} over the
/// others would invent structure that is not there: a `#tag` in a `.txt` shopping
/// list is a bullet, a `[[…]]` in a `.canvas` is JSON, and an `# H1` in neither
/// is a title. So they are indexed as what they are — plain text under their
/// filename stem — and contribute to FTS without polluting the tag cloud or the
/// wikilink graph.
///
/// Keeps `parse_note` (and this whole module's markdown rules, including the
/// `TAG_RE` ↔ editor `#tag` contract) untouched.
pub fn parse_plain(content: &str, stem: &str) -> ParsedNote {
    ParsedNote {
        title: stem.to_string(),
        tags: Vec::new(),
        links: Vec::new(),
        frontmatter_json: None,
        body: content.to_string(),
    }
}

/// Same as {@link parse_plain} for `.html`/`.htm`, whose bytes are markup: the
/// tags are stripped so FTS matches the words a reader sees, not `<div class=…>`.
pub fn parse_html(content: &str, stem: &str) -> ParsedNote {
    ParsedNote {
        title: stem.to_string(),
        tags: Vec::new(),
        links: Vec::new(),
        frontmatter_json: None,
        body: strip_html_tags(content),
    }
}

/// Drop `<script>`/`<style>` bodies and every remaining tag, collapsing runs of
/// whitespace. A deliberately small scanner, not a parser: the output is only
/// ever FTS input (`notes_fts.body`), never rendered — the renderer is
/// `src/lib/editor/sanitizeHtml.ts`, which has the security-relevant rules.
pub fn strip_html_tags(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let bytes = html.as_bytes();
    let mut out = String::with_capacity(html.len() / 2);
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            // Skip a whole <script>/<style> element, contents included.
            let mut skipped = false;
            for (open, close) in [("<script", "</script>"), ("<style", "</style>")] {
                if lower[i..].starts_with(open) {
                    i = match lower[i..].find(close) {
                        Some(off) => i + off + close.len(),
                        None => bytes.len(),
                    };
                    skipped = true;
                    break;
                }
            }
            if skipped {
                out.push(' ');
                continue;
            }
            // An ordinary tag (or a comment/doctype): drop up to the next `>`.
            i = match html[i..].find('>') {
                Some(off) => i + off + 1,
                None => bytes.len(),
            };
            out.push(' ');
            continue;
        }
        let ch = html[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    // Collapse the whitespace the stripping left behind.
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_frontmatter_title_and_tags() {
        let content =
            "---\ntitle: My Note\ntags: [alpha, beta]\n---\n# Ignored H1\n\nbody #gamma here";
        let p = parse_note(content, "file-stem");
        assert_eq!(p.title, "My Note");
        assert!(p.tags.contains(&"alpha".to_string()));
        assert!(p.tags.contains(&"beta".to_string()));
        assert!(p.tags.contains(&"gamma".to_string()));
        assert!(p.frontmatter_json.is_some());
    }

    #[test]
    fn title_falls_back_to_h1_then_stem() {
        let p = parse_note("# Heading Title\n\ntext", "stem");
        assert_eq!(p.title, "Heading Title");
        let p2 = parse_note("no heading here", "the-stem");
        assert_eq!(p2.title, "the-stem");
    }

    /// New notes are created empty (`notefile.rs create_note`) and the UI shows a
    /// note's filename stem as its title. `derive_title` is deliberately NOT
    /// collapsed to the stem: it stays the *index* title (frontmatter `title:` →
    /// first H1 → stem) because `index.rs` resolves `[[wikilinks]]` by basename
    /// and then by title, and `notes_fts` indexes the title column. This pins the
    /// empty-note half of that contract.
    #[test]
    fn empty_note_titles_from_its_stem() {
        assert_eq!(parse_note("", "My Note").title, "My Note");
    }

    #[test]
    fn extracts_wikilinks_with_alias_and_heading() {
        let p = parse_note(
            "see [[Target Note]] and [[Other|alias]] and [[Third#sec]]",
            "s",
        );
        let targets: Vec<_> = p.links.iter().map(|l| l.target.as_str()).collect();
        assert_eq!(targets, vec!["Target Note", "Other", "Third"]);
    }

    #[test]
    fn code_examples_are_not_links_and_real_offsets_survive() {
        let source = "é `[[Example]]` ``[[Other]]``\n```md\n[[Fenced]]\n````\n<!-- [[Comment]] -->\n[[Real|alias]]";
        let parsed = parse_note(source, "s");
        assert_eq!(parsed.links.len(), 1);
        assert_eq!(parsed.links[0].target, "Real");
        assert_eq!(
            parsed.links[0].position as usize,
            source.find("[[Real").unwrap()
        );
        assert!(parse_note("~~~\n[[Unclosed]]", "s").links.is_empty());
        assert_eq!(parse_note("`unclosed [[Real]]", "s").links.len(), 1);
    }

    #[test]
    fn heading_hash_is_not_a_tag() {
        let p = parse_note("# Real Heading\n\n#actualtag", "s");
        assert!(p.tags.contains(&"actualtag".to_string()));
        assert!(!p.tags.contains(&"Real".to_string()));
    }

    /// The tag rule, pinned against the editor's `ofm/hashtag.ts`. These six
    /// cases ARE the shared contract: the editor draws a pill for exactly the
    /// spans this regex indexes, so a disagreement is a tag you can see but
    /// cannot search for.
    fn tags_of(body: &str) -> Vec<String> {
        parse_note(body, "s").tags
    }

    #[test]
    fn tag_may_start_with_digits_if_it_is_not_all_digits() {
        assert!(tags_of("plan #2026goals now").contains(&"2026goals".to_string()));
    }

    #[test]
    fn a_bare_number_is_not_a_tag() {
        assert!(tags_of("see issue #2026 please").is_empty());
    }

    #[test]
    fn tag_in_parentheses_is_a_tag() {
        assert!(tags_of("aside (#tag) here").contains(&"tag".to_string()));
    }

    #[test]
    fn hash_inside_a_word_is_not_a_tag() {
        assert!(tags_of("foo#bar baz").is_empty());
    }

    #[test]
    fn atx_heading_hash_is_not_a_tag() {
        assert!(tags_of("# Heading").is_empty());
    }

    #[test]
    fn nested_tag_keeps_its_slashes() {
        assert!(tags_of("a #nested/tag b").contains(&"nested/tag".to_string()));
    }

    #[test]
    fn no_frontmatter_leaves_body_intact() {
        let (fm, body) = split_frontmatter("just body\nmore");
        assert!(fm.is_none());
        assert_eq!(body, "just body\nmore");
    }

    #[test]
    fn frontmatter_string_tags() {
        let p = parse_note("---\ntags: one two three\n---\nbody", "s");
        assert!(p.tags.contains(&"one".to_string()));
        assert!(p.tags.contains(&"three".to_string()));
    }

    #[test]
    fn yaml_alias_bomb_is_refused_not_expanded() {
        // A billion-laughs frontmatter must be skipped (returns quickly, no
        // frontmatter, no OOM) rather than deserialized. Nested anchor/alias
        // chains push the sigil count over the cap, so parsing is refused.
        let anchors = ['a', 'b', 'c', 'd', 'e', 'f'];
        let mut yaml = String::from("a: &a [x,x,x,x,x,x,x,x,x,x]\n");
        for w in anchors.windows(2) {
            let (prev, cur) = (w[0], w[1]);
            let refs = vec![format!("*{prev}"); 10].join(",");
            yaml.push_str(&format!("{cur}: &{cur} [{refs}]\n"));
        }
        let content = format!("---\n{yaml}---\nbody");
        let p = parse_note(&content, "s");
        // Refused: no frontmatter materialized, body still intact.
        assert!(p.frontmatter_json.is_none());
        assert_eq!(p.body.trim(), "body");
    }

    #[test]
    fn plain_text_notes_get_the_stem_and_no_derived_structure() {
        // A `.txt` shopping list is not markdown: `#tag` is a bullet and
        // `[[x]]` is punctuation. Indexing them as tags/links would put words
        // in the tag cloud that the editor never draws as pills.
        let p = parse_plain("- milk\n- #eggs\n- [[bread]]\n", "Groceries");
        assert_eq!(p.title, "Groceries");
        assert!(p.tags.is_empty());
        assert!(p.links.is_empty());
        assert!(p.frontmatter_json.is_none());
        assert!(p.body.contains("#eggs"), "body is the file, verbatim");
    }

    #[test]
    fn html_notes_index_their_text_not_their_markup() {
        let p = parse_html(
            "<html><head><style>p{color:red}</style></head><body><p>Hello <b>world</b></p><script>alert(1)</script></body></html>",
            "Page",
        );
        assert_eq!(p.title, "Page");
        assert_eq!(p.body, "Hello world");
        assert!(p.tags.is_empty());
    }

    #[test]
    fn strip_html_tags_handles_unterminated_markup() {
        assert_eq!(strip_html_tags("a <b>b</b> c"), "a b c");
        assert_eq!(strip_html_tags("text <div unterminated"), "text");
        assert_eq!(strip_html_tags("<!-- comment -->kept"), "kept");
    }

    // ---- #402: standard markdown note links ------------------------------

    #[test]
    fn markdown_links_to_notes_are_links() {
        let p = parse_note("See [Persona](persona.md) and [[Wiki]].", "s");
        let got: Vec<_> = p.links.iter().map(|l| (l.target.as_str(), l.raw.as_str(), l.relative)).collect();
        assert_eq!(got, vec![("persona.md", "Persona", true), ("Wiki", "Wiki", false)]);
    }

    #[test]
    fn markdown_links_skip_images_urls_anchors_files_and_code() {
        let text = "![img](pic.md) [web](https://x.com/a.md) [mail](mailto:a@b.md) [h](#part) \
                    [pdf](doc.pdf) \\[esc](e.md) `[code](c.md)`\n```\n[fenced](f.md)\n```\n";
        assert!(parse_note(text, "s").links.is_empty(), "{:?}", parse_note(text, "s").links);
    }

    #[test]
    fn markdown_links_decode_names_and_drop_fragments() {
        let p = parse_note("[a](My%20Note.md#Part) [b](<other note.md>) [c](caf%C3%A9.md?x=1) [d](./x.MD)", "s");
        let targets: Vec<_> = p.links.iter().map(|l| l.target.as_str()).collect();
        assert_eq!(targets, vec!["My Note.md", "other note.md", "café.md", "./x.MD"]);
    }

    #[test]
    fn stored_target_resolves_against_the_linking_note() {
        let link = |t: &str| ParsedLink { target: t.into(), raw: String::new(), position: 0, relative: true };
        assert_eq!(stored_target("a/b/company.md", &link("persona.md")), "a/b/persona.md");
        assert_eq!(stored_target("a/b/company.md", &link("../persona.md")), "a/persona.md");
        assert_eq!(stored_target("a/b/company.md", &link("./x/y.md")), "a/b/x/y.md");
        assert_eq!(stored_target("a/b/company.md", &link("/root.md")), "root.md");
        assert_eq!(stored_target("company.md", &link("../../out.md")), "out.md");
        let wiki = ParsedLink { target: "Name".into(), raw: "Name".into(), position: 0, relative: false };
        assert_eq!(stored_target("a/company.md", &wiki), "Name");
    }

    #[test]
    fn long_generated_notes_parse_in_time_with_their_length() {
        let started = std::time::Instant::now();
        // Openers of every length with no closing run, and unclosed link ends.
        let ticks: String = (1..1500).map(|n| format!("{} ", "`".repeat(n))).collect();
        parse_note(&ticks, "t");
        parse_note(&"[](<".repeat(60_000), "t");
        parse_note(&"` ".repeat(200_000), "t");
        assert!(started.elapsed().as_secs() < 5, "{:?}", started.elapsed());
    }

    #[test]
    fn code_spans_close_on_a_run_of_the_same_length() {
        let links = |s: &str| parse_note(s, "t").links.into_iter().map(|l| l.target).collect::<Vec<_>>();
        assert_eq!(links("`[[a]]` [[b]] ``[[c]] ` [[d]]`` [[e]]"), ["b", "e"]);
        assert_eq!(links("``[[a]]` [[b]]"), ["a", "b"]);
        // A masked line between the two runs ends the search.
        assert_eq!(links("`[[a]]\n    code `\n[[b]]`"), ["a", "b"]);
        assert_eq!(links("[x](<a b.md>) [y](c.md) [z](<d.md)"), ["a b.md", "c.md"]);
    }

    #[test]
    fn frontmatter_aliases_work_but_never_multiply_without_end() {
        let fm = |yaml: &str| parse_note(&format!("---\n{yaml}\n---\nbody"), "t").frontmatter_json;
        assert_eq!(fm("a: &x [1, 2]\nb: *x").as_deref(), Some(r#"{"a":[1,2],"b":[1,2]}"#));
        assert_eq!(fm("a: 1\nb: true\nc:\nd: 1.5\ne: hi").as_deref(), Some(r#"{"a":1,"b":true,"c":null,"d":1.5,"e":"hi"}"#));
        let mut bomb = format!("l0: &l0 [{}]\n", vec!["1"; 20_000].join(","));
        for i in 1..=8 {
            bomb += &format!("l{i}: &l{i} [*l{p}, *l{p}, *l{p}]\n", p = i - 1);
        }
        let started = std::time::Instant::now();
        assert_eq!(fm(&bomb), None);
        assert!(started.elapsed().as_secs() < 5);
    }

    #[test]
    fn a_generated_note_keeps_a_bounded_number_of_links() {
        let note = parse_note(&"[[a]] ".repeat(MAX_LINKS + 10), "t");
        assert_eq!(note.links.len(), MAX_LINKS);
    }
}
