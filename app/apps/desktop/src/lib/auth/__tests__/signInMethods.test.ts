// SPDX-License-Identifier: Apache-2.0
import { expect, it } from "vitest";
import { signInMethodLabels } from "../signInMethods";

it("names each way in plain words, in a fixed order, once", () => {
  expect(signInMethodLabels(["microsoft", "credential", "google", "microsoft"])).toEqual([
    "Password",
    "Google",
    "Microsoft",
  ]);
  expect(signInMethodLabels(["microsoft"])).toEqual(["Microsoft"]);
});

it("leaves out providers it doesn't know instead of showing ids", () => {
  expect(signInMethodLabels(["github", "credential"])).toEqual(["Password"]);
  expect(signInMethodLabels([])).toEqual([]);
});
