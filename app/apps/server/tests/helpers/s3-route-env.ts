// Imported FIRST by tests that run the upload routes against the S3 provider:
// `BLOB_STORAGE` is read when config loads. Presigning is offline, so a fake
// bucket and credentials are enough; the bytes themselves live in a
// `MemoryBlobStore` installed with `setBlobStoreOverride("s3", …)`.
process.env.BLOB_STORAGE = "s3";
process.env.S3_BUCKET = "test-bucket";
process.env.S3_ACCESS_KEY_ID = "test";
process.env.S3_SECRET_ACCESS_KEY = "test";
process.env.S3_ENDPOINT = "http://127.0.0.1:9";
process.env.S3_KEY_PREFIX = "";
export {};
