// SPDX-License-Identifier: Apache-2.0
import type { Backlink } from "./ipc";

export interface BacklinkNote {
  id: string;
  path: string;
  /** The `[[…]]` text when it names this note differently (an alias), else null. */
  alias: string | null;
}

/**
 * One entry per linking note. The index has a row per link, so a daily note
 * that names this one five times was listed five times (with one React key).
 * The first alias that differs from this note's own name is kept.
 */
export function backlinkNotes(rows: readonly Backlink[], currentLabel: string): BacklinkNote[] {
  const own = currentLabel.trim().toLowerCase();
  const byId = new Map<string, BacklinkNote>();
  for (const b of rows) {
    const text = b.linkText?.trim() ?? "";
    const alias = text && text.toLowerCase() !== own ? text : null;
    const seen = byId.get(b.id);
    if (!seen) byId.set(b.id, { id: b.id, path: b.path, alias });
    else if (!seen.alias && alias) seen.alias = alias;
  }
  return [...byId.values()];
}
