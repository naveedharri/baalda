import { describe, expect, it } from "vitest";
import { ApiError } from "../api";
import { AGENT_ACCESS_OPTIONS, agentErrorMessage, agentNameProblem } from "../agents";

describe("agent accounts (#435)", () => {
  it("names: required, at most 60 characters", () => {
    expect(agentNameProblem("")).toBe("Give the agent a name.");
    expect(agentNameProblem("   ")).toBe("Give the agent a name.");
    expect(agentNameProblem("Research agent")).toBeNull();
    expect(agentNameProblem("x".repeat(60))).toBeNull();
    expect(agentNameProblem("x".repeat(61))).toMatch(/60/);
  });

  it("starting access offers the invite's three levels, No access last with its hint", () => {
    expect(AGENT_ACCESS_OPTIONS.map((o) => o.value)).toEqual(["edit", "view", "none"]);
    expect(AGENT_ACCESS_OPTIONS.find((o) => o.value === "none")?.hint).toBeTruthy();
  });

  it("refusals read in plain words, and name who can fix a seat", () => {
    const err = (status: number, code: string) => new ApiError(status, code, { error: code, code });
    expect(agentErrorMessage(err(402, "agent_limit_reached"), true)).toBe("Free includes one agent. Upgrade to Team to add more.");
    expect(agentErrorMessage(err(402, "agent_limit_reached"), false)).toMatch(/Ask the vault owner/);
    expect(agentErrorMessage(err(402, "seat_limit_reached"), true)).toMatch(/Each agent takes a seat/);
    expect(agentErrorMessage(err(402, "seat_limit_reached"), false)).toMatch(/ask the vault owner/);
    expect(agentErrorMessage(err(402, "account_read_only"), true)).toMatch(/read-only/);
    expect(agentErrorMessage(err(409, "key_required"), true)).toMatch(/Open this vault/);
    expect(agentErrorMessage(err(404, "agent_not_found"), true)).toMatch(/no longer/);
    expect(agentErrorMessage(new Error("network down"), true)).toBe("network down");
    for (const m of [
      agentErrorMessage(err(402, "agent_limit_reached"), true),
      agentErrorMessage(err(402, "seat_limit_reached"), true),
    ]) {
      expect(m).not.toMatch(/server|sync|device/i);
    }
  });
});
