// SPDX-License-Identifier: Apache-2.0
// Recent uploads in the vault icon picker can be taken off this computer's list.
import { beforeEach, describe, expect, it } from "vitest";

const store = new Map<string, string>();
const events: string[] = [];
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
  key: () => null,
  length: 0,
} as Storage;
(globalThis as unknown as { window: unknown }).window = {
  dispatchEvent: (e: Event) => (events.push(e.type), true),
  addEventListener: () => {},
  removeEventListener: () => {},
};

const { forgetRecentUpload, readRecentUploads, rememberRecentUpload } = await import("../vaultIcon");
/** The first bytes of an n by n PNG. */
const img = (n: number) =>
  `data:image/png;base64,${btoa("\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0" + String.fromCharCode(n) + "\0\0\0" + String.fromCharCode(n))}`;

describe("forgetRecentUpload", () => {
  beforeEach(() => {
    store.clear();
    events.length = 0;
  });

  it("takes one picture off the list and keeps the others in order", () => {
    rememberRecentUpload(img(1));
    rememberRecentUpload(img(2));
    rememberRecentUpload(img(3));
    forgetRecentUpload(img(2));
    expect(readRecentUploads()).toEqual([img(3), img(1)]);
    expect(events.length).toBe(4);
  });

  it("a picture not on the list changes nothing", () => {
    rememberRecentUpload(img(1));
    forgetRecentUpload(img(9));
    expect(readRecentUploads()).toEqual([img(1)]);
  });
});
