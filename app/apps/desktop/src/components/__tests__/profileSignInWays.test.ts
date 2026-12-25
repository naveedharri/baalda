// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// Account Settings → Profile → "Sign-in": the ways this account can sign in
// (#404), read from the server's linked accounts.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const ways = vi.hoisted(() => ({ next: null as string[] | null, calls: 0 }));
vi.mock("../../lib/auth/authManager", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  const am = real.authManager as { api: Record<string, unknown> };
  am.api.signInMethods = async () => {
    ways.calls += 1;
    return ways.next;
  };
  return real;
});

import { ProfileTab } from "../AccountSettings";
import { useStore } from "../../store";

let host: HTMLDivElement;
let root: Root;
const session = (id: string) =>
  ({ user: { id, email: `${id}@example.com`, name: "Pat", image: null, emailVerified: true }, activeOrganizationId: null }) as never;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ways.calls = 0;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const shown = () =>
  [...(row()?.querySelectorAll(".profile-signin-way") ?? [])].map((li) => ({
    label: li.textContent,
    logo: li.querySelector("svg") !== null,
  }));

const row = () =>
  [...host.querySelectorAll(".profile-row")].find((r) => r.querySelector(".profile-row-title")?.textContent === "Sign-in");

it("lists every way in, in plain words", async () => {
  ways.next = ["microsoft", "credential"];
  useStore.setState({ session: session("u1") } as never);
  await act(async () => root.render(createElement(ProfileTab)));
  expect(shown()).toEqual([
    { label: "Password", logo: true },
    { label: "Microsoft", logo: true },
  ]);
  expect(row()?.textContent).toContain("The ways you can sign in to this account.");
});

it("shows each way with its own logo", async () => {
  ways.next = ["chatgpt", "google", "microsoft", "credential", "github"];
  useStore.setState({ session: session("u7") } as never);
  await act(async () => root.render(createElement(ProfileTab)));
  expect(shown().map((s) => s.label)).toEqual(["Password", "Google", "Microsoft", "ChatGPT"]);
  const fills = [...row()!.querySelectorAll(".profile-signin-way svg")].map((svg) =>
    [...svg.querySelectorAll("path")].map((p) => p.getAttribute("fill")).filter(Boolean).join(" "),
  );
  expect(fills[1]).toContain("#4285F4"); // Google's blue
  expect(fills[2]).toBe("#F25022 #7FBA00 #00A4EF #FFB900"); // Microsoft's four squares
  expect(fills[3]).toBe("currentColor"); // one mark, in the text colour (dark mode too)
});

it("shows nothing when the server can't say (no guessing)", async () => {
  ways.next = null;
  useStore.setState({ session: session("u2") } as never);
  await act(async () => root.render(createElement(ProfileTab)));
  expect(row()).toBeUndefined();
});

it("signing out and back in with the tab open doesn't break it", async () => {
  ways.next = ["credential"];
  useStore.setState({ session: session("u5") } as never);
  await act(async () => root.render(createElement(ProfileTab)));
  expect(row()).toBeDefined();
  await act(async () => useStore.setState({ session: null } as never));
  expect(host.textContent).toBe("");
  await act(async () => useStore.setState({ session: session("u6") } as never));
  expect(row()?.textContent).toContain("Password");
});

it("reads again for another account, never showing the previous one's", async () => {
  ways.next = ["google"];
  useStore.setState({ session: session("u3") } as never);
  await act(async () => root.render(createElement(ProfileTab)));
  expect(row()?.textContent).toContain("Google");
  ways.next = ["credential"];
  await act(async () => useStore.setState({ session: session("u4") } as never));
  expect(row()?.textContent).toContain("Password");
  expect(row()?.textContent).not.toContain("Google");
  expect(ways.calls).toBe(2);
});
