// SPDX-License-Identifier: Apache-2.0
//
// The clean-stop runner: steps in order, a failing step does not stop the
// rest, and a hung step cannot keep the process past its deadline.
import { describe, expect, it, vi } from "vitest";
import { runShutdown } from "../src/shutdown.js";

describe("runShutdown", () => {
  it("runs every step in order, each awaited, past a failing one", async () => {
    const seen: string[] = [];
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await runShutdown(
      [
        { name: "a", run: async () => { await new Promise((r) => setTimeout(r, 20)); seen.push("a"); } },
        { name: "b", run: () => { throw new Error("boom"); } },
        { name: "c", run: () => { seen.push("c"); } },
      ],
      1000,
    );
    err.mockRestore();
    expect(out).toBe("done");
    expect(seen).toEqual(["a", "c"]);
  });

  it("gives up at the deadline when a step hangs", async () => {
    const seen: string[] = [];
    const t0 = Date.now();
    const out = await runShutdown(
      [
        { name: "hang", run: () => new Promise(() => {}) },
        { name: "after", run: () => { seen.push("after"); } },
      ],
      100,
    );
    expect(out).toBe("deadline");
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(seen).toEqual([]);
  });
});
