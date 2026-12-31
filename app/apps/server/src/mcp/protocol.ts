import { inc } from "../metrics/sync-metrics.js";
import { MCP_VERSION, SERVER_INFO_KEY, helloVersion, mcp2026On, type McpRevision } from "./revision.js";
import { McpToolError, onlyVaultOf, type McpContext } from "./service.js";
import { SKILLS_EXTENSION, getSkillEntry, listSkillEntries, readSkillResource } from "./skills-extension.js";
import { ACROSS_VAULTS, scopeCall, vaultsOf } from "./scope.js";
import { TOOLS, TOOLS_BY_NAME } from "./tools.js";

/** Tool calls slower than this are logged by name (see `tools/call`). */
const SLOW_TOOL_MS = 5000;

/**
 * A minimal, spec-compliant MCP server over JSON-RPC 2.0, transport-agnostic.
 * The HTTP route (routes/mcp.ts) feeds us one parsed JSON-RPC message plus the
 * caller's McpContext; we return the JSON-RPC response object, or null for a
 * notification (which gets an HTTP 202 with no body).
 *
 * We implement the Streamable-HTTP request/response shape: a single JSON reply
 * per request, no SSE stream. That covers every CRUD interaction — the server
 * never needs to push unsolicited messages.
 *
 * One set of answers for every app, whichever MCP version it speaks
 * (`revision.ts`). Only `initialize` and `ping` are for older apps alone; they
 * can go once the `mcp.version.*` counters show nobody uses them.
 */

const SERVER_INFO = { name: "context", version: "0.1.0" } as const;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const ERR = {
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
} as const;

function ok(id: JsonRpcRequest["id"], result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function fail(
  id: JsonRpcRequest["id"],
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

/** How long an app may keep an answer. What a person may read is asked every time. */
const KEEP = { fixedMs: 5 * 60_000, listMs: 60_000, readMs: 0 } as const;

/**
 * An answer with the fields the current MCP version asks for. Everyone gets
 * them: older apps ignore what they don't know, except in `ping`, which stays
 * empty because older toolkits refuse anything in it.
 */
function complete(id: JsonRpcRequest["id"], result: Record<string, unknown>, keepMs?: number): JsonRpcResponse {
  if (!mcp2026On()) return ok(id, result);
  return ok(id, {
    ...result,
    resultType: "complete",
    ...(keepMs === undefined ? {} : { ttlMs: keepMs, cacheScope: "private" }),
    _meta: { [SERVER_INFO_KEY]: SERVER_INFO },
  });
}

function capabilities(): Record<string, unknown> {
  return {
    tools: { listChanged: false },
    ...(mcp2026On() ? { resources: {}, extensions: { [SKILLS_EXTENSION]: {} } } : {}),
  };
}

/** Methods `MCP_2026=off` takes away. */
const SINCE_2026: ReadonlySet<string> = new Set([
  "server/discover",
  "skills/list",
  "skills/get",
  "resources/list",
  "resources/templates/list",
  "resources/read",
]);
/** What an app that starts with `initialize` needs, gone in the current version. */
const HELLO_ONLY: ReadonlySet<string> = new Set(["initialize", "ping"]);

function paramsOf(msg: JsonRpcRequest): Record<string, unknown> {
  const p = msg.params;
  return p !== null && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
}

/** The same words for a skill that is missing, hidden or gone. */
const NO_SUCH_SKILL = "Nothing here at that address";

/** `skills/*` and `resources/read`: access is asked again on every call. */
async function answerSkills(msg: JsonRpcRequest, ctx: McpContext): Promise<JsonRpcResponse> {
  const { userId } = ctx.auth;
  const orgs = vaultsOf(ctx.auth);
  if (msg.method === "skills/list") {
    return complete(msg.id, { skills: await listSkillEntries(orgs, userId) }, KEEP.listMs);
  }
  const uri = paramsOf(msg).uri;
  if (typeof uri !== "string") return fail(msg.id, ERR.invalidParams, `${msg.method} requires a string \`uri\``);
  const notThere = () => fail(msg.id, ERR.invalidParams, NO_SUCH_SKILL, { uri });
  if (msg.method === "skills/get") {
    const skill = await getSkillEntry(orgs, userId, uri);
    return skill ? complete(msg.id, { skill }, KEEP.readMs) : notThere();
  }
  const contents = await readSkillResource(orgs, userId, uri);
  return contents ? complete(msg.id, { contents: [contents] }, KEEP.readMs) : notThere();
}

/**
 * A tool result: text (always) + structuredContent (when the payload is data).
 *
 * The spec asks a tool that returns structuredContent to also return the same
 * JSON serialized in a text block, for clients that only read `content`; both
 * carry identical data. The text is COMPACT JSON: indentation once made MCP
 * responses most of the server's egress (scripted clients send no
 * Accept-Encoding, so nothing compresses them) and adds nothing a JSON parser
 * reads. `JSON.parse(text)` is unchanged.
 */
export function toolResult(data: unknown): Record<string, unknown> {
  const structured = Array.isArray(data) ? { results: data } : data;
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: structured,
  };
}

function toolError(message: string, code?: string): Record<string, unknown> {
  return {
    content: [{ type: "text", text: code ? `${code}: ${message}` : message }],
    isError: true,
    ...(code ? { structuredContent: { code, error: message } } : {}),
  };
}

/**
 * Handle one JSON-RPC message. Returns null for notifications (no id / methods
 * under `notifications/`). Never throws — protocol errors come back as JSON-RPC
 * error objects; tool failures come back as `isError` results.
 */
export async function handleMcpMessage(
  msg: JsonRpcRequest,
  ctx: McpContext,
  revision: McpRevision = "hello",
): Promise<JsonRpcResponse | null> {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return fail(msg?.id ?? null, ERR.invalidRequest, "Invalid JSON-RPC request");
  }

  const isNotification = msg.id === undefined || msg.id === null;
  if (revision === "current" ? HELLO_ONLY.has(msg.method) : !mcp2026On() && SINCE_2026.has(msg.method)) {
    return isNotification ? null : fail(msg.id, ERR.methodNotFound, `Unknown method: ${msg.method}`);
  }
  // We hand out no cursors, so any cursor is a mistake. Older apps were never told.
  if (revision === "current" && msg.method.endsWith("/list") && paramsOf(msg).cursor !== undefined) {
    return fail(msg.id, ERR.invalidParams, "Invalid cursor");
  }

  switch (msg.method) {
    case "initialize":
      return complete(msg.id, {
        protocolVersion: helloVersion(paramsOf(msg).protocolVersion),
        capabilities: capabilities(),
        serverInfo: SERVER_INFO,
      });

    case "ping":
      return ok(msg.id, {});

    case "server/discover":
      return complete(msg.id, { supportedVersions: [MCP_VERSION], capabilities: capabilities() }, KEEP.fixedMs);

    // Skills are read by address; there is nothing else to list.
    case "resources/list":
      return complete(msg.id, { resources: [] }, KEEP.fixedMs);
    case "resources/templates/list":
      return complete(msg.id, { resourceTemplates: [] }, KEEP.fixedMs);

    case "skills/list":
    case "skills/get":
    case "resources/read":
      try {
        const res = await answerSkills(msg, ctx);
        inc(`mcp.${msg.method}.${res.error ? "refused" : "ok"}`);
        return res;
      } catch (err) {
        inc(`mcp.${msg.method}.internal`);
        console.error(`[mcp] ${msg.method} failed:`, err);
        return fail(msg.id, ERR.internal, "Internal error");
      }

    case "tools/list":
      return complete(msg.id, {
        tools: TOOLS.filter((t) => !t.unlisted).map((t) => ({
          name: t.name,
          title: t.annotations.title,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: t.annotations,
        })),
      }, KEEP.fixedMs);

    case "tools/call": {
      const params = (msg.params ?? {}) as { name?: unknown; arguments?: unknown };
      if (typeof params.name !== "string") {
        return fail(msg.id, ERR.invalidParams, "tools/call requires a string `name`");
      }
      const tool = TOOLS_BY_NAME.get(params.name);
      if (!tool) {
        // Counted without the name: it is caller-chosen text, not one of ours.
        inc("mcp.tool.unknown");
        return complete(msg.id, toolError(`Unknown tool: ${params.name}`, "unknown_tool"));
      }
      let args =
        params.arguments && typeof params.arguments === "object"
          ? (params.arguments as Record<string, unknown>)
          : {};
      // Outcome counters per tool — names and codes only, never arguments —
      // so an error rate seen in a client's dashboard can be split into
      // refusals (by code) and crashes from the `[sync-metrics]` lines.
      const started = Date.now();
      try {
        const across = ctx.auth.organizationIds && !args.vaultId ? ACROSS_VAULTS[tool.name] : undefined;
        if (across) {
          const data = await across(ctx);
          inc(`mcp.tool.${tool.name}.ok`);
          return complete(msg.id, toolResult(data));
        }
        // A connection to several vaults acts in one of them per call (scope.ts).
        const scoped = await scopeCall(ctx, tool, args);
        args = scoped.args;
        // One vault now, so a call that forgot to name it means that one.
        // Refused, assistants tried again with the same words.
        const required = (tool.inputSchema as { required?: string[] }).required ?? [];
        if (required.includes("vaultId") && !args.vaultId) {
          const only = await onlyVaultOf(scoped.ctx.auth);
          if (only) args = { ...args, vaultId: only };
        }
        const data = await tool.handler(scoped.ctx, args);
        inc(`mcp.tool.${tool.name}.ok`);
        return complete(msg.id, toolResult(data));
      } catch (err) {
        // Expected, user-facing failures (bad args, no access) → isError result.
        if (err instanceof McpToolError) {
          inc(`mcp.tool.${tool.name}.refused`);
          if (err.code) inc(`mcp.tool.${tool.name}.refused.${err.code}`);
          return complete(msg.id, toolError(err.message, err.code));
        }
        // Anything else is a bug on our side — log it, don't leak internals.
        inc(`mcp.tool.${tool.name}.internal`);
        console.error(`[mcp] tool ${params.name} failed:`, err);
        return complete(msg.id, toolError("Internal error running the tool"));
      } finally {
        // A slow call names itself (tool and org only, never arguments).
        const ms = Date.now() - started;
        if (ms > SLOW_TOOL_MS) console.warn(`[mcp] slow tool=${tool.name} org=${ctx.auth.organizationId} ms=${ms}`);
      }
    }

    default:
      // Unknown notifications (e.g. notifications/initialized, cancelled) are
      // silently accepted; unknown requests get a proper method-not-found.
      if (isNotification) return null;
      return fail(msg.id, ERR.methodNotFound, `Unknown method: ${msg.method}`);
  }
}
