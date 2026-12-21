import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CLI_SIGN_IN_FEATURE, cleanCliCode } from "../SignInCommandLine";

describe("Sign in a command line", () => {
  it("reads the code the way the server does", () => {
    expect(cleanCliCode("abcd-efgh")).toBe("ABCDEFGH");
    expect(cleanCliCode(" ab cd ef gh ")).toBe("ABCDEFGH");
    expect(cleanCliCode("ABCD-EFG")).toBeNull();
    expect(cleanCliCode("ABCD-EFGH-1")).toBeNull();
    expect(cleanCliCode("ABCD_EFGH")).toBeNull();
  });
  it("asks for the feature the server names", () => {
    const server = readFileSync(join(__dirname, "../../../../server/src/auth/cli-sign-in.ts"), "utf8");
    expect(server).toContain(`CLI_SIGN_IN_FEATURE = "${CLI_SIGN_IN_FEATURE}"`);
  });
});
