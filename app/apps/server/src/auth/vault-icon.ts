// A vault's icon rides on the Better Auth organization's `logo` column. The
// desktop writes either a preset reference or a small uploaded image (see
// desktop `lib/vaultIcon.ts`, which mirrors this contract); anything else is
// refused so the column can't become a dumping ground for arbitrary strings
// that every member's vault list then downloads.

/** Ceiling on a stored value: a 128px icon fits with room to spare. */
export const VAULT_ICON_MAX_CHARS = 96 * 1024;

const PRESET_RE = /^preset:[A-Za-z0-9]{1,40}:[a-z]{1,20}$/;
const IMAGE_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/;

/** Largest side of a stored picture; the app makes them 128. */
export const VAULT_ICON_MAX_PX = 512;

/**
 * The width and height a PNG, JPEG or WebP says it has, read from its first
 * bytes, or null when they are not a picture of that type. A few kilobytes can
 * claim a picture of any size, and drawing it costs memory for all of it.
 */
export function pictureSize(type: string, b: Uint8Array): { width: number; height: number } | null {
  const u16 = (i: number) => (b[i]! << 8) | b[i + 1]!;
  const ascii = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
  if (type === "png") {
    if (b.length < 24 || u16(0) !== 0x8950 || ascii(1, 3) !== "PNG" || ascii(12, 4) !== "IHDR") return null;
    return { width: u16(16) * 65536 + u16(18), height: u16(20) * 65536 + u16(22) };
  }
  if (type === "jpeg") {
    if (b.length < 4 || u16(0) !== 0xffd8) return null;
    for (let i = 2; i + 9 < b.length; ) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1]!;
      if (marker === 0xff) { i++; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: u16(i + 5), width: u16(i + 7) };
      }
      i += 2 + u16(i + 2);
    }
    return null;
  }
  if (type === "webp") {
    if (b.length < 30 || ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WEBP") return null;
    const kind = ascii(12, 4);
    if (kind === "VP8X") {
      return { width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
    }
    if (kind === "VP8L") {
      return { width: 1 + (b[21]! | ((b[22]! & 0x3f) << 8)), height: 1 + ((b[22]! >> 6) | (b[23]! << 2) | ((b[24]! & 0x0f) << 10)) };
    }
    if (kind === "VP8 ") return { width: (b[26]! | (b[27]! << 8)) & 0x3fff, height: (b[28]! | (b[29]! << 8)) & 0x3fff };
  }
  return null;
}

function smallPicture(dataUrl: string): boolean {
  const m = IMAGE_RE.exec(dataUrl);
  if (!m) return false;
  let bytes: Uint8Array;
  try {
    bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
  } catch {
    return false;
  }
  const size = pictureSize(m[1]!, bytes);
  return !!size && size.width > 0 && size.height > 0 && size.width <= VAULT_ICON_MAX_PX && size.height <= VAULT_ICON_MAX_PX;
}

/** null/undefined clear the icon back to the default. */
export function isValidVaultIcon(logo: unknown): boolean {
  if (logo === null || logo === undefined) return true;
  if (typeof logo !== "string" || logo.length > VAULT_ICON_MAX_CHARS) return false;
  return PRESET_RE.test(logo) || smallPicture(logo);
}
