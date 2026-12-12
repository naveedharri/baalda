// SPDX-License-Identifier: Apache-2.0
//
// The launch safety net's offline half (src/crypto/key-recovery.ts). Run on
// the owner's own computer, never on a server. From app/apps/server:
//
//   npx tsx scripts/key-recovery.ts keygen <private-key-file>
//     Writes a new recovery private key to <file> (mode 600; keep it OFFLINE,
//     never in the repo) and prints the public key for KEY_RECOVERY_PUBLIC_KEY
//     plus a fresh KEY_RECOVERY_ADMIN_TOKEN.
//
//   KEY_RECOVERY_ADMIN_TOKEN=… npx tsx scripts/key-recovery.ts show <server-url> <vaultId>
//     Lists the vault's members, whether each has an account key, and the copies.
//
//   KEY_RECOVERY_ADMIN_TOKEN=… npx tsx scripts/key-recovery.ts rescue <server-url> <vaultId> <userId|email> <private-key-file>
//     Opens the vault's recovery copy with the offline key, checks it against
//     the vault (the server refuses a wrong key), and re-issues it to that
//     member's CURRENT account key. Their app picks it up within seconds.
//
//   KEY_RECOVERY_ADMIN_TOKEN=… npx tsx scripts/key-recovery.ts import-all <server-url> <private-key-file> [--dry-run]
//     Server-held keys: for every keyed vault the server holds no key for yet,
//     opens its recovery copy with the offline key and hands the key to the
//     server, which keeps it only when it opens the vault's check. --dry-run
//     opens the copies and sends nothing. Prints counts and vault ids only.
//
// The member must have an account key (they signed in to Baalda 0.1.98+ at
// least once since losing access). Nothing here prints a key.

import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  generateRecoveryKeypair,
  openRecoveryCopy,
  recoveryKeyFingerprint,
  recoveryPublicFromPrivate,
} from "../src/crypto/recovery-seal.js";
import { sealVkTo } from "../../desktop/src/lib/vaultKeys/crypto.js";

const ADMIN_HEADER = "x-baalda-recovery-admin";

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

/**
 * Every request carries the admin token, and grant/import carry a vault key:
 * only over https (or to this computer), and never after a redirect (fetch
 * would carry these headers to whatever host it was sent on to).
 */
function adminFetch(url: string, init: RequestInit = {}): Promise<Response> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    fail(`Not a server address: ${url}`);
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    fail("The server address must start with https:// (http:// only for this computer)");
  }
  return fetch(u, { ...init, redirect: "error" });
}

function readPrivateKey(file: string): Buffer {
  const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64");
  if (key.length !== 32) fail(`${file} is not a recovery private key`);
  return key;
}

type Listing = {
  keyed: boolean;
  generation: number | null;
  copies: Array<{ generation: number; recoveryKeyFp: string; sealedVk: string }>;
  members: Array<{ userId: string; email: string; name: string | null; role: string; publicKey: string | null }>;
};

async function listing(server: string, vaultId: string): Promise<Listing> {
  const token = process.env.KEY_RECOVERY_ADMIN_TOKEN ?? fail("Set KEY_RECOVERY_ADMIN_TOKEN");
  const res = await adminFetch(`${server.replace(/\/$/, "")}/api/admin/key-recovery/${encodeURIComponent(vaultId)}`, {
    headers: { [ADMIN_HEADER]: token },
  });
  if (res.status === 404) fail("Not found: wrong vault id, wrong admin token, or recovery is off on that server");
  if (!res.ok) fail(`Server answered ${res.status}`);
  return (await res.json()) as Listing;
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "keygen") {
    const file = args[0] ?? fail("usage: keygen <private-key-file>");
    const { publicKey, privateKey } = generateRecoveryKeypair();
    writeFileSync(file, privateKey.toString("base64") + "\n", { flag: "wx", mode: 0o600 });
    chmodSync(file, 0o600);
    privateKey.fill(0);
    console.log(`Private key written to ${file}. Keep it offline; it can open every vault while recovery is on.`);
    console.log(`KEY_RECOVERY_PUBLIC_KEY=${publicKey.toString("base64")}`);
    console.log(`KEY_RECOVERY_ADMIN_TOKEN=${randomBytes(32).toString("base64url")}`);
    console.log(`Fingerprint: ${recoveryKeyFingerprint(publicKey)}`);
    return;
  }
  if (cmd === "show") {
    const [server, vaultId] = args;
    if (!server || !vaultId) fail("usage: show <server-url> <vaultId>");
    const l = await listing(server, vaultId);
    console.log(`keyed: ${l.keyed}  generation: ${l.generation ?? "-"}`);
    for (const c of l.copies) console.log(`copy: generation ${c.generation}, recovery key ${c.recoveryKeyFp}`);
    for (const m of l.members) {
      console.log(`${m.role.padEnd(6)} ${m.email}  ${m.userId}  account key: ${m.publicKey ? "yes" : "NO"}`);
    }
    return;
  }
  if (cmd === "rescue") {
    const [server, vaultId, who, keyFile] = args;
    if (!server || !vaultId || !who || !keyFile) fail("usage: rescue <server-url> <vaultId> <userId|email> <private-key-file>");
    const l = await listing(server, vaultId);
    if (!l.keyed || l.generation == null) fail("This vault is not encrypted; nothing to recover.");
    const member = l.members.find((m) => m.userId === who || m.email.toLowerCase() === who.toLowerCase());
    if (!member) fail("No such member in this vault.");
    if (!member.publicKey) fail("That member has no account key yet: they must sign in to Baalda 0.1.98+ once first.");
    const priv = readPrivateKey(keyFile);
    const fp = recoveryKeyFingerprint(recoveryPublicFromPrivate(priv));
    const copy = l.copies.find((c) => c.generation === l.generation && c.recoveryKeyFp === fp);
    if (!copy) fail(`No recovery copy for generation ${l.generation} under recovery key ${fp}.`);
    let vk: Buffer;
    try {
      vk = openRecoveryCopy(Buffer.from(copy.sealedVk, "base64"), priv, vaultId, l.generation);
    } catch {
      fail("The copy does not open with this private key.");
    } finally {
      priv.fill(0);
    }
    const sealed = Buffer.from(sealVkTo(new Uint8Array(Buffer.from(member.publicKey, "base64")), new Uint8Array(vk)));
    const res = await adminFetch(`${server.replace(/\/$/, "")}/api/admin/key-recovery/${encodeURIComponent(vaultId)}/grant`, {
      method: "POST",
      headers: {
        [ADMIN_HEADER]: process.env.KEY_RECOVERY_ADMIN_TOKEN!,
        "x-baalda-vk": vk.toString("base64"),
        "content-type": "application/json",
      },
      body: JSON.stringify({ userId: member.userId, generation: l.generation, sealedVk: sealed.toString("base64") }),
    });
    vk.fill(0);
    if (res.status !== 201) fail(`Grant refused: ${res.status} ${JSON.stringify(await res.json().catch(() => ({})))}`);
    console.log(`Done: ${member.email} gets this vault's key the next time their app checks (seconds).`);
    return;
  }
  if (cmd === "import-all") {
    const [server, keyFile, flag] = args;
    if (!server || !keyFile) fail("usage: import-all <server-url> <private-key-file> [--dry-run]");
    const dryRun = flag === "--dry-run";
    const token = process.env.KEY_RECOVERY_ADMIN_TOKEN ?? fail("Set KEY_RECOVERY_ADMIN_TOKEN");
    const base = server.replace(/\/$/, "");
    const priv = readPrivateKey(keyFile);
    const fp = recoveryKeyFingerprint(recoveryPublicFromPrivate(priv));
    const counts = { missing: 0, opened: 0, stored: 0, noCopy: 0, unopenable: 0, refused: 0 };
    const noCopy: string[] = [];
    let after = "";
    try {
      for (;;) {
        const res = await adminFetch(`${base}/api/admin/key-recovery-missing?after=${encodeURIComponent(after)}`, {
          headers: { [ADMIN_HEADER]: token },
        });
        if (res.status === 404) fail("Not found: wrong admin token, or recovery or server-held keys are off there");
        if (!res.ok) fail(`Server answered ${res.status}`);
        const page = (await res.json()) as {
          vaults: Array<{ vaultId: string; generation: number; copies: Array<{ generation: number; recoveryKeyFp: string; sealedVk: string }> }>;
        };
        if (page.vaults.length === 0) break;
        for (const v of page.vaults) {
          counts.missing++;
          after = v.vaultId;
          const copy = v.copies.find((c) => c.generation === v.generation && c.recoveryKeyFp === fp);
          if (!copy) {
            counts.noCopy++;
            noCopy.push(v.vaultId);
            continue;
          }
          let vk: Buffer;
          try {
            vk = openRecoveryCopy(Buffer.from(copy.sealedVk, "base64"), priv, v.vaultId, v.generation);
          } catch {
            counts.unopenable++;
            continue;
          }
          counts.opened++;
          if (dryRun) {
            vk.fill(0);
            continue;
          }
          const put = await adminFetch(`${base}/api/admin/key-recovery/${encodeURIComponent(v.vaultId)}/server-key`, {
            method: "POST",
            headers: { [ADMIN_HEADER]: token, "x-baalda-vk": vk.toString("base64") },
          });
          vk.fill(0);
          if (put.status === 201) counts.stored++;
          else counts.refused++;
        }
        // A dry run leaves every vault missing: page on by id. A real run
        // removes stored ones from the list, and `after` skips the rest.
      }
    } finally {
      priv.fill(0);
    }
    console.log(JSON.stringify({ dryRun, ...counts }, null, 2));
    if (noCopy.length > 0) console.log(`No copy under this recovery key: ${noCopy.join(", ")}`);
    return;
  }
  fail("usage: keygen | show | rescue | import-all (see the header of this file)");
}

void main();
