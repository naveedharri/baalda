import { describe, expect, it } from "vitest";
import { githubTokenKey } from "../github";

describe("githubTokenKey", () => {
  it("is per server (trailing slashes ignored), per vault and per account", () => {
    expect(githubTokenKey(" https://api.test/ ", "org-1", "u1")).toBe("baalda.skills.github:https://api.test|org-1|u1");
    expect(githubTokenKey("https://api.test", "org-2", "u1")).not.toBe(githubTokenKey("https://api.test", "org-1", "u1"));
    expect(githubTokenKey("https://api.test", "org-1", "u2")).not.toBe(githubTokenKey("https://api.test", "org-1", "u1"));
  });
});
