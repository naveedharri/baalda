// SPDX-License-Identifier: Apache-2.0
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { VaultChannel, type VaultChannelDeps } from "../src/sync/vault-channel.js";
import { InMemoryPubSub } from "../src/sync/pubsub.js";
import { Admission } from "../src/http/admission.js";

/**
 * Only so many hellos are answered at once (2026-12 load test): the rest wait
 * with their socket paused, and their 30 s hello clock starts only once it is
 * their turn.
 */

class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  paused = false;
  readonly sent: Array<Record<string, unknown>> = [];
  closedWith: number | null = null;
  send(data: unknown, opts?: { binary?: boolean }): void {
    if (!opts?.binary) this.sent.push(JSON.parse(data as string));
  }
  close(code?: number): void {
    this.closedWith = code ?? 1000;
    this.readyState = 3;
    this.emit("close");
  }
  terminate(): void {
    this.close(1006);
  }
  ping(): void {}
  pause(): void {
    this.paused = true;
  }
  resume(): void {
    this.paused = false;
  }
  hello(token = "good"): void {
    this.emit("message", Buffer.from(JSON.stringify({ t: "hello", token, manifest: {} })), false);
  }
  ready(): boolean {
    return this.sent.some((m) => m.t === "ready");
  }
}

async function waitFor(fn: () => boolean, ms = 2000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const pubsubs: InMemoryPubSub[] = [];
afterEach(async () => {
  await Promise.all(pubsubs.splice(0).map((p) => p.close()));
});

function channel(gate: Admission, readable: () => Promise<Set<string>>) {
  const pubsub = new InMemoryPubSub();
  pubsubs.push(pubsub);
  const verified: string[] = [];
  const ch = new VaultChannel({
    pubsub,
    helloGate: gate,
    verifyToken: async (token: string) => {
      verified.push(token);
      return { userId: "u1", vaultId: "v1" };
    },
    listReadableDocs: readable as VaultChannelDeps["listReadableDocs"],
    loadDiff: (async () => null) as VaultChannelDeps["loadDiff"],
    listEmpty: (async () => ({ empty: [], truncated: false })) as unknown as VaultChannelDeps["listEmpty"],
    backfillConcurrency: 2,
  });
  return { ch, verified };
}

describe("hello turns", () => {
  it("a second hello waits, paused, until the first is answered", async () => {
    let open!: () => void;
    const firstBlocked = new Promise<void>((r) => (open = r));
    let calls = 0;
    const { ch, verified } = channel(new Admission(1, 10, 60_000), async () => {
      if (++calls === 1) await firstBlocked;
      return new Set<string>();
    });
    const a = new FakeWs();
    const b = new FakeWs();
    ch.handleConnection(a as never);
    ch.handleConnection(b as never);
    await new Promise((r) => setTimeout(r, 10));
    expect(a.paused).toBe(false);
    expect(b.paused).toBe(true);
    a.hello("a");
    b.hello("b");
    await new Promise((r) => setTimeout(r, 30));
    expect(verified).toEqual(["a"]);
    open();
    await waitFor(() => a.ready());
    await waitFor(() => b.ready());
    expect(b.paused).toBe(false);
    expect(verified).toEqual(["a", "b"]);
  });

  it("a connection that leaves while waiting gives its place to the next", async () => {
    let open!: () => void;
    const blocked = new Promise<void>((r) => (open = r));
    let calls = 0;
    const { ch } = channel(new Admission(1, 10, 60_000), async () => {
      if (++calls === 1) await blocked;
      return new Set<string>();
    });
    const a = new FakeWs();
    const b = new FakeWs();
    const c = new FakeWs();
    for (const w of [a, b, c]) ch.handleConnection(w as never);
    a.hello();
    b.close();
    c.hello();
    open();
    await waitFor(() => a.ready());
    await waitFor(() => c.ready());
  });

  it("a connection waiting its turn is not judged dead by the heartbeat", async () => {
    let open!: () => void;
    const blocked = new Promise<void>((r) => (open = r));
    let calls = 0;
    const { ch } = channel(new Admission(1, 10, 60_000), async () => {
      if (++calls === 1) await blocked;
      return new Set<string>();
    });
    const a = new FakeWs();
    const b = new FakeWs();
    ch.handleConnection(a as never);
    ch.handleConnection(b as never);
    a.hello();
    b.hello();
    await new Promise((r) => setTimeout(r, 10));
    // Several ticks with no pong from the paused b (a is answering, so alive).
    const conns = [...(ch as unknown as { connections: Set<{ heartbeatTick(): void }> }).connections];
    for (let i = 0; i < 3; i++) for (const c of conns) c.heartbeatTick();
    expect(b.closedWith).toBeNull();
    open();
    await waitFor(() => b.ready());
  });

  it("waiting too long closes the connection so it reconnects later", async () => {
    const { ch } = channel(new Admission(1, 10, 20), async () => new Promise<Set<string>>(() => {}));
    const a = new FakeWs();
    const b = new FakeWs();
    ch.handleConnection(a as never);
    a.hello();
    ch.handleConnection(b as never);
    await waitFor(() => b.closedWith !== null);
    expect(a.closedWith).toBeNull();
  });
});
