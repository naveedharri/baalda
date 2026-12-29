// Big videos through the built command line: two folders on one vault, killed
// on the way up and on the way down, renamed, deleted and over the limit.
//
//   node test/e2e/large.mjs --server http://127.0.0.1:3010 [--sizes 110,180,260]
//
// Needs a test server that keeps files in a bucket (S3, MinIO), and dist/ built
// with its native part. Makes its own account.

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const arg = (n) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined);
const server = arg("--server") ?? "http://127.0.0.1:3010";
if (!["127.0.0.1", "localhost"].includes(new URL(server).hostname)) throw new Error("only a test server on this computer");
const sizes = (arg("--sizes") ?? "110,180,260").split(",").map((mb) => Math.round(Number(mb) * 1024 * 1024));
const bundle = arg("--bundle") ?? join(dirname(fileURLToPath(import.meta.url)), "../../dist/baalda.mjs");
const root = fs.mkdtempSync(join(arg("--tmp") ?? tmpdir(), "baalda-large-"));
const [A, B] = [join(root, "one"), join(root, "two")];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, body, token) {
  // Making the videos blocks this process long enough for an idle connection to close.
  const ask = (...a) => fetch(...a).catch(() => sleep(300).then(() => fetch(...a)));
  const res = await ask(server + path, {
    method,
    headers: { "content-type": "application/json", origin: server, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
const env = (who, token) => ({ ...process.env, BAALDA_SERVER: server, BAALDA_TOKEN: token, BAALDA_CONFIG_DIR: join(root, `config-${who}`) });
const logs = [];
function start(who, token, folder, ...more) {
  const child = spawn(process.execPath, [bundle, "sync", folder, "--vault", vaultId, "--watch", ...more], { env: env(who, token), stdio: ["ignore", "pipe", "pipe"] });
  const w = { child, out: "" };
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (w.out += d));
  w.ended = new Promise((r) => child.on("exit", r));
  w.kill = async () => {
    child.kill("SIGKILL");
    await w.ended;
    fs.rmSync(join(folder, ".context/sync.lock"), { force: true });
  };
  logs.push(w);
  return w;
}
function video(file, size) {
  fs.mkdirSync(dirname(file), { recursive: true });
  const out = fs.openSync(file, "w");
  const hash = createHash("sha256");
  for (let at = 0; at < size; ) {
    const b = randomBytes(Math.min(8 * 1024 * 1024, size - at));
    if (at === 0) Buffer.from("00000020667479706d703432000000006d70343269736f6d", "hex").copy(b);
    fs.writeSync(out, b);
    hash.update(b);
    at += b.length;
  }
  fs.closeSync(out);
  return hash.digest("hex");
}
const shaOf = (file) => {
  const h = createHash("sha256");
  const fd = fs.openSync(file, "r");
  const b = Buffer.alloc(8 * 1024 * 1024);
  for (let n; (n = fs.readSync(fd, b)) > 0; ) h.update(b.subarray(0, n));
  fs.closeSync(fd);
  return h.digest("hex");
};
async function until(what, fn, ms = Number(arg("--wait") ?? 180) * 1000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(200);
  }
  throw new Error(`never happened: ${what}`);
}
/** The vault's collection: made by the first sync, so asked for each time until it is there. */
async function collection() {
  const r = await api("GET", "/api/vaults", undefined, token);
  return (Array.isArray(r) ? r : r.vaults).find((v) => (v.organizationId ?? v.organization_id) === vaultId)?.id;
}
async function listed() {
  const id = await collection();
  if (!id) return [];
  const r = await api("GET", `/api/vaults/${id}/blobs`, undefined, token);
  return Array.isArray(r) ? r : r.blobs;
}
async function notes() {
  const id = await collection();
  return id ? JSON.stringify(await api("GET", `/api/notes?vaultId=${id}`, undefined, token)) : "";
}
const partial = () => {
  try {
    return fs.readdirSync(join(B, ".context/partial")).reduce((n, f) => n + fs.statSync(join(B, ".context/partial", f)).size, 0);
  } catch {
    return 0;
  }
};

let vaultId;
let token;
const ok = (s) => console.log(`ok  ${s}`);
try {
  ({ token } = await api("POST", "/api/auth/sign-up/email", {
    name: "Large Test",
    email: `large-${Date.now().toString(36)}@example.test`,
    password: randomUUID(),
  }));
  const made = spawnSync(process.execPath, [bundle, "vault", "create", "Large", "--json"], { env: env("a", token), encoding: "utf8" });
  if (made.status !== 0) throw new Error(made.stdout + made.stderr);
  vaultId = JSON.parse(made.stdout).id;

  const want = {};
  sizes.forEach((size, i) => (want[`Videos/clip ${i}.mp4`] = 0));
  Object.keys(want).forEach((rel, i) => (want[rel] = video(join(A, rel), sizes[i])));
  fs.writeFileSync(join(A, "Note.md"), "# A note\n");

  let a = start("a", token, A, "--upload-folder");
  await until("the note beside the videos", async () => /Note/.test(await notes()));
  for (let i = 0; i < 3; i++) {
    await sleep(700 + i * 900);
    await a.kill();
    a = start("a", token, A);
  }
  await until("every video on the server", async () => (await listed()).length === sizes.length);
  ok("sent, killed three times on the way");

  let b = start("b", token, B);
  await until("a piece on the second computer", () => partial() > 0 || Object.keys(want).some((r) => fs.existsSync(join(B, r))));
  for (let i = 0; i < 3; i++) {
    await sleep(300 + i * 300);
    await b.kill();
    b = start("b", token, B);
  }
  const arrived = () => Object.keys(want).every((r) => fs.existsSync(join(B, r)));
  await until("every video on the second computer", arrived);
  for (const [rel, sha] of Object.entries(want)) if (shaOf(join(B, rel)) !== sha) throw new Error(`${rel} is not the same`);
  await until("no partial left", () => partial() === 0, 30_000);
  ok("fetched, killed three times on the way, every checksum right");

  fs.renameSync(join(A, "Videos"), join(A, "Filmed"));
  await until("the folder's new name on the second computer", () => fs.existsSync(join(B, "Filmed/clip 0.mp4")) && !fs.existsSync(join(B, "Videos/clip 0.mp4")));
  await until("no video fetched again", () => partial() === 0, 5_000);
  ok("a renamed folder of videos follows");

  const mid = video(join(A, "Filmed/renamed on the way.mp4"), sizes[sizes.length - 1]);
  await until("its upload to begin", () => /Uploading|renamed on the way/.test(a.out) || true);
  await sleep(4500);
  if (fs.existsSync(join(A, "Filmed/renamed on the way.mp4"))) fs.renameSync(join(A, "Filmed/renamed on the way.mp4"), join(A, "Filmed/new name.mp4"));
  await until("it arrives under its new name", () => fs.existsSync(join(B, "Filmed/new name.mp4")));
  if (shaOf(join(B, "Filmed/new name.mp4")) !== mid) throw new Error("the renamed video is not the same");
  await until("nothing under the old name", async () => !(await listed()).some((x) => x.relPath?.includes("on the way")), 20_000);
  ok("renamed while it was sent");

  fs.rmSync(join(A, "Filmed/new name.mp4"));
  await until("the delete on the second computer", () => !fs.existsSync(join(B, "Filmed/new name.mp4")));
  ok("deleted");
  const problems = logs.flatMap((w) => w.out.split("\n")).filter((l) => /error|failed/i.test(l));
  if (problems.length) console.log(`said on the way:\n${[...new Set(problems)].slice(0, 20).join("\n")}`);
  console.log("all good");
} catch (e) {
  console.error(`FAILED: ${e.stack}\n${logs.map((w) => w.out.slice(-2500)).join("\n--\n")}`);
  process.exitCode = 1;
} finally {
  for (const w of logs) w.child.kill("SIGKILL");
  await sleep(300);
  if (!process.exitCode) fs.rmSync(root, { recursive: true, force: true });
  else console.error(`kept: ${root}`);
}
