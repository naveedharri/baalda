// "Turn on sync" pressed while signed out runs once they're signed in, for
// the folder it was pressed for only, and is never left over for later.
import { describe, expect, it } from "vitest";
import { turnOnAfterAuthDecision } from "../../store";

const base = { requested: true, requestedPath: "/v/A", joined: false, openPath: "/v/A", syncEnabled: false };

describe("turnOnAfterAuthDecision", () => {
  it("turns sync on for the folder it was pressed for", () => {
    expect(turnOnAfterAuthDecision(base)).toBe(true);
  });
  it("does nothing when nothing was asked, or no folder was named", () => {
    expect(turnOnAfterAuthDecision({ ...base, requested: false })).toBe(false);
    expect(turnOnAfterAuthDecision({ ...base, requestedPath: null })).toBe(false);
  });
  it("does nothing after joining through an invitation", () => {
    expect(turnOnAfterAuthDecision({ ...base, joined: true })).toBe(false);
  });
  it("never turns sync on for another folder", () => {
    expect(turnOnAfterAuthDecision({ ...base, openPath: "/v/B" })).toBe(false);
    expect(turnOnAfterAuthDecision({ ...base, openPath: null })).toBe(false);
  });
  it("does nothing when the open vault already syncs", () => {
    expect(turnOnAfterAuthDecision({ ...base, syncEnabled: true })).toBe(false);
  });
});
