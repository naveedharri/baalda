import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SYNC_LOCK_LOST_EVENT, isFolderInUse } from "../ipc";

// The app tells a refused open (the command line keeps the folder) by the
// start of Rust's message: the two must not drift.
describe("folder in use", () => {
  it("matches the Rust refusal text", () => {
    const rust = readFileSync(join(__dirname, "../../../../../crates/baalda-core/src/sync_lock.rs"), "utf8");
    const m = /pub const FOLDER_IN_USE: &str = "([^"]+)";/.exec(rust);
    expect(m?.[1]).toBe("This folder is in use");
    expect(isFolderInUse(`Error: ${m![1]} by the Baalda command line on box. Stop it there first.`)).toBe(true);
    expect(isFolderInUse("Could not open the index")).toBe(false);
  });
  it("listens for the event Rust sends when another app took the folder", () => {
    const rust = readFileSync(join(__dirname, "../../../../../crates/baalda-core/src/sync_lock.rs"), "utf8");
    expect(/pub const LOCK_LOST_EVENT: &str = "([^"]+)";/.exec(rust)?.[1]).toBe(SYNC_LOCK_LOST_EVENT);
  });
});
