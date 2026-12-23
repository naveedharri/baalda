// SPDX-License-Identifier: Apache-2.0
import { EventEmitter } from "node:events";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { seedFolder, seedMember, seedNote, seedOrg, seedShare, seedVault } from "./helpers/seed.js";
import { VaultChannel } from "../src/sync/vault-channel.js";
import { InMemoryPubSub } from "../src/sync/pubsub.js";
import { mintVaultToken } from "../src/tokens/vault-token.js";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";

/**
 * The ids a hello names are the client's own. `ready.tombstones` names a
 * deleted doc only when this member could read it: any other id is answered
 * exactly like a live doc they can't read, so naming ids learns nothing about
 * notes hidden from them.
 */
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
}

afterAll(async () => {
  await pool.end();
});

describe("vault channel — tombstones only for what the member could read", () => {
  let owner: TestUser;
  let member: TestUser;
  let org: string;
  let vault: string;
  let shared: string;
  let hidden: string;

  beforeEach(async () => {
    await resetDb();
    owner = await signUp("owner@probe.test");
    member = await signUp("member@probe.test");
    org = await seedOrg("Probe", "probe-co");
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, member.userId, "member");
    vault = await seedVault(org);
    shared = await seedFolder(vault, null, "Shared", "Shared", owner.userId);
    hidden = await seedFolder(vault, null, "Hidden", "Hidden", owner.userId);
    await seedShare(org, "folder", shared, member.userId, "view");
  });

  async function ready(user: TestUser, held: string[]) {
    const channel = new VaultChannel({ pubsub: new InMemoryPubSub() });
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    const token = await mintVaultToken({ userId: user.userId, vaultId: vault });
    ws.emit("message", Buffer.from(JSON.stringify({ t: "hello", token, manifest: {}, held, mode: "live-only" })), false);
    const start = Date.now();
    while (!ws.sent.some((c) => c.t === "ready")) {
      if (Date.now() - start > 4000) throw new Error("timeout");
      await new Promise((r) => setTimeout(r, 15));
    }
    return ws.sent.find((c) => c.t === "ready")!;
  }

  it("names a deleted note the member could read, and answers the rest alike", async () => {
    const mine = await seedNote(vault, shared, "Shared/a.md", owner.userId);
    const secretGone = await seedNote(vault, hidden, "Hidden/b.md", owner.userId);
    const secretLive = await seedNote(vault, hidden, "Hidden/c.md", owner.userId);
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = ANY($1::text[])", [[mine, secretGone]]);

    const frame = await ready(member, [mine, secretGone, secretLive]);
    expect(frame.tombstones).toEqual([mine]);
    // The deleted hidden note and the live hidden note get the same answer.
    expect(new Set(frame.revoked as string[])).toEqual(new Set([secretGone, secretLive]));
  });

  it("a deleted tree file the member could read still arrives as deleted", async () => {
    await pool.query(
      "INSERT INTO file_tombstones (id, vault_id, path) VALUES ('shared-pdf', $1, 'Shared/x.pdf')",
      [vault],
    );
    const channel = new VaultChannel({ pubsub: new InMemoryPubSub() });
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    const token = await mintVaultToken({ userId: member.userId, vaultId: vault });
    ws.emit("message", Buffer.from(JSON.stringify({ t: "hello", token, manifest: {}, files: ["shared-pdf"], mode: "live-only" })), false);
    const start = Date.now();
    while (!ws.sent.some((c) => c.t === "ready")) {
      if (Date.now() - start > 4000) throw new Error("timeout");
      await new Promise((r) => setTimeout(r, 15));
    }
    const frame = ws.sent.find((c) => c.t === "ready")!;
    expect(frame.tombstones).toEqual(["shared-pdf"]);
    expect(frame.revoked ?? []).not.toContain("shared-pdf");
  });

  it("access-check answers a deleted file like any file the caller can't read", async () => {
    await pool.query("INSERT INTO file_tombstones (id, vault_id, path) VALUES ('gone-file', $1, 'Hidden/x.pdf')", [vault]);
    const app = createApp(testAppDeps());
    const res = await app.fetch(
      new Request(`http://local/api/vaults/${vault}/access-check`, {
        method: "POST",
        headers: { authorization: `Bearer ${member.token}`, "content-type": "application/json" },
        body: JSON.stringify({ docIds: ["gone-file", "no-such-id"] }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ none: ["gone-file"] });
  });
});
