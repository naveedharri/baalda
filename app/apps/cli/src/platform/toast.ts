// The desktop's toasts (lib/toast.ts), as printed lines. The sync code raises
// one when it did something worth a word that is not a per-file change line:
// "You can only view pic.png, so your changes were replaced…". The same text
// within a minute is said once.

export type ToastTone = "success" | "error" | "neutral";
export interface ToastAction {
  label: string;
  run: () => void;
}
export interface Toast {
  id: number;
  text: string;
  tone: ToastTone;
  ttl: number;
  action?: ToastAction;
}

let sink: ((text: string, tone: ToastTone) => void) | null = null;
let nextId = 1;
const said = new Map<string, number>();

export function setToastSink(fn: ((text: string, tone: ToastTone) => void) | null): void {
  sink = fn;
}

export function toast(text: string, tone: ToastTone = "success", _opts: { action?: ToastAction; ttl?: number } = {}): number {
  const id = nextId++;
  const now = Date.now();
  if ((said.get(text) ?? -Infinity) > now - 60_000) return id;
  said.set(text, now);
  if (said.size > 500) said.clear();
  sink?.(text, tone);
  return id;
}

export function dismissToast(_id: number): void {}
export function clearToasts(): void {}
export function getToasts(): readonly Toast[] {
  return [];
}
export function useToasts(): Toast[] {
  return [];
}
