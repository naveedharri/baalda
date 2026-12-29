import { useEffect, useState } from "react";

/**
 * Transient, low-stakes notifications — "Imported 12 files", "Couldn't copy
 * link", "Vault renamed".
 *
 * Deliberately NOT in the Zustand store. The store is documented as a UI
 * view-state mirror of the vault, and a toast is neither vault state nor
 * something any other component reads; putting it there would mean every
 * subscriber re-renders because a message appeared in the corner. A module-level
 * emitter also means non-React code (sync callbacks, IPC error paths) can raise
 * one without reaching for the store.
 *
 * Three tones. Every toast fades on its own (2026-11-30: errors used to stay
 * until closed, which left them sitting in the corner). Errors stay about
 * twice as long so there is time to read them, and hovering keeps any toast
 * up (`Toasts.tsx`).
 *
 * This is for things that are *fine to miss twice*. Anything requiring a
 * decision stays a banner (see `App.tsx`), which persists and has actions.
 */
export type ToastTone = "success" | "error" | "neutral";

export interface Toast {
  id: number;
  text: string;
  tone: ToastTone;
  /** ms until auto-dismiss; 0 = sticky. */
  ttl: number;
  /** One optional action ("Retry", "Undo"): runs, then the toast closes. */
  action?: ToastAction;
}

export interface ToastAction {
  label: string;
  run: () => void;
}

const DEFAULT_TTL = 4200;
/** Errors get longer to be read, but still go away. */
const ERROR_TTL = 9000;
/** Beyond this the oldest are dropped — a stack taller than the app is noise. */
const MAX_VISIBLE = 4;

let nextId = 1;
let toasts: Toast[] = [];
const listeners = new Set<(t: Toast[]) => void>();

function emit(): void {
  const snapshot = toasts;
  for (const l of listeners) l(snapshot);
}

/** Raise a toast. Returns its id so a caller can dismiss it early. */
export function toast(
  text: string,
  tone: ToastTone = "success",
  opts: { action?: ToastAction; ttl?: number } = {},
): number {
  const id = nextId++;
  const ttl = opts.ttl ?? (tone === "error" ? ERROR_TTL : DEFAULT_TTL);
  const next: Toast = { id, text, tone, ttl, ...(opts.action ? { action: opts.action } : {}) };
  toasts = [...toasts, next].slice(-MAX_VISIBLE);
  emit();
  return id;
}

/** New words for a toast that is still about the same thing (progress). One
 *  the person closed stays closed. */
export function updateToast(id: number, text: string): void {
  if (!toasts.some((t) => t.id === id && t.text !== text)) return;
  toasts = toasts.map((t) => (t.id === id ? { ...t, text } : t));
  emit();
}

export function dismissToast(id: number): void {
  const next = toasts.filter((t) => t.id !== id);
  if (next.length === toasts.length) return;
  toasts = next;
  emit();
}

/** Test/teardown helper — drops everything without animating. */
export function clearToasts(): void {
  if (toasts.length === 0) return;
  toasts = [];
  emit();
}

/** The current stack. A snapshot: callers must not mutate it. */
export function getToasts(): readonly Toast[] {
  return toasts;
}

export function useToasts(): Toast[] {
  const [list, setList] = useState<Toast[]>(toasts);
  useEffect(() => {
    // Re-sync on subscribe: a toast raised between render and effect would
    // otherwise be missed until the next one arrived.
    setList(toasts);
    listeners.add(setList);
    return () => {
      listeners.delete(setList);
    };
  }, []);
  return list;
}
