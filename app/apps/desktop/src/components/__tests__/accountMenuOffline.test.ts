// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// Opened with no internet: the account bar still shows its person, "Offline",
// and a click asks the server again instead of asking them to sign in.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../lib/ipc", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  peekVaultStamp: vi.fn(async () => ({ organizationId: "o1" })),
}));

import { authManager } from "../../lib/auth/authManager";
import { useStore } from "../../store";
import { AccountMenu } from "../AccountMenu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLElement;
let root: Root;
const retryAuth = vi.fn();
const show = async (state: Record<string, unknown>) => {
  useStore.setState({
    session: null, vault: { path: "/v", name: "Team notes", epoch: 1 }, openFolderIsSynced: true,
    syncEnabled: false, retryAuth, ...state,
  } as never);
  await act(async () => { root.render(createElement(AccountMenu)); });
  return host.querySelector<HTMLButtonElement>(".identity-bar")!;
};

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  vi.spyOn(authManager, "savedAccount").mockReturnValue({ id: "u1", email: "ann@example.com", name: "Ann", image: null });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  retryAuth.mockClear();
});

it.each(["unknown", "signed-out"])("names the person and says Offline (%s)", async (authStatus) => {
  const bar = await show({ authStatus, authOffline: true });
  expect(bar.querySelector(".identity-line1")!.textContent).toBe("Ann");
  expect(bar.querySelector(".identity-line2")!.textContent).toBe("Offline");
  await act(async () => bar.click());
  expect(retryAuth).toHaveBeenCalledTimes(1);
});

it("really signed out shows no account", async () => {
  const bar = await show({ authStatus: "signed-out", authOffline: false });
  expect(bar.textContent).not.toContain("Ann");
  expect(bar.textContent).not.toContain("Offline");
});
