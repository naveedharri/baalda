// Editor theme + markdown syntax highlighting. This gives the "live-preview
// feel" (heading sizes, bold/italic, links) via CodeMirror's syntax highlighter
// while keeping the buffer as raw markdown — no serialization, files round-trip
// losslessly (spec 01 §1).
//
// Rebuilt on the Atomize design tokens (src/styles/tokens.css). Every value is a
// `var(--…)` so the single theme adapts to light AND dark automatically when the
// theme toggle stamps `data-theme` on the root — no `dark: true` flavor needed.

import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { hashtagTag, highlightTag } from "./ofm/tags";

// Exported as a plain object so tests can assert WHERE a value sits (jsdom does
// no layout, so a computed-px assertion is impossible — see
// `__tests__/editorGeometry.test.ts`).
export const editorThemeSpec: Record<string, Record<string, string>> = {
  "&": {
    height: "100%",
    color: "var(--text-primary)",
    backgroundColor: "var(--bg-surface)",
    fontFamily: "var(--editor-font-family, var(--font-body))",
    fontSize: "var(--editor-font-size, var(--fs-lg))",
  },
  // The prose column: a calm sheet, generous padding, comfortable measure.
  ".cm-scroller": {
    fontFamily: "var(--editor-font-family, var(--font-body))",
    lineHeight: "var(--lh-body)",
    overflowX: "hidden",
  },
  // Vertical padding only. The horizontal inset lives on `.cm-line` (see
  // --editor-pad-x in tokens.css): drawSelection() computes its rects from the
  // first `.cm-line`'s padding and is blind to padding on the content element,
  // so a centring pad here made every full-line selection rect start ~58px left
  // of the text and overrun its right edge. `.cm-content` stays FULL WIDTH so a
  // click *anywhere* in the sheet still lands on it and places the caret
  // (CodeMirror only maps clicks that hit the content element — a centred column
  // via `margin:auto` leaves the side margins as dead `.cm-scroller` zones);
  // the tall bottom pad keeps somewhere to click below the last line.
  // `caretColor` is not set here: drawSelection injects a `Prec.highest`
  // `caret-color: transparent !important` rule, so it would be dead. The visible
  // caret is `.cm-cursor` below.
  ".cm-content": {
    padding: "var(--sp-8) 0 40vh",
    minHeight: "100%",
  },
  // The prose column. Padding, not margin: drawSelection reads padding — and it
  // reads it off the FIRST line only, so this must stay uniform across every
  // line class (that is why `.cm-frontmatter` sets no horizontal padding, and
  // why `.cm-blockquote`'s extra indent skews multi-line rects by its 16px).
  ".cm-line": {
    paddingInline: "var(--editor-pad-x)",
    // The positioning context for line-level flair that must sit at the prose
    // column's edge rather than the window's: the code fence's copy button, and
    // (Stage 1) the blockquote bar and horizontal rule, which already relied on
    // their own line classes being relative. `position: relative` with
    // `z-index: auto` creates no stacking context, so the blockquote bar's
    // `z-index: -1` still paints behind the text.
    position: "relative",
  },
  "&.cm-focused": { outline: "none" },

  // No line-number gutter for a writing surface; keep it invisible if present.
  ".cm-gutters": {
    backgroundColor: "transparent",
    border: "none",
    color: "var(--text-faint)",
  },

  // No active-line highlight — only the accent caret blinks where you click.
  ".cm-activeLineGutter": { backgroundColor: "transparent" },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--accent)",
    borderLeftWidth: "2px",
  },

  // Selection: explicit active/inactive washes on the drawSelection() layer.
  // These differ from native selection because this layer sits above the text.
  // (No `::selection` clause: drawSelection blanks the native one with a
  // `Prec.highest` rule of its own, so styling it here would be dead CSS.)
  // The wash itself is drawn by proseSelection (selection.ts), which hugs each
  // line's text. drawSelection's own block-shaped layer is hidden outright: a
  // transparent background lost to CodeMirror's focused base rule, which then
  // painted an opaque block over the text.
  "& > .cm-scroller > .cm-proseSelectionLayer": {
    zIndex: "1",
    pointerEvents: "none",
  },
  "& > .cm-scroller > .cm-proseSelectionLayer .cm-proseSelection": {
    backgroundColor: "var(--editor-selection-bg-inactive)",
    borderRadius: "3px",
  },
  "&.cm-focused > .cm-scroller > .cm-proseSelectionLayer .cm-proseSelection": {
    backgroundColor: "var(--editor-selection-bg)",
  },
  // drawSelection() paints in a layer BEHIND the content by default, so opaque
  // line and span backgrounds (the .cm-codeblock well, inline-code chips,
  // rendered tables) swallow the wash and a selection looks like it skips them.
  // Lift the layer ABOVE the content and paint it as a plain translucent wash:
  // every pixel in the range — text, chips, markers, widgets — gets the same
  // tint, and 28% accent over dark text still reads. (A `multiply` blend was
  // tried first: it kept text crisper but barely tinted grey chips, so a
  // selection across inline code looked incomplete.)
  // `!important` because drawSelection writes the layer's z-index INLINE
  // (`-1 - position`, i.e. -2), which silently beats a plain theme rule and
  // left selections inside a code block invisible under the well.
  ".cm-selectionLayer": {
    display: "none",
  },

  // Search / highlight matches in soft warning.
  ".cm-searchMatch": {
    backgroundColor: "var(--warning-soft)",
    borderRadius: "var(--radius-sm)",
  },
  ".cm-searchMatch-selected": {
    backgroundColor: "var(--warning-soft)",
    outline: "1px solid var(--warning)",
  },
  ".cm-selectionMatch": { backgroundColor: "var(--accent-soft)" },

  // Matching-bracket emphasis, kept subtle.
  ".cm-matchingBracket, .cm-nonmatchingBracket": {
    backgroundColor: "var(--accent-soft)",
    outline: "none",
  },

  // [[wiki-links]] read as links: the link colour (not the violet accent the
  // rest of the editor uses) and an underline that firms up on hover. In the
  // body face even inside inline code, so a link never passes for code.
  ".cm-wikilink": {
    color: "var(--link)",
    cursor: "pointer",
    fontFamily: "var(--editor-font-family, var(--font-body))",
    backgroundColor: "transparent",
    textDecoration: "underline",
    textDecorationThickness: "1px",
    textUnderlineOffset: "3px",
    textDecorationColor: "color-mix(in srgb, var(--link) 45%, transparent)",
    transition: "text-decoration-color var(--t-fast) var(--ease)",
  },
  ".cm-wikilink:hover": {
    textDecorationColor: "var(--link)",
  },
  // A link to a note that does not exist: greyed out, and inert to the mouse
  // (a click places the caret; it never creates the note). `--text-tertiary`
  // rather than `--text-faint`, because this is prose to read, not a marker —
  // and it is the tier the dark palette pins above 4.5:1 (theme.test.ts).
  ".cm-wikilink.cm-wikilink-unresolved": {
    color: "var(--text-tertiary)",
    cursor: "default",
  },
  ".cm-wikilink.cm-wikilink-unresolved:hover": {
    backgroundColor: "transparent",
    textDecoration: "none",
  },

  // Live-preview decorations (added by ./livePreview).
  // The • that replaces a `-`/`*`/`+` list marker.
  // The BulletWidget stands in for a `ListMark`, so it belongs to the faint
  // marker tier, not the accent.
  ".cm-bullet": {
    color: "var(--text-faint)",
  },
  // Markdown links: the visible text, underlined + clickable (URL is hidden).
  ".cm-md-link": {
    color: "var(--link)",
    textDecoration: "underline",
    textUnderlineOffset: "2px",
    cursor: "pointer",
  },
  // Embedded HTML rendered inline (rendered, never run) — flows with the prose
  // rather than sitting in a box, so a note reads as one document.
  // (The inline inset comes from the shared `.cm-block-inset` class below —
  // `paddingBlock` only, so the two do not fight.)
  // Block widget: vertical spacing as PADDING (see `.cm-note-title`).
  // `contain: paint` as for diagrams below: nothing in it draws outside its box.
  ".cm-md-html": {
    paddingBlock: "var(--sp-3)",
    contain: "paint",
  },
  ".cm-md-html img": {
    maxWidth: "100%",
    height: "auto",
    borderRadius: "var(--radius-sm)",
  },
  // ```mermaid fences drawn as diagrams off the active line (./mermaid).
  // Block widget: vertical spacing as PADDING, like `.cm-md-html` — CM6
  // measures a block widget with getBoundingClientRect, which does not see
  // margins. The horizontal inset comes from `.cm-block-inset`.
  ".cm-md-mermaid": {
    paddingBlock: "var(--sp-3)",
    display: "block",
    textAlign: "center",
    overflowX: "auto",
    /**
     * Load-bearing, not cosmetic. `contain: paint` makes this host the
     * containing block for any `position: fixed`/`absolute` descendant, so CSS
     * that reached the diagram's `<style>` through a `%%{init: {themeCSS}}%%`
     * directive — in a synced vault, a teammate's CSS — cannot build a
     * full-window overlay. The other half of that defence is the `secure` list
     * in mermaid/renderer.ts. Do not remove either as "dead config".
     */
    contain: "paint",
  },
  ".cm-md-mermaid svg": {
    maxWidth: "100%",
    height: "auto",
  },
  // A re-render is in flight: dim the PREVIOUS diagram rather than dropping it,
  // so a half-typed edit (or a teammate typing in the block) never blanks.
  ".cm-md-mermaid[data-pending] svg": {
    opacity: "0.6",
    transition: "opacity var(--t-fast) var(--ease)",
  },
  ".cm-md-mermaid-placeholder": {
    color: "var(--text-tertiary)",
    fontSize: "var(--fs-sm)",
  },
  // "Diagram error: …" — the quiet hint voice, under the last good render.
  ".cm-md-mermaid-error": {
    marginTop: "var(--sp-1)",
    paddingLeft: "var(--sp-2)",
    borderLeft: "3px solid var(--border)",
    textAlign: "left",
    color: "var(--text-tertiary)",
    fontSize: "var(--fs-xs)",
  },
  // Markdown `![alt](src)` images rendered inline.
  ".cm-md-img": {
    maxWidth: "100%",
    height: "auto",
    borderRadius: "var(--radius-sm)",
    verticalAlign: "bottom",
  },
  // Editable notes wrap the image so a corner handle can resize it (#244). An
  // explicit `|width` sets the img's own width; `max-width: 100%` still caps it.
  ".cm-md-img-wrap": {
    position: "relative",
    display: "inline-block",
    maxWidth: "100%",
    verticalAlign: "bottom",
    lineHeight: "0",
  },
  // A missing image (a teammate's paste still downloading) holds its place
  // with a quiet box instead of a broken-image glyph.
  ".cm-md-img-pending": {
    display: "inline-block",
    padding: "var(--sp-4) var(--sp-5)",
    border: "1px dashed var(--border)",
    borderRadius: "var(--radius-sm)",
    color: "var(--text-tertiary)",
    fontSize: "0.9em",
    lineHeight: "1.4",
  },
  ".cm-md-img-wrap.is-pending .cm-md-img-handle": {
    display: "none",
  },
  ".cm-md-img-handle": {
    position: "absolute",
    right: "2px",
    bottom: "2px",
    width: "12px",
    height: "12px",
    borderRight: "2px solid var(--accent)",
    borderBottom: "2px solid var(--accent)",
    borderBottomRightRadius: "var(--radius-sm)",
    cursor: "nwse-resize",
    opacity: "0",
    transition: "opacity 120ms ease",
    touchAction: "none",
  },
  ".cm-md-img-wrap:hover .cm-md-img-handle, .cm-md-img-resizing .cm-md-img-handle": {
    opacity: "1",
  },
  ".cm-md-img-resizing .cm-md-img": {
    outline: "1px solid var(--accent)",
  },
  // Markdown `![alt](src.pdf)` embeds rendered as an inline preview block.
  ".cm-md-pdf": {
    display: "block",
    margin: "var(--sp-3) 0",
    // A page shown whole: as tall as the window allows (less the app's top
    // bar and some air), never shorter than the old fixed 480px.
    height: "max(480px, calc(100vh - 160px))",
    maxWidth: "100%",
    borderRadius: "var(--radius-sm)",
    border: "1px solid var(--border)",
    overflow: "hidden",
    background: "var(--bg-subtle)",
  },
  ".cm-md-pdf-frame": {
    width: "100%",
    height: "100%",
    border: "0",
    display: "block",
  },
  // Markdown `![alt](src.mp4)` / `![alt](src.mp3)` embeds rendered as players.
  // Inline replace widgets like `.cm-md-pdf`: `display: block` makes them READ
  // as a block without being a block decoration, so they keep the `.cm-line`
  // horizontal inset and must NOT carry `.cm-block-inset` (which would add it
  // twice). Vertical spacing is PADDING, never margin — CM6 measures a widget
  // with getBoundingClientRect, which does not see margins (see `.cm-md-html`).
  ".cm-md-video": {
    display: "block",
    paddingBlock: "var(--sp-3)",
    maxWidth: "100%",
    maxHeight: "480px",
    borderRadius: "var(--radius-sm)",
    background: "var(--bg-subtle)",
  },
  ".cm-md-audio": {
    display: "block",
    paddingBlock: "var(--sp-2)",
    width: "100%",
  },
  // Linux only (#424): a file over the in-memory playback cap shows this line
  // where its player would be.
  ".cm-md-media-unavailable": {
    display: "block",
    paddingBlock: "var(--sp-2)",
    color: "var(--text-secondary)",
    fontSize: "0.9em",
  },
  // `![alt](src.csv)` embeds rendered as a glance-sized table. Containment for
  // the same reason `.cm-md-table` has it: without it a wide table's natural
  // width propagates into `.cm-content` and widens the whole sheet instead of
  // scrolling here.
  ".cm-md-csv": {
    display: "block",
    paddingBlock: "var(--sp-3)",
    overflowX: "auto",
    contain: "inline-size",
  },
  ".cm-md-csv table": {
    borderCollapse: "collapse",
    width: "max-content",
    fontSize: "0.95em",
  },
  ".cm-md-csv th, .cm-md-csv td": {
    border: "1px solid var(--border)",
    padding: "var(--sp-1) var(--sp-2)",
    textAlign: "left",
  },
  ".cm-md-csv th": {
    fontWeight: "600",
    background: "var(--bg-subtle)",
  },
  // "Showing the first N rows…" / the pre-load file name — the quiet hint voice.
  ".cm-md-csv-note": {
    color: "var(--text-tertiary)",
    fontSize: "var(--fs-xs)",
    paddingTop: "var(--sp-1)",
  },
  // The fallback for an `![]()` nothing can draw: a named, clickable chip that
  // opens the pane viewer. Inline (it can sit mid-sentence), so no `display:
  // block` here — and no inset class, like every other inline widget.
  ".cm-md-file-chip": {
    display: "inline-flex",
    alignItems: "baseline",
    gap: "var(--sp-2)",
    padding: "var(--sp-1) var(--sp-2)",
    borderRadius: "var(--radius-sm)",
    border: "1px solid var(--border)",
    background: "var(--bg-subtle)",
    cursor: "pointer",
    fontSize: "0.95em",
    verticalAlign: "baseline",
  },
  ".cm-md-file-chip:hover": {
    borderColor: "var(--border-strong, var(--border))",
  },
  ".cm-md-file-chip-size": {
    color: "var(--text-tertiary)",
    fontSize: "var(--fs-xs)",
  },
  // The file the note points at is not on this disk (yet — an attachment can
  // still be downloading). Say so rather than showing a blank size.
  ".cm-md-file-chip.is-missing": {
    color: "var(--text-tertiary)",
  },
  ".cm-md-html :first-child": { marginTop: "0" },
  ".cm-md-html :last-child": { marginBottom: "0" },
  // A `<!DOCTYPE>`/comment-only block sanitizes to nothing — don't leave a gap.
  ".cm-md-html:empty": { display: "none" },

  // Clickable task checkboxes (added by ./tasks) for `- [ ]` items.
  ".cm-task-checkbox": {
    cursor: "pointer",
    width: "1em",
    height: "1em",
    margin: "0 0.4em 0 0",
    verticalAlign: "-0.1em",
    accentColor: "var(--accent)",
  },

  // GFM tables rendered off the active line (added by ./livePreview).
  ".cm-md-table": {
    paddingBlock: "var(--sp-3)", // padding, not margin — measured height
    overflowX: "auto",
    // Without inline-size containment the table's natural width propagates
    // into `.cm-content`'s intrinsic size (it's a flex item that sizes from
    // its contents), widening the WHOLE sheet past the window — the prose
    // shifts and clips instead of just this wrapper scrolling. Containment
    // keeps the overflow here, where the scrollbar is.
    contain: "inline-size",
  },
  ".cm-md-table table": {
    borderCollapse: "collapse",
    // Natural column widths, uncapped: a wide table overflows into the
    // wrapper's horizontal scroll instead of squeezing its columns to fit.
    // (An earlier `max-width: 100%` here compressed every column toward its
    // minimum before overflowing — the exact crushing this exists to avoid.)
    width: "max-content",
    fontSize: "0.95em",
  },
  // The block inside each cell (see TableWidget). Its max-width is what bounds
  // a column's natural size: long prose wraps at a readable measure, short
  // columns stay as wide as their content — nothing is squeezed below it.
  // `display: block` is load-bearing twice over: `max-width` does nothing on an
  // inline box, and an empty cell needs a box to give a height to.
  ".cm-md-table .cm-md-cell": {
    display: "block",
    maxWidth: "42ch",
    minHeight: "1.6em",
  },
  // A just-added row or column is all empty cells. Without a line box they
  // collapse to a few pixels and the new row looks like a hairline until you
  // click it, so an empty cell carries a zero-width space.
  ".cm-md-table .cm-md-cell-content:empty::before": {
    content: '"\\200B"',
  },
  // A visible (non-overlay) scrollbar, so a table that CAN scroll shows it.
  ".cm-md-table::-webkit-scrollbar": {
    height: "8px",
  },
  ".cm-md-table::-webkit-scrollbar-thumb": {
    backgroundColor: "var(--border)",
    borderRadius: "4px",
  },
  ".cm-md-table::-webkit-scrollbar-track": {
    background: "transparent",
  },
  ".cm-md-table th, .cm-md-table td": {
    border: "1px solid var(--border)",
    padding: "var(--sp-1) var(--sp-3)",
    textAlign: "left",
    // A cell is a click target for editing, and the anchor its column's hover
    // `+` is positioned against.
    position: "relative",
    cursor: "text",
    // Undo the editor's inherited `.cm-lineWrapping` (overflow-wrap: anywhere,
    // word-break: break-word, white-space: break-spaces): those shrink a
    // cell's min-content width to a single character, which is what let the
    // layout crush columns and stack headers letter-by-letter.
    whiteSpace: "normal",
    overflowWrap: "normal",
    wordBreak: "normal",
  },
  // A soft sage header, the same green family as the Synced pill.
  ".cm-md-table th": {
    backgroundColor: "var(--success-soft)",
    fontWeight: "700",
  },

  // ---- The editable table (./table/TableWidget) ----
  // The widget's own container inside the scrolling `.cm-md-table` host: the
  // table and its column bar in one row, the row bar underneath.
  //
  // `user-select: none` is what makes a document selection ACROSS the table
  // read as one thing. Without it the browser paints its own native
  // `::selection` blue inside every cell, on top of CodeMirror's accent wash —
  // two highlights in two colours over one block. The wash itself still covers
  // the table: `.cm-selectionLayer` sits at `z-index: 1` and nothing here
  // raises the table above it (position: relative with `z-index: auto` paints
  // below it, and `contain: inline-size` on the host is not a stacking
  // context). The cell input opts back in — you must be able to select text you
  // are editing.
  ".cm-md-table-wrap": {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    width: "max-content",
    minWidth: "100%",
    userSelect: "none",
    WebkitUserSelect: "none",
  },
  ".cm-md-table-row": {
    display: "flex",
    alignItems: "stretch",
  },
  // The open cell: a quiet ring drawn INSIDE the cell, so the table's own grid
  // lines never move by a pixel when a cell is being edited.
  // A dragged or shift-clicked block of cells: the editor's selection wash.
  ".cm-md-table .cm-md-cell-selected": {
    backgroundColor: "var(--editor-selection-bg)",
  },
  ".cm-md-table-wrap:focus": { outline: "none" },
  ".cm-md-table .cm-md-cell-open": {
    backgroundColor: "var(--bg-subtle)",
    boxShadow: "inset 0 0 0 2px var(--accent)",
  },
  // The input has to read as the cell's text, not as a form control: same font,
  // no chrome, no background. The ring above is the only focus signal.
  ".cm-md-table .cm-md-cell-input": {
    display: "block",
    width: "100%",
    minWidth: "8ch",
    boxSizing: "border-box",
    margin: "0",
    padding: "0",
    border: "none",
    outline: "none",
    background: "transparent",
    color: "var(--text-primary)",
    font: "inherit",
    textAlign: "inherit",
    userSelect: "text",
    WebkitUserSelect: "text",
  },
  ".cm-md-table .cm-md-cell-content code": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.9em",
    padding: "0.1em 0.3em",
    borderRadius: "var(--radius-sm)",
    backgroundColor: "var(--success-soft)",
  },
  ".cm-md-table .cm-md-cell-content .cm-md-link, .cm-md-table .cm-md-cell-content .cm-wikilink":
    {
      cursor: "pointer",
    },
  // The two add bars: one down the RIGHT edge of the table (a new column, the
  // table's exact height), one UNDER it (a new row, the table's exact width —
  // `100%` of the wrap minus the column bar, not the width of the editor). Both
  // are in flow, so they take their own space; a margin here would be invisible
  // to CM6, which measures a block widget with getBoundingClientRect.
  ".cm-md-table .cm-md-add-col, .cm-md-table .cm-md-add-row": {
    padding: "0",
    border: "none",
    borderRadius: "var(--radius-sm)",
    background: "transparent",
    color: "var(--text-tertiary)",
    fontSize: "var(--fs-md)",
    lineHeight: "1",
    cursor: "pointer",
    opacity: "0",
    transition: "opacity var(--t-fast) var(--ease), background var(--t-fast) var(--ease)",
  },
  ".cm-md-table .cm-md-add-col": {
    width: "22px",
    flex: "0 0 22px",
  },
  ".cm-md-table .cm-md-add-row": {
    height: "22px",
    width: "calc(100% - 22px)",
  },
  // Faint until the pointer is over the table (or the bar itself has focus),
  // then plainly there.
  ".cm-md-table-wrap:hover .cm-md-add-col, .cm-md-table-wrap:hover .cm-md-add-row, .cm-md-table .cm-md-add-col:focus-visible, .cm-md-table .cm-md-add-row:focus-visible":
    {
      opacity: "1",
    },
  ".cm-md-table .cm-md-add-col:hover, .cm-md-table .cm-md-add-row:hover": {
    opacity: "1",
    color: "var(--accent)",
    backgroundColor: "var(--accent-soft)",
  },

  // "Changed by someone else while you were typing." — the same hint the
  // Properties panel shows, in the same voice.
  ".cm-md-table .cm-md-table-note": {
    margin: "var(--sp-1) 0 0",
    fontSize: "var(--fs-xs)",
    color: "var(--text-tertiary)",
  },

  // Block replace widgets (tables, embedded HTML) are direct children of
  // `.cm-content`, siblings of `.cm-line`, so they never get the line inset.
  // This hands them the same one. `margin`, not `padding`: the table wrapper is
  // its own scroll container and padding would scroll away with the content
  // instead of holding the column. See BLOCK_INSET_CLASS in livePreview.ts.
  ".cm-block-inset": {
    marginInline: "var(--editor-pad-x)",
  },

  // Block-level markdown decorations (added by ./blocks): blockquote bar,
  // fenced-code well, horizontal rule. All three are LINE classes, and a line
  // box now spans the full sheet — so a border or a background on the line
  // itself would reach the window edges. Each is re-cut to paint inside the
  // prose column only.
  ".cm-blockquote": {
    position: "relative",
    // The base inset plus the quote's own indent.
    paddingLeft: "calc(var(--editor-pad-x) + var(--sp-4))",
    color: "var(--text-secondary)",
  },
  // The bar, drawn at the prose left edge. `border-left` would sit at the window
  // edge now that the line box is full width. `z-index: -1` keeps it under the
  // text and the selection layer; `.cm-scroller` is the stacking context, so it
  // cannot escape the sheet.
  ".cm-blockquote::before": {
    content: '""',
    position: "absolute",
    zIndex: "-1",
    top: "0",
    bottom: "0",
    left: "var(--editor-pad-x)",
    width: "3px",
    backgroundColor: "var(--accent-soft-hover)",
  },
  // A filled well, clipped to the text column. The side hairlines and corner
  // radii are dropped deliberately: a border on a full-width line box lands at
  // the window edge, and `background-clip` cannot carry borders with it. (The
  // `.cm-codeblock-open/-close` classes blocks.ts still emits now style
  // nothing.)
  ".cm-codeblock": {
    backgroundColor: "var(--bg-subtle)",
    backgroundClip: "content-box",
  },
  ".cm-hr": { position: "relative" },
  // The hairline, inset to the prose column (an `inset` box-shadow would follow
  // the full-width line box).
  ".cm-hr::after": {
    content: '""',
    position: "absolute",
    left: "var(--editor-pad-x)",
    right: "var(--editor-pad-x)",
    bottom: "0",
    height: "1px",
    backgroundColor: "var(--border)",
  },

  // ---- Code fences (see lib/editor/codeFence.ts) --------------------------
  //
  // Pinned to the right edge of the prose column, on the opening fence line.
  // Invisible until you go near the block, so a note full of code does not read
  // as a page full of buttons.
  ".cm-fence-copy": {
    position: "absolute",
    right: "var(--editor-pad-x)",
    top: "0",
    border: "0",
    borderRadius: "var(--radius-sm)",
    background: "var(--bg-surface)",
    padding: "0 var(--sp-2)",
    cursor: "pointer",
    fontFamily: "var(--font-body)",
    fontSize: "var(--fs-sm)",
    color: "var(--text-tertiary)",
    opacity: "0",
    transition: "opacity var(--t-fast) var(--ease)",
  },
  ".cm-codeblock:hover .cm-fence-copy, .cm-fence-copy:focus-visible": {
    opacity: "1",
  },
  ".cm-fence-copy:hover": { color: "var(--text-primary)" },

  // ---- Callouts (see lib/editor/ofm/callout.ts) ---------------------------
  //
  // A callout IS a blockquote, so it inherits `.cm-blockquote`'s indent and its
  // `::before` bar and only re-colours them. `--callout-color` is set per family
  // by the attribute selectors below — one variable, so a new family is one
  // line and can never drift away from the theme's semantic tokens.
  ".cm-blockquote.cm-callout": {
    "--callout-color": "var(--accent)",
    color: "var(--text-primary)",
    background:
      "color-mix(in srgb, var(--callout-color) var(--callout-tint), transparent)",
    backgroundClip: "content-box",
  },
  ".cm-callout::before": { backgroundColor: "var(--callout-color)" },
  '.cm-callout[data-callout="tip"]': { "--callout-color": "var(--success)" },
  '.cm-callout[data-callout="warning"]': { "--callout-color": "var(--warning)" },
  '.cm-callout[data-callout="danger"]': { "--callout-color": "var(--danger)" },
  '.cm-callout[data-callout="quote"]': { "--callout-color": "var(--text-secondary)" },
  // The title line reads as a heading for the block.
  ".cm-callout-title": { fontWeight: "650" },
  ".cm-callout-icon": {
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--sp-2)",
    marginRight: "var(--sp-2)",
    color: "var(--callout-color)",
    verticalAlign: "-0.2em",
  },
  ".cm-callout-label": {
    fontWeight: "650",
    color: "var(--callout-color)",
  },

  // ---- #tags (see lib/editor/ofm/hashtag.ts) ------------------------------
  //
  // Always a pill, never folded away: a tag is a thing you read and (soon)
  // click, not a marker that gets out of the way.
  ".cm-hashtag": {
    backgroundColor: "var(--accent-soft)",
    borderRadius: "var(--radius-pill)",
    padding: "0.05em 0.45em",
    // Negative margin so the pill's padding does not push the prose apart.
    margin: "0 -0.1em",
  },

  // ---- Comments (#391, see lib/editor/comments.ts) -------------------------
  //
  // A warm yellow note around `%%Name: text%%` (`--comment-*` in tokens.css),
  // like a sticky note on the page: nothing else in a note is yellow, so it
  // reads as a comment, never a link or a tag. The text is upright and full
  // strength inside it (the faint italic of `tags.comment` was hard to read),
  // the author's name bold and darker, after their face (`comments.ts`).
  ".cm-ofm-comment": {
    backgroundColor: "var(--comment-bg)",
    borderRadius: "6px",
    padding: "0.1em 0.4em",
    WebkitBoxDecorationBreak: "clone",
    boxDecorationBreak: "clone",
  },
  ".cm-ofm-comment, .cm-ofm-comment *": {
    color: "var(--comment-fg)",
    fontStyle: "normal",
  },
  ".cm-ofm-comment .cm-ofm-comment-author, .cm-ofm-comment-author": {
    fontWeight: "650",
    color: "var(--comment-author)",
  },
  // The face, centred on the name's capital letters. Its picture is placed
  // absolutely, so the box has nothing in the line and sits on the text by its
  // own bottom edge whatever it holds (a flex box sat by its logo's bottom,
  // a fifth of a letter lower than a person's face). -0.21em centres a 1.2em
  // circle on the capitals (measured in WebKit).
  ".cm-comment-face": {
    display: "inline-block",
    position: "relative",
    width: "1.2em",
    height: "1.2em",
    borderRadius: "50%",
    overflow: "hidden",
    verticalAlign: "-0.21em",
    marginRight: "0.3em",
  },
  ".cm-comment-face svg, .cm-comment-face img": {
    position: "absolute",
    left: "0",
    top: "0",
    width: "100%",
    height: "100%",
    objectFit: "cover",
  },
  ".cm-comment-face.is-tool": {
    backgroundColor: "var(--bg-surface)",
    boxShadow: "inset 0 0 0 1px var(--comment-face-ring)",
  },
  ".cm-comment-face.is-tool img": {
    left: "16%",
    top: "16%",
    width: "68%",
    height: "68%",
    objectFit: "contain",
  },

  // ---- Folding (see lib/editor/folding.ts) ----
  //
  // The chevron is pulled OUT of the prose column with a transform rather than
  // given a gutter, so the text never shifts sideways when a note gains or
  // loses a foldable heading. `.cm-line` is already `position: relative`, which
  // makes each line its own positioning context.
  ".cm-foldChevron": {
    position: "absolute",
    transform: "translateX(calc(-1 * var(--editor-fold-gutter)))",
    width: "var(--editor-fold-gutter)",
    height: "1.2em",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    color: "var(--text-faint)",
    opacity: "0",
    cursor: "pointer",
    userSelect: "none",
    transition: "opacity var(--t-fast) var(--ease)",
  },
  ".cm-foldChevron svg": { width: "13px", height: "13px" },
  // Only on hover — until something IS folded, when the chevron is the only
  // sign of what is missing and must stay visible.
  ".cm-line:hover .cm-foldChevron, .cm-foldChevron[data-folded='true']": {
    opacity: "1",
  },
  ".cm-foldChevron:hover": { color: "var(--text-secondary)" },
  ".cm-foldPlaceholder": {
    background: "var(--accent-soft)",
    color: "var(--text-secondary)",
    border: "none",
    borderRadius: "var(--radius-pill)",
    padding: "0 0.55em",
    margin: "0 0.25em",
    fontSize: "0.85em",
    cursor: "pointer",
  },

  // ---- Indentation guides (see lib/editor/indentGuides.ts) ----
  //
  // One gradient per line, `--indent-depth` steps wide, inset by the same
  // `--editor-pad-x` the text uses. `--indent-guide-step` is measured at
  // runtime by the probe in that module — the editor is set in a proportional
  // font, so no static unit (`ch` least of all) matches a rendered space.
  ".cm-indent-guides::before": {
    content: '""',
    position: "absolute",
    top: "0",
    bottom: "0",
    left: "var(--editor-pad-x)",
    width: "calc(var(--indent-depth, 0) * var(--indent-guide-step, 0px))",
    backgroundImage:
      "repeating-linear-gradient(to right, var(--indent-guide) 0 1px, transparent 1px var(--indent-guide-step, 1px))",
    pointerEvents: "none",
  },

  // The `›` a `[[Note#Heading]]` shows in place of its `#`.
  ".cm-wikilink-sep": {
    color: "var(--text-faint)",
    padding: "0 0.15em",
  },

  // ---- YAML frontmatter (see lib/editor/frontmatter.ts) ----
  //
  // Rendered as compact dimmed source. The descendant selector is load-bearing:
  // with no frontmatter parser, lezer still reads `key: v\n---` as a
  // SetextHeading2, so the syntax highlighter puts a heading class on the spans
  // inside. `.cm-frontmatter span` is one class more specific than a
  // HighlightStyle rule, so it wins deterministically rather than by module
  // order.
  //
  // NOTE: no horizontal padding here, ever. drawSelection derives every
  // selection rect from the FIRST `.cm-line`'s padding, so a line class that
  // changes it shifts the whole document's selection geometry.
  ".cm-frontmatter": {
    backgroundColor: "var(--bg-subtle)",
    backgroundClip: "content-box",
    lineHeight: "1.5",
  },
  ".cm-frontmatter span": {
    fontFamily: "var(--font-mono)",
    fontSize: "var(--fs-sm)",
    fontWeight: "400",
    color: "var(--text-secondary)",
  },
  ".cm-frontmatter-fence span": {
    color: "var(--text-tertiary)",
  },

  // ---- The note header: inline title + Properties panel -------------------
  //
  // Both are block widgets inside `.cm-content`, so they are siblings of
  // `.cm-line` and get the prose column's left edge from `cm-block-inset`
  // (see noteHeader.ts). The title's left edge being pixel-identical to the
  // body's is the single most visible way to get this feature wrong.
  // PADDING, never margin, on every block widget host: CodeMirror measures a
  // block's height with getBoundingClientRect(), which excludes margins, so a
  // margin here left the height map 16px short of the real layout and every
  // click below the title landed one line too low (a same-line drag then
  // "selected" into the next line as well).
  ".cm-note-title": {
    paddingBottom: "var(--inline-title-gap)",
  },
  ".inline-title-wrap": {
    // Positioned so the remote title carets can sit on the input's offsets.
    position: "relative",
    display: "flex",
    flexDirection: "column",
    // Room between the title and the Add tags / property / date row below it.
    gap: "10px",
  },
  // A real <input>, not a contenteditable: typing into one emits no
  // MutationRecord, so CodeMirror's DOMObserver never flushes the widget out
  // from under the caret. Styled to be indistinguishable from an H1.
  ".inline-title-input": {
    width: "100%",
    border: "0",
    outline: "none",
    padding: "0",
    background: "transparent",
    fontFamily: "var(--inline-title-family)",
    fontSize: "var(--inline-title-size)",
    fontWeight: "var(--inline-title-weight)",
    lineHeight: "var(--lh-tight)",
    color: "var(--inline-title-color)",
  },
  // Teammates' carets in the title (see InlineTitle). Children reuse the body's
  // `.cm-remoteCaret` styles and are placed with `transform`, like the layer's.
  ".inline-title-carets": {
    position: "absolute",
    top: "0",
    left: "0",
    width: "0",
    height: "0",
    pointerEvents: "none",
  },
  ".inline-title-input::placeholder": {
    color: "var(--inline-title-placeholder)",
  },
  ".inline-title-warning": {
    margin: "0",
    fontSize: "var(--fs-sm)",
    color: "var(--danger)",
  },
  // A note with no properties: Add tags · Add property · Add date, always
  // visible but quiet (it used to be invisible until hovered).
  ".inline-title-adds": {
    display: "flex",
    flexWrap: "wrap",
    gap: "6px",
    alignSelf: "flex-start",
  },
  ".inline-title-add": {
    display: "inline-flex",
    alignItems: "center",
    gap: "5px",
    height: "24px",
    padding: "0 8px",
    border: "0",
    borderRadius: "7px",
    // White at rest, the lavender fill on hover (decided 2026-12-19; it was
    // the other way round).
    background: "var(--bg-hover)",
    cursor: "pointer",
    fontSize: "12px",
    color: "var(--text-primary)",
    transition: "background 120ms ease, color 120ms ease",
  },
  ".inline-title-add svg": { width: "12px", height: "12px", flex: "none" },
  ".inline-title-add:hover, .inline-title-add:focus-visible": {
    background: "var(--bg-subtle)",
    color: "var(--text-primary)",
  },

  // Same rule as `.cm-note-title`: padding only, no vertical margin. The gap
  // between the rule and the body comes from the first body line's own box.
  ".cm-note-properties": {
    paddingBottom: "var(--sp-3)",
    borderBottom: "1px solid var(--border)",
  },
  // Exactly one empty line (`BodyGapWidget` in noteHeader.ts).
  ".cm-note-body-gap": { height: "calc(var(--lh-body) * 1em)" },
  ".prop-row": {
    display: "flex",
    alignItems: "center",
    gap: "var(--sp-2)",
    minHeight: "28px",
  },
  ".prop-type-trigger": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "24px",
    height: "24px",
    flex: "0 0 auto",
    border: "0",
    borderRadius: "var(--radius-sm)",
    background: "transparent",
    color: "var(--text-tertiary)",
    cursor: "pointer",
  },
  ".prop-type-trigger:hover:not(:disabled)": {
    backgroundColor: "var(--bg-subtle)",
    color: "var(--text-secondary)",
  },
  ".prop-name": {
    flex: "0 0 auto",
    width: "9rem",
    border: "0",
    outline: "none",
    background: "transparent",
    padding: "var(--sp-1)",
    borderRadius: "var(--radius-sm)",
    fontFamily: "var(--font-body)",
    fontSize: "var(--fs-sm)",
    color: "var(--text-secondary)",
  },
  ".prop-value": {
    flex: "1 1 auto",
    minWidth: "0",
  },
  ".prop-input, .prop-chip-input": {
    width: "100%",
    border: "0",
    outline: "none",
    background: "transparent",
    padding: "var(--sp-1)",
    borderRadius: "var(--radius-sm)",
    fontFamily: "var(--font-body)",
    fontSize: "var(--fs-sm)",
    color: "var(--text-primary)",
  },
  // Empty fields say they take input (placeholder), and every field shows a
  // soft hover fill so it reads as clickable before you click it.
  ".prop-input::placeholder, .prop-chip-input::placeholder": {
    color: "var(--text-tertiary)",
  },
  ".prop-row:not(.is-readonly) .prop-input:hover, .prop-row:not(.is-readonly) .prop-chips:hover": {
    background: "var(--bg-hover)",
    borderRadius: "var(--radius-sm)",
  },
  ".prop-name:hover:not(:read-only), .prop-input:hover:not(:read-only)": {
    backgroundColor: "var(--bg-subtle)",
  },
  ".prop-name:focus, .prop-input:focus, .prop-chip-input:focus": {
    backgroundColor: "var(--bg-subtle)",
  },
  ".prop-chips": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "var(--sp-1)",
  },
  ".prop-chip": {
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--sp-1)",
    padding: "1px var(--sp-2)",
    borderRadius: "var(--radius-sm)",
    backgroundColor: "var(--accent-soft)",
    fontSize: "var(--fs-sm)",
    color: "var(--text-primary)",
  },
  ".prop-chip button": {
    border: "0",
    background: "transparent",
    padding: "0",
    cursor: "pointer",
    color: "var(--text-tertiary)",
    lineHeight: "1",
  },
  ".prop-chip-input": { width: "6rem", flex: "1 1 6rem" },
  // View-only rows: plain text in the same box metrics as the inputs, so a
  // note going read-only while open does not shift the layout.
  ".prop-row.is-readonly .prop-type-trigger": { cursor: "default" },
  ".prop-static-name": { display: "inline-block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  ".prop-static-text, .prop-static-empty, .prop-static-checkbox": {
    display: "inline-block",
    padding: "var(--sp-1)",
    fontFamily: "var(--font-body)",
    fontSize: "var(--fs-sm)",
    color: "var(--text-primary)",
    overflowWrap: "anywhere",
  },
  ".prop-static-empty": { color: "var(--text-tertiary)" },
  ".prop-remove": {
    flex: "0 0 auto",
    border: "0",
    background: "transparent",
    cursor: "pointer",
    color: "var(--text-tertiary)",
    opacity: "0",
    padding: "0 var(--sp-1)",
  },
  ".prop-row:hover .prop-remove, .prop-remove:focus-visible": { opacity: "1" },
  ".prop-note": {
    margin: "0",
    fontSize: "var(--fs-sm)",
    color: "var(--text-tertiary)",
  },
  ".prop-add": {
    border: "0",
    background: "transparent",
    padding: "var(--sp-1)",
    cursor: "pointer",
    fontSize: "var(--fs-sm)",
    color: "var(--text-tertiary)",
  },
  ".prop-add:hover": { color: "var(--text-secondary)" },

  // YAML we refuse to rewrite: a banner, and the source left editable beneath.
  // A block widget host, so the gap below it is a transparent border (counted
  // by getBoundingClientRect), not a margin (which is not — see `.cm-note-title`).
  ".cm-fm-banner": {
    borderBottom: "var(--sp-2) solid transparent",
    backgroundClip: "padding-box",
    padding: "var(--sp-2) var(--sp-3)",
    borderRadius: "var(--radius-sm)",
    backgroundColor: "var(--bg-subtle)",
    fontSize: "var(--fs-sm)",
    color: "var(--text-secondary)",
  },
  ".cm-fm-invalid": {
    backgroundColor: "var(--bg-subtle)",
    backgroundClip: "content-box",
  },

  // Autocomplete: a floating surface card with an accent-soft active row.
  ".cm-tooltip": {
    border: "none",
    backgroundColor: "transparent",
  },
  ".cm-tooltip.cm-tooltip-autocomplete": {
    backgroundColor: "var(--bg-app)",
    border: "1px solid var(--border)",
    borderRadius: "var(--radius-md)",
    boxShadow: "var(--shadow-lg)",
    overflow: "hidden",
    padding: "var(--sp-1)",
  },
  ".cm-tooltip-autocomplete > ul": {
    fontFamily: "var(--font-body)",
    fontSize: "var(--fs-md)",
    maxHeight: "18em",
  },
  ".cm-tooltip-autocomplete > ul > li": {
    padding: "var(--sp-1) var(--sp-3)",
    borderRadius: "var(--radius-sm)",
    color: "var(--text-primary)",
    lineHeight: "1.8",
  },
  // The highlighted suggestion is the app's active row: white with the soft
  // hairline, never the light purple (2026-12-18).
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--bg-hover)",
    boxShadow: "var(--hover-ring, none)",
    color: "var(--text-primary)",
  },
  ".cm-completionLabel": { color: "inherit" },
  ".cm-completionDetail": {
    color: "var(--text-tertiary)",
    fontStyle: "normal",
    marginLeft: "var(--sp-2)",
    fontSize: "var(--fs-sm)",
  },
};

export const editorTheme = EditorView.theme(editorThemeSpec);

// Exported for the same reason as `editorThemeSpec`: a `HighlightStyle` does not
// expose the specs it was built from, and the absence of a `t.list` rule below is
// a regression guard worth asserting.
export const markdownHighlightSpec = [
    {
      tag: t.heading1,
      fontFamily: "var(--font-display)",
      fontSize: "1.55em",
      fontWeight: "600",
      lineHeight: "var(--lh-tight)",
      color: "var(--text-primary)",
    },
    {
      tag: t.heading2,
      fontFamily: "var(--font-display)",
      fontSize: "1.3em",
      fontWeight: "600",
      lineHeight: "var(--lh-tight)",
      color: "var(--text-primary)",
    },
    {
      tag: t.heading3,
      fontFamily: "var(--font-display)",
      fontSize: "1.1em",
      fontWeight: "600",
      color: "var(--text-primary)",
    },
    {
      tag: [t.heading4, t.heading5, t.heading6],
      fontFamily: "var(--font-display)",
      fontWeight: "650",
      color: "var(--text-primary)",
    },
    { tag: t.strong, fontWeight: "600", color: "var(--text-primary)" },
    { tag: t.emphasis, fontStyle: "italic", color: "var(--text-primary)" },
    { tag: t.strikethrough, textDecoration: "line-through", color: "var(--text-tertiary)" },
    { tag: [t.link, t.url], color: "var(--link)", textDecoration: "underline", textUnderlineOffset: "2px" },
    {
      tag: t.monospace,
      fontFamily: "var(--font-mono)",
      fontSize: "0.9em",
      color: "var(--text-primary)",
      background: "var(--success-soft)",
      padding: "0.1em 0.35em",
      borderRadius: "var(--radius-sm)",
    },
    { tag: t.quote, color: "var(--text-secondary)", fontStyle: "italic" },
    // NO `t.list` rule, on purpose. @lezer/markdown maps
    // `"OrderedList/... BulletList/..."` to tags.list, and the `/...` inherits
    // the tag to every descendant — so colouring t.list paints the whole item's
    // TEXT, not its marker (that was the accent-purple list bug). Item text
    // inherits: plain text gets --text-primary, and a list inside a blockquote
    // correctly stays --text-secondary. The marker is t.processingInstruction
    // below. GFM `Task` is tags.list too, so task text inherits as well.
    //
    // ---- Code inside fenced blocks -------------------------------------
    //
    // Mapped onto the palette the rest of the app already uses, rather than a
    // new one: a note is prose with code in it, not an IDE. CodeMirror's
    // `defaultHighlightStyle` is deliberately never imported — it ships its own
    // hardcoded colours, which ignore our theme and read wrong in dark mode.
    //
    // These sit before the markdown marker tiers purely for readability: none
    // of these tags is an ancestor of `meta` / `processingInstruction` /
    // `contentSeparator` (in @lezer/highlight `processingInstruction` derives
    // from `meta`, not from `punctuation`), so the two groups cannot shadow
    // one another.
    { tag: t.keyword, color: "var(--accent)" },
    { tag: [t.string, t.special(t.string)], color: "var(--success)" },
    { tag: [t.number, t.bool, t.atom], color: "var(--warning)" },
    { tag: [t.typeName, t.className, t.namespace], color: "var(--text-primary)" },
    { tag: t.variableName, color: "var(--text-primary)" },
    { tag: t.function(t.variableName), color: "var(--link)" },
    { tag: [t.operator, t.punctuation], color: "var(--text-secondary)" },

    // Markdown token characters (#, *, `, >, -, etc.) on the FAINT tier — one
    // step quieter than the secondary text, so prose reads as prose and the
    // syntax recedes until the caret lands on it.
    { tag: t.meta, color: "var(--text-faint)" },
    {
      tag: [t.processingInstruction, t.contentSeparator],
      color: "var(--text-faint)",
    },
    // A fence's language word (CodeInfo) and a link's LinkLabel.
    { tag: t.labelName, color: "var(--text-faint)" },
    // Comments — `%%obsidian ones%%` and code comments alike. Visible, faint
    // and italic: a comment you cannot see is a comment you publish by mistake.
    { tag: t.comment, color: "var(--text-faint)", fontStyle: "italic" },
    // `==highlight==` — ink on the page, not UI chrome (see --highlight-bg).
    {
      tag: highlightTag,
      background: "var(--highlight-bg)",
      borderRadius: "2px",
    },
    // `#tag` — the pill's fill and padding are `.cm-hashtag` in the theme
    // above; this is the text colour inside it.
    { tag: hashtagTag, color: "var(--accent)" },
];

export const markdownHighlight = syntaxHighlighting(
  HighlightStyle.define(markdownHighlightSpec)
);
