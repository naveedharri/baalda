// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
// The top-bar chip of a synced vault opened with no internet says "Offline",
// never "Local only"; a vault that never synced still says "Local only".
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { useStore } from "../store";
import { SyncIndicator } from "../App";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it.each([
  [true, "Offline"],
  [false, "Local only"],
])("opened offline, folder synced: %s", async (openFolderIsSynced, words) => {
  useStore.setState({
    session: null, authStatus: "signed-out", authOffline: true, openFolderIsSynced,
    vault: { path: "/v", name: "Team notes", epoch: 1 }, syncEnabled: false,
  } as never);
  await act(async () => { root.render(createElement(SyncIndicator, { noteOpen: true })); });
  expect(host.textContent).toContain(words);
});
