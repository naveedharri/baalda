// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
import { beforeEach, expect, it } from "vitest";
import { isNewAccount, readSignupAnswers, saveSignupAnswers } from "../signupQuestions";

const A = "https://api.example.com";
beforeEach(() => localStorage.clear());

it("keeps answers apart by account and by server", () => {
  saveSignupAnswers(A, "u1", { heard: "google", forWhom: "team", skipped: false });
  expect(readSignupAnswers(A, "u1")).toMatchObject({ heard: "google", forWhom: "team", skipped: false });
  expect(readSignupAnswers(A, "u2")).toBeNull();
  expect(readSignupAnswers("https://notes.example.com", "u1")).toBeNull();
});

it("remembers a skip, so nobody is asked twice", () => {
  saveSignupAnswers(A, "u1", { heard: null, forWhom: null, skipped: true });
  expect(readSignupAnswers(A, "u1")?.skipped).toBe(true);
});

it("calls an account new only when it was just made", () => {
  const now = Date.parse("2026-12-11T10:00:00Z");
  expect(isNewAccount("2026-12-11T09:59:00Z", now)).toBe(true);
  expect(isNewAccount("2026-12-01T09:59:00Z", now)).toBe(false);
  expect(isNewAccount(undefined, now)).toBe(false);
  expect(isNewAccount("not a date", now)).toBe(false);
});
