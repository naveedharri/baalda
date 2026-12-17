import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { VaultChannel } from "../src/sync/vault-channel.js";
import { InMemoryPubSub, vaultTopic } from "../src/sync/pubsub.js";
import { decodePubsub, encodePubsubMetaChanged } from "../src/sync/vault-protocol.js";
import type { DocDiff } from "../src/yjs/persistence.js";

// A "last edited by" stamp names its note, so a member who cannot read that
// note is not sent `registry{meta:true}` (their app answered it with a whole
// notes listing that could not change). Without ids, everyone hears it.
// Fakes only: no socket, no DB.

class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: Array<Record<string, unknown>> = [];
  send(data: unknown, opts?: { binary?: boolean }): void {
    if (!opts?.binary) this.sent.push(JSON.parse(data as string));
  }
  close(): void {
    this.readyState = 3;
    this.emit("close");
  }
  hello(token: string): void {
    this.emit("message", Buffer.from(JSON.stringify({ t: "hello", token, manifest: {} })), false);
  }
  metaFrames(): number {
    return this.sent.filter((c) => c.t === "registry" && c.meta === true).length;
  }
}

const pubsubs: InMemoryPubSub[] = [];
afterEach(async () => {
  await Promise.all(pubsubs.splice(0).map((p) => p.close()));
});

// "reader" reads X and Y; "other" reads only Y.
function channelWith(coalesceMs = 0): VaultChannel {
  const pubsub = new InMemoryPubSub();
  pubsubs.push(pubsub);
  return new VaultChannel({
    pubsub,
    verifyToken: async (token: string) => ({ userId: token, vaultId: "v1" }),
    listReadableDocs: async (userId: string) => new Set(userId === "reader" ? ["X", "Y"] : ["Y"]),
    loadDiff: async (): Promise<DocDiff> => ({
      update: new Uint8Array([1]),
      serverStateVector: new Uint8Array(),
      upToDate: true,
      clientAhead: false,
    }),
    listEmpty: async () => ({ empty: [] as string[], truncated: false }),
    backfillConcurrency: 4,
    registryCoalesceMs: coalesceMs,
  });
}

async function waitFor(fn: () => boolean, ms = 1000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function connected(channel: VaultChannel, user: string): Promise<FakeWs> {
  const ws = new FakeWs();
  channel.handleConnection(ws as never);
  ws.hello(user);
  await waitFor(() => ws.sent.some((c) => c.t === "ready"));
  return ws;
}

const settle = () => new Promise((r) => setTimeout(r, 60));

describe("pubsub codec: meta-changed ids", () => {
  it("round-trips ids, and a bare frame decodes as no ids", () => {
    expect(decodePubsub(encodePubsubMetaChanged(["X", "Y"]))).toEqual({
      type: "meta-changed",
      docIds: ["X", "Y"],
    });
    expect(decodePubsub(encodePubsubMetaChanged())).toEqual({ type: "meta-changed" });
    expect(decodePubsub(new Uint8Array([0x09]))).toEqual({ type: "meta-changed" });
  });
});

describe("VaultChannel: meta frames reach only readers of the stamped note", () => {
  it("a stamp for X reaches the reader of X and not the member who cannot read it", async () => {
    const channel = channelWith();
    const reader = await connected(channel, "reader");
    const other = await connected(channel, "other");

    await channel.publishMetaChanged("v1", ["X"]);
    await waitFor(() => reader.metaFrames() === 1);
    await settle();
    expect(reader.metaFrames()).toBe(1);
    expect(other.metaFrames()).toBe(0);
  });

  it("an announcement without ids reaches both", async () => {
    const channel = channelWith();
    const reader = await connected(channel, "reader");
    const other = await connected(channel, "other");

    await channel.publishMetaChanged("v1");
    await waitFor(() => reader.metaFrames() === 1 && other.metaFrames() === 1);
  });

  it("an old-format (bare) frame from another instance reaches both", async () => {
    const pubsub = new InMemoryPubSub();
    pubsubs.push(pubsub);
    const channel = new VaultChannel({
      pubsub,
      verifyToken: async (token: string) => ({ userId: token, vaultId: "v1" }),
      listReadableDocs: async (userId: string) => new Set(userId === "reader" ? ["X"] : []),
      loadDiff: async (): Promise<DocDiff> => ({
        update: new Uint8Array([1]),
        serverStateVector: new Uint8Array(),
        upToDate: true,
        clientAhead: false,
      }),
      listEmpty: async () => ({ empty: [] as string[], truncated: false }),
      backfillConcurrency: 4,
      registryCoalesceMs: 0,
    });
    const reader = await connected(channel, "reader");
    const other = await connected(channel, "other");
    await pubsub.publish(vaultTopic("v1"), new Uint8Array([0x09]));
    await waitFor(() => reader.metaFrames() === 1 && other.metaFrames() === 1);
  });

  it("a stamp for a note both read reaches both", async () => {
    const channel = channelWith();
    const reader = await connected(channel, "reader");
    const other = await connected(channel, "other");
    await channel.publishMetaChanged("v1", ["X", "Y"]);
    await waitFor(() => reader.metaFrames() === 1 && other.metaFrames() === 1);
  });

  it("coalesces stamps into one frame, naming every id in the window", async () => {
    const channel = channelWith(30);
    const reader = await connected(channel, "reader");
    const other = await connected(channel, "other");

    for (let i = 0; i < 20; i++) await channel.publishMetaChanged("v1", ["X"]);
    await waitFor(() => reader.metaFrames() === 1);
    await settle();
    expect(reader.metaFrames()).toBe(1);
    expect(other.metaFrames()).toBe(0);

    await channel.publishMetaChanged("v1", ["X"]);
    await channel.publishMetaChanged("v1", ["Y"]);
    await waitFor(() => reader.metaFrames() === 2 && other.metaFrames() === 1);
    await settle();
    expect(reader.metaFrames()).toBe(2);
    expect(other.metaFrames()).toBe(1);
  });

  it("a window mixing ids and no ids goes to everyone", async () => {
    const channel = channelWith(30);
    const reader = await connected(channel, "reader");
    const other = await connected(channel, "other");

    await channel.publishMetaChanged("v1", ["X"]);
    await channel.publishMetaChanged("v1");
    await channel.publishMetaChanged("v1", ["X"]);
    await waitFor(() => reader.metaFrames() === 1 && other.metaFrames() === 1);
    await settle();
    expect(reader.metaFrames()).toBe(1);
    expect(other.metaFrames()).toBe(1);
  });

  it("flushPendingRegistry keeps a window's ids", async () => {
    const channel = channelWith(10_000);
    const reader = await connected(channel, "reader");
    const other = await connected(channel, "other");
    await channel.publishMetaChanged("v1", ["X"]);
    channel.flushPendingRegistry();
    await waitFor(() => reader.metaFrames() === 1);
    await settle();
    expect(other.metaFrames()).toBe(0);
  });
});
