// Every timer the sync engine keeps is either counted by the place that says
// "nothing is owed" (SyncManager.pendingWork and the helpers it asks), or
// listed below with the reason it may be left running. A run of the command
// line that syncs once and stops waits on that answer; a timer nobody counts
// meant it said "Synced" while a file was still waiting to go up.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const dir = join(__dirname, "..");

/** The body of `name(...) {...}` in a source file (first declaration). */
function body(src: string, name: string): string {
  const at = src.search(new RegExp(`\\n\\s+(?:private |public )?${name}\\([^)]*\\)[^{]*\\{`));
  if (at < 0) throw new Error(`no ${name}()`);
  let i = src.indexOf("{", at);
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}" && --depth === 0) return src.slice(i, j + 1);
  }
  throw new Error(`unclosed ${name}()`);
}

/** Fields holding a timer, or a map of them. */
function timerFields(src: string): string[] {
  const out = new Set<string>();
  const one = /\n\s+(?:private |protected |public )?(?:readonly )?(\w+)\s*:\s*(?:ReturnType<typeof setTimeout>|unknown)\s*\|\s*null\s*=\s*null/g;
  const many = /\n\s+(?:private |protected |public )?(?:readonly )?(\w+)\s*=\s*new Map<string,\s*ReturnType<typeof setTimeout>>/g;
  for (const re of [one, many]) for (const m of src.matchAll(re)) out.add(m[1]);
  return [...out].sort();
}

const FILES: Record<string, { owed: string[]; exempt: Record<string, string> }> = {
  "docSession.ts": {
    owed: ["pendingWork"],
    exempt: {
      mapPublishTimer: "publishes the path index to the screen",
      statusHoldTimer: "holds a status label on screen",
      presenceRepushTimer: "presence only",
      channelWatchdog: "reconnects a stalled channel; the channel status is counted",
      crdtSweepTimer: "tidying of local history; the next start runs it again after its first pull",
      heldReaskTimer: "asks again every few minutes about notes the server refused; they are reported as not sent",
    },
  },
  "attachments.ts": {
    owed: ["isBusy"],
    exempt: {
      embedRefusalTimer: "asks again a minute after a plan refusal; reported as not sent",
      fileStatesTimer: "hands file marks to the sidebar",
    },
  },
  "vaultDocStore.ts": {
    owed: ["laggingCount"],
    exempt: {
      svTimer: "saved again when the store closes (destroyAll)",
      streamIdle: "lets a busy note's bridge go after a quiet spell; closing writes it",
    },
  },
  "binaryDeletes.ts": { owed: ["hasQueued"], exempt: {} },
  "deferredArrival.ts": { owed: ["armed"], exempt: {} },
};

describe("every engine timer is counted by pendingWork or exempt with a reason", () => {
  for (const [file, { owed, exempt }] of Object.entries(FILES)) {
    it(file, () => {
      const src = readFileSync(join(dir, file), "utf8");
      const counted = owed.map((m) => body(src, m)).join("\n");
      const missing = timerFields(src).filter(
        (f) => !(f in exempt) && !new RegExp(`this\\.${f}\\b`).test(counted),
      );
      expect(missing, `timers in ${file} that nothing counts`).toEqual([]);
      for (const f of Object.keys(exempt)) expect(timerFields(src), `stale exemption ${f}`).toContain(f);
    });
  }

  it("pendingWork asks each helper", () => {
    const owedBody = body(readFileSync(join(dir, "docSession.ts"), "utf8"), "pendingWork");
    for (const call of ["attachments?.isBusy()", "laggingCount()", "binaryDeletes?.hasQueued()", "deferredArrivalFlush.armed()"]) {
      expect(owedBody).toContain(call);
    }
  });
});
