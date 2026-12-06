// SPDX-License-Identifier: Apache-2.0
/**
 * Names people type (their own name, a vault's name) travel to every teammate's
 * app: rosters, invitations, live frames. Bounded and free of control
 * characters on create as well as on update. 255 is the longest folder name a
 * disk allows, and a vault's folder is named after it.
 */
export const NAME_MAX_CHARS = 255;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export function isValidName(name: unknown): boolean {
  return typeof name === "string" && name.length <= NAME_MAX_CHARS && !CONTROL.test(name);
}

/** A name from a sign-in provider: cut and cleaned rather than refused. */
export function cleanName(name: unknown): string {
  return typeof name === "string"
    ? name.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, NAME_MAX_CHARS)
    : "";
}
