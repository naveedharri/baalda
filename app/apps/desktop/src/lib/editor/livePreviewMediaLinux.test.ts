// @vitest-environment jsdom
//
// On Linux a note's audio/video embed plays from a `blob:` URL, because
// WebKitGTK's player refuses the `asset:` scheme (#424). Elsewhere it keeps
// streaming `asset:` (livePreviewMedia.test.ts).

import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipcMock = vi.hoisted(() => ({
  openExternal: vi.fn(),
  fileStat: vi.fn(),
  readBinaryFile: vi.fn(),
}));
vi.mock("../ipc", () => ipcMock);
vi.mock("../platform", () => ({ platformClass: () => "linux" }));

import { _resetMediaBlobsForTest, BLOB_MEDIA_MAX_BYTES } from "../media/blobMedia";
import { createEditorState } from "./index";

function mount(doc: string): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({
    state: createEditorState({
      doc,
      getTitles: () => [],
      onNavigate: () => {},
      resolveAsset: (src: string) => `asset://localhost/%2Fvault${encodeURIComponent(src)}`,
    } as never),
    parent,
  });
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => "blob:test/1");
  URL.revokeObjectURL = vi.fn();
  ipcMock.fileStat.mockResolvedValue({ size: 26_000, modified: 1 });
  ipcMock.readBinaryFile.mockResolvedValue(new Uint8Array([1, 2, 3]));
});

afterEach(() => {
  _resetMediaBlobsForTest();
  vi.clearAllMocks();
});

describe("live-preview media embeds on Linux", () => {
  it("plays an audio embed from a blob URL read through the vault", async () => {
    const view = mount("![song](/attachments/test/sample.mp3)\n");
    const el = view.contentDOM.querySelector("audio.cm-md-audio") as HTMLAudioElement;
    expect(el).not.toBeNull();
    expect(el.getAttribute("src")).toBeNull(); // never the refused asset: URL
    await flush();
    expect(ipcMock.readBinaryFile).toHaveBeenCalledWith("attachments/test/sample.mp3");
    expect(el.getAttribute("src")).toBe("blob:test/1");
    view.destroy();
  });

  it("plays a video embed from a blob URL too", async () => {
    const view = mount("![clip](/attachments/x.mp4)\n");
    await flush();
    const el = view.contentDOM.querySelector("video.cm-md-video") as HTMLVideoElement;
    expect(el.getAttribute("src")).toBe("blob:test/1");
    expect(el.preload).toBe("metadata");
    view.destroy();
  });

  it("shows a line of text instead of a player for a file over the cap", async () => {
    ipcMock.fileStat.mockResolvedValue({ size: BLOB_MEDIA_MAX_BYTES + 1, modified: 1 });
    const view = mount("![clip](/attachments/big.mp4)\n");
    await flush();
    expect(view.contentDOM.querySelector("video")).toBeNull();
    const note = view.contentDOM.querySelector(".cm-md-media-unavailable");
    expect(note?.textContent).toContain("Open it in another player.");
    expect(ipcMock.readBinaryFile).not.toHaveBeenCalled();
    view.destroy();
  });

  it("falls back to the asset URL when the vault read fails", async () => {
    ipcMock.readBinaryFile.mockRejectedValue(new Error("not found"));
    const view = mount("![song](/attachments/missing.mp3)\n");
    await flush();
    const el = view.contentDOM.querySelector("audio") as HTMLAudioElement;
    expect(el.getAttribute("src")).toMatch(/^asset:/);
    view.destroy();
  });
});
