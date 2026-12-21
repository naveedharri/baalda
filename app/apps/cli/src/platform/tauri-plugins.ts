// Stand-ins for the Tauri plugins the sync code reaches: opener (nothing to
// open on a server) and log (to stderr: errors always, the rest with
// --verbose; a `[reconcile]` line always, since it reports a change made to
// someone's files).

export async function openUrl(): Promise<void> {}
export async function openPath(): Promise<void> {}
export async function revealItemInDir(): Promise<void> {}

const line = (level: string) => async (message: string) => {
  const loud = level === "error" || message.includes("[reconcile]");
  const verbose = !!process.env.BAALDA_VERBOSE || !!process.env.BAALDA_DEBUG;
  if (!loud && !verbose) return;
  if ((level === "debug" || level === "trace") && !process.env.BAALDA_DEBUG) return;
  process.stderr.write(`[${level}] ${message}\n`);
};
export const trace = line("trace");
export const debug = line("debug");
export const info = line("info");
export const warn = line("warn");
export const error = line("error");
export async function attachConsole(): Promise<() => void> {
  return () => {};
}
