// @vitest-environment jsdom
//
// Linux plays local media from a capped, shared `blob:` URL (#424).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipcMock = vi.hoisted(() => ({
  fileStat: vi.fn(),
  readBinaryFile: vi.fn(),
}));
vi.mock("../ipc", () => ipcMock);

const platform = vi.hoisted(() => ({ value: "linux" as string }));
vi.mock("../platform", () => ({ platformClass: () => platform.value }));

import {
  _resetMediaBlobsForTest,
  acquireMediaBlob,
  BLOB_MEDIA_LINGER_MS,
  BLOB_MEDIA_MAX_BYTES,
  BLOB_MEDIA_TOTAL_BYTES,
  MediaTooLarge,
  mediaNeedsBlob,
  tooLargeReason,
} from "./blobMedia";

let created = 0;
const revoked: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  created = 0;
  revoked.length = 0;
  URL.createObjectURL = vi.fn(() => `blob:test/${++created}`);
  URL.revokeObjectURL = vi.fn((u: string) => void revoked.push(u));
  ipcMock.fileStat.mockResolvedValue({ size: 26_000, modified: 1 });
  ipcMock.readBinaryFile.mockResolvedValue(new Uint8Array([1, 2, 3]));
  platform.value = "linux";
});

afterEach(() => {
  _resetMediaBlobsForTest();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("mediaNeedsBlob", () => {
  it("is on for Linux only", () => {
    expect(mediaNeedsBlob()).toBe(true);
    platform.value = "macos";
    expect(mediaNeedsBlob()).toBe(false);
    platform.value = "windows";
    expect(mediaNeedsBlob()).toBe(false);
  });
});

describe("acquireMediaBlob", () => {
  it("holds a limited amount at once, and lets go first of what no player shows", async () => {
    ipcMock.fileStat.mockResolvedValue({ size: BLOB_MEDIA_MAX_BYTES, modified: 1 });
    const fits = BLOB_MEDIA_TOTAL_BYTES / BLOB_MEDIA_MAX_BYTES;
    const leases = [];
    for (let i = 0; i < fits; i++) leases.push(await acquireMediaBlob(`a/${i}.mp4`));
    await expect(acquireMediaBlob("a/more.mp4")).rejects.toBeInstanceOf(MediaTooLarge);
    expect(tooLargeReason(BLOB_MEDIA_MAX_BYTES)).toContain("open at once");
    leases[0].release();
    await acquireMediaBlob("a/more.mp4");
    await Promise.resolve();
    expect(revoked).toEqual([leases[0].url]);
  });

  it("reads the file through the vault and hands back a blob URL", async () => {
    const lease = await acquireMediaBlob("attachments/test/sample.mp3");
    expect(lease.url).toBe("blob:test/1");
    expect(ipcMock.readBinaryFile).toHaveBeenCalledWith("attachments/test/sample.mp3");
  });

  it("refuses a file over the cap from its size, without reading it", async () => {
    ipcMock.fileStat.mockResolvedValue({ size: BLOB_MEDIA_MAX_BYTES + 1, modified: 1 });
    await expect(acquireMediaBlob("big.mp4")).rejects.toBeInstanceOf(MediaTooLarge);
    expect(ipcMock.readBinaryFile).not.toHaveBeenCalled();
  });

  it("shares one read between players and revokes after the last lets go", async () => {
    const a = await acquireMediaBlob("clip.mp4");
    const b = await acquireMediaBlob("clip.mp4");
    expect(a.url).toBe(b.url);
    expect(ipcMock.readBinaryFile).toHaveBeenCalledTimes(1);

    a.release();
    b.release();
    expect(revoked).toEqual([]);
    vi.advanceTimersByTime(BLOB_MEDIA_LINGER_MS);
    expect(revoked).toEqual(["blob:test/1"]);
  });

  it("keeps the URL when a player comes back inside the linger window", async () => {
    const a = await acquireMediaBlob("clip.mp4");
    a.release();
    vi.advanceTimersByTime(BLOB_MEDIA_LINGER_MS / 2);
    const b = await acquireMediaBlob("clip.mp4");
    vi.advanceTimersByTime(BLOB_MEDIA_LINGER_MS * 2);
    expect(b.url).toBe(a.url);
    expect(revoked).toEqual([]);
    expect(ipcMock.readBinaryFile).toHaveBeenCalledTimes(1);
  });

  it("reads again once the file changed on disk", async () => {
    await acquireMediaBlob("clip.mp4");
    ipcMock.fileStat.mockResolvedValue({ size: 26_000, modified: 2 });
    const b = await acquireMediaBlob("clip.mp4");
    expect(b.url).toBe("blob:test/2");
  });

  it("does not cache a failed read", async () => {
    ipcMock.readBinaryFile.mockRejectedValueOnce(new Error("gone"));
    await expect(acquireMediaBlob("clip.mp4")).rejects.toThrow("gone");
    const lease = await acquireMediaBlob("clip.mp4");
    expect(lease.url).toBe("blob:test/1");
  });

  it("ignores a second release", async () => {
    const a = await acquireMediaBlob("clip.mp4");
    const b = await acquireMediaBlob("clip.mp4");
    a.release();
    a.release();
    vi.advanceTimersByTime(BLOB_MEDIA_LINGER_MS);
    expect(revoked).toEqual([]);
    b.release();
    vi.advanceTimersByTime(BLOB_MEDIA_LINGER_MS);
    expect(revoked).toEqual(["blob:test/1"]);
  });
});

describe("tooLargeReason", () => {
  it("names the size and the cap", () => {
    expect(tooLargeReason(126 * 1024 * 1024)).toBe(
      "This file is 126 MB. On Linux, Baalda plays audio and video up to 100 MB. Open it in another player.",
    );
  });
});
