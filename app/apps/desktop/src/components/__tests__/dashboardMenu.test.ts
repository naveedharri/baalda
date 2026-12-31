// @vitest-environment jsdom
// "Set as my home" did nothing on a Mac: a pressed button takes no focus there,
// so the menu saw its focus go nowhere and closed before the click.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DashboardMenu } from "../DashboardMenu";

let root: Root;
const run = vi.fn();
const details = () => document.querySelector("details")!;
beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  run.mockClear();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(DashboardMenu, { items: [{ label: "Set as my home", run }] })));
  details().open = true;
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; });

it("stays open when the focus goes nowhere, then runs what was clicked and closes", async () => {
  await act(async () => { details().querySelector("summary")!.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null })); });
  expect(details().open).toBe(true);
  await act(async () => { document.querySelector("button")!.click(); });
  expect(run).toHaveBeenCalledTimes(1);
  expect(details().open).toBe(false);
});

it("closes on a press elsewhere, on a click into the page, and on Escape", async () => {
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(details().open).toBe(false);
  details().open = true;
  window.dispatchEvent(new Event("blur"));
  expect(details().open).toBe(false);
  details().open = true;
  await act(async () => { details().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(details().open).toBe(false);
});
