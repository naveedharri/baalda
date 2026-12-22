import { googleEnabled, microsoftEnabled } from "../auth/auth.js";
import { BRAND_NAME } from "../brand.js";
import { emailEnabled } from "../email/mailer.js";
import { esc } from "./pages.js";

/**
 * The browser sign-in form (password, Google, Microsoft) the server's own pages
 * show: an AI app connecting (`/oauth/login`) and a command line being
 * approved (`/device`). On success the browser goes to `afterUrl`; a refused
 * Google/Microsoft sign-in comes back to `retryUrl` with `?error=`.
 * `subHtml` and `footHtml` are HTML the caller has already escaped.
 */
export function signInBody(opts: {
  subHtml: string;
  footHtml: string;
  afterUrl: string;
  retryUrl: string;
  refusedMessage: string | null;
}): string {
  const google = googleEnabled
    ? `<button type="button" data-provider="google" data-label="Google" class="btn ghost">
         <svg width="17" height="17" viewBox="0 0 18 18" aria-hidden="true"><path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.71-1.57 2.68-3.89 2.68-6.62z"/><path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.81.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.02-3.7H.96v2.33A9 9 0 0 0 9 18z"/><path fill="#FBBC05" d="M3.98 10.72a5.4 5.4 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3.02-2.33z"/><path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58C13.47.9 11.43 0 9 0A9 9 0 0 0 .96 4.95l3.02 2.33C4.68 5.16 6.66 3.58 9 3.58z"/></svg>
         Continue with Google
       </button>`
    : "";
  const microsoft = microsoftEnabled
    ? `<button type="button" data-provider="microsoft" data-label="Microsoft" class="btn ghost">
         <svg width="17" height="17" viewBox="0 0 21 21" aria-hidden="true"><path fill="#F25022" d="M1 1h9v9H1z"/><path fill="#7FBA00" d="M11 1h9v9h-9z"/><path fill="#00A4EF" d="M1 11h9v9H1z"/><path fill="#FFB900" d="M11 11h9v9h-9z"/></svg>
         Continue with Microsoft
       </button>`
    : "";
  const social = google || microsoft ? `<div class="divider">or</div>${google}${microsoft}` : "";

  // Only when this server can actually send the email (issue #99); a link to a
  // reset flow that never delivers is worse than none.
  const forgot = emailEnabled()
    ? `<p class="linkline"><a href="/forgot-password">Forgot password?</a></p>`
    : "";

  const body = `
    <h1>Sign in to ${esc(BRAND_NAME)}</h1>
    <p class="sub">${opts.subHtml}</p>
    <div id="err" class="err"${opts.refusedMessage ? "" : ' style="display:none"'}>${
      opts.refusedMessage ? esc(opts.refusedMessage) : ""
    }</div>
    <form id="f" autocomplete="on">
      <label for="email">Email</label>
      <input id="email" type="email" required autocomplete="username" autofocus />
      <label for="password">Password</label>
      <input id="password" type="password" required autocomplete="current-password" />
      ${forgot}
      <button type="submit" class="primary">Sign in</button>
    </form>
    ${social}
    <p class="foot">${opts.footHtml}</p>
    <script>
      const AFTER_URL = ${JSON.stringify(opts.afterUrl)};
      const RETRY_URL = ${JSON.stringify(opts.retryUrl)};
      const errEl = document.getElementById('err');
      function showErr(m){ errEl.textContent = m; errEl.style.display='block'; }
      document.getElementById('f').addEventListener('submit', async (e) => {
        e.preventDefault();
        errEl.style.display='none';
        const btn = e.target.querySelector('button'); btn.disabled = true; btn.textContent='Signing in…';
        try {
          // redirect:'manual' — on success the mcp plugin's after-hook may try
          // to auto-resume authorize and answer with a 3xx; we deliberately
          // ignore that (opaqueredirect) and send the browser on ourselves.
          const res = await fetch('/api/auth/sign-in/email', {
            method:'POST', credentials:'include', redirect:'manual',
            headers:{'Content-Type':'application/json'},
            body: JSON.stringify({
              email: document.getElementById('email').value,
              password: document.getElementById('password').value
            })
          });
          const ok = (res.status >= 200 && res.status < 300) || res.type === 'opaqueredirect' || res.status === 0;
          if (!ok) { const j = await res.json().catch(()=>({})); throw new Error(j.message || 'Invalid email or password'); }
          window.location.assign(AFTER_URL);
        } catch (err) {
          showErr(err.message || 'Sign in failed'); btn.disabled=false; btn.textContent='Sign in';
        }
      });
      document.querySelectorAll('[data-provider]').forEach((g) => g.addEventListener('click', async () => {
        const label = g.getAttribute('data-label');
        g.disabled = true;
        try {
          const res = await fetch('/api/auth/sign-in/social', {
            method:'POST', credentials:'include',
            headers:{'Content-Type':'application/json'},
            body: JSON.stringify({ provider: g.getAttribute('data-provider'), callbackURL: AFTER_URL, errorCallbackURL: RETRY_URL })
          });
          const j = await res.json();
          if (j.url) window.location.assign(j.url); else throw new Error('Could not start ' + label + ' sign-in');
        } catch (err) { showErr(err.message || (label + ' sign-in failed')); g.disabled=false; }
      }));
    </script>`;
  return body;
}
