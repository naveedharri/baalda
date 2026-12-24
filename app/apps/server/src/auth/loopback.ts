// SPDX-License-Identifier: Apache-2.0

/**
 * Only ever redirect back to a loopback address — the desktop hand-off hands out a
 * session-bearing code, so it must never become an open redirector.
 */
export function loopbackTarget(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return null;
  return url;
}
