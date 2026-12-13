// @vitest-environment jsdom
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const copied: string[] = [];
vi.mock("../../lib/clipboard", () => ({
  copySensitiveText: vi.fn(async (t: string) => { copied.push(t); return true; }),
  SENSITIVE_COPIED_MESSAGE: "Copied",
}));
vi.mock("../../lib/toast", () => ({ toast: vi.fn() }));

import { TokenCopy } from "../McpTab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); copied.length = 0; });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const row = { id: "t1", name: "Robot token", tokenPrefix: "mcp_AbCdEf…", createdAt: "", lastUsedAt: null, useCount: 0, lastClient: null };

describe("copying a token again from its row", () => {
  it("fetches the token only when Copy is pressed, and copies it", async () => {
    const fetchToken = vi.fn(async () => "mcp_AbCdEf_the_rest");
    await act(async () => root.render(createElement(TokenCopy, { row: { ...row, copyable: true }, fetchToken })));
    expect(fetchToken).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("the_rest");
    expect(host.textContent).toContain("mcp_AbCdEf");
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Copy")!;
    await act(async () => { btn.click(); await Promise.resolve(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(fetchToken).toHaveBeenCalledTimes(1);
    expect(copied).toEqual(["mcp_AbCdEf_the_rest"]);
  });

  it("a token that wasn't kept says so and offers no Copy", async () => {
    await act(async () => root.render(createElement(TokenCopy, { row: { ...row, copyable: false }, fetchToken: vi.fn() })));
    expect(host.textContent).toContain("can't be shown again");
    expect(host.querySelector("button")).toBeNull();
  });

  it("an older server (no flag) shows nothing", async () => {
    await act(async () => root.render(createElement(TokenCopy, { row, fetchToken: vi.fn() })));
    expect(host.innerHTML).toBe("");
  });
});
