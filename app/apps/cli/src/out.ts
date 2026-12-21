// Output: sentences on stdout for people, one JSON value with --json.

export type Flags = Record<string, string | boolean | undefined>;

export function say(line: string): void {
  process.stdout.write(line + "\n");
}

export function sayJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

/** Progress and engine lines: stderr, so stdout stays clean for --json. */
export function note(line: string): void {
  process.stderr.write(line + "\n");
}
