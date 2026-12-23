// A profile picture, stored on Better Auth's `user.image`. Three shapes share
// that one column:
// - absent: the generated character seeded by the person's name (the default);
// - `character:<seed>`: a character they picked from the presets below;
// - an image URL — a `data:image/…` upload, or a provider's photo (Google).
// The server validates the value (`server/src/auth/profile-image.ts`).

export const CHARACTER_PREFIX = "character:";

/** Uploaded pictures are resized to this square before they are stored. */
export const PROFILE_IMAGE_PX = 128;
/** Ceiling on a stored value; mirrored by the server's validator. */
export const PROFILE_IMAGE_MAX_CHARS = 96 * 1024;

/**
 * The characters on offer. Fixed seeds, so everyone sees the same gallery and a
 * pick renders the same character on every machine. Append only.
 */
export const PROFILE_CHARACTER_SEEDS = Array.from({ length: 24 }, (_, i) => `baalda-${i + 1}`);

/**
 * A picture this app will load: an uploaded `data:image` picture, or a
 * Google photo. Never any other web address: a teammate could otherwise make
 * every app that shows their face fetch from their own server, which tells it
 * when each person is online and from where. Mirrors the server's rule
 * (`server/src/auth/profile-image.ts`).
 */
export function isShowablePhoto(image: string | null | undefined): boolean {
  if (!image) return false;
  if (/^data:image\/(png|jpeg|webp);base64,/.test(image)) return true;
  return /^https:\/\/lh[3-6]\.googleusercontent\.com\/\S+$/.test(image);
}

/** The character seed an image value names, or null when it isn't one. */
export function characterSeed(image: string | null | undefined): string | null {
  if (!image?.startsWith(CHARACTER_PREFIX)) return null;
  const seed = image.slice(CHARACTER_PREFIX.length);
  return seed.length > 0 ? seed : null;
}

/**
 * What a profile save sends. A picture alone goes with the current name:
 * servers before the fix for #462 refused every save without one
 * (`invalid_name`), so a self-hosted server not yet updated still takes it.
 */
export function profileUpdateBody(
  patch: { name?: string; image?: string | null },
  currentName: string | null | undefined,
): { name?: string; image?: string | null } {
  if (patch.name !== undefined || patch.image === undefined || !currentName) return patch;
  return { name: currentName, image: patch.image };
}

/** A failed vault icon save, in words. */
export function vaultIconSaveError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  if (/invalid_vault_icon/.test(raw)) return "That icon can't be saved. Pick one of the icons, or upload a smaller PNG, JPEG or WebP picture.";
  return `Couldn't change the vault icon: ${raw}`;
}

/** A failed profile save, in words (the server answers with a code). */
export function profileSaveError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  if (/invalid_name/.test(raw)) return "That name can't be saved. Use at most 255 characters, on one line.";
  if (/invalid_profile_image/.test(raw)) {
    return "That picture can't be saved. Pick a character, or upload a smaller PNG, JPEG or WebP picture.";
  }
  return raw;
}
