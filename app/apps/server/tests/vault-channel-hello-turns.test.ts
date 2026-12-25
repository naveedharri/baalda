// SPDX-License-Identifier: Apache-2.0
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HELLO_TIMEOUT_MS,
  HELLO_TURN_MAX_MS,
  PRE_HELLO_PER_ADDRESS,
  VaultChannel,
  isPrivateAddress,
  type VaultChannelDeps,
} from "../src/sync/vault-channel.js";
import { InMemoryPubSub } from "../src/sync/pubsub.js";
import { Admission } from "../src/http/admission.js";
import { addressGroup } from "../src/http/client-address.js";

/**
 * Only so many hellos are answered at once: the rest wait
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

function channel(
  gate: Admission,
  readable: (userId: string) => Promise<Set<string>>,
  opts: { identify?: boolean } = {},
) {
  const pubsub = new InMemoryPubSub();
  pubsubs.push(pubsub);
  const verified: string[] = [];
  const ch = new VaultChannel({
    pubsub,
    helloGate: gate,
    verifyToken: async (token: string) => {
      verified.push(token);
      return { userId: opts.identify ? token : "u1", vaultId: "v1" };
    },
    identifyToken: opts.identify ? async (token: string) => ({ userId: token }) : null,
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
    a.hello("a");
    b.hello("b");
    await new Promise((r) => setTimeout(r, 30));
    expect(a.paused).toBe(false);
    expect(b.paused).toBe(true);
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

  it("a connection that sends nothing takes no turn, and is closed in the end", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { ch } = channel(new Admission(1, 10, 600_000), async () => new Set<string>());
      const silent = new FakeWs();
      const next = new FakeWs();
      ch.handleConnection(silent as never);
      ch.handleConnection(next as never);
      next.hello();
      expect(silent.closedWith).toBeNull();
      await vi.advanceTimersByTimeAsync(HELLO_TIMEOUT_MS);
      expect(silent.closedWith).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("one person's hellos never take every turn", async () => {
    const { ch, verified } = channel(
      new Admission(4, 100, 60_000, 2),
      async (user) => (user === "slow" ? new Promise<Set<string>>(() => {}) : new Set<string>()),
      { identify: true },
    );
    const slow = Array.from({ length: 6 }, () => new FakeWs());
    for (const w of slow) {
      ch.handleConnection(w as never);
      w.hello("slow");
    }
    const other = new FakeWs();
    ch.handleConnection(other as never);
    other.hello("other");
    await waitFor(() => other.ready());
    expect(verified.filter((v) => v === "slow")).toHaveLength(2);
  });

  it("an answer that takes very long lets the next in line start", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let calls = 0;
      const { ch } = channel(new Admission(1, 10, 600_000), async () =>
        ++calls === 1 ? new Promise<Set<string>>(() => {}) : new Set<string>(),
      );
      const stuck = new FakeWs();
      const next = new FakeWs();
      ch.handleConnection(stuck as never);
      ch.handleConnection(next as never);
      stuck.hello();
      next.hello();
      // The turn's clock starts before the answer is asked for. Wait for that
      // first: moving time earlier than it would leave the clock short.
      while (calls === 0) await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(HELLO_TURN_MAX_MS - 1000);
      expect(next.ready()).toBe(false);
      await vi.advanceTimersByTimeAsync(2000);
      vi.useRealTimers();
      await waitFor(() => next.ready());
      expect(stuck.closedWith).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a note named many times as urgent is sent once", async () => {
    const pubsub = new InMemoryPubSub();
    pubsubs.push(pubsub);
    let loads = 0;
    const ch = new VaultChannel({
      pubsub,
      verifyToken: async () => ({ userId: "u1", vaultId: "v1" }),
      listReadableDocs: async () => new Set(["d1"]),
      loadDiff: async () => {
        loads++;
        return { update: new Uint8Array([0, 0]), serverStateVector: new Uint8Array(), upToDate: false, clientAhead: false };
      },
      listEmpty: (async () => ({ empty: [], truncated: false })) as unknown as VaultChannelDeps["listEmpty"],
    });
    const ws = new FakeWs();
    ch.handleConnection(ws as never);
    ws.emit("message", Buffer.from(JSON.stringify({ t: "hello", token: "x", manifest: {}, priority: Array(50).fill("d1") })), false);
    await waitFor(() => ws.ready());
    expect(loads).toBe(1);
  });

  it("addresses of one IPv6 network count as one caller", () => {
    expect(addressGroup("2001:db8:1:2::5")).toBe(addressGroup("2001:db8:1:2:aaaa::9"));
    expect(addressGroup("2001:db8:1:2::5")).not.toBe(addressGroup("2001:db8:1:3::5"));
    expect(addressGroup("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(addressGroup("203.0.113.9")).not.toBe(addressGroup("203.0.113.10"));
  });

  it("a forwarded address is believed only from a proxy's private address", () => {
    for (const a of ["10.1.2.3", "127.0.0.1", "172.20.0.5", "192.168.1.9", "100.64.0.2", "::1", "fd00::1", "::ffff:10.0.0.1"]) {
      expect(isPrivateAddress(a), a).toBe(true);
    }
    for (const a of ["203.0.113.9", "8.8.8.8", "172.32.0.1", "2001:db8::1", "::ffff:8.8.8.8"]) {
      expect(isPrivateAddress(a), a).toBe(false);
    }
  });

  it("one address can keep only so many connections that have not said who they are", async () => {
    const { ch } = channel(new Admission(1, 10_000, 600_000), async () => new Set<string>());
    const waiting: FakeWs[] = [];
    for (let i = 0; i < PRE_HELLO_PER_ADDRESS; i++) {
      const w = new FakeWs();
      ch.handleConnection(w as never, "203.0.113.9");
      waiting.push(w);
    }
    const over = new FakeWs();
    ch.handleConnection(over as never, "203.0.113.9");
    expect(over.closedWith).not.toBeNull();
    const elsewhere = new FakeWs();
    ch.handleConnection(elsewhere as never, "198.51.100.7");
    expect(elsewhere.closedWith).toBeNull();
    // One leaves: a place opens for that address again.
    waiting[0]!.close();
    const next = new FakeWs();
    ch.handleConnection(next as never, "203.0.113.9");
    expect(next.closedWith).toBeNull();
    for (const w of [...waiting, elsewhere, next]) w.close();
  });

  it("waiting too long closes the connection so it reconnects later", async () => {
    const { ch } = channel(new Admission(1, 10, 20), async () => new Promise<Set<string>>(() => {}));
    const a = new FakeWs();
    const b = new FakeWs();
    ch.handleConnection(a as never);
    a.hello();
    ch.handleConnection(b as never);
    b.hello();
    await waitFor(() => b.closedWith !== null);
    expect(a.closedWith).toBeNull();
  });
});
