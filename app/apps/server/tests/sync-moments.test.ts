import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { connect as dial, type AddressInfo } from "node:net";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { loadUserContext } from "../src/messages/service.js";
import { userMatches } from "../src/messages/audience.js";
import { docsForResource } from "../src/permissions/lookup.js";
import { formatDocName } from "../src/sync/doc-name.js";
import { createSyncServer } from "../src/sync/hocuspocus.js";
import { AWARENESS_BURST, admitAwareness, guardAwareness } from "../src/sync/awareness-guard.js";
import { attachSyncUpgrade } from "../src/sync/http-upgrade.js";
import { InMemoryPubSub } from "../src/sync/pubsub.js";
import { VaultChannel, WS_CLOSE_UNAUTHORIZED, type VaultChannelDeps } from "../src/sync/vault-channel.js";
import { mintSyncToken } from "../src/tokens/sync-token.js";
import { mintVaultToken } from "../src/tokens/vault-token.js";
import { purgeExpiredTrash, scrubPurgedContent } from "../src/trash/service.js";
import { appendUpdate, docHistoryMark, DocMovedError, loadDocState, resetDocCrdt } from "../src/yjs/persistence.js";
import { testAppDeps } from "./helpers/app.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import { sealVault, seedFolder, seedMember, seedNote, seedShare, seedUserVaultGrant, seedVault } from "./helpers/seed.js";

/** Live connections, folder moves, restores and repairs: who is who, and what happens at the same moment. */
const app = createApp(testAppDeps());
const call = (method: string, path: string, user: TestUser, body?: unknown) =>
  app.request(`/api${path}`, {
    method,
    headers: { ...authHeaders(user), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function until(fn: () => boolean, ms = 6000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

let owner: TestUser;
let member: TestUser;
let org: string;
let vault: string;
beforeEach(async () => {
  await resetDb();
  owner = await signUp("owner@sm.io");
  member = await signUp("member@sm.io");
  org = (await createOrg(owner, "SM", `sm-${Date.now()}`)).id;
  vault = await seedVault(org);
  await seedMember(org, member.userId, "member");
  await seedUserVaultGrant(org, owner.userId, "edit");
  await seedUserVaultGrant(org, member.userId, "edit");
});
afterAll(async () => {
  await pool.end();
});

describe("who is in a note", () => {
  it("everyone appears under their own account, whatever their app says", async () => {
    const server = createSyncServer(3994);
    await server.listen();
    const doc = await seedNote(vault, null, "n.md", owner.userId);
    const open = async (user: TestUser) => {
      const provider = new HocuspocusProvider({
        url: "ws://127.0.0.1:3994",
        name: formatDocName(vault, doc),
        token: await mintSyncToken({ docId: doc, vaultId: vault, readOnly: false, userId: user.userId }),
        document: new Y.Doc(),
        WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      });
      await until(() => provider.isSynced);
      return provider;
    };
    const { rows } = await pool.query('SELECT name FROM "user" WHERE id = $1', [member.userId]);
    const a = await open(owner);
    const b = await open(member);
    try {
      const seen = () => a.awareness!.getStates().get(b.awareness!.clientID) as
        | { user?: { id: string; name: string }; ping?: { name: string } }
        | undefined;
      b.awareness!.setLocalStateField("user", { id: member.userId, name: "The Owner", color: "#123456" });
      b.awareness!.setLocalStateField("ping", { to: owner.userId, name: "The Owner", at: 1 });
      await until(() => seen()?.ping !== undefined);
      expect(seen()!.user).toMatchObject({ id: member.userId, name: rows[0].name, color: "#123456" });
      expect(seen()!.ping!.name).toBe(rows[0].name);
      b.awareness!.setLocalStateField("user", { id: owner.userId, name: "x" });
      await pause(200);
      expect(seen()!.user!.id).toBe(member.userId);
      // And the ordinary way round still works.
      a.awareness!.setLocalStateField("user", { id: owner.userId, name: "o" });
      await until(() => {
        const s = b.awareness!.getStates().get(a.awareness!.clientID) as { user?: { id: string } } | undefined;
        return s?.user?.id === owner.userId;
      });
    } finally {
      a.destroy();
      b.destroy();
      await server.destroy();
    }
  });

  it("nobody's place is taken over, and nothing oversized is passed on", () => {
    const who = { userId: "me", name: "Me" };
    const take = new Map([[1, { user: { id: "me" } }]]);
    guardAwareness(take, new Map([[1, { user: { id: "them" } }]]), who);
    expect(take.size).toBe(0);
    const big = new Map<number, Record<string, unknown>>([
      [1, { user: { id: "me", image: "x".repeat(300_000) } }],
      [2, { user: { id: "me" }, other: "x".repeat(300_000) }],
      [3, { cursor: null }],
    ]);
    guardAwareness(big, new Map(), who);
    expect([...big.keys()]).toEqual([1, 3]);
    expect(big.get(1)).toEqual({ user: { id: "me", name: "Me" } });
    const budget = { credit: AWARENESS_BURST, at: 0 };
    let let_in = 0;
    for (let i = 0; i < 2 * AWARENESS_BURST; i++) if (admitAwareness(budget, 0)) let_in++;
    expect(let_in).toBe(AWARENESS_BURST);
    expect(admitAwareness(budget, 1000)).toBe(true);
  });
});

class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly texts: Array<Record<string, unknown>> = [];
  binaries = 0;
  closeCode: number | null = null;
  send(data: unknown, opts?: { binary?: boolean }): void {
    if (opts?.binary) this.binaries++;
    else this.texts.push(JSON.parse(data as string));
  }
  close(code?: number): void {
    if (this.readyState === 3) return;
    this.closeCode = code ?? null;
    this.readyState = 3;
    this.emit("close");
  }
  say(frame: unknown): void {
    this.emit("message", Buffer.from(JSON.stringify(frame)), false);
  }
  has(t: string): boolean {
    return this.texts.some((f) => f.t === t);
  }
}

describe("the vault channel", () => {
  const channel = (pubsub: InMemoryPubSub, over: Partial<VaultChannelDeps> = {}) =>
    new VaultChannel({
      pubsub,
      listReadableDocs: async () => new Set<string>(),
      loadDiff: async () => null,
      listEmpty: async () => ({ empty: [] as string[], truncated: false }),
      backfillConcurrency: 1,
      registryCoalesceMs: 0,
      ...over,
    });
  const join = async (ch: VaultChannel, user: TestUser) => {
    const ws = new FakeWs();
    ch.handleConnection(ws as never);
    ws.say({ t: "hello", token: await mintVaultToken({ userId: user.userId, vaultId: vault }), manifest: {}, caps: [] });
    return ws;
  };

  it("does not stay open for someone removed while it was opening", async () => {
    const pubsub = new InMemoryPubSub();
    const subscribe = pubsub.subscribe.bind(pubsub);
    pubsub.subscribe = async (topic, handler) => {
      await pool.query('DELETE FROM member WHERE "userId" = $1', [member.userId]);
      return subscribe(topic, handler);
    };
    const ws = await join(channel(pubsub), member);
    await until(() => ws.readyState === 3 || ws.has("ready"));
    expect(ws.closeCode).toBe(WS_CLOSE_UNAUTHORIZED);
    await pubsub.close();
  });

  it("shows a viewer under their account's name", async () => {
    const pubsub = new InMemoryPubSub();
    const ch = channel(pubsub);
    const a = await join(ch, owner);
    await until(() => a.has("ready"));
    const b = await join(ch, member);
    b.say({ t: "presence", docId: null, name: "The Owner", color: "#111111", status: "online" });
    const heard = () => a.texts.find((f) => f.t === "presence" && f.userId === member.userId);
    await until(() => heard() !== undefined);
    const { rows } = await pool.query('SELECT name FROM "user" WHERE id = $1', [member.userId]);
    expect(heard()!.name).toBe(rows[0].name);
    a.close();
    b.close();
    await pubsub.close();
  });

  it("sends no more of a note while it cannot tell who may read it", async () => {
    const pubsub = new InMemoryPubSub();
    let answers: Array<Set<string> | Error> = [new Set(["kept", "taken"])];
    const ch = channel(pubsub, {
      listReadableDocs: async () => {
        const next = answers.length > 1 ? answers.shift()! : answers[0]!;
        if (next instanceof Error) throw next;
        return next;
      },
    });
    const ws = await join(ch, member);
    await until(() => ws.has("ready"));
    answers = [new Error("no answer"), new Set(["kept"])];
    await ch.publishAclChanged(vault);
    await pause(50);
    await ch.publishDocUpdate(vault, "taken", new Uint8Array([1]));
    await ch.publishDocUpdate(vault, "kept", new Uint8Array([2]));
    await pause(50);
    expect(ws.binaries).toBe(0);
    await until(() => ws.binaries > 0);
    await pause(100);
    expect(ws.binaries).toBe(1);
    ws.close();
    await pubsub.close();
  });
});

it("a connection asking for an address that makes no sense is closed", async () => {
  const http = createServer();
  const sync = createSyncServer(3995);
  attachSyncUpgrade(http, sync);
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const socket = dial((http.address() as AddressInfo).port, "127.0.0.1");
  let closed = false;
  socket.on("close", () => (closed = true)).on("error", () => {});
  socket.write("GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  await until(() => closed, 2000);
  await new Promise((r) => http.close(r));
});

it("a message for one address waits until that address is confirmed", async () => {
  await pool.query('UPDATE "user" SET "emailVerified" = false WHERE id = $1', [member.userId]);
  const to = { emails: ["member@sm.io"] };
  expect(userMatches(to, (await loadUserContext(member.userId))!, null)).toBe(false);
  await pool.query('UPDATE "user" SET "emailVerified" = true WHERE id = $1', [member.userId]);
  expect(userMatches(to, (await loadUserContext(member.userId))!, null)).toBe(true);
});

describe("folders", () => {
  it("two moves at once never put two folders inside each other", async () => {
    for (let i = 0; i < 8; i++) {
      const a = await seedFolder(vault, null, `A${i}`, `A${i}`, owner.userId);
      const b = await seedFolder(vault, null, `B${i}`, `B${i}`, owner.userId);
      const [x, y] = await Promise.all([
        call("PATCH", `/folders/${a}`, owner, { parentId: b }),
        call("PATCH", `/folders/${b}`, owner, { parentId: a }),
      ]);
      expect([x.status, y.status].filter((s) => s === 200)).toHaveLength(1);
    }
  });

  it("what is in a folder can be listed even where two hold each other", async () => {
    const a = await seedFolder(vault, null, "A", "A", owner.userId);
    const b = await seedFolder(vault, a, "B", "A/B", owner.userId);
    const note = await seedNote(vault, b, "A/B/n.md", owner.userId);
    await pool.query("UPDATE folders SET parent_id = $1 WHERE id = $2", [b, a]);
    expect(await docsForResource("folder", a)).toEqual([{ docId: note, vaultId: vault }]);
  });
});

describe("deleted notes", () => {
  const remove = (doc: string, by: string) =>
    pool.query("UPDATE notes SET deleted_at = now(), purge_after = now(), deleted_by = $2 WHERE id = $1", [doc, by]);
  const version = (doc: string) =>
    pool.query("INSERT INTO note_versions (vault_id, doc_id, content, sha256, cause) VALUES ($1, $2, 'old text', 'h', 'pre-revert')", [vault, doc]);
  const versions = async (doc: string) => (await pool.query("SELECT 1 FROM note_versions WHERE doc_id = $1", [doc])).rowCount;

  it("a removal that fails half way is done again, whole", async () => {
    const doc = await seedNote(vault, null, "gone.md", owner.userId);
    await version(doc);
    await remove(doc, owner.userId);
    await pool.query("CREATE FUNCTION stop_it() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'stop'; END $$");
    await pool.query("CREATE TRIGGER stop_it BEFORE DELETE ON note_versions FOR EACH ROW EXECUTE FUNCTION stop_it()");
    try {
      await expect(purgeExpiredTrash(undefined, pool, [doc])).rejects.toThrow("stop");
    } finally {
      await pool.query("DROP TRIGGER stop_it ON note_versions");
      await pool.query("DROP FUNCTION stop_it()");
    }
    expect(await purgeExpiredTrash(undefined, pool, [doc])).toEqual([doc]);
    expect(await versions(doc)).toBe(0);
  });

  it("a version stored after the removal goes too", async () => {
    const doc = await seedNote(vault, null, "gone.md", owner.userId);
    await remove(doc, owner.userId);
    await purgeExpiredTrash(undefined, pool, [doc]);
    await version(doc);
    expect(await scrubPurgedContent([doc])).toBe(1);
    expect(await versions(doc)).toBe(0);
  });

  it("bringing one back makes a deleted folder again only for someone who may make it", async () => {
    await pool.query("DELETE FROM shares WHERE principal_id = $1", [member.userId]);
    const doc = await seedNote(vault, null, "Gone/n.md", member.userId);
    await sealVault(org);
    await seedShare(org, "file", doc, member.userId, "edit");
    await remove(doc, member.userId);
    expect((await call("POST", `/notes/${doc}/restore`, member)).status).toBe(403);
    expect((await pool.query("SELECT 1 FROM folders WHERE vault_id = $1", [vault])).rowCount).toBe(0);
  });
});

it("a repair never drops what a teammate stored after it was read", async () => {
  const doc = await seedNote(vault, null, "r.md", owner.userId);
  const live = new Y.Doc();
  const store = async (text: string) => {
    const before = Y.encodeStateVector(live);
    live.getText("content").insert(live.getText("content").length, text);
    await appendUpdate(doc, Y.encodeStateAsUpdate(live, before));
  };
  await store("one");
  const seen = await docHistoryMark(doc);
  await store(" two");
  await expect(resetDocCrdt(doc, "one", pool, seen)).rejects.toBeInstanceOf(DocMovedError);
  const now = new Y.Doc();
  Y.applyUpdate(now, (await loadDocState(doc))!);
  expect(now.getText("content").toString()).toBe("one two");
  await resetDocCrdt(doc, "one two", pool, await docHistoryMark(doc));
  expect((await pool.query("SELECT 1 FROM doc_updates WHERE doc_id = $1", [doc])).rowCount).toBe(0);
});
