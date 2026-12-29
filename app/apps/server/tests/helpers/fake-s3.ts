import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A bucket in this process: enough of S3 (path style, signatures not checked)
 * for the upload routes and a real client to run end to end without one.
 *
 * `sparse`: objects are kept as their first 64 KB plus a length, and every
 * later byte must be zero. That is how a terabyte of made-up videos goes
 * through the whole path without a terabyte of disk or memory.
 */
export interface FakeS3Options {
  sparse?: boolean;
  port?: number;
}
interface Part {
  size: number;
  etag: string;
  data: Buffer;
}
interface Upload {
  key: string;
  parts: Map<number, Part>;
}
const HEAD = 64 * 1024;
const MIN_PART = 5 * 1024 * 1024;
const ZEROS = Buffer.alloc(1024 * 1024);

export class FakeS3 {
  readonly objects = new Map<string, { size: number; data: Buffer; etag: string }>();
  readonly uploads = new Map<string, Upload>();
  readonly count = { parts: 0, partBytes: 0, gets: 0, getBytes: 0, created: 0, completed: 0, aborted: 0, bad: 0 };
  /** Return a status to fail a request with, "cut" to drop the connection. */
  intercept: ((req: IncomingMessage, url: URL) => number | "cut" | null | Promise<number | "cut" | null>) | null = null;
  private server: Server;
  url = "";

  constructor(private readonly opts: FakeS3Options = {}) {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        if (!res.headersSent) this.error(res, 500, "InternalError", String(e));
        else res.destroy();
      });
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(this.opts.port ?? 0, "127.0.0.1", () => r()));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }

  private error(res: ServerResponse, status: number, code: string, message = code): void {
    res.writeHead(status, { "content-type": "application/xml" });
    res.end(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`);
  }
  private xml(res: ServerResponse, body: string): void {
    res.writeHead(200, { "content-type": "application/xml" });
    res.end(`<?xml version="1.0"?>${body}`);
  }

  /** The bytes of a body: all of them, or (sparse) its head and its length. */
  private async take(req: IncomingMessage): Promise<Part> {
    const md5 = createHash("md5");
    const kept: Buffer[] = [];
    let size = 0;
    let held = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      if (!this.opts.sparse) {
        kept.push(chunk);
        md5.update(chunk);
      } else {
        const keep = Math.max(0, Math.min(chunk.length, HEAD - held));
        if (keep > 0) {
          kept.push(Buffer.from(chunk.subarray(0, keep)));
          held += keep;
        }
        for (let i = keep; i < chunk.length; i += ZEROS.length) {
          const slice = chunk.subarray(i, i + ZEROS.length);
          if (!slice.equals(ZEROS.subarray(0, slice.length))) this.count.bad++;
        }
      }
      size += chunk.length;
    }
    const data = Buffer.concat(kept);
    if (this.opts.sparse) md5.update(data).update(String(size));
    return { size, data, etag: `"${md5.digest("hex")}"` };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x");
    const verdict = this.intercept ? await this.intercept(req, url) : null;
    if (verdict === "cut") return void req.socket.destroy();
    if (verdict) return this.error(res, verdict, verdict === 403 ? "AccessDenied" : "Injected");
    const [, , ...rest] = url.pathname.split("/");
    const key = decodeURIComponent(rest.join("/"));
    const q = url.searchParams;
    const uploadId = q.get("uploadId");
    if (!key && q.has("uploads")) {
      const prefix = q.get("prefix") ?? "";
      const list = [...this.uploads].filter(([, u]) => u.key.startsWith(prefix));
      return this.xml(
        res,
        `<ListMultipartUploadsResult><IsTruncated>false</IsTruncated>${list
          .map(([id, u]) => `<Upload><Key>${u.key}</Key><UploadId>${id}</UploadId></Upload>`)
          .join("")}</ListMultipartUploadsResult>`,
      );
    }
    if (req.method === "POST" && q.has("uploads")) {
      const id = randomBytes(12).toString("hex");
      this.uploads.set(id, { key, parts: new Map() });
      this.count.created++;
      return this.xml(res, `<InitiateMultipartUploadResult><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (uploadId) {
      const up = this.uploads.get(uploadId);
      if (!up || up.key !== key) return this.error(res, 404, "NoSuchUpload");
      if (req.method === "PUT") {
        const n = Number(q.get("partNumber"));
        const part = await this.take(req);
        if (req.headers["content-length"] && Number(req.headers["content-length"]) !== part.size) return;
        up.parts.set(n, part);
        this.count.parts++;
        this.count.partBytes += part.size;
        res.writeHead(200, { etag: part.etag });
        return void res.end();
      }
      if (req.method === "GET") {
        const from = Number(q.get("part-number-marker") ?? 0);
        const all = [...up.parts].sort((a, b) => a[0] - b[0]).filter(([n]) => n > from);
        const page = all.slice(0, 100);
        const cut = all.length > page.length;
        return this.xml(
          res,
          `<ListPartsResult><IsTruncated>${cut}</IsTruncated>${cut ? `<NextPartNumberMarker>${page[page.length - 1][0]}</NextPartNumberMarker>` : ""}${page
            .map(([n, p]) => `<Part><PartNumber>${n}</PartNumber><ETag>${p.etag.replace(/"/g, "&quot;")}</ETag><Size>${p.size}</Size></Part>`)
            .join("")}</ListPartsResult>`,
        );
      }
      if (req.method === "DELETE") {
        this.uploads.delete(uploadId);
        this.count.aborted++;
        res.writeHead(204);
        return void res.end();
      }
      const body = (await this.text(req)).replace(/&quot;/g, '"');
      const asked = [...body.matchAll(/<Part>(.*?)<\/Part>/gs)].map((m) => ({
        n: Number(/<PartNumber>(\d+)</.exec(m[1])?.[1]),
        etag: /<ETag>(.*?)<\/ETag>/.exec(m[1])?.[1] ?? "",
      }));
      const parts = asked.map((a) => ({ ...a, part: up.parts.get(a.n) }));
      if (parts.some((p) => !p.part || p.part.etag !== p.etag)) return this.error(res, 400, "InvalidPart");
      if (parts.slice(0, -1).some((p) => p.part!.size < MIN_PART)) return this.error(res, 400, "EntityTooSmall");
      const size = parts.reduce((s, p) => s + p.part!.size, 0);
      const data = this.opts.sparse ? parts[0].part!.data : Buffer.concat(parts.map((p) => p.part!.data));
      // In a sparse object only the first part may hold anything but zeros.
      if (this.opts.sparse && parts.slice(1).some((p) => p.part!.data.some((b) => b !== 0))) this.count.bad++;
      this.objects.set(key, { size, data, etag: `"${uploadId}-${parts.length}"` });
      this.uploads.delete(uploadId);
      this.count.completed++;
      return this.xml(res, `<CompleteMultipartUploadResult><Key>${key}</Key><ETag>"x"</ETag></CompleteMultipartUploadResult>`);
    }
    if (req.method === "PUT") {
      const source = req.headers["x-amz-copy-source"];
      if (typeof source === "string") {
        const from = this.objects.get(decodeURIComponent(source).split("/").slice(1).join("/"));
        if (!from) return this.error(res, 404, "NoSuchKey");
        this.objects.set(key, from);
        return this.xml(res, "<CopyObjectResult><ETag>x</ETag></CopyObjectResult>");
      }
      const part = await this.take(req);
      this.objects.set(key, part);
      res.writeHead(200, { etag: part.etag });
      return void res.end();
    }
    if (req.method === "DELETE") {
      this.objects.delete(key);
      res.writeHead(204);
      return void res.end();
    }
    const obj = this.objects.get(key);
    if (!obj) return this.error(res, 404, "NoSuchKey");
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    const start = range ? Number(range[1]) : 0;
    const end = Math.min(obj.size, range?.[2] ? Number(range[2]) + 1 : obj.size);
    if (range && start >= obj.size) return this.error(res, 416, "InvalidRange");
    res.writeHead(range ? 206 : 200, {
      "content-length": String(end - start),
      etag: obj.etag,
      "accept-ranges": "bytes",
      ...(range ? { "content-range": `bytes ${start}-${end - 1}/${obj.size}` } : {}),
    });
    if (req.method === "HEAD") return void res.end();
    this.count.gets++;
    for (let at = start; at < end && !res.destroyed; ) {
      const chunk = at < obj.data.length ? obj.data.subarray(at, Math.min(end, obj.data.length)) : ZEROS.subarray(0, Math.min(ZEROS.length, end - at));
      at += chunk.length;
      this.count.getBytes += chunk.length;
      if (!res.write(chunk)) await new Promise<void>((r) => { res.once("drain", r); res.once("close", r); });
    }
    res.end();
  }

  private async text(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }
}
