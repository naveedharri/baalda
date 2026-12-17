/**
 * When to publish "editing line N" to the people in a note.
 *
 * Every publish is one presence message to the server and on to everyone with
 * the note open. It used to go out on every keystroke and every cursor move,
 * beside the cursor position the collab layer already sends. The line and the
 * "last active" time (shown as "just now" / "2m ago", redrawn every 15 s) only
 * need it when the line changes, or now and then while someone stays on a line.
 */
export const ACTIVITY_REPUBLISH_MS = 5_000;

export interface PublishedActivity {
  line: number;
  at: number;
}

/** True when this cursor position is worth a presence message. */
export function shouldPublishActivity(last: PublishedActivity | null, line: number, now: number): boolean {
  if (!last) return true;
  if (last.line !== line) return true;
  return now - last.at >= ACTIVITY_REPUBLISH_MS || now < last.at;
}
