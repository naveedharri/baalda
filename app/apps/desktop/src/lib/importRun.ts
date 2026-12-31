// Copying files into the vault, with something to look at while it lasts: one
// toast that counts, with a Stop button, and a plain sentence at the end.

import * as ipc from "./ipc";
import type { ImportProgress, ImportSummary, VaultEpoch } from "./ipc";
import { readableSize } from "./sync/largeFiles";
import { dismissToast, toast, updateToast } from "./toast";

/** A shorter copy is over before a counter could be read. */
const SHOW_AFTER_MS = 1500;
/** Names in one message; the rest are counted, and copied with the button. */
const NAMES_SHOWN = 3;

const count = (n: number): string => n.toLocaleString("en-US");

export function importProgressText(p: ImportProgress): string {
  if (p.waiting === "drive") {
    return `Copying is paused at ${count(p.files)} of ${count(p.total)} files. Connect the drive again to go on.`;
  }
  if (p.waiting === "space") {
    return `Copying is paused at ${count(p.files)} of ${count(p.total)} files. This computer is full. It goes on when there is room.`;
  }
  const at = `Copying ${count(Math.min(p.files + 1, p.total))} of ${count(p.total)} files`;
  return p.totalBytes >= 100 * 1024 ** 2 ? `${at}. ${readableSize(p.bytes)} of ${readableSize(p.totalBytes)}.` : `${at}.`;
}

/** What to say at the end; null = nothing (its vault was closed). */
export function importResult(
  s: ImportSummary,
): { text: string; tone: "success" | "neutral" | "error"; list?: string } | null {
  if (s.stopped === "paused") return null;
  if (s.missingBytes) {
    return {
      text: `Not enough space on this computer. ${readableSize(s.missingBytes)} more is needed. Nothing was copied.`,
      tone: "error",
    };
  }
  if (s.stopped === "cancelled") {
    return { text: `Stopped. ${count(s.files)} of ${count(s.total)} files were copied.`, tone: "neutral" };
  }
  const files = s.files > 0 ? `Imported ${count(s.files)} file${s.files === 1 ? "" : "s"}` : "Nothing imported";
  const failed = s.failed ?? [];
  if (failed.length > 0) {
    const named = failed.slice(0, NAMES_SHOWN).map((f) => `${f.name} (${f.reason})`);
    const more = failed.length > NAMES_SHOWN ? ` and ${count(failed.length - NAMES_SHOWN)} more` : "";
    return {
      text: `${files}. Not copied: ${named.join(", ")}${more}.`,
      tone: "error",
      ...(more ? { list: failed.map((f) => `${f.name}: ${f.reason}`).join("\n") } : {}),
    };
  }
  const unsynced = s.unsynced ?? [];
  if (unsynced.length > 0) {
    const names = unsynced.slice(0, NAMES_SHOWN).map((p) => p.slice(p.lastIndexOf("/") + 1));
    const more = unsynced.length > NAMES_SHOWN ? ` and ${count(unsynced.length - NAMES_SHOWN)} more` : "";
    const one = unsynced.length === 1;
    return {
      text: `${files}. ${count(unsynced.length)} ${one ? "is" : "are"} of a type Baalda doesn't show or share: ${names.join(", ")}${more}. ${one ? "It stays" : "They stay"} in the folder on this computer only.`,
      tone: "neutral",
      list: unsynced.join("\n"),
    };
  }
  return {
    text: s.skipped > 0 ? `${files} · ${s.skipped} skipped` : files,
    tone: s.files > 0 ? "success" : "neutral",
  };
}

export function announceImport(s: ImportSummary): void {
  const said = importResult(s);
  if (!said) return;
  toast(said.text, said.tone, {
    // A list of files that are missing is not something to miss.
    ...(s.failed?.length || said.list ? { ttl: 0 } : {}),
    ...(said.list ? { action: { label: "Copy list", run: () => void ipc.clipboardWrite(said.list!) } } : {}),
  });
}

async function watched<T>(run: (id: string, onProgress: (p: ImportProgress) => void) => Promise<T>): Promise<T> {
  const id = crypto.randomUUID();
  const began = Date.now();
  let shown: number | null = null;
  let over = false;
  try {
    return await run(id, (p) => {
      if (over) return;
      const text = importProgressText(p);
      if (shown !== null) updateToast(shown, text);
      else if (p.waiting || Date.now() - began > SHOW_AFTER_MS) {
        shown = toast(text, "neutral", { ttl: 0, action: { label: "Stop", run: () => void ipc.stopImport(id) } });
      }
    });
  } finally {
    over = true;
    if (shown !== null) dismissToast(shown);
  }
}

/** Copy into the vault. The caller refreshes and announces. */
export const runImport = (dest: string, sources: string[], epoch?: VaultEpoch): Promise<ImportSummary> =>
  watched((id, onProgress) => ipc.importPaths(dest, sources, id, onProgress, epoch));

/** Go on with what a quit interrupted. True when something was copied. */
export async function resumeImports(epoch?: VaultEpoch): Promise<boolean> {
  const done = await watched((id, onProgress) => ipc.resumeImports(id, onProgress, epoch));
  for (const s of done) announceImport(s);
  return done.some((s) => s.files > 0);
}
