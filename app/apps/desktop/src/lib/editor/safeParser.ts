// A grammar that gives up instead of throwing.
//
// The grammars walk nested code by recursion, so a note holding a thousand or
// more open tags or brackets in a row ran out of stack while being parsed. That
// error came out of creating the editor itself: the note could not be opened at
// all, by anyone it had reached. Colours are not worth a note, so a part that
// can't be parsed is shown as plain text.

import { Language, LanguageDescription, LanguageSupport, StreamLanguage } from "@codemirror/language";
import { type Input, NodeType, Parser, type PartialParse, Tree, type TreeFragment } from "@lezer/common";

type Ranges = readonly { from: number; to: number }[];

class GivingUpParse implements PartialParse {
  private failed = false;
  constructor(
    private readonly inner: PartialParse | null,
    private readonly ranges: Ranges,
  ) {}

  advance(): Tree | null {
    try {
      if (this.inner && !this.failed) return this.inner.advance();
    } catch {
      this.failed = true;
    }
    const end = this.stoppedAt ?? this.ranges[this.ranges.length - 1].to;
    return new Tree(NodeType.none, [], [], Math.max(0, end - this.ranges[0].from));
  }

  get parsedPos(): number {
    return this.inner ? this.inner.parsedPos : this.ranges[0].from;
  }

  stopAt(pos: number): void {
    this.inner?.stopAt(pos);
  }

  get stoppedAt(): number | null {
    return this.inner?.stoppedAt ?? null;
  }
}

class GivingUpParser extends Parser {
  constructor(private readonly inner: Parser) {
    super();
  }

  createParse(input: Input, fragments: readonly TreeFragment[], ranges: Ranges): PartialParse {
    try {
      return new GivingUpParse(this.inner.startParse(input, fragments, ranges), ranges);
    } catch {
      return new GivingUpParse(null, ranges);
    }
  }
}

/** The same language, whose parse never throws. */
export function safeLanguage(of: LanguageSupport): LanguageSupport {
  if (of.language instanceof StreamLanguage) return of; // reads line by line, no recursion
  const { data, parser, name } = of.language;
  return new LanguageSupport(new Language(data, new GivingUpParser(parser), [], name), of.support);
}

export function safeDescription(of: LanguageDescription): LanguageDescription {
  return LanguageDescription.of({
    name: of.name,
    alias: of.alias,
    extensions: of.extensions,
    filename: of.filename,
    load: async () => safeLanguage(await of.load()),
  });
}
