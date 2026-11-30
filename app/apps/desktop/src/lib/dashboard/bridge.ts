// SPDX-License-Identifier: Apache-2.0

export const DASHBOARD_PROTOCOL = "baalda.dashboard.v1";
export type DashboardRequest = { channel: typeof DASHBOARD_PROTOCOL; id: string; method: string; params?: unknown };
export type DashboardReply = { channel: typeof DASHBOARD_PROTOCOL; id: string; result?: unknown; error?: string };
export type DashboardMethods = Record<string, (params: unknown) => unknown | Promise<unknown>>;

/** Below sdk.js's 15 s give-up, so the page sees the real reason. */
export const DASHBOARD_REQUEST_TIMEOUT_MS = 14_000;

/** Opaque origins all report null: only the mounted frame is an authority.
 *  Every accepted request is answered (result or error) while that frame is
 *  mounted, and frees its slot by the deadline even if the work never settles:
 *  a hung read used to hold its slot forever until the bridge refused all. */
export function createDashboardBridge(options: {
  source: () => unknown;
  current: () => boolean;
  methods: DashboardMethods;
  reply: (message: DashboardReply) => void;
  timeoutMs?: number;
}) {
  let active = 0;
  let disposed = false;
  const timeoutMs = options.timeoutMs ?? DASHBOARD_REQUEST_TIMEOUT_MS;
  return {
    dispose() { disposed = true; },
    async handle(event: { source: unknown; origin: string; data: unknown }): Promise<void> {
      const source = options.source();
      if (!source || disposed || event.source !== source || event.origin !== "null") return;
      const data = event.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) return;
      const request = data as DashboardRequest;
      if (request.channel !== DASHBOARD_PROTOCOL || typeof request.id !== "string" || !request.id || request.id.length > 100 || typeof request.method !== "string" || request.method.length > 100) return;
      const reply: DashboardReply = { channel: DASHBOARD_PROTOCOL, id: request.id };
      if (!options.current()) reply.error = "Dashboard is not active";
      else if (active >= 20) reply.error = "Too many pending requests";
      else {
        active++;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          if (JSON.stringify(request.params ?? null).length > 64 * 1024) throw new Error("Request is too large");
          if (!Object.prototype.hasOwnProperty.call(options.methods, request.method)) throw new Error("Unknown dashboard method");
          const work = new Promise<unknown>((resolve) => resolve(options.methods[request.method](request.params)));
          work.catch(() => {}); // a late failure after the deadline has no one to tell
          const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Baalda took too long to answer")), timeoutMs); });
          reply.result = await Promise.race([work, deadline]);
          if (JSON.stringify(reply.result ?? null).length > 10 * 1024 * 1024) throw new Error("Response is too large");
        } catch (error) {
          reply.error = error instanceof Error ? error.message : "Dashboard request failed";
          delete reply.result;
        } finally { clearTimeout(timer); active--; }
      }
      if (disposed || options.source() !== source) return;
      // Never send data authorized for a vault/note that is no longer current.
      if (!options.current()) { delete reply.result; reply.error = "Dashboard is not active"; }
      options.reply(reply);
    },
  };
}

export function dashboardPath(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 4096 || value.includes("\\") || value.includes(":") || /[\u0000-\u001f\u007f]/.test(value)) throw new Error("Invalid note path");
  const denied = ["node_modules", "dist", "build", "target", "vendor", "__pycache__", "venv"];
  if (value.startsWith("/") || value.split("/").some((part) => !part || part.startsWith(".") || denied.includes(part))) throw new Error("Invalid note path");
  if (!/\.(md|markdown|mdx|txt|html|htm|canvas|url|webloc)$/i.test(value)) throw new Error("Expected a note path");
  return value;
}

export function dashboardExternalUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 4096) throw new Error("Invalid external URL");
  const url = new URL(value);
  if (!["https:", "mailto:"].includes(url.protocol) || url.username || url.password) throw new Error("Only HTTPS and mailto links are allowed");
  return url.href;
}

export function dashboardUrl(path: string, epoch: number, platform: string): string {
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error("Invalid vault epoch");
  const origin = platform === "windows" ? "http://baalda-view.localhost" : "baalda-view://localhost";
  return `${origin}/__baalda/vault/${epoch}/${dashboardPath(path).split("/").map(encodeURIComponent).join("/")}`;
}
