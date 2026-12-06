// SPDX-License-Identifier: Apache-2.0
/**
 * The marks for the ways to sign in: on the sign-in card's "Continue with …"
 * buttons and in Account Settings → Profile → Sign-in.
 */
import type { ComponentType } from "react";

type GlyphProps = { size?: number };

/** Google's four-color "G" mark. */
export function GoogleGlyph({ size = 18 }: GlyphProps) {
  return (
    <svg viewBox="0 0 18 18" width={size} height={size} aria-hidden="true">
      <path
        fill="#4285F4"
        d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.71-1.57 2.68-3.89 2.68-6.62z"
      />
      <path
        fill="#34A853"
        d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.81.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.02-3.7H.96v2.33A9 9 0 0 0 9 18z"
      />
      <path
        fill="#FBBC05"
        d="M3.98 10.72a5.4 5.4 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3.02-2.33z"
      />
      <path
        fill="#EA4335"
        d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58C13.47.9 11.43 0 9 0A9 9 0 0 0 .96 4.95l3.02 2.33C4.68 5.16 6.66 3.58 9 3.58z"
      />
    </svg>
  );
}

/** Microsoft's four-square mark. */
export function MicrosoftGlyph({ size = 18 }: GlyphProps) {
  return (
    <svg viewBox="0 0 21 21" width={size} height={size} aria-hidden="true">
      <path fill="#F25022" d="M1 1h9v9H1z" />
      <path fill="#7FBA00" d="M11 1h9v9h-9z" />
      <path fill="#00A4EF" d="M1 11h9v9H1z" />
      <path fill="#FFB900" d="M11 11h9v9h-9z" />
    </svg>
  );
}

/** A padlock, for a password; drawn in the text colour. */
export function PasswordGlyph({ size = 18 }: GlyphProps) {
  return (
    <svg
      viewBox="0 0 12 12"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2.5" y="5.5" width="7" height="5" rx="1" />
      <path d="M4 5.5V4a2 2 0 0 1 4 0v1.5" />
    </svg>
  );
}

/** The mark for each sign-in id `signInMethods` returns. */
export const SIGN_IN_GLYPHS: Record<string, ComponentType<GlyphProps>> = {
  credential: PasswordGlyph,
  google: GoogleGlyph,
  microsoft: MicrosoftGlyph,
};
