// SPDX-License-Identifier: Apache-2.0
import type { JsonRpcRequest, JsonRpcResponse } from "./protocol.js";

/**
 * Which MCP version a request speaks (docs/MCP.md).
 *
 * Every app gets the same answers from the same code. The version decides two
 * things only: whether the checks the current version asks for are applied, and
 * whether the older "hello" (`initialize`, `ping`) exists. The fields the
 * current version added to answers go to everyone; older apps ignore them.
 *
 * A request speaks the current version when its body says so (`_meta`). The
 * header alone never moves a request that carries an `initialize`.
 */
export const MCP_VERSION = "2026-07-28";
/** Versions that start with `initialize`, newest first. */
export const HELLO_VERSIONS: readonly string[] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
/** What `initialize` answers when it is asked for anything else. */
const HELLO_DEFAULT = "2025-06-18";

const META = "io.modelcontextprotocol/";
const VERSION_KEY = `${META}protocolVersion`;
const CAPABILITIES_KEY = `${META}clientCapabilities`;
export const SERVER_INFO_KEY = `${META}serverInfo`;

const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;

/** `MCP_2026=off` answers like a server from before this version (read live). */
export function mcp2026On(): boolean {
  const v = (process.env.MCP_2026 ?? "").trim().toLowerCase();
  return v !== "off" && v !== "0" && v !== "false";
}

export function helloVersion(requested: unknown): string {
  return typeof requested === "string" && HELLO_VERSIONS.includes(requested) ? requested : HELLO_DEFAULT;
}

export type McpRevision = "current" | "hello";

export interface McpHeaders {
  /** `MCP-Protocol-Version` */
  version?: string;
  /** `Mcp-Method` */
  method?: string;
  /** `Mcp-Name` */
  name?: string;
}

/** What `Mcp-Name` repeats, for the methods that must send it. */
const NAMED: Readonly<Record<string, "name" | "uri">> = {
  "tools/call": "name",
  "prompts/get": "name",
  "resources/read": "uri",
};

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function metaOf(msg: unknown): Record<string, unknown> | null {
  const params = isObject(msg) ? msg.params : undefined;
  const meta = isObject(params) ? params._meta : undefined;
  return isObject(meta) ? meta : null;
}

function claimsVersion(msg: unknown): boolean {
  const meta = metaOf(msg);
  return meta !== null && Object.hasOwn(meta, VERSION_KEY);
}

const BASE64 = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/;

/** An `Mcp-Name` value, which is base64 when plain ASCII can't carry it; null when unreadable. */
export function readNameHeader(value: string): string | null {
  if (!value.startsWith("=?base64?") || !value.endsWith("?=")) return value;
  const encoded = BASE64.exec(value)?.[1];
  if (encoded === undefined || encoded.length % 4 !== 0) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(encoded, "base64"));
  } catch {
    return null;
  }
}

/** A message with no `id` asks for no answer. */
export function isNotification(msg: unknown): boolean {
  return isObject(msg) && typeof msg.method === "string" && msg.id === undefined;
}

/**
 * The version the request speaks, or the refusal to answer it with (HTTP 400).
 * Only a request that says it speaks the current version is held to its rules.
 */
export function readRevision(body: unknown, headers: McpHeaders): McpRevision | JsonRpcResponse {
  if (!mcp2026On()) return "hello";
  const headerSaysCurrent = headers.version === MCP_VERSION;
  const id = isObject(body) && (typeof body.id === "string" || typeof body.id === "number") ? body.id : null;
  const refuse = (code: number, message: string, data?: unknown): JsonRpcResponse => ({
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });

  if (Array.isArray(body)) {
    if (!headerSaysCurrent && !body.some(claimsVersion)) return "hello";
    return refuse(-32600, `MCP ${MCP_VERSION} takes one message per request, not a list`);
  }
  const claimed = claimsVersion(body);
  if (!claimed) {
    if (!headerSaysCurrent || (isObject(body) && body.method === "initialize")) return "hello";
  }
  if (!isObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string" || body.id === null) {
    return refuse(-32600, "Invalid JSON-RPC request");
  }
  const msg = body as unknown as JsonRpcRequest;
  const notification = isNotification(msg);
  const meta = metaOf(msg);
  if (!claimed && notification) return "current";

  const version = meta?.[VERSION_KEY];
  if (typeof version !== "string") return refuse(-32602, `Missing or invalid _meta field: ${VERSION_KEY}`);
  if (headers.version !== undefined && headers.version !== version) {
    return refuse(HEADER_MISMATCH, "The MCP-Protocol-Version header and the body name different versions");
  }
  if (version !== MCP_VERSION) {
    return refuse(UNSUPPORTED_VERSION, "Unsupported protocol version", {
      supported: [MCP_VERSION],
      requested: version,
    });
  }
  if (!isObject(meta?.[CAPABILITIES_KEY])) {
    return refuse(-32602, `Missing or invalid _meta field: ${CAPABILITIES_KEY}`);
  }
  if (notification) return "current";

  if (headers.version === undefined) return refuse(HEADER_MISMATCH, "Missing header: MCP-Protocol-Version");
  if (headers.method === undefined) return refuse(HEADER_MISMATCH, "Missing header: Mcp-Method");
  if (headers.method !== msg.method) {
    return refuse(HEADER_MISMATCH, "The Mcp-Method header and the body name different methods");
  }
  const params = isObject(msg.params) ? msg.params : {};
  const required = Object.hasOwn(NAMED, msg.method) ? params[NAMED[msg.method]] : undefined;
  // For a method that need not send it, whatever it could stand for is compared.
  const expected = required ?? params.uri ?? params.name;
  if (headers.name === undefined) {
    if (typeof required === "string") return refuse(HEADER_MISMATCH, "Missing header: Mcp-Name");
  } else if (typeof expected === "string" && readNameHeader(headers.name) !== expected) {
    return refuse(HEADER_MISMATCH, "The Mcp-Name header and the body name different things");
  }
  return "current";
}
