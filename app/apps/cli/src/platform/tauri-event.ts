// Stand-in for `@tauri-apps/api/event`: the native host's events
// (`files-changed`, `index-ready`, …) reach `listen` handlers here.

export type UnlistenFn = () => void;
export interface Event<T> {
  event: string;
  id: number;
  payload: T;
}
type Handler = (e: Event<unknown>) => void;

const handlers = new Map<string, Set<Handler>>();

export function deliver(event: string, payload: unknown): void {
  for (const h of handlers.get(event) ?? []) {
    try {
      h({ event, id: 0, payload });
    } catch (e) {
      console.error(`[cli] ${event} handler failed:`, e);
    }
  }
}

export async function listen<T>(event: string, handler: (e: Event<T>) => void): Promise<UnlistenFn> {
  let set = handlers.get(event);
  if (!set) handlers.set(event, (set = new Set()));
  const h = handler as Handler;
  set.add(h);
  return () => void set!.delete(h);
}

export async function once<T>(event: string, handler: (e: Event<T>) => void): Promise<UnlistenFn> {
  const un = await listen<T>(event, (e) => {
    un();
    handler(e);
  });
  return un;
}

export async function emit(): Promise<void> {}
