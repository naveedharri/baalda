// The desktop code reads Vite's `import.meta.env` / `import.meta.hot`; the
// CLI bundle defines what it needs (build.mjs), and has no hot reload.
interface ImportMeta {
  readonly env: Record<string, string | boolean | undefined> & { DEV: boolean; PROD: boolean; MODE: string };
  readonly hot?: { dispose(cb: () => void): void; accept(cb?: () => void): void };
}
