// Lay out the npm packages of the command line, ready for `npm publish`:
//
//   npm-out/main/                      the program (dist/baalda.mjs)
//   npm-out/<target>/                  one native part per computer type
//
//   node scripts/pack.mjs --natives <dir>
//
// <dir> holds <target>/baalda_node.node for each target built (CI downloads
// its build jobs' outputs there). The main package names every target as an
// optional dependency; npm fetches only the one whose os/cpu/libc match.
// The version is the release's (tauri.conf.json), like the desktop and the
// server image: the server's minimum version follows the desktop release.
// Publishing is NOT done here: platform packages go first, then the main one,
// always with an explicit --tag.

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..");
const repo = join(cli, "../../..");

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const natives = arg("--natives");
if (!natives) throw new Error("usage: node scripts/pack.mjs --natives <dir> [--allow-missing]");
const allowMissing = process.argv.includes("--allow-missing");

// One place for the name: src/http.ts PACKAGE_NAME.
const name = /export const PACKAGE_NAME = "([^"]+)"/.exec(readFileSync(join(cli, "src/http.ts"), "utf8"))?.[1];
if (!name) throw new Error("PACKAGE_NAME not found in src/http.ts");
const version = JSON.parse(readFileSync(join(cli, "../desktop/src-tauri/tauri.conf.json"), "utf8")).version;
const targets = /NATIVE_TARGETS = \[([^\]]+)\]/.exec(readFileSync(join(cli, "src/addon.ts"), "utf8"))[1]
  .split(",")
  .map((s) => s.trim().replace(/"/g, ""))
  .filter(Boolean);

const bundle = join(cli, "dist/baalda.mjs");
if (!existsSync(bundle)) throw new Error("dist/baalda.mjs missing: run node build.mjs first");
const built = readFileSync(bundle, "utf8");
if (!built.includes(JSON.stringify(version))) {
  throw new Error(`dist/baalda.mjs was not built for ${version}: run node build.mjs again`);
}

const out = join(cli, "npm-out");
rmSync(out, { recursive: true, force: true });
const common = {
  version,
  license: "Apache-2.0",
  author: { name: "Baalda", url: "https://baalda.com" },
  homepage: "https://baalda.com",
  bugs: { url: "https://github.com/naveedharri/baalda/issues" },
  repository: { type: "git", url: "git+https://github.com/naveedharri/baalda.git", directory: "app/apps/cli" },
};

const keywords = [
  "baalda", "cli", "sync", "file-sync", "real-time", "collaboration", "markdown", "notes", "obsidian", "second-brain",
  "knowledge-base", "local-first", "crdt", "ai-agents", "mcp", "headless", "backup", "self-hosted",
];
const systems = { darwin: "macOS", linux: "Linux", win32: "Windows" };
const chips = { arm64: "arm64", x64: "x64" };

const present = [];
for (const t of targets) {
  const file = join(natives, t, "baalda_node.node");
  if (!existsSync(file)) {
    if (allowMissing) continue;
    throw new Error(`no native part for ${t} at ${file}`);
  }
  const [os, cpu, abi] = t.split("-");
  const dir = join(out, t);
  const label = `${systems[os]} ${chips[cpu]}`;
  mkdirSync(dir, { recursive: true });
  cpSync(file, join(dir, "baalda_node.node"));
  if (existsSync(join(repo, "LICENSE"))) cpSync(join(repo, "LICENSE"), join(dir, "LICENSE"));
  writeFileSync(
    join(dir, "README.md"),
    [
      `# ${name}-${t}`,
      `The ${label} part of the [Baalda command line](https://www.npmjs.com/package/${name}), which keeps a Baalda vault in sync with a folder of Markdown files.`,
      "**You don't install this one yourself.** Install the main package, and npm adds the right part for your computer:",
      `\`\`\`bash\nnpm install -g ${name}\n\`\`\``,
      "[Website](https://baalda.com) · [Full guide](https://github.com/naveedharri/baalda/blob/main/docs/CLI.md) · [GitHub](https://github.com/naveedharri/baalda) · [Report a problem](https://github.com/naveedharri/baalda/issues)",
    ].join("\n\n") + "\n",
  );
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: `${name}-${t}`,
        ...common,
        description: `The ${label} part of the Baalda command line. Install ${name} instead; npm adds this by itself.`,
        keywords: [...keywords, systems[os].toLowerCase(), chips[cpu]],
        os: [os],
        cpu: [cpu],
        ...(os === "linux" && abi === "gnu" ? { libc: ["glibc"] } : {}),
        main: "baalda_node.node",
        files: ["baalda_node.node", "README.md", "LICENSE"],
      },
      null,
      2,
    ) + "\n",
  );
  present.push(t);
}

const main = join(out, "main");
mkdirSync(join(main, "dist"), { recursive: true });
cpSync(bundle, join(main, "dist/baalda.mjs"));
// The npm page: a short front page that links to docs/CLI.md for the rest.
cpSync(join(cli, "README.md"), join(main, "README.md"));
if (existsSync(join(repo, "LICENSE"))) cpSync(join(repo, "LICENSE"), join(main, "LICENSE"));
writeFileSync(
  join(main, "package.json"),
  JSON.stringify(
    {
      name,
      ...common,
      description: "Keep a Baalda vault in sync with a folder, from the command line. For servers, AI agents and backups.",
      keywords,
      type: "module",
      bin: { baalda: "dist/baalda.mjs" },
      engines: { node: ">=22" },
      files: ["dist/baalda.mjs", "README.md", "LICENSE"],
      optionalDependencies: Object.fromEntries(present.map((t) => [`${name}-${t}`, version])),
    },
    null,
    2,
  ) + "\n",
);
console.log(JSON.stringify({ name, version, targets: present }));
