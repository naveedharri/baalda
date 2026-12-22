// Output: sentences on stdout for people, one JSON value with --json.

export type Flags = Record<string, string | boolean | undefined>;

/**
 * Text that came from a server or a file name, made safe for a terminal:
 * control characters (a colour change, a cursor move, a fake prompt) are
 * dropped. Line breaks and tabs stay.
 */
export function plain(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

export function say(line: string): void {
  process.stdout.write(plain(line) + "\n");
}

export function sayJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

/** Progress and engine lines: stderr, so stdout stays clean for --json. */
export function note(line: string): void {
  process.stderr.write(plain(line) + "\n");
}
