// Every setting the server reads is listed in the Railway config and in
// .env.example. A setting missing from `app/.railway/railway.ts` is DELETED from
// the service on the next `railway config apply` (only listed names are kept),
// and .env.example is where a self-hoster learns the setting exists.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SERVER = join(import.meta.dirname, "..");
const SRC = join(SERVER, "src");
const RAILWAY = readFileSync(join(SERVER, "../../.railway/railway.ts"), "utf8");
const EXAMPLE = readFileSync(join(SERVER, ".env.example"), "utf8");

/** The helpers that read a setting by its name (config.ts and its neighbours). */
const READERS = ["optional", "required", "int", "envInt", "positiveEnvInt", "envFlag", "setting"];
/** Read by one-off command-line tools, never by the running server. */
const TOOLS_ONLY = new Set(["BAALDA_TOKEN", "BAALDA_URL", "VITEST"]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return relative(SRC, p) === "scripts" ? [] : files(p);
    return p.endsWith(".ts") && !p.endsWith(".test.ts") ? [p] : [];
  });
}

function settingsRead(): Map<string, string> {
  const found = new Map<string, string>();
  const reader = new RegExp(`\\b(?:${READERS.join("|")})\\(\\s*"([A-Z][A-Z0-9_]{2,})"`, "g");
  for (const f of files(SRC)) {
    const text = readFileSync(f, "utf8");
    for (const re of [/process\.env\.([A-Z][A-Z0-9_]{2,})/g, /process\.env\[\s*"([A-Z][A-Z0-9_]{2,})"\s*\]/g, reader]) {
      for (const m of text.matchAll(re)) if (!TOOLS_ONLY.has(m[1])) found.set(m[1], relative(SERVER, f));
    }
  }
  return found;
}

describe("server settings lists", () => {
  const read = settingsRead();

  it("finds the settings each kind of reader reads", () => {
    // One from each reader, so a renamed helper can't silently empty the check.
    for (const name of ["DATABASE_URL", "BETTER_AUTH_URL", "PORT", "MCP_RATE_LIMIT_BURST", "MAX_BLOB_BYTES", "BLOB_GC_ENABLED", "VAULT_MASTER_KEY", "PG_WORK_MEM", "AI_SETUP_URL"]) {
      expect(read.has(name), name).toBe(true);
    }
  });

  it("every setting is kept by the Railway config", () => {
    const missing = [...read].filter(([name]) => !RAILWAY.includes(`"${name}"`)).map(([n, f]) => `${n} (${f})`);
    expect(missing).toEqual([]);
  });

  it("every setting is written up in .env.example", () => {
    const missing = [...read].filter(([name]) => !new RegExp(`\\b${name}\\b`).test(EXAMPLE)).map(([n, f]) => `${n} (${f})`);
    expect(missing).toEqual([]);
  });
});
