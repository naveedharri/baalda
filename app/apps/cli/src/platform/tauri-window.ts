// Stand-in for `@tauri-apps/api/window` and `/webview`: there is no window.
// Every method resolves to nothing; a listener registration returns a no-op unlisten.

const noop = () => {};
const nothing: object = new Proxy(
  {},
  { get: (_t, key) => (key === "then" ? undefined : async () => noop) },
);

export const getCurrentWindow = () => nothing;
export const getCurrentWebview = () => nothing;
export const getCurrentWebviewWindow = () => nothing;
