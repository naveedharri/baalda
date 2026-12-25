import { describe, expect, it } from "vitest";
import {
  domainList,
  noPasswordHint,
  signInErrorCopy,
  signUpDomainsHint,
  signUpErrorMessage,
  socialSignInErrorMessage,
} from "../signInErrorCopy";

describe("signInErrorCopy", () => {
  it("shows only the main sentence on the first failure", () => {
    expect(signInErrorCopy("Invalid email or password", { socialLabels: ["Google"], attempts: 1 })).toEqual({
      message: "Invalid email or password.",
      hint: null,
    });
  });

  it("adds the hint from the second failure for the same email", () => {
    expect(signInErrorCopy("Invalid email or password", { socialLabels: ["Google"], attempts: 2 }).hint).toBe(
      "Signed up with Google? Use Continue with Google, or reset your password.",
    );
  });

  it("names every sign-in this server offers, and only those", () => {
    expect(noPasswordHint(["Microsoft"])).toBe(
      "Signed up with Microsoft? Use Continue with Microsoft, or reset your password.",
    );
    expect(noPasswordHint(["Google", "Microsoft"])).toBe(
      "Signed up with Google or Microsoft? Use that button, or reset your password.",
    );
    expect(noPasswordHint(["Google", "Microsoft", "ChatGPT"])).toBe(
      "Signed up with Google, Microsoft or ChatGPT? Use that button, or reset your password.",
    );
  });

  it("never shows the hint when no Google or Microsoft sign-in is offered", () => {
    expect(signInErrorCopy("Invalid email or password", { socialLabels: [], attempts: 5 }).hint).toBeNull();
  });

  it("passes other errors through unchanged", () => {
    expect(signInErrorCopy("Network error", { socialLabels: ["Google"], attempts: 3 })).toEqual({
      message: "Network error",
      hint: null,
    });
  });
});

describe("socialSignInErrorMessage", () => {
  it("explains the refusals the server forwards", () => {
    expect(socialSignInErrorMessage("Sign-in failed: account_not_linked", "Microsoft")).toMatch(
      /already has a Baalda account/,
    );
    expect(socialSignInErrorMessage("Sign-in failed: signup_disabled", "Microsoft")).toMatch(
      /New accounts are turned off/,
    );
    expect(socialSignInErrorMessage("Sign-in failed: email_not_found", "Microsoft")).toBe(
      "Microsoft didn't share your email address. Ask your IT team, or sign in another way.",
    );
    expect(socialSignInErrorMessage("Sign-in failed: email_not_found", "ChatGPT")).toBe(
      "ChatGPT didn't share a confirmed email address. Confirm your email in ChatGPT, or sign in another way.",
    );
    expect(socialSignInErrorMessage("Sign-in failed: access_denied", "Google")).toMatch(/cancelled/);
  });

  it("covers a timeout and anything unknown with plain sentences", () => {
    expect(socialSignInErrorMessage("Sign-in timed out", "Google")).toBe(
      "The browser didn't finish signing in. Try again.",
    );
    expect(socialSignInErrorMessage("Sign-in failed: unknown", "Google")).toBe(
      "Sign-in didn't go through. Try again.",
    );
    expect(socialSignInErrorMessage("oauth: no listen in progress", "Google")).toBe(
      "Sign-in didn't go through. Try again.",
    );
  });
});

describe("sign-up limited to some email domains (#447)", () => {
  it("names the domains plainly", () => {
    expect(domainList(["example.com"])).toBe("@example.com");
    expect(domainList(["a.com", "b.com"])).toBe("@a.com or @b.com");
    expect(domainList(["a.com", "b.com", "c.com"])).toBe("@a.com, @b.com or @c.com");
  });

  it("shows a line under Sign up only when the server limits it", () => {
    expect(signUpDomainsHint(null)).toBeNull();
    expect(signUpDomainsHint([])).toBeNull();
    expect(signUpDomainsHint(["example.com"])).toBe(
      "Only email addresses ending in @example.com can make a new account here.",
    );
  });

  it("turns the server's refusal into words, by password or by Google/Microsoft", () => {
    expect(signUpErrorMessage("email_domain_not_allowed", ["example.com"])).toMatch(/ending in @example\.com/);
    expect(signUpErrorMessage("email_domain_not_allowed", null)).toMatch(/only for some email addresses/);
    expect(signUpErrorMessage("User already exists", ["example.com"])).toBe("User already exists");
    expect(socialSignInErrorMessage("Sign-in failed: email_domain_not_allowed", "Google", ["example.com"])).toMatch(
      /ending in @example\.com/,
    );
    expect(socialSignInErrorMessage("Sign-in failed: email_domain_not_allowed", "Microsoft")).toMatch(
      /only for some email addresses/,
    );
  });
});
