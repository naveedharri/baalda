// @vitest-environment jsdom
// A side card's question: what is typed is what is sent, and a failed send says so.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  message: null as unknown,
  answer: vi.fn(async (..._a: unknown[]) => {}),
  busy: vi.fn(),
  resolve: vi.fn(),
  play: vi.fn(),
}));
vi.mock("../lib/messages/center", () => ({
  answerMessage: h.answer,
  messageBeingAnswered: h.busy,
  resolveMessage: h.resolve,
  currentMessage: () => h.message,
  messageShown: () => {},
  subscribeMessage: () => () => {},
}));
vi.mock("../lib/ipc", () => ({ openExternal: vi.fn(async () => {}) }));
vi.mock("./MessagePopup", () => ({ MessageIcon: () => null, runMessageAction: vi.fn(async () => {}) }));
vi.mock("./onboarding/StartVideo", () => ({ playVideo: h.play }));

import { MessageCard } from "./MessageCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });

const message = (spec: object) => ({ key: "k", display: "card", actions: [], bodyVars: {}, spec: { id: "m", title: "How is it?", body: "B", ...spec } });
let unmount = () => {};
function show(spec: object) {
  h.message = message(spec);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(createElement(MessageCard)));
  unmount = () => act(() => root.unmount());
}
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === label);
const click = (label: string) => act(async () => button(label)!.click());

afterEach(() => {
  unmount();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("side card", () => {
  it("sends the choice with the words typed, and keeps them when sending fails", async () => {
    show({ ask: { choices: [{ id: "good", label: "Good" }, { id: "bad", label: "Bad" }], text: true } });
    expect(button("Send")).toBeUndefined();
    await click("Bad");
    expect(h.busy).toHaveBeenCalled();
    const box = document.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Too slow");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    h.answer.mockRejectedValueOnce(new Error("offline"));
    vi.spyOn(console, "warn").mockImplementationOnce(() => {});
    await click("Send");
    expect(document.querySelector("[role=alert]")).not.toBeNull();
    expect(document.querySelector("textarea")!.value).toBe("Too slow");
    await click("Send");
    expect(h.answer).toHaveBeenLastCalledWith(h.message, "bad", "Too slow");
    expect(document.querySelector("[role=alert]")).toBeNull();
  });

  it("is not a dialog, plays its video, drops a broken picture, and closes", async () => {
    show({ image: { url: "https://x.test/a.png" }, video: { youtube: "KI73txuiDCc", title: "Tour" } });
    expect(document.querySelector("[role=dialog]")).toBeNull();
    act(() => void document.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(document.querySelector("img")).toBeNull();
    await click("Play video: Tour");
    expect(h.play).toHaveBeenCalledWith({ id: "KI73txuiDCc", title: "Tour" }, expect.anything());
    await click("Close");
    expect(h.resolve).toHaveBeenCalledWith(h.message, "dismiss");
  });
});
