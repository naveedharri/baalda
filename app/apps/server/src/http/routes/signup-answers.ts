// SPDX-License-Identifier: Apache-2.0
// The two optional questions asked once after someone creates an account.
//
//  PUT /api/me/signup-answers        {heard, heardOther?, forWhom, skipped} (the first answer stays)
//  GET /api/me/onboarding            {seen}: was this account shown the first-vault onboarding
//  PUT /api/me/onboarding            mark it shown (once; no way to unmark)
//  GET /api/admin/signup-answers     operator: totals only (?since=ISO date), plus the
//                                    "Other" texts grouped and counted, never who wrote them
//
// One row per account, removed with it (ON DELETE CASCADE). The admin route
// answers 404 without BAALDA_ADMIN_TOKEN, like the messages admin routes, and
// never returns who answered what.
import { Hono } from "hono";
import { pool } from "../../db/pool.js";
import { getSession } from "../session.js";
import { adminAllowed } from "./messages.js";

/** One list with the app's `lib/signupQuestions.ts` (an unknown id is refused). */
export const HEARD_FROM_IDS = ["youtube", "google", "ai", "x", "github", "friend", "other"] as const;
export const FOR_WHOM_IDS = ["me", "team", "clients"] as const;

/** Longest "Other" text kept. */
export const HEARD_OTHER_MAX = 200;

/** Their own words for "Other": control characters out, spaces collapsed, cut to the cap. */
export function cleanOther(v: unknown): string | null | undefined {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") return undefined;
  const t = v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, " ").replace(/\s+/g, " ").trim();
  return t ? Array.from(t).slice(0, HEARD_OTHER_MAX).join("") : null;
}

const pick = (v: unknown, ids: readonly string[]): string | null | undefined =>
  v === null || v === undefined ? null : typeof v === "string" && ids.includes(v) ? v : undefined;

export function createSignupAnswerRoutes(): Hono {
  const routes = new Hono();

  routes.put("/me/signup-answers", async (c) => {
    const s = await getSession(c);
    if (!s) return c.json({ error: "Authentication required" }, 401);
    const body = (await c.req.json().catch(() => null)) as {
      heard?: unknown;
      heardOther?: unknown;
      forWhom?: unknown;
      skipped?: unknown;
    } | null;
    const skipped = body?.skipped === true;
    const heard = skipped ? null : pick(body?.heard, HEARD_FROM_IDS);
    const forWhom = skipped ? null : pick(body?.forWhom, FOR_WHOM_IDS);
    const other = cleanOther(body?.heardOther);
    if (
      !body ||
      heard === undefined ||
      forWhom === undefined ||
      other === undefined ||
      (body.skipped !== undefined && typeof body.skipped !== "boolean")
    ) {
      return c.json({ error: "Unknown answer", code: "invalid_argument" }, 400);
    }
    await pool.query(
      `INSERT INTO signup_answers (user_id, heard, heard_other, for_whom, skipped) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id) DO NOTHING`,
      // Their own words count only beside "Other".
      [s.userId, heard, heard === "other" ? other : null, forWhom, skipped],
    );
    return c.json({ ok: true });
  });

  routes.get("/me/onboarding", async (c) => {
    const s = await getSession(c);
    if (!s) return c.json({ error: "Authentication required" }, 401);
    const { rowCount } = await pool.query("SELECT 1 FROM onboarding_seen WHERE user_id = $1", [s.userId]);
    c.header("Cache-Control", "no-store");
    return c.json({ seen: (rowCount ?? 0) > 0 });
  });

  routes.put("/me/onboarding", async (c) => {
    const s = await getSession(c);
    if (!s) return c.json({ error: "Authentication required" }, 401);
    await pool.query("INSERT INTO onboarding_seen (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", [s.userId]);
    return c.json({ ok: true });
  });

  routes.get("/admin/signup-answers", async (c) => {
    if (!adminAllowed(c)) return c.json({ error: "Not found" }, 404);
    const sinceRaw = c.req.query("since");
    const since = sinceRaw ? new Date(sinceRaw) : null;
    if (since && !Number.isFinite(since.getTime())) {
      return c.json({ error: "since must be a date", code: "invalid_argument" }, 400);
    }
    const { rows } = await pool.query<{ question: string; answer: string | null; n: string }>(
      `SELECT 'heard' AS question, heard AS answer, count(*)::text AS n FROM signup_answers
        WHERE NOT skipped AND ($1::timestamptz IS NULL OR answered_at >= $1) GROUP BY heard
       UNION ALL
       SELECT 'forWhom', for_whom, count(*)::text FROM signup_answers
        WHERE NOT skipped AND ($1::timestamptz IS NULL OR answered_at >= $1) GROUP BY for_whom
       UNION ALL
       SELECT 'skipped', NULL, count(*)::text FROM signup_answers
        WHERE skipped AND ($1::timestamptz IS NULL OR answered_at >= $1)`,
      [since ? since.toISOString() : null],
    );
    const heard: Record<string, number> = {};
    const forWhom: Record<string, number> = {};
    let skipped = 0;
    for (const r of rows) {
      const n = Number(r.n);
      if (r.question === "skipped") skipped = n;
      else (r.question === "heard" ? heard : forWhom)[r.answer ?? "none"] = n;
    }
    const answered = Object.values(heard).reduce((a, b) => a + b, 0);
    // "Other" in their own words: the same text (any capitals) counted once,
    // most common first, no account attached.
    const others = await pool.query<{ text: string; n: string }>(
      `SELECT min(heard_other) AS text, count(*)::text AS n FROM signup_answers
        WHERE heard = 'other' AND heard_other IS NOT NULL AND NOT skipped
          AND ($1::timestamptz IS NULL OR answered_at >= $1)
        GROUP BY lower(heard_other) ORDER BY count(*) DESC, lower(heard_other) LIMIT 500`,
      [since ? since.toISOString() : null],
    );
    const heardOther = others.rows.map((r) => ({ text: r.text, count: Number(r.n) }));
    c.header("Cache-Control", "no-store");
    return c.json({ answered, skipped, heard, heardOther, forWhom });
  });

  return routes;
}
