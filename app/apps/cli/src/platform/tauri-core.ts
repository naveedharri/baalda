// Stand-in for `@tauri-apps/api/core`. `invoke` goes to the Rust commands in
// `crates/baalda-node` (the same bodies the desktop runs), except the few the
// CLI answers itself (server address, token).

export interface NativeHost {
  invoke(cmd: string, json: string, frame?: Buffer): Promise<Buffer>;
  close(): void;
}

let host: NativeHost | null = null;
const local = new Map<string, (args: unknown) => unknown>();
const unknownSeen = new Set<string>();

export function setHost(h: NativeHost): void {
  host = h;
}

/** Answer `cmd` in JS instead of Rust. */
export function handleLocally(cmd: string, fn: (args: unknown) => unknown): void {
  local.set(cmd, fn);
}

export async function invoke<T>(cmd: string, args?: unknown, _options?: unknown): Promise<T> {
  const own = local.get(cmd);
  if (own) return (await own(args)) as T;
  if (!host) throw `no native host for ${cmd}`;
  let json = "{}";
  let frame: Buffer | undefined;
  if (args instanceof Uint8Array) frame = Buffer.from(args.buffer, args.byteOffset, args.byteLength);
  else if (args instanceof ArrayBuffer) frame = Buffer.from(args);
  else if (args !== undefined) json = JSON.stringify(args);
  let out: Buffer;
  try {
    out = await host.invoke(cmd, json, frame);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.startsWith("unknown command") && !unknownSeen.has(cmd)) {
      unknownSeen.add(cmd);
      console.warn(`[cli] the desktop command ${cmd} has no headless version`);
    }
    // Tauri rejects with the command's error text, and the desktop code reads it so.
    throw message;
  }
  if (out[0] === 1) return out.buffer.slice(out.byteOffset + 1, out.byteOffset + out.byteLength) as T;
  const text = out.toString("utf8", 1);
  return (text ? JSON.parse(text) : null) as T;
}

export class Channel<T = unknown> {
  id = 0;
  onmessage: ((message: T) => void) | undefined;
}

export const convertFileSrc = (path: string): string => path;
export const isTauri = (): boolean => false;
