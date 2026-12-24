// A PDF is drawn by the webview in a frame with no sandbox (its PDF viewer
// doesn't work in one), so only a file that really is a PDF may go there: a
// web page called `x.pdf` would run its script among the vault's files.

import * as ipc from "./ipc";

/** The file an `asset:` URL (`convertFileSrc`) names, or null for any other address. */
export function pathOfAssetUrl(url: string): string | null {
  const m = /^(?:asset:\/\/localhost|https?:\/\/asset\.localhost)\/([^/?#]+)$/.exec(url);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

/** Whether `url` may be put in the PDF frame. */
export async function canFramePdf(url: string): Promise<boolean> {
  const path = pathOfAssetUrl(url);
  if (!path) return false;
  try {
    return await ipc.isRealPdf(path);
  } catch {
    return false;
  }
}
