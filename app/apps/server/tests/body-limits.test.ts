import { describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { BODY_LIMIT_DEFAULT, BODY_LIMIT_PUBLIC, bodyCapFor, bodyLimitNote } from "../src/http/body-limits.js";
import { testAppDeps } from "./helpers/app.js";

// Every request body is bounded before a route reads it: one huge body (or a
// few in parallel) to an open route must not be able to fill the server's memory.
const app = createApp(testAppDeps());
const MiB = 1024 * 1024;

function post(path: string, bytes: number, method = "POST") {
  const pad = "a".repeat(Math.max(0, bytes - 40));
  return app.request(path, {
    method,
    headers: { "content-type": "application/json", origin: "http://localhost" },
    body: JSON.stringify({ email: "x@example.com", password: "p", pad }),
  });
}

function streamed(path: string, bytes: number) {
  const chunk = new TextEncoder().encode("a".repeat(64 * 1024));
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (sent >= bytes) return ctrl.close();
      sent += chunk.length;
      ctrl.enqueue(chunk);
    },
  });
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost" },
    body,
    // @ts-expect-error Node's fetch needs this for a streamed body
    duplex: "half",
  });
}

describe("bodyCapFor", () => {
  it.each([
    ["POST", "/api/auth/sign-in/email", BODY_LIMIT_PUBLIC],
    ["POST", "/api/auth/sign-up/email", BODY_LIMIT_PUBLIC],
    ["POST", "/api/auth/mcp/token", BODY_LIMIT_PUBLIC],
    ["POST", "/api/password-reset/request", BODY_LIMIT_PUBLIC],
    ["POST", "/api/desktop-auth/exchange", BODY_LIMIT_PUBLIC],
    ["POST", "/oauth/consent", BODY_LIMIT_PUBLIC],
    ["POST", "/api/authors", BODY_LIMIT_DEFAULT],
    ["POST", "/api/orgs/o/invitations", BODY_LIMIT_DEFAULT],
    ["POST", "/api/vaults/v/folders/batch", BODY_LIMIT_DEFAULT],
    ["POST", "/api/mcp", "note"],
    ["POST", "/api/notes/n/reset-crdt", "note"],
    ["PUT", "/api/vaults/v/blobs/b/text", "note"],
    ["GET", "/api/mcp", BODY_LIMIT_DEFAULT],
    ["POST", "/api/notes", null],
    ["POST", "/api/vaults/v/notes/batch", null],
    ["POST", "/api/vaults/v/docs/batch", null],
    ["POST", "/api/vaults/v/blobs", null],
    ["PUT", "/api/blobs/b/data", null],
    ["POST", "/api/orgs/o/skills", null],
    ["PUT", "/api/orgs/o/skills/s/draft", null],
    ["PATCH", "/api/orgs/o/skills/s/draft", null],
    ["POST", "/api/bug-reports", null],
    // Look-alikes of a self-limited route get the default, never "no limit".
    ["POST", "/api/notes/", BODY_LIMIT_DEFAULT],
    ["POST", "/api/vaults/v/blobs/intent", BODY_LIMIT_DEFAULT],
    ["POST", "/api/vaults/v/x/notes/batch", BODY_LIMIT_DEFAULT],
    ["PUT", "/api/vaults/v/blobs", BODY_LIMIT_DEFAULT],
    ["POST", "/API/notes", BODY_LIMIT_PUBLIC],
  ])("%s %s", (method, path, want) => {
    expect(bodyCapFor(method, path)).toBe(want === "note" ? bodyLimitNote() : want);
  });
});

describe("request bodies are bounded", () => {
  it("refuses an oversized sign-in before reading it, and still serves a normal one", async () => {
    expect((await post("/api/auth/sign-in/email", BODY_LIMIT_PUBLIC + 1024)).status).toBe(413);
    expect((await post("/api/auth/sign-in/email", 200)).status).not.toBe(413);
  });

  it("refuses an oversized password-reset request", async () => {
    expect((await post("/api/password-reset/request", BODY_LIMIT_PUBLIC + 1024)).status).toBe(413);
  });

  it("refuses a streamed body with no declared length once it passes the cap", async () => {
    expect((await streamed("/api/auth/sign-up/email", 2 * MiB)).status).toBe(413);
    expect((await streamed("/api/orgs/o/invitations", 6 * MiB)).status).toBe(413);
  });

  it("caps ordinary API routes at the default", async () => {
    expect((await post("/api/orgs/o/invitations", BODY_LIMIT_DEFAULT + 1024)).status).toBe(413);
    expect((await post("/api/orgs/o/invitations", BODY_LIMIT_DEFAULT - 4096)).status).not.toBe(413);
  });

  it("lets a note-sized MCP call through and refuses a bigger one", async () => {
    expect((await post("/api/mcp", 5 * MiB)).status).not.toBe(413);
    expect((await post("/api/mcp", bodyLimitNote() + 1024)).status).toBe(413);
  });

  it("lets the largest extracted text a desktop sends through", async () => {
    // 1M characters that JSON writes as 6 bytes each (control characters).
    const content = "\u0001".repeat(1_000_000);
    const body = JSON.stringify({ content, sha256: "0".repeat(64) });
    expect(body.length).toBeGreaterThan(BODY_LIMIT_DEFAULT);
    const res = await app.request("/api/vaults/v/blobs/b/text", {
      method: "PUT",
      headers: { "content-type": "application/json", origin: "http://localhost" },
      body,
    });
    expect(res.status).not.toBe(413);
  });

  it("leaves routes with their own cap to it", async () => {
    // 10 MB is past the default but within POST /api/notes' own 16 MB.
    expect((await post("/api/notes", 10 * MiB)).status).not.toBe(413);
    expect((await post("/api/notes", 17 * MiB)).status).toBe(413);
  });
});
