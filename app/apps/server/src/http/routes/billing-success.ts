/**
 * Checkout success landing page (served at GET /api/billing/success).
 *
 * This is the page Polar's hosted checkout redirects to right after payment.
 * By the time it renders, the route has already confirmed the checkout with
 * Polar and written the subscription (see `billing.ts`), so this page has two
 * jobs: say the payment went through, and SEND THE USER BACK. It navigates
 * to the app's deep link (`<scheme>://billing/upgraded?org=…`) as soon as it
 * loads and offers the same link as a button, because a browser may refuse
 * the automatic hop to a custom scheme, and a person left on a "success" page
 * with no way onward assumes the app never noticed.
 *
 * Hard constraints (keep them intact):
 *  - Fully self-contained: no network requests, no CDN fonts, no remote images.
 *    The app's fonts and the logo are inlined as data URIs.
 *  - Light, in the app's own colours (decided 2026-12-19: the dark page did
 *    not look like Baalda), and honours prefers-reduced-motion.
 */
import { OPEN_SAUCE_400, OPEN_SAUCE_600, RADIO_CANADA_BIG_600 } from "./billing-success-fonts.js";

// Baalda wordmark (ink), 360px wide (2x for a 180px display), inlined so the
// page makes zero network requests.
const WORDMARK_INK_URI = "data:image/png;base64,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";

/** JS-string-literal escape for a value that is dropped inside `<script>`. */
const jsString = (v: string): string => JSON.stringify(v).replace(/</g, "\\u003c");
/** HTML attribute escape. */
const attr = (v: string): string =>
  v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** HTML text escape for a value interpolated into element content. */
const text = (v: string): string =>
  v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The plan-specific copy. `vault` is the per-vault Pro page. `team` is the
 * account-wide Team plan; `seats` comes from the confirmed subscription and is
 * null when the provider could not be read (or the checkout had not produced a
 * subscription yet), which falls back to a line without a count.
 */
export type SuccessPlan = { kind: "vault" } | { kind: "plus" } | { kind: "team"; seats: number | null };

function planCopy(plan: SuccessPlan): { title: string; name: string; sub: string; foot: string } {
  if (plan.kind === "plus") {
    return {
      title: "You're on Plus | Baalda",
      name: "Plus",
      sub: "Thank you. Your plan is ready.",
      foot: "your Plus plan is already active",
    };
  }
  if (plan.kind === "team") {
    const seats = plan.seats;
    const sub =
      seats !== null && Number.isInteger(seats) && seats > 0
        ? `Your team has ${text(String(seats))} ${seats === 1 ? "seat" : "seats"}. Every vault on your account now syncs without limits.`
        : "Your vaults now sync without limits.";
    return { title: "You're on Team | Baalda", name: "Team", sub, foot: "your Team plan is already active" };
  }
  return {
    title: "You're on Pro | Baalda",
    name: "Pro",
    sub: "Your vault is now unlimited.",
    foot: "your subscription is already there",
  };
}

const TICK = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>`;
const ARROW = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4"/></svg>`;

/**
 * `deepLink` null means "do not hand back": a local `tauri dev` build
 * (`baalda-dev://`) cannot receive a deep link on macOS, so the page neither
 * redirects nor offers the button there, and just says to switch back.
 * `benefits` fills the "What <plan> gives you" card (the route builds it from
 * this server's own limits); none leaves the card out.
 */
export function successPageHtml({
  deepLink,
  plan = { kind: "vault" },
  benefits = [],
}: {
  deepLink: string | null;
  plan?: SuccessPlan;
  benefits?: readonly string[];
}): string {
  const copy = planCopy(plan);
  const actions =
    deepLink === null
      ? `<p class="sub reveal d3">${copy.sub}</p>
      <p class="foot reveal d4">Switch back to Baalda &mdash; your plan is already active. You can close this tab.</p>`
      : `<p class="sub reveal d3">${copy.sub} Taking you back to Baalda&hellip;</p>
      <div class="actions reveal d4">
        <a class="cta" href="${attr(deepLink)}">Open Baalda ${ARROW}</a>
        <span class="close-note">You can close this tab.</span>
      </div>
      <p class="foot reveal d5">Didn&rsquo;t open? Use the button above, or switch to Baalda yourself: ${copy.foot}.</p>`;
  const card = benefits.length
    ? `<aside class="card reveal d3">
      <h2>What ${copy.name} gives you</h2>
      <ul>${benefits.map((b) => `<li><span class="tick">${TICK}</span>${text(b)}</li>`).join("")}</ul>
      <p class="card-note">Change or cancel your plan any time in Baalda, under Account Settings, Plan &amp; Billing.</p>
    </aside>`
    : "";
  const script =
    deepLink === null
      ? ""
      : `<script>
    // Same hand-off as the account pages: hop into the app on load. The button
    // stays for browsers that only follow a custom scheme from a click.
    setTimeout(function () { location.href = ${jsString(deepLink)}; }, 600);
  </script>`;
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${copy.title}</title>
<style>
  @font-face { font-family: "Open Sauce Two"; font-weight: 400; font-display: swap; src: url(${OPEN_SAUCE_400}) format("woff2"); }
  @font-face { font-family: "Open Sauce Two"; font-weight: 600; font-display: swap; src: url(${OPEN_SAUCE_600}) format("woff2"); }
  @font-face { font-family: "Radio Canada Big"; font-weight: 600; font-display: swap; src: url(${RADIO_CANADA_BIG_600}) format("woff2"); }
  :root {
    color-scheme: light;
    --bg: #faf9f8;
    --surface: #fff;
    --ink: #1a1920;
    --muted: #55545e;
    --faint: #85848f;
    --accent: #7c5cff;
    --accent-hover: #6a4fe0;
    --accent-soft: #f1edff;
    --hairline: rgba(11, 10, 16, 0.07);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100dvh;
    display: flex;
    flex-direction: column;
    background: var(--bg);
    color: var(--ink);
    font-family: "Open Sauce Two", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  header { padding: 40px 64px 0; line-height: 0; }
  header img { width: 120px; height: auto; }
  main {
    flex: 1;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 48px 80px;
    padding: 40px 64px 72px;
  }
  .lead { flex: 1 1 360px; max-width: 470px; }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 6px 12px 6px 7px;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent-hover);
    font-size: 13px;
    font-weight: 600;
  }
  .chip .dot { display: grid; place-items: center; width: 18px; height: 18px; border-radius: 50%; background: var(--accent); }
  .chip svg { width: 11px; height: 11px; fill: none; stroke: #fff; stroke-width: 2.6; stroke-linecap: round; stroke-linejoin: round; }
  h1 {
    margin: 20px 0 16px;
    font-family: "Radio Canada Big", "Open Sauce Two", sans-serif;
    font-weight: 600;
    font-size: clamp(2.5rem, 6vw, 3.6rem);
    line-height: 1.04;
    letter-spacing: -0.02em;
  }
  .sub { margin: 0; font-size: 1.125rem; line-height: 1.55; color: var(--muted); }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 18px; margin-top: 28px; }
  .cta {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    height: 46px;
    padding: 0 24px;
    border-radius: 10px;
    background: var(--accent);
    color: #fff;
    font-weight: 600;
    font-size: 15px;
    text-decoration: none;
    box-shadow: 0 1px 2px rgba(124, 92, 255, 0.3), 0 8px 18px -8px rgba(124, 92, 255, 0.6);
    transition: background 0.15s ease;
  }
  .cta:hover { background: var(--accent-hover); }
  .cta svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
  .close-note { font-size: 13.5px; color: var(--faint); }
  .foot { margin: 22px 0 0; font-size: 13px; line-height: 1.5; color: var(--faint); }
  .card {
    flex: 0 1 420px;
    padding: 28px 30px 24px;
    border-radius: 20px;
    background: var(--surface);
    box-shadow: 0 0 0 1px rgba(11, 10, 16, 0.07), 0 2px 4px rgba(11, 10, 16, 0.04), 0 24px 48px -20px rgba(60, 40, 160, 0.22);
  }
  .card h2 { margin: 0 0 6px; font-size: 15px; font-weight: 600; }
  .card ul { list-style: none; margin: 0; padding: 0; }
  .card li { display: flex; align-items: center; gap: 12px; padding: 11px 0; border-bottom: 1px solid var(--hairline); font-size: 15px; }
  .tick { flex: none; display: grid; place-items: center; width: 24px; height: 24px; border-radius: 50%; background: var(--accent-soft); }
  .tick svg { width: 13px; height: 13px; fill: none; stroke: var(--accent); stroke-width: 2.4; stroke-linecap: round; stroke-linejoin: round; }
  .card-note { margin: 16px 0 0; font-size: 13px; line-height: 1.5; color: var(--faint); }
  @media (max-width: 760px) {
    header { padding: 28px 24px 0; }
    main { padding: 32px 24px 56px; }
  }

  /* Staggered entrance */
  .reveal { opacity: 0; transform: translateY(12px); animation: rise .6s cubic-bezier(.22,1,.36,1) forwards; }
  .d1 { animation-delay: .05s; }
  .d2 { animation-delay: .14s; }
  .d3 { animation-delay: .24s; }
  .d4 { animation-delay: .34s; }
  .d5 { animation-delay: .44s; }
  @keyframes rise { to { opacity: 1; transform: none; } }
  @media (prefers-reduced-motion: reduce) {
    .reveal { opacity: 1; transform: none; animation: none; }
  }
</style>
</head>
<body>
  <header><img src="${WORDMARK_INK_URI}" alt="Baalda" width="120" height="21"></header>
  <main>
    <section class="lead">
      <span class="chip reveal d1"><span class="dot">${TICK}</span>Payment received</span>
      <h1 class="reveal d2">You&rsquo;re on ${copy.name}</h1>
      ${actions}
    </section>
    ${card}
  </main>
  ${script}
</body></html>`;
}
