import { describe, expect, it } from "vitest";
import { S3BlobStore } from "../src/blobs/s3-store.js";
import { BlobStoreError } from "../src/blobs/store.js";

// Part URLs are signed locally (no bucket needed): each one must carry its exact
// length in the signature, and no part beyond what the declared size needs.
const MB = 1024 * 1024;
const store = new S3BlobStore({
  bucket: "b",
  region: "us-east-1",
  endpoint: "http://127.0.0.1:1",
  accessKeyId: "k",
  secretAccessKey: "s",
  forcePathStyle: true,
  presignUploadTtlSeconds: 900,
  presignDownloadTtlSeconds: 300,
  proxyDownloads: false,
  checksumMode: "none",
  multipartThresholdBytes: 100 * MB,
  multipartPartBytes: 16 * MB,
});

describe("multipart part URLs", () => {
  it("bind each part to its length and refuse parts the size does not need", async () => {
    const size = 40 * MB + 123; // 16 + 16 + 8 MB and a bit
    const { parts } = await store.presignParts("vault/key", "up-1", [1, 2, 3], size);
    for (const p of parts) {
      const signed = new URL(p.url).searchParams.get("X-Amz-SignedHeaders") ?? "";
      expect(signed.split(";"), `part ${p.partNumber}`).toContain("content-length");
    }
    await expect(store.presignParts("vault/key", "up-1", [4], size)).rejects.toBeInstanceOf(BlobStoreError);
    await expect(store.presignParts("vault/key", "up-1", [10_000], size)).rejects.toMatchObject({ code: "invalid_parts" });
  });

  it("sign each part once, however often the request names it", async () => {
    const { parts } = await store.presignParts("vault/key", "up-1", Array(300).fill(1).concat(2), 40 * MB);
    expect(parts.map((p) => p.partNumber)).toEqual([1, 2]);
    const unsized = Array.from({ length: 10_001 }, (_, i) => i + 1);
    await expect(store.presignParts("vault/key", "up-1", unsized)).rejects.toMatchObject({ code: "invalid_parts" });
  });
});
