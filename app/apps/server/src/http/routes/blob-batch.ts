import { Hono } from "hono";

/**
 * Many small file steps in one request (`blob-batch`).
 *
 * A file goes up in three steps (intent, bytes, complete) and comes down in two
 * (url, bytes). Every step but the bytes is a tiny JSON answer, yet each cost
 * its own round trip, so a folder of small files spent nearly all its time
 * waiting for the network. A desktop sends them together here.
 *
 * It decides NOTHING itself: each item runs through the server's own route,
 * with the caller's own headers, so every check (session, token, read-only
 * copy, access, plan, storage) is the one the single request gets, and each
 * item carries the status and body that route answered.
 */
export const BLOB_BATCH_FEATURE = "blob-batch";
/** Items in one request. */
export const BLOB_BATCH_MAX = 50;
/** Items worked on at once: what one desktop used to have in flight. */
const LANES = 8;

const ID = /^[A-Za-z0-9_-]{1,128}$/;

type Step = { method: "GET" | "POST"; path: string; body?: unknown };

function stepOf(vaultId: string, item: unknown): Step | null {
  if (!item || typeof item !== "object") return null;
  const { op, id, body } = item as { op?: unknown; id?: unknown; body?: unknown };
  if (op === "intent") {
    return { method: "POST", path: `/api/vaults/${encodeURIComponent(vaultId)}/blobs/intent`, body: body ?? {} };
  }
  if (typeof id !== "string" || !ID.test(id)) return null;
  if (op === "complete") return { method: "POST", path: `/api/blobs/${id}/complete`, body: body ?? {} };
  if (op === "url") return { method: "GET", path: `/api/blobs/${id}/url` };
  return null;
}

/** Headers about the outer request's own body and answer, not about the caller. */
const OWN_HEADERS = [
  "content-length",
  "transfer-encoding",
  "content-encoding",
  "accept-encoding",
  "if-none-match",
  "connection",
  "expect",
];

export function createBlobBatchRoutes(deps: {
  /** The whole app, so an item meets the same middleware as a single request. */
  dispatch: (req: Request, env: unknown) => Response | Promise<Response>;
}): Hono {
  const routes = new Hono();
  routes.post("/vaults/:vaultId/blobs/batch", async (c) => {
    let items: unknown;
    try {
      items = ((await c.req.json()) as { requests?: unknown }).requests;
    } catch {
      return c.json({ error: "Expected a JSON body", code: "invalid_body" }, 400);
    }
    if (!Array.isArray(items) || items.length === 0) {
      return c.json({ error: "requests must be a list", code: "invalid_batch" }, 400);
    }
    if (items.length > BLOB_BATCH_MAX) {
      return c.json({ error: `At most ${BLOB_BATCH_MAX} at a time`, code: "batch_too_large" }, 400);
    }
    const vaultId = c.req.param("vaultId");
    const headers = new Headers(c.req.raw.headers);
    for (const h of OWN_HEADERS) headers.delete(h);
    const outer = new URL(c.req.url);
    const results: Array<{ status: number; body: unknown }> = new Array(items.length);
    const asked = items as unknown[];
    const run = async (item: unknown, i: number): Promise<void> => {
      const step = stepOf(vaultId, item);
      if (!step) {
        results[i] = { status: 400, body: { error: "Not something this route does", code: "invalid_request" } };
        return;
      }
      const res = await deps.dispatch(
        new Request(new URL(step.path + outer.search, outer), {
          method: step.method,
          headers,
          ...(step.method === "POST" ? { body: JSON.stringify(step.body) } : {}),
        }),
        c.env,
      );
      const text = await res.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        /* a plain-text answer stays text */
      }
      results[i] = { status: res.status, body };
    };
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(LANES, asked.length) }, async () => {
        while (next < asked.length) {
          const i = next++;
          await run(asked[i], i);
        }
      }),
    );
    return c.json({ results });
  });
  return routes;
}
