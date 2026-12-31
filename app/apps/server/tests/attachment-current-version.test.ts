// SPDX-License-Identifier: Apache-2.0
//
// Which version of an `attachments/` file everyone shows (#480). A small model
// of the rule ("the last accepted change wins; one that started from another
// version is refused") is run beside the server on random histories, and every
// reader has to name the same version.
import { createHash } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { createApp } from "../src/http/app.js";
import { listAttachments, readAttachmentText } from "../src/mcp/service.js";
import { captureCheckpoint } from "../src/versions/checkpoints.js";
import { revertVaultToCheckpoint } from "../src/versions/revert.js";
import { memoryDocWriter, testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import { seedMember, seedNote, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

const changed: string[] = [];
const pageWriter = memoryDocWriter();
const app = createApp({ ...testAppDeps({ docWriter: pageWriter }), onRegistryChanged: (v: string) => void changed.push(v) } as never);
const png = (tail: string) =>
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]), Buffer.from(tail)]);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const REL = "attachments/plan.png";

let mac: TestUser;
let windows: TestUser;
let vault: string;

const call = (user: TestUser, method: string, path: string, body?: unknown) =>
  app.fetch(
    new Request(`http://local/api${path}`, {
      method,
      headers: { authorization: `Bearer ${user.token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

interface Row { id: string; sha256: string; relPath: string; current?: boolean }
const listing = async (user: TestUser) =>
  ((await (await call(user, "GET", `/vaults/${vault}/blobs`)).json()) as { blobs: Row[] }).blobs;
const shown = async (rel = REL) =>
  (await listing(mac)).filter((b) => b.relPath.toLowerCase() === rel.toLowerCase() && b.current).map((b) => b.sha256);

type Sent = { status: number; code?: string; moved: boolean; current?: string };
/** Send `bytes` to `rel` as a change of the version `base`. */
async function send(user: TestUser, bytes: Buffer, base?: string, rel = REL, between?: () => Promise<unknown>): Promise<Sent> {
  const opened = await call(user, "POST", `/vaults/${vault}/blobs/intent`, {
    sha256: sha(bytes), size: bytes.byteLength, mime: "image/png", relPath: rel, filename: "plan.png",
    ...(base ? { baseSha: base } : {}),
  });
  const o = (await opened.json()) as { code?: string; current?: Row; deduped?: boolean; blobId: string; upload: { url: string; headers: Record<string, string> } };
  if (opened.status !== 200 || o.deduped) return { status: opened.status, code: o.code, moved: false, current: o.current?.sha256 };
  await app.fetch(new Request(o.upload.url, { method: "PUT", headers: o.upload.headers, body: new Uint8Array(bytes) }));
  await between?.();
  const done = await call(user, "POST", `/blobs/${o.blobId}/complete`, base ? { baseSha: base } : {});
  const d = (await done.json()) as { code?: string; current?: Row };
  return { status: done.status, code: d.code, moved: true, current: d.current?.sha256 };
}

beforeEach(async () => {
  await resetDb();
  mac = await signUp("mac@now.com");
  windows = await signUp("windows@now.com");
  const org = await seedOrg("Now", "current-version");
  await seedMember(org, mac.userId, "owner");
  await seedMember(org, windows.userId, "admin");
  vault = await seedVault(org);
  await seedVaultGrant(org, "edit");
  changed.length = 0;
});

afterAll(async () => {
  await pool.end();
});

const [A, B, C] = ["a", "b", "c"].map(png);

describe("the current version of an attachment", () => {
  it("the newest upload is current, and the older version stays listed", async () => {
    await send(mac, A);
    await send(mac, B, sha(A));
    expect((await listing(windows)).map((b) => [b.sha256, b.current]).sort()).toEqual([[sha(A), false], [sha(B), true]].sort());
  });

  it("going back to an earlier picture sends nothing, makes it current and tells the team", async () => {
    await send(mac, A);
    await send(mac, B, sha(A));
    changed.length = 0;
    expect(await send(mac, A, sha(B))).toMatchObject({ status: 200, moved: false });
    expect(await shown()).toEqual([sha(A)]);
    expect(changed).toEqual([vault]);
    // Asked again: already so, nobody is told twice.
    await send(mac, A, sha(A));
    expect(changed).toEqual([vault]);
  });

  it("a change of a version that has been replaced is refused, before or during the upload", async () => {
    await send(mac, A);
    await send(mac, B, sha(A));
    expect(await send(windows, C, sha(A))).toMatchObject({ status: 409, code: "stale_base", moved: false, current: sha(B) });
    const late = await send(windows, C, sha(B), REL, () => send(mac, A, sha(B)));
    expect(late).toMatchObject({ status: 409, code: "stale_base", moved: true, current: sha(A) });
    expect(await shown()).toEqual([sha(A)]);
    const { rows } = await pool.query("SELECT 1 FROM blobs WHERE vault_id = $1 AND sha256 = $2", [vault, sha(C)]);
    expect(rows).toHaveLength(0);
  });

  it("two new files of one name: the first stays", async () => {
    await send(mac, A, "none");
    expect(await send(windows, B, "none")).toMatchObject({ status: 409, code: "stale_base" });
    expect(await send(windows, A, "none")).toMatchObject({ status: 200 });
  });

  it("bytes the vault holds under another name get a row at this one", async () => {
    await send(mac, A);
    await send(mac, B, "none", "attachments/other.png");
    expect(await send(mac, B, sha(A))).toMatchObject({ status: 200, moved: false });
    expect(await shown()).toEqual([sha(B)]);
    expect(await shown("attachments/other.png")).toEqual([sha(B)]);
  });

  it("an app that names no version keeps working: its new upload is current, a known one changes nothing", async () => {
    await send(mac, A);
    await send(mac, B);
    expect(await shown()).toEqual([sha(B)]);
    await send(windows, A);
    expect(await shown()).toEqual([sha(B)]);
  });

  it("deleting the current version deletes the file, an older one only itself", async () => {
    await send(mac, A);
    await send(mac, B, sha(A));
    await send(mac, C, sha(B));
    const id = async (s: string) => (await listing(mac)).find((b) => b.sha256 === s)!.id;
    expect((await call(mac, "DELETE", `/blobs/${await id(sha(A))}`)).status).toBe(204);
    expect(await shown()).toEqual([sha(C)]);
    expect((await call(mac, "DELETE", `/blobs/${await id(sha(C))}`)).status).toBe(204);
    expect(await listing(mac)).toEqual([]);
  });

  it("a restore point keeps the current version, and going back to it shows that one again", async () => {
    await send(mac, A);
    await send(mac, B, sha(A));
    await send(mac, C, sha(B));
    await send(mac, B, sha(C));
    const docWriter = memoryDocWriter();
    const made = await captureCheckpoint({ db: pool, docWriter, vaultId: vault, kind: "manual" });
    const { rows } = await pool.query<{ sha256: string }>(
      "SELECT sha256 FROM vault_checkpoint_blobs WHERE checkpoint_id = $1", [made.id]);
    expect(rows).toEqual([{ sha256: sha(B) }]);
    await send(mac, C, sha(B));
    const back = () => revertVaultToCheckpoint({ vaultId: vault, checkpointId: made.id, userId: mac.userId, docWriter });
    expect((await back()).acquired).toBe(true);
    expect(await shown()).toEqual([sha(B)]);
    // One from before versions were marked may hold any of them: left alone.
    await send(mac, C, sha(B));
    await pool.query("UPDATE vault_checkpoint_blobs SET is_current = false WHERE checkpoint_id = $1", [made.id]);
    await back();
    expect(await shown()).toEqual([sha(C)]);
  });

  it("AI tools see the current version only, and its text", async () => {
    await send(mac, A);
    await send(mac, B, sha(A));
    await send(mac, A, sha(B));
    for (const b of await listing(mac)) {
      await call(mac, "PUT", `/vaults/${vault}/blobs/${b.id}/text`, { text: b.sha256 === sha(A) ? "words of a" : "words of b", sha256: b.sha256 });
    }
    const { rows } = await pool.query<{ org: string }>("SELECT organization_id AS org FROM vaults WHERE id = $1", [vault]);
    const ctx = { auth: { userId: mac.userId, organizationId: rows[0].org } } as never;
    expect((await listAttachments(ctx, vault)).length).toBe(1);
    expect(await readAttachmentText(ctx, vault, { relPath: REL })).toMatchObject({ sha256: sha(A) });
  });

  it("a shared page serves the current version", async () => {
    await send(mac, A);
    await send(mac, B, sha(A));
    await send(mac, A, sha(B));
    const note = await seedNote(vault, null, "shared.md");
    pageWriter.store.set(note, `![pic](/${REL})`);
    const { token } = (await (await call(mac, "POST", `/notes/${note}/public-link`)).json()) as { token: string };
    const res = await app.request(`/p/${token}/a/${REL}`);
    expect(res.status).toBe(200);
    expect(sha(Buffer.from(await res.arrayBuffer()))).toBe(sha(A));
  });

  it.each([1, 2, 3, 4])("random histories match the plain rule (seed %i)", async (seed) => {
    let x = seed * 7919;
    const pick = (n: number) => ((x = (x * 48271) % 2147483647) % n);
    const files = ["one", "two", "three", "four"].map(png);
    let current: string | null = null;
    for (let i = 0; i < 25; i++) {
      const user = pick(2) ? mac : windows;
      const bytes = files[pick(files.length)];
      // Mostly an honest base, sometimes an old one, sometimes none known.
      const base = pick(3) ? (current ?? "none") : pick(2) ? sha(files[pick(files.length)]) : "none";
      const ok = current === null || current === base || current === sha(bytes);
      const out = await send(user, bytes, base, pick(2) ? REL : "attachments/Plan.PNG");
      expect(out.status, `step ${i}`).toBe(ok ? 200 : 409);
      if (ok) current = sha(bytes);
      expect(await shown(), `step ${i}`).toEqual([current]);
    }
  });
});
