import { describe, expect, it } from "vitest";
import { ApiError } from "../api";
import { AGENT_ACCESS_OPTIONS, AGENT_NAME_IDEAS, agentErrorMessage, agentNameProblem, pickAgentName } from "../agents";

describe("agent accounts (#435)", () => {
  it("suggested names: never one the vault has; numbered once every idea is used", () => {
    for (let seed = 0; seed < 50; seed++) {
      const taken = AGENT_NAME_IDEAS.filter((_, i) => (i * 7 + seed) % 3 === 0).map((n) => n.toUpperCase());
      const picked = pickAgentName(taken, () => (seed * 0.137) % 1);
      expect(AGENT_NAME_IDEAS).toContain(picked);
      expect(taken.map((t) => t.toLowerCase())).not.toContain(picked.toLowerCase());
    }
    const all = [...AGENT_NAME_IDEAS, "Agent Brown 2"];
    expect(pickAgentName(all, () => 0)).toBe("Agent Brown 3");
    for (const n of AGENT_NAME_IDEAS) expect(agentNameProblem(n)).toBeNull();
  });

  it("names: empty means the suggestion, at most 60 characters", () => {
    expect(agentNameProblem("")).toBeNull();
    expect(agentNameProblem("   ")).toBeNull();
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
    expect(agentErrorMessage(err(409, "too_many_drafts"), true)).toBe("Too many agents are being added right now. Finish or close the others, then try again.");
    expect(agentErrorMessage(err(409, "agent_not_finished"), true)).toBe("Finish adding this agent first.");
    expect(agentErrorMessage(err(402, "agent_limit_reached"), true)).toBe("Your plan's agents are all in use. Upgrade to Team to add more.");
    expect(agentErrorMessage(err(402, "agent_limit_reached"), false)).toMatch(/Ask the vault owner/);
    expect(agentErrorMessage(err(402, "seat_limit_reached"), true)).toBe("Every seat is in use. Add a seat in Billing first.");
    expect(agentErrorMessage(err(402, "seat_limit_reached"), false)).toBe("Every seat is in use. Ask the vault owner to add one.");
    // Team's hidden ceiling: no number, nothing about seats.
    expect(agentErrorMessage(err(409, "too_many_agents"), true)).toBe("You can't add more agents. Remove one to add another.");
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
