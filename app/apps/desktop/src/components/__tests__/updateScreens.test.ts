// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UpdateGateView, updateFailureText, updateGateProgress } from "../UpdateGateView";
import { WhatsNewDialog } from "../WhatsNewDialog";
import * as ipc from "../../lib/ipc";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../lib/celebrate/celebrate", () => ({ runConfetti: () => () => {} }));
vi.mock("../../lib/ipc", () => ({ openExternal: vi.fn(async () => {}) }));

async function mount(el: ReturnType<typeof createElement>) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(el));
  return host;
}

describe("update card", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("says where the update stands, step by step", () => {
    expect(updateGateProgress({ phase: "checking" })).toMatchObject({ step: 0, text: "Checking for the update…" });
    expect(
      updateGateProgress({ phase: "downloading", version: "1", downloaded: 41_600_000, total: 96_800_000 }),
    ).toEqual({ step: 0, pct: 43, text: "43% · 41.6 of 96.8 MB" });
    expect(updateGateProgress({ phase: "downloading", version: "1", downloaded: 5_000_000, total: 0 })).toMatchObject({
      pct: null,
      text: "5.0 MB downloaded",
    });
    expect(updateGateProgress({ phase: "installing", version: "1" }).step).toBe(1);
    expect(updateGateProgress({ phase: "ready", version: "1" }).step).toBe(2);
  });

  it("shows the app icon, the version and the current step", async () => {
    const host = await mount(
      createElement(UpdateGateView, {
        update: { phase: "installing", version: "0.1.115" },
        version: "0.1.115",
        launching: true,
        required: null,
        working: true,
        onRetry: async () => {},
        onDownloadManually: () => {},
        onReload: () => {},
      }),
    );
    expect(host.querySelector(".update-gate-icon img")).not.toBeNull();
    expect(host.querySelector("h1")?.textContent).toBe("Updating Baalda");
    expect(host.querySelector(".update-gate-version")?.textContent).toBe("v0.1.115");
    const steps = [...host.querySelectorAll(".update-gate-steps li")].map((li) => li.className);
    expect(steps).toEqual(["is-done", "is-now", ""]);
  });
});

describe("update card when the install stops", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  const UNPACK =
    "failed to unpack `Baalda.app/Contents/Resources/icon.icns` into `/var/folders/7d/8h4zmglj7mb6z_70yj3b4vzm0000gn/T/tauri_updated_appVIpeu/Contents/Resources/icon.icns`";

  const failedCard = (update: Parameters<typeof UpdateGateView>[0]["update"]) =>
    createElement(UpdateGateView, {
      update,
      version: "0.1.115",
      launching: false,
      required: "0.1.115",
      working: false,
      onRetry: async () => {},
      onDownloadManually: () => {},
      onReload: () => {},
    });

  it("names the real reason, and blames the connection only for network failures", () => {
    expect(updateFailureText(UNPACK)).toMatch(/couldn\u2019t be unpacked on this computer/);
    expect(updateFailureText(UNPACK)).not.toMatch(/connection/);
    expect(updateFailureText("error sending request for url (https://github.com/…)")).toMatch(/internet connection/);
    expect(updateFailureText("None of the fallback platforms were found")).toMatch(/still being published/);
    expect(updateFailureText("signature verification failed")).toMatch(/safety check/);
    expect(updateFailureText("Permission denied (os error 13)")).toMatch(/didn\u2019t allow it/);
    expect(updateFailureText("")).toMatch(/Something went wrong/);
  });

  it("keeps the raw error and its long path behind Show details", async () => {
    const host = await mount(failedCard({ phase: "failed", version: "0.1.115", message: UNPACK }));
    const text = host.querySelector(".update-gate-card p")!.textContent!;
    expect(text).not.toContain("/var/folders");
    expect(text).toContain("couldn\u2019t be unpacked");
    expect(host.querySelector(".update-gate-details-text")).toBeNull();
    const toggle = host.querySelector<HTMLButtonElement>(".update-gate-details-toggle")!;
    expect(toggle.textContent).toBe("Show details");
    await act(async () => toggle.click());
    expect(host.querySelector(".update-gate-details-text")?.textContent).toBe(UNPACK);
    expect(toggle.textContent).toBe("Hide details");
  });

  it("lets someone keep working when the server wants a version nobody can get", async () => {
    const onContinue = vi.fn();
    const props = { update: { phase: "failed", version: "", message: "x" } as const, version: null, launching: false, working: false, onRetry: async () => {}, onDownloadManually: () => {}, onReload: () => {}, onContinue };
    const host = await mount(createElement(UpdateGateView, { ...props, required: "" }));
    const go = [...host.querySelectorAll("button")].find((b) => b.textContent === "Keep working without sync")!;
    await act(async () => go.click());
    expect(onContinue).toHaveBeenCalledTimes(1);
    const known = await mount(createElement(UpdateGateView, { ...props, required: "0.1.115" }));
    expect(known.textContent).not.toContain("Keep working without sync");
  });

  it("says the update is still being published while a retry waits for it", async () => {
    const host = await mount(failedCard({ phase: "pending", version: "0.1.115" }));
    expect(host.querySelector(".update-gate-card p")!.textContent).toContain("still being published");
    expect(host.querySelector(".update-gate-details-toggle")).toBeNull();
  });
});

describe("What's New with a video", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  const video = { id: "AbC123xyz_0", url: "https://www.youtube.com/watch?v=AbC123xyz_0", title: "Access groups" };

  it("opens the video on YouTube in the browser when tapped, never an embedded player", async () => {
    const host = await mount(
      createElement(WhatsNewDialog, {
        version: "0.1.115",
        notes: [{ title: "Access groups", detail: "One place." }],
        video,
        onClose: () => {},
      }),
    );
    expect(host.ownerDocument.querySelector(".whats-new-badge-icon img")).toBeNull();
    expect(host.ownerDocument.querySelector("iframe")).toBeNull();
    const poster = host.ownerDocument.querySelector<HTMLButtonElement>(".whats-new-poster")!;
    expect(poster.textContent).toContain("Access groups");
    await act(async () => poster.click());
    expect(ipc.openExternal).toHaveBeenCalledWith("https://www.youtube.com/watch?v=AbC123xyz_0");
    expect(host.ownerDocument.querySelector("iframe")).toBeNull();
    expect(host.ownerDocument.querySelector(".whats-new-youtube")).not.toBeNull();
  });

  it("without a video it is today's card", async () => {
    const host = await mount(
      createElement(WhatsNewDialog, { version: "0.1.115", notes: [{ title: "A", detail: "B" }], video: null, onClose: () => {} }),
    );
    expect(host.ownerDocument.querySelector(".whats-new-video-block")).toBeNull();
    expect(host.ownerDocument.querySelectorAll(".whats-new-notes li").length).toBe(1);
  });
});
