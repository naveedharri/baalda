// SPDX-License-Identifier: Apache-2.0
//
// Two computers holding different versions of one `attachments/` file. An app
// sends an embedded file whenever its content is not in the server's listing,
// so a server that drops one version for the other makes them take turns
// sending theirs for good.
import { createHash } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import { seedMember, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

const app = createApp(testAppDeps());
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

const listing = async (user: TestUser) =>
  ((await (await call(user, "GET", `/vaults/${vault}/blobs`)).json()) as { blobs: Array<{ sha256: string; relPath: string }> }).blobs;

/** One pass of an app: send the file unless the listing has its content. */
async function pass(user: TestUser, bytes: Buffer): Promise<boolean> {
  if ((await listing(user)).some((b) => b.sha256 === sha(bytes))) return false;
  const opened = await call(user, "POST", `/vaults/${vault}/blobs/intent`, {
    sha256: sha(bytes), size: bytes.byteLength, mime: "image/png", relPath: REL, filename: "plan.png",
  });
  expect(opened.status).toBe(200);
  const o = (await opened.json()) as { blobId: string; upload: { url: string; headers: Record<string, string> } };
  await app.fetch(new Request(o.upload.url, { method: "PUT", headers: o.upload.headers, body: new Uint8Array(bytes) }));
  expect((await call(user, "POST", `/blobs/${o.blobId}/complete`, {})).status).toBe(200);
  return true;
}

beforeEach(async () => {
  await resetDb();
  mac = await signUp("mac@two.com");
  windows = await signUp("windows@two.com");
  const org = await seedOrg("Two", "two-versions");
  await seedMember(org, mac.userId, "owner");
  await seedMember(org, windows.userId, "admin");
  vault = await seedVault(org);
  await seedVaultGrant(org, "edit");
});

afterAll(async () => {
  await pool.end();
});

describe("two versions of one attachment", () => {
  it("two computers with different content each send theirs once, then stop", async () => {
    const sent: boolean[] = [];
    for (let i = 0; i < 4; i++) sent.push(await pass(mac, png("mac")), await pass(windows, png("windows")));
    expect(sent).toEqual([true, true, false, false, false, false, false, false]);
  });

  it("an edit is sent once, and the computers still holding the old version stay quiet", async () => {
    expect(await pass(mac, png("old"))).toBe(true);
    expect(await pass(windows, png("old"))).toBe(false);
    expect(await pass(mac, png("new"))).toBe(true);
    expect(await pass(windows, png("old"))).toBe(false);
    expect(await pass(mac, png("new"))).toBe(false);
    const { rows } = await pool.query<{ sha256: string }>(
      "SELECT sha256 FROM blobs WHERE vault_id = $1 AND rel_path = $2 AND status = 'ready' ORDER BY created_at DESC LIMIT 1",
      [vault, REL],
    );
    expect(rows[0].sha256).toBe(sha(png("new")));
  });
});
