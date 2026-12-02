// SPDX-License-Identifier: Apache-2.0
import { randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Excerpts are refreshed only when this file says so, so each phase below
// runs in the state it names (no background refresh lands half way through).
vi.mock("../src/blobs/ref-windows.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/blobs/ref-windows.js")>()),
  scheduleRefWindowRefresh: vi.fn(),
}));

import { pool } from "../src/db/pool.js";
import { replaceBlobRefs } from "../src/blobs/refs.js";
import { refreshVaultRefWindows } from "../src/blobs/ref-windows.js";
import { canReadAttachment, filterReadableBlobs, piecesNeeded } from "../src/permissions/http-gates.js";
import { listReadableDocsInVault, readsWholeVault } from "../src/permissions/vault-docs.js";
import { makeVkCheck } from "../src/crypto/vk-check.js";
import type { DocCrypto } from "../src/crypto/doc-crypto.js";
import { sealSearchRow } from "../src/index/sealed-index.js";
import { clearBarePathMemo } from "../src/permissions/sealed-refs.js";
import { resetDb } from "./helpers/db.js";
import { seedFolder, seedMember, seedNote, seedOrg, seedShare, seedUser, seedVault } from "./helpers/seed.js";

/**
 * The attachment rule, checked against its definition on a generated corpus:
 * a blob at `path` is readable through the text rule iff some note the person
 * can read has `path` in its indexed text, verbatim. Every way the server
 * answers that question must agree with a plain substring search: the list
 * (the windows pass for more than a few paths, one LIKE per path for a few),
 * the single download gate in every mode, plain and keyed vaults, with no
 * excerpts, fresh excerpts and a mix.
 *
 * The corpus is built to break the windows pass: anchors repeated back to
 * back, paths ending part way into a following anchor, anchors of one and of
 * twelve characters asked together, astral characters (UTF-16 and Postgres
 * count them differently), combining marks, LIKE's `%`/`_`/`\\`, case
 * twins, paths on both sides of the excerpt window, notes whose excerpt is far
 * smaller than the note and notes whose excerpt is larger.
 */

const ANCHORS = ["attachments/", "Shared/", "Team/", "a/", "😀/", "Ünï/", "100%_x/"] as const;
const BITS = [
  ...ANCHORS, ...ANCHORS, "attachments/", "attachments/", "Attachments/", "attach", "ments", "Sha", "red",
  "😀", "Ü", "é", "e\u0301", "x.png", "img-1.png", "-", "%", "_", "\\", "/", " ", "\n", "![](", ")",
  "[[", "]]", '"', ", ", '<img src="', '">', "y".repeat(40),
];
const COMMON = "attachments/common.png";

function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const SEED = Number(process.env.PARITY_SEED ?? 343);
const r = rng(SEED);
const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
const letters = (n: number) => Array.from({ length: n }, () => String.fromCharCode(97 + int(0, 25))).join("");
const small = () => Array.from({ length: int(10, 60) }, () => pick(BITS)).join("");
const padded = () => Array.from({ length: int(3, 8) }, () => small() + letters(int(300, 1500))).join("");
const dense = () =>
  Array.from({ length: int(300, 800) }, () =>
    pick(["attachments/", "a/", "Shared/"]) + pick(["x", `img-${int(1, 50)}.png`, "", "attach", "Sha", "a"]) + pick(['", "', ", ", "", "/", "\n"]),
  ).join("");

type Place = "Shared" | "Team" | "Private";
interface NoteSpec { place: Place; text: string; deleted: boolean }

/** The corpus: generated notes, plus fixed ones so every edge has a hit. */
function corpus(): NoteSpec[] {
  const notes: NoteSpec[] = [];
  for (let i = 0; i < 48; i++) {
    const kind = r();
    let text = kind < 0.6 ? small() : kind < 0.85 ? padded() : dense();
    if (i % 2 === 0) text += ` ![](${COMMON}) `;
    const place: Place = i % 4 === 0 ? "Team" : i % 4 === 1 ? "Private" : "Shared";
    notes.push({ place, text, deleted: i % 13 === 5 });
  }
  // Big notes that name a few paths: their excerpt is a sliver of them.
  for (let i = 0; i < 4; i++) {
    notes.push({ place: i % 2 ? "Team" : "Shared", text: letters(20_000) + small() + letters(20_000) + small(), deleted: false });
  }
  const edges =
    "see attachments/attachments/x and Shared/Shared/y and a/a/a/b and 😀/😀/z and Ünï/e\u0301 and 100%_x/f.pdf " +
    `and attachments/${"y".repeat(510)}😀tail and attachments/${"y".repeat(700)} end`;
  notes.push({ place: "Shared", text: edges, deleted: false });
  notes.push({ place: "Team", text: edges.replace(/y/g, "z") + " Team/Team/q 😀/😀/😀/w", deleted: false });
  notes.push({ place: "Private", text: "Private only: attachments/attachments/attachments/p a/a/p", deleted: false });
  return notes;
}

/** Paths to ask about: fixed edges, then substrings cut at anchor occurrences
 *  of the corpus (hits, including ones ending inside a following anchor),
 *  and one-character mutations of those (near misses). */
function candidatePaths(notes: NoteSpec[]): string[] {
  const out = new Set<string>();
  for (const a of ANCHORS) {
    const cps = [...a];
    out.add(a);
    for (let i = 1; i <= cps.length; i++) out.add(a + cps.slice(0, i).join(""));
    for (const tail of [a + "x", "%", "_", "\\", "x.png", "e\u0301", "é"]) out.add(a + tail);
    out.add(a.toUpperCase() + "x.png");
  }
  for (const n of [510, 511]) out.add(`attachments/${"y".repeat(n)}😀`);
  for (const n of [511, 512, 513, 700]) out.add(`attachments/${"y".repeat(n)}`);
  for (const p of [COMMON, "attachments/Common.png", "x.png", "%", "img-1.png", "e\u0301", "100xyx/f.pdf", "Private/x"]) out.add(p);
  for (const { text } of notes) {
    for (const a of ANCHORS) {
      const at: number[] = [];
      for (let i = text.indexOf(a); i !== -1 && at.length < 400; i = text.indexOf(a, i + 1)) at.push(i);
      for (let n = 0; n < 1 && at.length > 0; n++) {
        const start = pick(at);
        const roll = r();
        const len = roll < 0.6 ? int(0, 14) : roll < 0.9 ? int(14, 60) : int(495, 530);
        let end = start + a.length + len;
        const c = text.charCodeAt(end - 1);
        if (c >= 0xd800 && c <= 0xdbff) end += 1; // never split a surrogate pair
        const p = text.slice(start, end);
        if (p.includes("\n")) continue; // no path holds a newline (excerpts are joined by one)
        out.add(p);
        if (r() < 0.35) {
          const cps = [...p];
          cps[cps.length - 1] = cps[cps.length - 1] === "Z" ? "Y" : "Z";
          out.add(cps.join(""));
        }
      }
    }
  }
  return [...out];
}

function shuffled<T>(xs: T[]): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = int(0, i);
    [a[i], a[j]] = [a[j] as T, a[i] as T];
  }
  return a;
}

const blob = (rel_path: string) => ({ id: `blob:${rel_path}`, rel_path });

function same(label: string, got: Iterable<string>, want: Iterable<string>) {
  const g = new Set(got);
  const w = new Set(want);
  const extra = [...g].filter((p) => !w.has(p));
  const missing = [...w].filter((p) => !g.has(p));
  expect({ label, extra, missing }).toEqual({ label, extra: [], missing: [] });
}

let org: string;
const users: Record<"owner" | "member" | "other", string> = { owner: "", member: "", other: "" };
const NOTES = corpus();
const PATHS = candidatePaths(NOTES);

interface Built { vaultId: string; crypto?: DocCrypto; text: Map<string, string>; ids: string[] }

async function build(keyed: boolean): Promise<Built> {
  const vaultId = await seedVault(org, keyed ? "Keyed" : "Plain");
  let crypto: DocCrypto | undefined;
  if (keyed) {
    crypto = { vaultId, key: randomBytes(32), generation: 1 };
    await pool.query("UPDATE vaults SET vk_check = $2, key_generation = 1 WHERE id = $1", [vaultId, makeVkCheck(crypto.key, vaultId)]);
  }
  const folders: Record<Place, string> = {
    Shared: await seedFolder(vaultId, null, "Shared", "Shared"),
    Team: await seedFolder(vaultId, null, "Team", "Team"),
    Private: await seedFolder(vaultId, null, "Private", "Private"),
  };
  // Top-level folders are heads too: every anchor the corpus uses is one.
  for (const name of ["a", "😀", "Ünï", "100%_x"]) await seedFolder(vaultId, null, name, name);
  await seedShare(org, "folder", folders.Shared, users.member, "view");
  await pool.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES ($1, $2, 'folder', $3, 'org', $2, 'denied'), ($4, $2, 'folder', $3, 'user', $5, 'edit')`,
    [randomUUID(), org, folders.Private, randomUUID(), users.other],
  );
  const text = new Map<string, string>();
  const ids: string[] = [];
  let i = 0;
  for (const n of NOTES) {
    const id = await seedNote(vaultId, folders[n.place], `${n.place}/n-${i++}.md`, users.owner);
    if (crypto) {
      // Sealed row with stale plaintext that must be ignored.
      await pool.query(
        "INSERT INTO note_index (doc_id, vault_id, title, content, search_enc) VALUES ($1, $2, $3, $4, $5)",
        [id, vaultId, "t", `stale ${COMMON} attachments/attachments/x`, sealSearchRow(crypto, id, { body: n.text, vector: [], tokens: null })],
      );
    } else {
      await pool.query("INSERT INTO note_index (doc_id, vault_id, title, content) VALUES ($1, $2, $3, $4)", [id, vaultId, "t", n.text]);
    }
    await replaceBlobRefs(id, vaultId, n.text);
    if (n.deleted) await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [id]);
    else text.set(id, n.text);
    ids.push(id);
  }
  return { vaultId, crypto, text, ids };
}

/** The definition: some readable note's text contains the path. */
async function oracle(b: Built, user: string): Promise<string[]> {
  const readable = [...(await listReadableDocsInVault(user, b.vaultId))].map((id) => b.text.get(id) ?? "");
  return PATHS.filter((p) => readable.some((t) => t.includes(p)));
}

async function listInChunks(b: Built, user: string, paths: string[], size: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < paths.length; i += size) {
    const got = await filterReadableBlobs(user, b.vaultId, paths.slice(i, i + size).map(blob), undefined, b.crypto);
    out.push(...got.map((x) => x.rel_path));
  }
  return out;
}

async function gate(b: Built, user: string): Promise<string[]> {
  const out: string[] = [];
  for (const p of PATHS) if (await canReadAttachment(user, b.vaultId, p, null, undefined, b.crypto)) out.push(p);
  return out;
}

/** The list asked about every path at once and in shuffled chunks (8 is the
 *  most one LIKE each answers, 9 the fewest the windows pass takes), for each
 *  reader; one path at a time (what a download asks) for the scoped member. */
async function checkLists(label: string, b: Built, who: Array<keyof typeof users>, sizes = [PATHS.length, 9]) {
  for (const u of who) {
    const want = await oracle(b, users[u]);
    for (const size of u === "member" ? [...sizes, 1] : sizes) {
      same(`${label} ${u} list/${size}`, await listInChunks(b, users[u], shuffled(PATHS), size), want);
    }
  }
}

beforeAll(async () => {
  vi.stubEnv("BAALDA_VAULT_KEYS", "on");
  await resetDb();
  clearBarePathMemo();
  org = await seedOrg("Parity", `parity-${randomUUID().slice(0, 6)}`);
  for (const k of Object.keys(users) as Array<keyof typeof users>) {
    users[k] = await seedUser(`${k}+${randomUUID()}@parity.test`);
    await seedMember(org, users[k], k === "owner" ? "owner" : "member");
  }
  await pool.query("DELETE FROM member_access_snapshots WHERE organization_id = $1", [org]);
  // Only what's shared, the owner and one member on Can edit everything,
  // Private set Private (with a setting for one member), Shared shared with
  // the scoped member. Nobody reads the whole vault.
  await pool.query(
    `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
     VALUES ($1, $2, 'vault', $2, 'org', $2, 'denied'), ($3, $2, 'vault', $2, 'user', $4, 'edit'),
            ($5, $2, 'vault', $2, 'user', $6, 'edit')`,
    [randomUUID(), org, randomUUID(), users.owner, randomUUID(), users.other],
  );
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  delete process.env.ATTACHMENT_ACL_MODE;
  // `resetDb` leaves `note_index` alone.
  await pool.query("DELETE FROM note_index WHERE vault_id IN (SELECT id FROM vaults WHERE organization_id = $1)", [org]);
  await pool.end();
});

describe("attachment rule = substring search, every way it is asked", () => {
  let plain: Built;

  it("builds a corpus that reaches every case", async () => {
    plain = await build(false);
    for (const u of Object.values(users)) expect(await readsWholeVault(pool, u, plain.vaultId)).toBe(false);
    const hits = await oracle(plain, users.member);
    expect(hits.length).toBeGreaterThan(40);
    expect(PATHS.length - hits.length).toBeGreaterThan(40);
    // A hit that ends part way into a following anchor, for the scoped reader.
    expect(hits).toContain("attachments/attach");
    expect(hits).toContain("Shared/Sha");
    expect(hits).toContain("😀/😀");
    // Both sides of the excerpt window, with an astral character on the edge.
    expect(hits).toContain(`attachments/${"y".repeat(510)}😀`);
    expect(hits).toContain(`attachments/${"y".repeat(511)}`);
    expect(hits).toContain(`attachments/${"y".repeat(700)}`);
    expect(piecesNeeded("attachments/attach", "attachments/")).toBe(2);
  }, 120_000);

  it("with no excerpts yet (every note read in full)", async () => {
    console.info(`[parity] seed ${SEED}: ${PATHS.length} paths, ${NOTES.length} notes`);
    await checkLists("no excerpts", plain, ["member", "other", "owner"]);
    process.env.ATTACHMENT_ACL_MODE = "text";
    same("no excerpts gate member", await gate(plain, users.member), await oracle(plain, users.member));
    delete process.env.ATTACHMENT_ACL_MODE;
  }, 300_000);

  it("with fresh excerpts, in every mode", async () => {
    await refreshVaultRefWindows(plain.vaultId);
    const { rows } = await pool.query<{ bigger: number; smaller: number }>(
      `SELECT count(*) FILTER (WHERE octet_length(ref_text) > octet_length(content))::int AS bigger,
              count(*) FILTER (WHERE octet_length(ref_text) * 4 < octet_length(content))::int AS smaller
         FROM note_index WHERE vault_id = $1`,
      [plain.vaultId],
    );
    // Notes whose excerpt outgrows them (read in full) and notes far bigger
    // than their excerpt (answered from it) are both in play.
    expect(rows[0]!.bigger).toBeGreaterThan(0);
    expect(rows[0]!.smaller).toBeGreaterThan(0);
    await checkLists("fresh", plain, ["member", "other", "owner"], [PATHS.length, 8, 9]);
    for (const [mode, u] of [["text", "member"], ["shadow", "other"]] as const) {
      process.env.ATTACHMENT_ACL_MODE = mode;
      same(`fresh gate ${mode} ${u}`, await gate(plain, users[u]), await oracle(plain, users[u]));
    }
    // refs: the gate and the list read the same link index the same way.
    process.env.ATTACHMENT_ACL_MODE = "refs";
    const list = (await filterReadableBlobs(users.member, plain.vaultId, PATHS.map(blob))).map((x) => x.rel_path);
    same("fresh gate refs member", await gate(plain, users.member), list);
    expect(list).toContain(COMMON);
    delete process.env.ATTACHMENT_ACL_MODE;
  }, 300_000);

  it("with some excerpts stale and some missing a head", async () => {
    await pool.query(
      `UPDATE note_index SET ref_heads = CASE WHEN n % 3 = 0 THEN NULL ELSE array_remove(ref_heads, 'attachments/') END
         FROM (SELECT doc_id AS d, row_number() OVER (ORDER BY doc_id) AS n FROM note_index WHERE vault_id = $1) x
        WHERE doc_id = x.d AND x.n % 3 <> 1`,
      [plain.vaultId],
    );
    await checkLists("mixed", plain, ["member", "other", "owner"]);
    process.env.ATTACHMENT_ACL_MODE = "text";
    same("mixed gate member", await gate(plain, users.member), await oracle(plain, users.member));
    delete process.env.ATTACHMENT_ACL_MODE;
  }, 300_000);

  it("on a keyed vault, before and after its excerpts are cut", async () => {
    const keyed = await build(true);
    await checkLists("keyed first", keyed, ["member", "other"]);
    await checkLists("keyed again", keyed, ["member"], [PATHS.length]);
    same("keyed gate member", await gate(keyed, users.member), await oracle(keyed, users.member));
  }, 300_000);
});

describe("notes that name thousands of paths", () => {
  it("answers a list and a download well inside the statement timeout", async () => {
    const vaultId = await seedVault(org, "Dense");
    const shared = await seedFolder(vaultId, null, "Shared", "Shared");
    await seedShare(org, "folder", shared, users.member, "view");
    const N = 12;
    const EMBEDS = 3000;
    for (let i = 0; i < N; i++) {
      const id = await seedNote(vaultId, shared, `Shared/app-${i}.html`, users.owner);
      // A script's array of paths (the link index reads none of these) and noise.
      await pool.query(
        `INSERT INTO note_index (doc_id, vault_id, title, content)
         SELECT $1, $2, 't', '<script>const imgs = [' ||
           string_agg('"attachments/img-' || $3 || '-' || g || '.png"', ', ') || '];</script>' ||
           (SELECT string_agg(md5($1 || h::text), ' ') FROM generate_series(1, 3000) h)
           FROM generate_series(1, $4) g`,
        [id, vaultId, i, EMBEDS],
      );
    }
    await refreshVaultRefWindows(vaultId);
    const many = Array.from({ length: 200 }, (_, i) => blob(`attachments/img-${i % N}-${1 + i * 7}.png`));
    many.push(blob("attachments/nobody.png"));
    process.env.ATTACHMENT_ACL_MODE = "text";
    try {
      let t = performance.now();
      const listed = await filterReadableBlobs(users.member, vaultId, many);
      const listMs = performance.now() - t;
      expect(listed).toHaveLength(200);
      t = performance.now();
      expect(await canReadAttachment(users.member, vaultId, "attachments/nobody.png")).toBe(false);
      const missMs = performance.now() - t;
      t = performance.now();
      expect(await canReadAttachment(users.member, vaultId, `attachments/img-${N - 1}-${EMBEDS}.png`)).toBe(true);
      const hitMs = performance.now() - t;
      console.info(`[dense] list ${Math.round(listMs)} ms, miss ${Math.round(missMs)} ms, hit ${Math.round(hitMs)} ms`);
      // The old windows pass took the square of a note's embeds (one array
      // slice per occurrence) and the list ran into the 15 s timeout.
      expect(listMs).toBeLessThan(4000);
      expect(missMs).toBeLessThan(1500);
      expect(hitMs).toBeLessThan(1500);
    } finally {
      delete process.env.ATTACHMENT_ACL_MODE;
    }
  }, 300_000);
});
