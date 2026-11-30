// @vitest-environment jsdom
//
// The audio/video preview pane on Linux plays from a `blob:` URL read through
// the vault, because WebKitGTK's player refuses `asset:` (#424); a file over
// the in-memory cap gets the card instead. Same harness as
// filePreviewRouting.test.ts (no JSX, no Testing Library).

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fileStat = vi.fn(async () => ({ size: 26_000, modified: 1 }));
const readBinaryFile = vi.fn(async () => new Uint8Array([1, 2, 3]));

vi.mock("../../lib/ipc", () => ({
  fileStat: (...a: unknown[]) => fileStat(...(a as [])),
  readBinaryFile: (...a: unknown[]) => readBinaryFile(...(a as [])),
  openInFileManager: async () => {},
  revealInFileManager: async () => {},
  revealLabel: () => "Reveal in Files",
}));
vi.mock("../../lib/platform", () => ({ platformClass: () => "linux" }));

const state = { vault: { path: "/Vault", epoch: 1 } };
vi.mock("../../store", () => ({
  useStore: Object.assign((sel: (s: typeof state) => unknown) => sel(state), {
    getState: () => state,
  }),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async () => undefined,
  convertFileSrc: (p: string) => `asset://localhost/${encodeURIComponent(p)}`,
}));

const { FilePreview } = await import("../FilePreview");
const { _resetMediaBlobsForTest, BLOB_MEDIA_MAX_BYTES } = await import("../../lib/media/blobMedia");
await Promise.all([import("../viewers/VideoView"), import("../viewers/AudioView")]);

let host: HTMLDivElement;
let root: Root;

beforeAll(() => {
  HTMLMediaElement.prototype.canPlayType = () => "maybe";
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  vi.clearAllMocks();
  URL.createObjectURL = vi.fn(() => "blob:test/1");
  URL.revokeObjectURL = vi.fn();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  _resetMediaBlobsForTest();
});

async function mount(path: string) {
  await act(async () => {
    root.render(createElement(FilePreview, { path }));
  });
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("FilePreview media on Linux", () => {
  it("plays audio from a blob URL read through the vault", async () => {
    await mount("Media/theme.mp3");
    const el = host.querySelector("audio") as HTMLAudioElement;
    expect(el.getAttribute("src")).toBe("blob:test/1");
    expect(readBinaryFile).toHaveBeenCalledWith("Media/theme.mp3");
  });

  it("plays video from a blob URL too", async () => {
    await mount("Media/demo.mp4");
    expect((host.querySelector("video") as HTMLVideoElement).getAttribute("src")).toBe(
      "blob:test/1",
    );
  });

  it("shows the card for a file over the cap, without reading it", async () => {
    fileStat.mockResolvedValueOnce({ size: BLOB_MEDIA_MAX_BYTES + 1, modified: 1 });
    await mount("Media/long.mp4");
    expect(host.querySelector("video")).toBeNull();
    expect(host.textContent).toContain("Open it in another player.");
    expect(readBinaryFile).not.toHaveBeenCalled();
  });
});
