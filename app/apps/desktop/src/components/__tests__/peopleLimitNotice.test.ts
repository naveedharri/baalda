import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiError } from "../../lib/api";
import { PeopleLimitNotice, inviteLimitError } from "../PeopleLimitNotice";

const refused = (body: Record<string, unknown>) => new ApiError(402, "member_limit_reached", { error: "member_limit_reached", ...body });
const text = (props: Parameters<typeof PeopleLimitNotice>[0]) =>
  renderToStaticMarkup(createElement(PeopleLimitNotice, props)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("a refused invite names the plan the account is on", () => {
  it("Plus, when the refusal says so", () => {
    expect(text({ error: refused({ limit: 2, plan: "plus" }), canManageBilling: true })).toContain("Plus includes 2 people. Upgrade to Team to add more.");
    expect(text({ error: refused({ limit: 2, plan: "plus" }), canManageBilling: false, ownerName: "Ada" })).toContain("Plus includes 2 people. Ask Ada to upgrade to Team.");
  });
  it("Plus, from the account the dialog knows, when the refusal is only a word (several addresses)", () => {
    const e = inviteLimitError("member_limit_reached")!;
    expect(text({ error: e, canManageBilling: true, freeLimit: 2, plan: "plus" })).toContain("Plus includes 2 people.");
  });
  it("Free stays Free, and an older server's refusal (no plan) reads as before", () => {
    expect(text({ error: refused({ limit: 2, plan: "free" }), canManageBilling: true, plan: "plus" })).toContain("Free includes 2 people.");
    expect(text({ error: refused({ limit: 3 }), canManageBilling: true })).toContain("Free includes 3 people.");
  });
});
