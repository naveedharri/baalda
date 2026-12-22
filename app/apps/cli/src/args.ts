// Reading the command line's words and options.

import { CliError, EXIT } from "./config";
import type { Flags } from "./out";

/** Options that stand alone. */
const BOOLEAN = new Set(["json", "watch", "with-token", "upload-folder", "no-browser", "verbose", "help", "version", "background", "all"]);
/** Options that take a value. */
const VALUED = new Set(["vault", "server", "mode", "timeout"]);

export function parseArgs(argv: string[]): { words: string[]; flags: Flags } {
  const words: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      words.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split(/=(.*)/s, 2);
      // A mistyped option must not pass unnoticed (`--wach` would sync once and stop).
      if (!BOOLEAN.has(k) && !VALUED.has(k)) throw new CliError(`There is no option --${k}. See: baalda help`, EXIT.error);
      if (BOOLEAN.has(k)) {
        if (v !== undefined) throw new CliError(`--${k} takes no value.`, EXIT.error);
        flags[k] = true;
      } else if (v !== undefined && v !== "") flags[k] = v;
      else if (v === undefined && i + 1 < argv.length && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
      else throw new CliError(`--${k} needs a value.`, EXIT.error);
    } else if (a === "-h") flags.help = true;
    else if (a === "-v") flags.version = true;
    else if (a.startsWith("-") && a.length > 1) throw new CliError(`There is no option ${a}. See: baalda help`, EXIT.error);
    else words.push(a);
  }
  if (flags.timeout !== undefined) {
    const n = Number(flags.timeout);
    if (!Number.isFinite(n) || n <= 0) throw new CliError("--timeout is a number of minutes, like 30.", EXIT.error);
  }
  return { words, flags };
}
