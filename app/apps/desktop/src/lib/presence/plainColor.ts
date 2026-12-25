/** Every build of the app sends its colour this way. */
const PLAIN_COLOR = /^#[0-9a-f]{6}$/i;

/**
 * A colour a teammate's app sent, or null when it is anything but a plain one.
 * Colours go into styles, where other text could draw a picture or load a page.
 */
export function plainColor(value: unknown): string | null {
  return typeof value === "string" && PLAIN_COLOR.test(value) ? value : null;
}
