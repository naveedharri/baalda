import { clipboardClearSecret, clipboardWrite, clipboardWriteSecret } from "./ipc";

/**
 * Clipboard write that survives an `await` before it.
 *
 * WebKit ties `navigator.clipboard.writeText` to transient user activation,
 * and an async hop (e.g. the API call that MINTS the link being copied) can
 * outlive it — the write then rejects even though the user really did click.
 * The native Tauri clipboard has no such rule, so it goes first; the web API
 * and the hidden-textarea `execCommand("copy")` path are fallbacks (and what
 * runs under vitest, where there is no Tauri runtime). Returns whether ANY path
 * succeeded; callers decide what to show when all fail.
 */
export async function copyText(text: string): Promise<boolean> {
  return copyWith(text, (t) => clipboardWrite(t));
}

async function copyWith(text: string, native: (text: string) => Promise<void>): Promise<boolean> {
  try {
    await native(text);
    return true;
  } catch {
    /* not running under Tauri (tests, plain browser) — fall through */
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* fall through to execCommand */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    // Off-screen but focusable; `readonly` stops the iOS-style keyboard flash.
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

/** How long a copied secret (the vault key words) stays on the clipboard. */
export const SENSITIVE_CLIPBOARD_CLEAR_MS = 60_000;
/** The toast after copying one. */
export const SENSITIVE_COPIED_MESSAGE = "Copied. Cleared from the clipboard in 60 seconds.";

export interface ClipboardClearDeps {
  /** Clear the secret the app wrote last, if the clipboard still holds it. */
  clear(): Promise<boolean>;
  setTimer(fn: () => void, ms: number): unknown;
  cancelTimer(handle: unknown): void;
}

/**
 * Clear once, `delayMs` after a sensitive copy. What was copied is remembered
 * (as a hash) by the native side alone, which clears the clipboard only while
 * it still holds exactly that text: if the person copied anything else
 * meanwhile, it is left alone. A newer sensitive copy replaces the pending
 * clear. Module-level on purpose: closing the dialog or pressing Hide must not
 * cancel the wipe.
 */
export function createClipboardClearer(deps: ClipboardClearDeps) {
  let pending: unknown = null;
  const cancel = () => {
    if (pending !== null) deps.cancelTimer(pending);
    pending = null;
  };
  return {
    schedule(delayMs = SENSITIVE_CLIPBOARD_CLEAR_MS): void {
      cancel();
      pending = deps.setTimer(() => {
        pending = null;
        void deps.clear().catch(() => false);
      }, delayMs);
    },
    cancel,
  };
}

// The native (Rust, main thread) compare-and-clear. There is deliberately no
// `navigator.clipboard.readText` fallback: WebKit shows a "Paste" prompt for
// it and refuses it without a fresh click, which a 60 s timer never has.
const sensitiveClearer = createClipboardClearer({
  clear: () => clipboardClearSecret(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  cancelTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
});

/**
 * Copy a secret (the vault key words, a token): kept out of clipboard
 * histories where the system can, then wiped
 * from the clipboard after {@link SENSITIVE_CLIPBOARD_CLEAR_MS} if it still
 * holds exactly this text. Returns whether the copy succeeded.
 */
export async function copySensitiveText(text: string): Promise<boolean> {
  const ok = await copyWith(text, (t) => clipboardWriteSecret(t));
  if (ok) sensitiveClearer.schedule();
  return ok;
}
