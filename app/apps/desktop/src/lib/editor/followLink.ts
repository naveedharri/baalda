// The click side of lib/editor/linkTarget.ts (#448): open a web address in the
// browser, or a note link in the app. Kept apart so the pure classifier can be
// imported by the table and HTML renderers without the IPC layer.
import { openExternal } from "../ipc";
import { linkAction } from "./linkTarget";

/**
 * Act on a clicked link. Returns whether the click was a link this handles
 * (the caller then swallows it). A browser that fails to open is logged.
 */
export function followLink(raw: string, onNavigate?: (target: string, orWeb?: string) => void): boolean {
  const action = linkAction(raw);
  if (action.kind === "web") {
    void Promise.resolve()
      .then(() => openExternal(action.url))
      .catch((err) => console.warn("[link] could not open in the browser:", action.url, err));
    return true;
  }
  if (action.kind === "note" && onNavigate) {
    if (action.orWeb) onNavigate(action.target, action.orWeb);
    else onNavigate(action.target);
    return true;
  }
  return false;
}
