import { EventEmitter } from "node:events";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { VaultChannel, WS_CLOSE_UNAUTHORIZED } from "../src/sync/vault-channel.js";
import { InMemoryPubSub } from "../src/sync/pubsub.js";
import { mintVaultToken } from "../src/tokens/vault-token.js";
import type { DocDiff } from "../src/yjs/persistence.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { seedMember, seedOrg, seedUser, seedVault } from "./helpers/seed.js";

// The channel checks membership when it opens, with the real token check: a
// token minted just before someone was removed opens nothing.

class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly texts: Array<Record<string, unknown>> = [];
  closeCode: number | null = null;
  send(data: unknown, opts?: { binary?: boolean }): void {
    if (!opts?.binary) this.texts.push(JSON.parse(data as string));
  }
  close(code?: number): void {
    if (this.readyState === 3) return;
    this.closeCode = code ?? null;
    this.readyState = 3;
    this.emit("close");
  }
}

async function waitFor(fn: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const pubsub = new InMemoryPubSub();
const ch = new VaultChannel({
  pubsub,
  listReadableDocs: async () => new Set<string>(),
  loadDiff: async (): Promise<DocDiff> => ({ update: new Uint8Array([1]), serverStateVector: new Uint8Array(), upToDate: true, clientAhead: false }),
  listEmpty: async () => ({ empty: [] as string[], truncated: false }),
  backfillConcurrency: 1,
  registryCoalesceMs: 0,
});

function open(token: string): FakeWs {
  const ws = new FakeWs();
  ch.handleConnection(ws as never);
  ws.emit("message", Buffer.from(JSON.stringify({ t: "hello", token, manifest: {}, caps: [] })), false);
  return ws;
}

beforeEach(resetDb);
afterAll(async () => {
  await pubsub.close();
  await pool.end();
});

describe("vault channel membership", () => {
  it("opens for a member, and not for someone removed after the token was made", async () => {
    const org = await seedOrg("Acme", "acme-vc-member");
    const vault = await seedVault(org);
    const user = await seedUser("member@vc.test");
    await seedMember(org, user, "member");
    const token = await mintVaultToken({ userId: user, vaultId: vault });

    const ok = open(token);
    await waitFor(() => ok.texts.some((f) => f.t === "ready"));
    expect(ok.readyState).toBe(1);
    ok.close();

    await pool.query('DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2', [org, user]);
    const late = open(token);
    await waitFor(() => late.readyState === 3);
    expect(late.closeCode).toBe(WS_CLOSE_UNAUTHORIZED);
    expect(late.texts.some((f) => f.t === "ready")).toBe(false);
  });
});
