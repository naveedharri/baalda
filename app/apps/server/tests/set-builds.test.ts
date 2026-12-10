// SPDX-License-Identifier: Apache-2.0
import v8 from "node:v8";
import vm from "node:vm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import {
  JOIN_WINDOW_MS,
  LISTING_SET_TTL_MS,
  SET_BUILD_SLOTS,
  buildSet,
  bumpVaultSetGeneration,
  forListingPage,
  listingSetsHeld,
  recentListingSet,
  resetSetBuilds,
} from "../src/permissions/set-builds.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedDeny, seedFile, seedFolder, seedMember, seedNote, seedShare, seedVault } from "./helpers/seed.js";
import { testAppDeps } from "./helpers/app.js";

/** A build the test finishes by hand. */
function gate() {
  let open!: (s: Set<string>) => void;
  let fail!: (e: Error) => void;
  const done = new Promise<Set<string>>((res, rej) => {
    open = res;
    fail = rej;
  });
  return { done, open, fail };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

// A real collection, so a test can tell that nothing still holds a value.
v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;
async function collectGarbage(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
  }
}

describe("readable-set builds: join, slots, listing reuse", () => {
  beforeEach(() => resetSetBuilds());

  it("two requests at once share one build", async () => {
    let builds = 0;
    const g = gate();
    const build = () => {
      builds++;
      return g.done;
    };
    const a = buildSet("k", "v", true, build);
    const b = buildSet("k", "v", true, build);
    g.open(new Set(["x"]));
    expect(await a).toBe(await b);
    expect(builds).toBe(1);
  });

  it("an announced change in between means a fresh build", async () => {
    let builds = 0;
    const gates = [gate(), gate()];
    const build = () => gates[builds++]!.done;
    const a = buildSet("k", "v", true, build);
    await tick();
    bumpVaultSetGeneration("v");
    const b = buildSet("k", "v", true, build);
    await tick();
    gates[0]!.open(new Set(["old"]));
    gates[1]!.open(new Set(["new"]));
    expect([...(await a)]).toEqual(["old"]);
    expect([...(await b)]).toEqual(["new"]);
    expect(builds).toBe(2);
  });

  it("another vault's change does not stop the join", async () => {
    let builds = 0;
    const g = gate();
    const build = () => {
      builds++;
      return g.done;
    };
    const a = buildSet("k", "v", true, build);
    bumpVaultSetGeneration("other");
    const b = buildSet("k", "v", true, build);
    g.open(new Set());
    await Promise.all([a, b]);
    expect(builds).toBe(1);
  });

  it("a build reading for longer than the join window is not joined", async () => {
    let t = 1_000;
    const now = () => t;
    let builds = 0;
    const gates = [gate(), gate()];
    const build = () => gates[builds++]!.done;
    const a = buildSet("k", "v", true, build, now);
    await tick();
    t += JOIN_WINDOW_MS + 1;
    const b = buildSet("k", "v", true, build, now);
    await tick();
    gates[0]!.open(new Set());
    gates[1]!.open(new Set());
    await Promise.all([a, b]);
    expect(builds).toBe(2);
  });

  it("a different person or kind never shares", async () => {
    let builds = 0;
    const build = async () => {
      builds++;
      return new Set<string>();
    };
    await Promise.all([buildSet("live|u1|v", "v", true, build), buildSet("live|u2|v", "v", true, build), buildSet("deleted|u1|v", "v", true, build)]);
    expect(builds).toBe(3);
  });

  it("no more than the slot count run at once; a waiting build is joined whatever its age", async () => {
    let t = 0;
    const now = () => t;
    let runningNow = 0;
    let peak = 0;
    const gates: Array<ReturnType<typeof gate>> = [];
    const build = () => {
      runningNow++;
      peak = Math.max(peak, runningNow);
      const g = gate();
      gates.push(g);
      return g.done.finally(() => runningNow--);
    };
    const all: Array<Promise<Set<string>>> = [];
    for (let i = 0; i < SET_BUILD_SLOTS + 3; i++) all.push(buildSet(`k${i}`, "v", true, build, now));
    await tick();
    expect(gates.length).toBe(SET_BUILD_SLOTS);
    // k-last is still waiting for a slot: it has read nothing, so joining it
    // is as fresh as starting one, however long it has waited.
    t += JOIN_WINDOW_MS * 10;
    const joined = buildSet(`k${SET_BUILD_SLOTS + 2}`, "v", true, build, now);
    expect(joined).toBe(all[SET_BUILD_SLOTS + 2]);
    while (gates.some((g) => g)) {
      const g = gates.shift();
      if (!g) break;
      g.open(new Set());
      await tick();
      await tick();
    }
    await Promise.all(all);
    expect(peak).toBe(SET_BUILD_SLOTS);
  });

  it("a caller with its own connection neither joins nor waits", async () => {
    const held: Array<ReturnType<typeof gate>> = [];
    for (let i = 0; i < SET_BUILD_SLOTS; i++) {
      const g = gate();
      held.push(g);
      void buildSet(`busy${i}`, "v", true, () => g.done);
    }
    let builds = 0;
    const g = gate();
    void buildSet("k", "v", true, () => g.done);
    const own = await buildSet("k", "v", false, async () => {
      builds++;
      return new Set(["mine"]);
    });
    expect([...own]).toEqual(["mine"]);
    expect(builds).toBe(1);
    for (const h of held) h.open(new Set());
    g.open(new Set());
  });

  it("a failed build is not handed to the next caller", async () => {
    const g = gate();
    const a = buildSet("k", "v", true, () => g.done);
    g.fail(new Error("boom"));
    await expect(a).rejects.toThrow("boom");
    await tick();
    const b = await buildSet("k", "v", true, async () => new Set(["ok"]));
    expect([...b]).toEqual(["ok"]);
  });

  it("a listing's later pages reuse its first page's set until a change or the time limit", async () => {
    let t = 0;
    const now = () => t;
    let builds = 0;
    const build = async () => new Set([`b${++builds}`]);
    const p1 = await forListingPage("L", "v", true, build, now);
    expect(await forListingPage("L", "v", false, build, now)).toBe(p1);
    // The first page always builds afresh.
    const again = await forListingPage("L", "v", true, build, now);
    expect(again).not.toBe(p1);
    bumpVaultSetGeneration("v");
    const afterChange = await forListingPage("L", "v", false, build, now);
    expect(afterChange).not.toBe(again);
    t += LISTING_SET_TTL_MS + 1;
    const afterTtl = await forListingPage("L", "v", false, build, now);
    expect(afterTtl).not.toBe(afterChange);
    expect(builds).toBe(4);
  });

  it("a request of the same pass may use a listing's set only while it still stands", async () => {
    let t = 1_000;
    const now = () => t;
    const set = await forListingPage("notes-u-v", "v", true, async () => new Set(["a"]), now);
    expect(recentListingSet("notes-u-v", "v", now)).toBe(set);
    expect(recentListingSet("notes-other-v", "v", now)).toBeUndefined();
    expect(recentListingSet("notes-u-v", "w", now)).toBeUndefined();
    t += LISTING_SET_TTL_MS + 1;
    expect(recentListingSet("notes-u-v", "v", now)).toBeUndefined();
    t = 1_000;
    expect(recentListingSet("notes-u-v", "v", now)).toBe(set);
    bumpVaultSetGeneration("v");
    expect(recentListingSet("notes-u-v", "v", now)).toBeUndefined();
  });

  it("a set built while a change was announced is not kept for later pages", async () => {
    let builds = 0;
    const build = async () => {
      builds++;
      if (builds === 1) bumpVaultSetGeneration("v");
      return new Set([`b${builds}`]);
    };
    await forListingPage("L", "v", true, build);
    await forListingPage("L", "v", false, build);
    expect(builds).toBe(2);
  });

  it("keeps nothing alive of a listing's set once newer listings pushed it out", async () => {
    // The timer that drops a set after its time must not hold the set itself:
    // before, every pushed-out set stayed in memory for its whole minute, and a
    // burst of desktops reconnecting ran a 512 MB server out of memory
    // (production copy, 2026-12-10).
    const ref = await (async () => new WeakRef(await forListingPage("first", "v", true, async () => new Set(["a"]))))();
    for (let i = 0; i < 40; i++) await forListingPage(`later-${i}`, "v", true, async () => new Set([String(i)]));
    expect(listingSetsHeld()).toBeLessThan(40);
    await collectGarbage();
    expect(ref.deref()).toBeUndefined();
  });

  it("lets go of a listing's set once no later page may use it", async () => {
    vi.useFakeTimers();
    try {
      await forListingPage("L", "v", true, async () => new Set(["a"]));
      expect(listingSetsHeld()).toBe(1);
      await vi.advanceTimersByTimeAsync(LISTING_SET_TTL_MS);
      expect(listingSetsHeld()).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(listingSetsHeld()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

const app = createApp(testAppDeps());
const get = (user: TestUser, path: string) =>
  app.fetch(new Request(`http://local${path}`, { headers: authHeaders(user) }));

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function paged(user: TestUser, route: "notes" | "files", vault: string, limit: number, between?: () => Promise<void>) {
  const ids: string[] = [];
  let after: string | null = null;
  let page = 0;
  for (;;) {
    const qs = `vaultId=${vault}&limit=${limit}${after ? `&after=${encodeURIComponent(after)}` : ""}`;
    const res = await get(user, `/api/${route}?${qs}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    for (const row of body[route] as Array<{ id: string }>) ids.push(row.id);
    if (page++ === 0 && between) await between();
    if (!body.nextAfter) return ids.sort();
    after = body.nextAfter as string;
  }
}

async function whole(user: TestUser, route: "notes" | "files", vault: string) {
  const body = (await (await get(user, `/api/${route}?vaultId=${vault}`)).json()) as Record<string, unknown>;
  return (body[route] as Array<{ id: string }>).map((r) => r.id).sort();
}

describe("paged listings with a reused set answer what the whole listing does", () => {
  beforeEach(async () => {
    await resetDb();
    resetSetBuilds();
  });
  afterAll(async () => {
    await pool.end();
  });

  for (const seed of [3, 8, 21]) {
    it(`seed ${seed}: every page size gives the same notes and files as one listing`, async () => {
      const r = rng(seed);
      const owner = await signUp(`o${seed}@sb.test`);
      const member = await signUp(`m${seed}@sb.test`);
      const org = (await createOrg(owner, "SB", `sb-${seed}`)).id;
      await seedMember(org, member.userId, "member");
      const vault = await seedVault(org);
      const folders: Array<{ id: string; path: string }> = [];
      for (let i = 0; i < 12; i++) {
        const parent = folders.length && r() < 0.6 ? folders[Math.floor(r() * folders.length)]! : null;
        const path = parent ? `${parent.path}/f${i}` : `f${i}`;
        folders.push({ id: await seedFolder(vault, parent?.id ?? null, `f${i}`, path, owner.userId), path });
      }
      for (let i = 0; i < 40; i++) {
        const f = r() < 0.8 ? folders[Math.floor(r() * folders.length)]! : null;
        const rel = `${f ? f.path + "/" : ""}n${i}`;
        const creator = r() < 0.2 ? member.userId : owner.userId;
        const id = r() < 0.25 ? await seedFile(vault, f?.id ?? null, rel + ".pdf") : await seedNote(vault, f?.id ?? null, rel + ".md", creator);
        if (r() < 0.15) await seedShare(org, "file", id, member.userId, "view");
      }
      for (const f of folders) {
        const x = r();
        if (x < 0.25) await seedShare(org, "folder", f.id, member.userId, x < 0.12 ? "view" : "edit");
        else if (x < 0.35) await seedDeny(org, "folder", f.id, member.userId);
      }
      let sawSome = false;
      for (const who of [owner, member]) {
        for (const route of ["notes", "files"] as const) {
          const all = await whole(who, route, vault);
          if (all.length > 0 && who === member) sawSome = true;
          for (const limit of [1, 3, 7]) expect(await paged(who, route, vault, limit)).toEqual(all);
        }
      }
      expect(sawSome).toBe(true);
    });
  }

  it("a share granted through the app between pages reaches the later pages", async () => {
    const owner = await signUp("o@grant.test");
    const member = await signUp("m@grant.test");
    const org = (await createOrg(owner, "G", "g-grant")).id;
    await seedMember(org, member.userId, "member");
    const vault = await seedVault(org);
    const a = await seedFolder(vault, null, "a", "a", owner.userId);
    const z = await seedFolder(vault, null, "z", "z", owner.userId);
    await seedShare(org, "folder", a, member.userId, "view");
    const inA = [await seedNote(vault, a, "a/1.md", owner.userId), await seedNote(vault, a, "a/2.md", owner.userId)];
    const inZ = [await seedNote(vault, z, "z/1.md", owner.userId), await seedNote(vault, z, "z/2.md", owner.userId)];
    const seen = await paged(member, "notes", vault, 1, async () => {
      const res = await app.fetch(
        new Request("http://local/api/shares", {
          method: "POST",
          headers: { ...authHeaders(owner), "content-type": "application/json" },
          body: JSON.stringify({ resourceType: "folder", resourceId: z, principalType: "user", principalId: member.userId, permission: "view" }),
        }),
      );
      expect(res.status).toBeLessThan(300);
    });
    expect(seen).toEqual([...inA, ...inZ].sort());
  });
  for (const seed of [5, 13, 34]) {
    it(`seed ${seed}: the files asked for right after a notes listing are the files of a fresh listing`, async () => {
      const r = rng(seed);
      const owner = await signUp(`o${seed}@fa.test`);
      const member = await signUp(`m${seed}@fa.test`);
      const org = (await createOrg(owner, "FA", `fa-${seed}`)).id;
      await seedMember(org, member.userId, "member");
      const vault = await seedVault(org);
      const folders: string[] = [];
      for (let i = 0; i < 8; i++) folders.push(await seedFolder(vault, null, `f${i}`, `f${i}`, owner.userId));
      for (let i = 0; i < 30; i++) {
        const k = Math.floor(r() * folders.length);
        if (r() < 0.5) await seedFile(vault, folders[k]!, `f${k}/x${i}.pdf`);
        else await seedNote(vault, folders[k]!, `f${k}/n${i}.md`, owner.userId);
      }
      for (const f of folders) if (r() < 0.5) await seedShare(org, "folder", f, member.userId, "view");
      let before: string[] = [];
      for (const who of [owner, member]) {
        resetSetBuilds();
        const fresh = await whole(who, "files", vault);
        await paged(who, "notes", vault, 7);
        expect(await whole(who, "files", vault)).toEqual(fresh);
        before = fresh;
      }
      // A share given through the app after the notes listing reaches the files answer.
      resetSetBuilds();
      await paged(member, "notes", vault, 7);
      for (const f of folders) {
        const res = await app.fetch(
          new Request("http://local/api/shares", {
            method: "POST",
            headers: { ...authHeaders(owner), "content-type": "application/json" },
            body: JSON.stringify({ resourceType: "folder", resourceId: f, principalType: "user", principalId: member.userId, permission: "view" }),
          }),
        );
        expect(res.status).toBeLessThan(300);
      }
      const after = await whole(member, "files", vault);
      expect(after.length).toBeGreaterThan(before.length);
      resetSetBuilds();
      expect(after).toEqual(await whole(member, "files", vault));

      // And the other way, the one that matters: access taken away through the
      // app after a notes listing is gone from the files answer at once.
      await paged(member, "notes", vault, 7);
      const { rows: shares } = await pool.query<{ id: string }>(
        "SELECT id FROM shares WHERE principal_type = 'user' AND principal_id = $1 AND resource_type = 'folder'",
        [member.userId],
      );
      expect(shares.length).toBeGreaterThan(0);
      for (const s of shares) {
        const res = await app.fetch(new Request(`http://local/api/shares/${s.id}`, { method: "DELETE", headers: authHeaders(owner) }));
        expect(res.status).toBeLessThan(300);
      }
      const lost = await whole(member, "files", vault);
      expect(lost.length).toBeLessThan(after.length);
      resetSetBuilds();
      expect(lost).toEqual(await whole(member, "files", vault));
    });
  }
});
