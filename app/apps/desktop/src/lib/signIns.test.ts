import { describe, expect, it } from "vitest";
import { pickNotice } from "./signIns";
import type { SignInRow } from "./api";

const row = (id: string, over: Partial<SignInRow> = {}): SignInRow => ({
  id,
  name: "a Mac",
  platform: "macos",
  signedInAt: "2026-12-12T10:00:00Z",
  lastUsedAt: "2026-12-12T10:00:00Z",
  thisComputer: false,
  needsAnswer: false,
  ...over,
});

describe("new sign-in notice", () => {
  it("asks about another sign-in the server marks, never this computer's, and not one put off", () => {
    expect(pickNotice([row("a"), row("me", { thisComputer: true, needsAnswer: true })], new Set())).toBeNull();
    expect(pickNotice([row("a"), row("b", { needsAnswer: true })], new Set())?.id).toBe("b");
    expect(pickNotice([row("b", { needsAnswer: true })], new Set(["b"]))).toBeNull();
  });
});
