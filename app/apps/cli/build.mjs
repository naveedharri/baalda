// Bundle the CLI: the desktop's sync code with Tauri replaced by Node
// stand-ins (src/platform). One file, no runtime dependencies besides the
// native part (crates/baalda-node).
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../desktop");
// esbuild comes with the desktop's Vite (no second copy to keep in step).
const fromDesktop = createRequire(join(desktop, "package.json"));
const esbuild = createRequire(fromDesktop.resolve("vite"))("esbuild");
const platform = (f) => join(here, "src/platform", f);

const alias = {
  "@tauri-apps/api/core": platform("tauri-core.ts"),
  "@tauri-apps/api/event": platform("tauri-event.ts"),
  "@tauri-apps/api/window": platform("tauri-window.ts"),
  "@tauri-apps/api/webview": platform("tauri-window.ts"),
  "@tauri-apps/api/webviewWindow": platform("tauri-window.ts"),
  "@tauri-apps/plugin-opener": platform("tauri-plugins.ts"),
  "@tauri-apps/plugin-log": platform("tauri-plugins.ts"),
};

// Any other Tauri import would fail at run time with no webview to talk to:
// refuse it at build time instead.
const refuseTauri = {
  name: "refuse-tauri",
  setup(b) {
    b.onResolve({ filter: /^@tauri-apps\// }, (args) =>
      alias[args.path] ? undefined : { errors: [{ text: `no Node stand-in for ${args.path} (from ${args.importer})` }] },
    );
  },
};

// The desktop's vault-key runtime (client-held keys, approvals, recovery) has
// no place on a server: the sync code's import of it gets the CLI's version.
const ownKeys = {
  name: "cli-vault-keys",
  setup(b) {
    b.onResolve({ filter: /\/vaultKeys\/runtime$/ }, () => ({ path: platform("vaultKeys.ts") }));
  },
};

// Toasts become printed lines (src/platform/toast.ts). Only the desktop's own
// lib/toast module, never anything else ending in "toast".
const ownToast = {
  name: "cli-toast",
  setup(b) {
    b.onResolve({ filter: /^\.\.?\/(\.\.\/)*toast$/ }, (args) =>
      args.importer.startsWith(join(desktop, "src")) ? { path: platform("toast.ts") } : undefined,
    );
  },
};

const entries = process.argv.slice(2);
await esbuild.build({
  entryPoints: (entries.length ? entries : ["baalda"]).map((e) => join(here, "src", e + ".ts")),
  outdir: join(here, "dist"),
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: true,
  nodePaths: [join(desktop, "node_modules")],
  alias,
  plugins: [refuseTauri, ownKeys, ownToast],
  define: {
    "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "production" }),
    // The release's version (tauri.conf.json), the one number every release bumps.
    __CLI_VERSION__: JSON.stringify(
      JSON.parse(readFileSync(join(desktop, "src-tauri/tauri.conf.json"), "utf8")).version,
    ),
  },
  banner: {
    js: '#!/usr/bin/env node\nimport { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);',
  },
  logLevel: "warning",
  metafile: true,
}).then((r) => {
  const out = Object.entries(r.metafile.outputs).filter(([f]) => f.endsWith(".mjs"));
  for (const [f, o] of out) console.log(f, (o.bytes / 1e6).toFixed(1) + " MB");
});
