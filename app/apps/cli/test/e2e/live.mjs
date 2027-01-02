// The built command line against a real server, two folders on one vault.
//
//   node test/e2e/live.mjs --server http://127.0.0.1:3010 [--bin <baalda command>]
//
// Needs dist/baalda.mjs and the native part (dist/baalda_node.node, or
// BAALDA_NODE_ADDON), or --bin for an installed one. Makes its own account on
// the server, so point it only at a test server. CI runs it on Windows, where
// the parts that differ are: file locks, names the disk can't hold, stopping,
// and a lock left by a run that was killed.

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const arg = (n) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined);
const server = arg("--server") ?? "http://127.0.0.1:3010";
const host = new URL(server).hostname;
if (!["127.0.0.1", "localhost"].includes(host)) throw new Error("only a test server on this computer");
const bin = arg("--bin");
const bundle = join(dirname(fileURLToPath(import.meta.url)), "../../dist/baalda.mjs");
const win = process.platform === "win32";
const root = fs.mkdtempSync(join(tmpdir(), "baalda-e2e-"));
const A = join(root, "one");
const B = join(root, "two words");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const id = Date.now().toString(36);

async function api(method, path, body, token) {
  const res = await fetch(server + path, {
    method,
    headers: { "content-type": "application/json", origin: server, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

const envFor = (who, token) => ({ ...process.env, BAALDA_SERVER: server, BAALDA_TOKEN: token, BAALDA_CONFIG_DIR: join(root, `config-${who}`) });
const cmd = (args) => (bin ? { file: bin, args, shell: win } : { file: process.execPath, args: [bundle, ...args], shell: false });
// An npm command on Windows is a .cmd file, which only a shell starts: quote for it.
const q = (c) => (c.shell ? c.args.map((a) => (/\s/.test(a) ? `"${a}"` : a)) : c.args);

function run(who, token, args, want = 0) {
  const c = cmd(args);
  const r = spawnSync(c.file, q(c), { env: envFor(who, token), encoding: "utf8", shell: c.shell, timeout: 180_000 });
  if (r.status !== want) throw new Error(`baalda ${args.join(" ")} ended with ${r.status}, not ${want}\n${r.stdout}\n${r.stderr}`);
  return r.stdout + r.stderr;
}

const status = (folder) => {
  try {
    return JSON.parse(text(join(folder, ".context/cli-status.json")));
  } catch {
    return {};
  }
};

const watching = [];
function watch(who, token, folder) {
  const c = { file: process.execPath, args: [bundle, "sync", folder, "--vault", vaultId, "--watch"] };
  const child = spawn(c.file, c.args, { env: envFor(who, token), stdio: ["ignore", "pipe", "pipe"] });
  const w = { child, out: "", code: null };
  child.stdout.on("data", (d) => (w.out += d));
  child.stderr.on("data", (d) => (w.out += d));
  w.ended = new Promise((r) => child.on("exit", (code) => ((w.code = code ?? -1), r())));
  watching.push(w);
  return w;
}

async function until(what, fn, ms = 40_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      if (await fn()) return;
      last = undefined;
    } catch (e) {
      last = e;
    }
    await sleep(250);
  }
  throw new Error(`never happened: ${what}${last ? ` (${last.message})` : ""}`);
}
const text = (f) => fs.readFileSync(f, "utf8");
const has = (dir, rel, want) => fs.existsSync(join(dir, rel)) && (want === undefined || text(join(dir, rel)) === want);
const put = (dir, rel, data) => {
  fs.mkdirSync(dirname(join(dir, rel)), { recursive: true });
  fs.writeFileSync(join(dir, rel), data);
};
/** Every synced file, by path with forward slashes, with its content's hash. */
function listing(dir) {
  const out = {};
  const walk = (rel) => {
    for (const e of fs.readdirSync(rel ? join(dir, rel) : dir, { withFileTypes: true })) {
      if (e.name === ".context" || e.name === ".baaldaignore") continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else out[r.normalize("NFC")] = createHash("sha256").update(fs.readFileSync(join(dir, r))).digest("hex");
    }
  };
  walk("");
  return JSON.stringify(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}
const same = () => {
  const [a, b] = [listing(A), listing(B)];
  if (a !== b) throw new Error(`folders differ\n${a}\n${b}`);
  return true;
};

let vaultId;
let step = "start";
const ok = (name) => console.log(`ok  ${name}`);

try {
  step = "sign up and make a vault";
  const { token } = await api("POST", "/api/auth/sign-up/email", {
    name: "Command Line Test",
    email: `cli-e2e-${id}@example.test`,
    password: randomUUID(),
  });
  vaultId = JSON.parse(run("a", token, ["vault", "create", `Live ${id}`, "--json"])).id;
  ok(step);

  step = "a first upload";
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(200_000, 7)]);
  put(A, "Readme.md", "# Hello\n\nfirst line\n");
  put(A, "Projects/Deep/Er/plan.md", "a plan\r\nwith Windows line ends\r\n");
  put(A, "Café/Ünïcode ☕ note.md", "ünï ☕\n");
  put(A, "big.md", "a line of text\n".repeat(20_000));
  for (let i = 0; i < 60; i++) put(A, `Many/note ${i}.md`, `note ${i}\n`);
  put(A, "attachments/pic.png", png);
  put(A, "Readme2.md", "![](attachments/pic.png)\n");
  run("a", token, ["sync", A, "--vault", vaultId], 1); // a folder with files is refused first
  run("a", token, ["sync", A, "--vault", vaultId, "--upload-folder"]);
  ok(step);

  step = "a first download, the same files";
  run("b", token, ["sync", B, "--vault", vaultId]);
  same();
  ok(step);

  step = "both keep running";
  let a = watch("a", token, A);
  const b = watch("b", token, B);
  await until("both synced", () => /"state": "syncing"/.test(text(join(A, ".context/cli-status.json"))) && [A, B].every((d) => JSON.parse(text(join(d, ".context/cli-status.json"))).vaultChannel === "synced"));
  await sleep(3000);
  ok(step);

  step = "a second run on the same folder is refused";
  run("c", token, ["sync", A, "--vault", vaultId], 5);
  ok(step);

  step = "an edit, both ways";
  fs.appendFileSync(join(A, "Readme.md"), "from one\n");
  await until("edit in two", () => text(join(B, "Readme.md")).includes("from one"));
  fs.appendFileSync(join(B, "Readme.md"), "from two\n");
  await until("edit in one", () => text(join(A, "Readme.md")).includes("from two"));
  ok(step);

  step = "a picture in attachments replaced, by either side, and by both";
  {
    const pic = (words) => Buffer.concat([png.subarray(0, 5000), Buffer.from(words)]);
    const at = (dir, name) => fs.readFileSync(join(dir, "attachments", name)).subarray(5000).toString();
    const everywhere = (name, words) => [A, B].every((d) => at(d, name) === words);
    put(A, "attachments/pic.png", pic("one's"));
    await until("one's picture in two", () => at(B, "pic.png") === "one's");
    put(B, "attachments/pic.png", pic("two's"));
    await until("two's picture in one", () => at(A, "pic.png") === "two's");
    // Replaced by both, one of them closed: the team's stays, for good.
    a.child.kill("SIGKILL");
    await a.ended;
    put(B, "attachments/pic.png", pic("the team's"));
    put(A, "attachments/pic.png", pic("made while closed"));
    const sha = createHash("sha256").update(pic("the team's")).digest("hex");
    const vaults = await api("GET", "/api/vaults", undefined, token);
    const { id } = (Array.isArray(vaults) ? vaults : vaults.vaults)[0];
    await until("the team's on the server", async () => JSON.stringify(await api("GET", `/api/vaults/${id}/blobs`, undefined, token)).includes(sha));
    a = watch("a", token, A);
    await until("the team's in both", () => everywhere("pic.png", "the team's"), 90_000);
    // A new picture each, one name: both are kept.
    put(A, "attachments/new.png", pic("new from one"));
    put(B, "attachments/new.png", pic("new from two"));
    await until("both new pictures in both", () => same() && [at(A, "new.png"), at(A, "new (1).png")].sort().join() === "new from one,new from two", 90_000);
    await sleep(8000);
    same();
    if (!everywhere("pic.png", "the team's")) throw new Error("an old picture came back");
  }
  ok(step);

  step = "edits at the same moment are merged";
  fs.writeFileSync(join(A, "Readme.md"), text(join(A, "Readme.md")).replace("# Hello", "# Hello there"));
  fs.appendFileSync(join(B, "Readme.md"), "the last line\n");
  await until("both edits in both", () => [A, B].every((d) => /# Hello there/.test(text(join(d, "Readme.md"))) && /the last line/.test(text(join(d, "Readme.md")))));
  ok(step);

  step = "new note, renamed note, note renamed only in capitals";
  put(B, "New/made in two.md", "new\n");
  await until("new note", () => has(A, "New/made in two.md", "new\n"));
  fs.renameSync(join(A, "New/made in two.md"), join(A, "New/renamed.md"));
  await until("rename", () => has(B, "New/renamed.md", "new\n") && !has(B, "New/made in two.md"));
  await sleep(3000);
  fs.renameSync(join(A, "New/renamed.md"), join(A, "New/Renamed.md"));
  await until("capitals", () => fs.readdirSync(join(B, "New")).includes("Renamed.md"));
  ok(step);

  step = "a folder renamed";
  fs.renameSync(join(A, "Projects"), join(A, "Work"));
  await until("folder", () => has(B, "Work/Deep/Er/plan.md") && !fs.existsSync(join(B, "Projects")));
  ok(step);

  step = "other files under the same names on both sides: all kept, numbered";
  {
    // Each side's own bytes: "one 7" and "two 7" are different pictures.
    const pic = (who, i) => Buffer.concat([png.subarray(0, 5000), Buffer.from(`${who} ${i}`)]);
    const N = 25;
    for (const [who, dir] of [["one", A], ["two", B]]) for (let i = 0; i < N; i++) put(dir, `Camera/IMG_${i}.png`, pic(who, i));
    await until("both of every pair on both sides", () => {
      for (const dir of [A, B]) {
        const names = fs.readdirSync(join(dir, "Camera")).filter((n) => !n.startsWith("."));
        if (names.length !== 2 * N) throw new Error(`${names.length} of ${2 * N}`);
        for (let i = 0; i < N; i++) {
          const pair = [`IMG_${i}.png`, `IMG_${i} (1).png`].map((n) => fs.readFileSync(join(dir, "Camera", n)).subarray(5000).toString());
          if (pair.sort().join() !== `one ${i},two ${i}`) throw new Error(`IMG_${i}: ${pair}`);
        }
      }
      return same();
    }, 90_000);
    await sleep(6000);
    same();
    // The name that changed hands is an ordinary file again: deleting it is a delete.
    fs.rmSync(join(A, "Camera/IMG_0.png"));
    fs.rmSync(join(B, "Camera/IMG_1.png"));
    await until("deletes", () => !has(B, "Camera/IMG_0.png") && !has(A, "Camera/IMG_1.png"));
    await sleep(5000);
    if (has(A, "Camera/IMG_0.png") || has(B, "Camera/IMG_1.png")) throw new Error("a deleted file came back");
    if (!has(A, "Camera/IMG_0 (1).png") || !has(B, "Camera/IMG_1 (1).png")) throw new Error("the other file went too");
  }
  ok(step);

  step = "other notes under the same names on both sides: both texts kept, numbered";
  {
    const N = 25;
    const bothKept = (folder, n) => {
      for (const dir of [A, B]) {
        const names = fs.readdirSync(join(dir, folder)).filter((f) => !f.startsWith("."));
        if (names.length !== 2 * n) throw new Error(`${names.length} of ${2 * n}: ${names}`);
        for (let i = 0; i < n; i++) {
          const pair = [`plan ${i}.md`, `plan ${i} (1).md`].map((f) => text(join(dir, folder, f)));
          if (pair.sort().join("|") !== `from one ${i}\n|from two ${i}\n`) throw new Error(`plan ${i}: ${pair.join("|")}`);
        }
      }
      return same();
    };
    for (const [who, dir] of [["one", A], ["two", B]]) for (let i = 0; i < N; i++) put(dir, `Plans/plan ${i}.md`, `from ${who} ${i}\n`);
    await until("both of every pair on both sides", () => bothKept("Plans", N), 90_000);
    await sleep(6000);
    bothKept("Plans", N);
    // And made here while this one was closed.
    a.child.kill("SIGKILL");
    await a.ended;
    for (let i = 0; i < 15; i++) put(A, `Later/plan ${i}.md`, `from one ${i}\n`);
    for (let i = 0; i < 15; i++) put(B, `Later/plan ${i}.md`, `from two ${i}\n`);
    await sleep(5000);
    a = watch("a", token, A);
    await until("both after a start", () => bothKept("Later", 15), 90_000);
    for (let i = 0; i < 15; i++) if (text(join(A, `Later/plan ${i}.md`)) !== `from two ${i}\n`) throw new Error("the team's note lost its name");
  }
  ok(step);

  step = "a note deleted";
  fs.rmSync(join(B, "Many/note 1.md"));
  await until("delete", () => !has(A, "Many/note 1.md"));
  ok(step);

  if (win) {
    step = "a note another program holds open";
    const held = join(B, "Many", "note 2.md");
    const ps = spawn("powershell", ["-NoProfile", "-Command", `$f=[IO.File]::Open('${held}','Open','ReadWrite','None'); 'held'; Start-Sleep 8; $f.Close()`], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((r) => ps.stdout.once("data", r));
    fs.appendFileSync(join(A, "Many/note 2.md"), "while held\n");
    await new Promise((r) => ps.on("exit", r));
    await until("edit once it is let go", () => text(held).includes("while held"), 90_000);
    if (b.code !== null) throw new Error("the run ended");
    ok(step);
  }

  step = "names Windows can't hold";
  {
    const cols = await api("GET", "/api/vaults", undefined, token);
    const list = Array.isArray(cols) ? cols : cols.vaults;
    const col = list.find((v) => v.organizationId === vaultId || v.orgId === vaultId || v.organization_id === vaultId) ?? list[0];
    const notesUrl = `/api/notes?vaultId=${col.id}`;
    for (const relPath of ["CON.md", "what?.md", "fine name.md"]) await api("POST", "/api/notes", { id: randomUUID(), vaultId: col.id, relPath, title: relPath }, token);
    await until("the ordinary one", () => has(B, "fine name.md"));
    await sleep(8000);
    const names = fs.readdirSync(B);
    if (win && names.some((n) => n.includes("?") || /^con\.md$/i.test(n))) throw new Error(names.join());
    if (!win && !names.includes("what?.md")) throw new Error(names.join());
    const there = JSON.stringify(await api("GET", notesUrl, undefined, token));
    for (const n of ["CON.md", "what?.md", "fine name.md"]) if (!there.includes(n)) throw new Error(`${n} was deleted for everyone`);
    if (a.code !== null || b.code !== null) throw new Error("a run ended");
  }
  ok(step);

  step = "a killed run: its folder is free at once, and edits made meanwhile go up";
  a.child.kill("SIGKILL");
  await a.ended;
  fs.appendFileSync(join(A, "Many/note 3.md"), "made while stopped\n");
  const t = Date.now();
  a = watch("a", token, A);
  await until("edit made while stopped", () => text(join(B, "Many/note 3.md")).includes("made while stopped"));
  if (Date.now() - t > 35_000) throw new Error("waited for the old lock");
  ok(step);

  step = "stopped on request, cleanly";
  if (win) {
    // A window of its own, so its Ctrl-C reaches it and nothing else.
    a.child.kill();
    await a.ended;
    const ps = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(dirname(fileURLToPath(import.meta.url)), "ctrl-c.ps1"), process.execPath, bundle, A, vaultId], {
      env: envFor("a", token),
      encoding: "utf8",
      timeout: 90_000,
    });
    if (ps.status !== 0) throw new Error(`${ps.status} ${ps.stdout} ${ps.stderr}`);
  } else {
    a.child.kill("SIGINT");
    await a.ended;
    if (a.code !== 0) throw new Error(`ended with ${a.code}`);
  }
  if (JSON.parse(text(join(A, ".context/cli-status.json"))).state !== "stopped") throw new Error("not a clean stop");
  if (fs.existsSync(join(A, ".context/sync.lock"))) throw new Error("the lock is still there");
  ok(step);

  step = "started three times at the same moment: one syncs";
  {
    const three = [0, 1, 2].map(() => watch("a", token, A));
    // The others wait for the folder; none may think it has it too.
    await until("one syncs", () => three.some((w) => status(A).pid === w.child.pid && status(A).vaultChannel === "synced"));
    await sleep(3_000);
    const waiting = three.filter((w) => /is in use by/.test(w.out)).length;
    for (const w of three) w.child.kill("SIGKILL");
    await Promise.all(three.map((w) => w.ended));
    if (waiting !== 2) throw new Error(`${3 - waiting} took the folder`);
  }
  ok(step);

  step = "in the background, and stopped with baalda stop";
  {
    const out = run("a", token, ["sync", A, "--vault", vaultId, "--background"]);
    if (!/syncing in the background/.test(out)) throw new Error(out);
    const pid = JSON.parse(text(join(A, ".context/cli-status.json"))).pid;
    const running = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      run("a", token, ["sync", A, "--vault", vaultId, "--background"], 5);
      fs.appendFileSync(join(A, "Many/note 4.md"), "from the background\n");
      await until("edit made while in the background", () => text(join(B, "Many/note 4.md")).includes("from the background"));
      if (!/Stopped syncing/.test(run("a", token, ["stop"]))) throw new Error("not stopped");
      await until("it ended", () => !running(), 5_000);
    } finally {
      if (running()) process.kill(pid, "SIGKILL");
    }
    if (JSON.parse(text(join(A, ".context/cli-status.json"))).state !== "stopped") throw new Error("not a clean stop");
    if (!/Nothing is syncing/.test(run("a", token, ["stop"]))) throw new Error("still listed");
    // One that can't start says why, with its own exit code.
    fs.mkdirSync(join(root, "full"));
    fs.writeFileSync(join(root, "full", "x.md"), "x");
    run("a", token, ["sync", join(root, "full"), "--vault", vaultId, "--background"], 1);
  }
  ok(step);

  step = "a read-only copy puts changes back";
  const C = join(root, "copy");
  run("d", token, ["sync", C, "--vault", vaultId, "--mode", "mirror"]);
  fs.writeFileSync(join(C, "Readme.md"), "changed here\n");
  run("d", token, ["sync", C, "--vault", vaultId, "--mode", "mirror"]);
  if (text(join(C, "Readme.md")) !== text(join(B, "Readme.md"))) throw new Error("not put back");
  ok(step);

  step = "both folders end the same";
  run("a", token, ["sync", A, "--vault", vaultId]);
  await until("the same", same);
  run("a", token, ["doctor", A]);
  ok(step);

  step = "a missing folder is never made again";
  const gone = win ? A.toUpperCase() : A;
  fs.rmSync(A, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  run("a", token, ["sync", gone, "--vault", vaultId], 3);
  if (fs.existsSync(A)) throw new Error("made again");
  ok(step);
  console.log("all passed");
} catch (e) {
  console.error(`FAILED at: ${step}\n${e.stack}`);
  for (const w of watching) console.error(`--- a run, ended ${w.code}\n${w.out.slice(-4000)}`);
  process.exitCode = 1;
} finally {
  for (const w of watching) if (w.code === null) w.child.kill("SIGKILL");
  await Promise.all(watching.map((w) => w.ended));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
