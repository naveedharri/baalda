// SPDX-License-Identifier: Apache-2.0
//
// A clean stop writes what lives only in memory before the process exits.

export interface ShutdownStep {
  name: string;
  run: () => unknown;
}

/**
 * Run `steps` in order, each awaited; a failing step is logged and the next
 * one still runs. Resolves `"done"`, or `"deadline"` once `deadlineMs` has
 * passed (the steps still running are abandoned: what they had not written is
 * already written down elsewhere and is picked up by the next process).
 */
export async function runShutdown(steps: ShutdownStep[], deadlineMs: number): Promise<"done" | "deadline"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => resolve("deadline"), deadlineMs);
  });
  const work = (async (): Promise<"done"> => {
    for (const step of steps) {
      try {
        await step.run();
      } catch (err) {
        console.error(`[shutdown] ${step.name} failed:`, err);
      }
    }
    return "done";
  })();
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
