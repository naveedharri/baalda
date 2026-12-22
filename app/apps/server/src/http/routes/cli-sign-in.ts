// SPDX-License-Identifier: Apache-2.0
/**
 * GET /device: where a person approves `baalda login`. Not signed in in this
 * browser: the usual sign-in form, coming back here. Signed in, with a code:
 * the code is claimed for this account (Better Auth's verify step) and the
 * person sees what they are about to allow, with Allow / Don't allow (the
 * plugin's approve and deny endpoints). The command line then collects an
 * ordinary sign-in. Everything said here assumes a person who may have been
 * sent this link by someone else: the warning is the point of the page.
 */
import { Hono } from "hono";
import { auth } from "../../auth/auth.js";
import { CLI_SIGN_IN_FEATURE, cliSignInOn } from "../../auth/cli-sign-in.js";
import { config } from "../../config.js";
import { BRAND_NAME } from "../../brand.js";
import { esc, page } from "../pages.js";
import { getSession } from "../session.js";
import { signInBody } from "../sign-in-form.js";
import { safeErrorCode } from "./desktop-oauth.js";

export { CLI_SIGN_IN_FEATURE };

/** "abcd efgh" / "ABCD-EFGH" → "ABCDEFGH"; anything else → null. */
export function cleanUserCode(raw: string | undefined | null): string | null {
  const s = (raw ?? "").toUpperCase().replace(/[\s-]/g, "");
  return /^[A-Z0-9]{8}$/.test(s) ? s : null;
}

function shown(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function plain(title: string, text: string, status: 200 | 400 | 403 = 200) {
  return { html: page({ title, body: `<h1>${esc(title)}</h1><p class="sub">${esc(text)}</p>` }), status };
}

export const cliSignInRoutes = new Hono();

cliSignInRoutes.get("/device", async (c) => {
  c.header("Cache-Control", "no-store");
  if (!cliSignInOn()) {
    const p = plain("Turned off", "Signing in the command line is turned off on this server.", 403);
    return c.html(p.html, p.status);
  }
  const url = new URL(c.req.url);
  const typed = url.searchParams.get("user_code");
  const code = cleanUserCode(typed);
  const here = new URL("/device", config.betterAuthUrl);
  if (code) here.searchParams.set("user_code", code);

  const session = await getSession(c);
  if (!session) {
    const refused = url.searchParams.get("error");
    const body = signInBody({
      subHtml: `to sign in the ${esc(BRAND_NAME)} command line`,
      footHtml: `Only continue if you just ran <b>baalda login</b> yourself.`,
      afterUrl: here.toString(),
      retryUrl: here.toString(),
      refusedMessage: refused ? `Could not sign in (${safeErrorCode(refused)}). Try again.` : null,
    });
    return c.html(page({ title: "Sign in", body }));
  }

  if (!code) {
    const wrong = typed ? `<div class="err">That code doesn't look right. It has 8 letters and numbers.</div>` : "";
    return c.html(
      page({
        title: "Sign in the command line",
        body: `<h1>Sign in the command line</h1>
          <p class="sub">Type the code your command line shows.</p>
          ${wrong}
          <form method="get" action="/device" autocomplete="off">
            <label for="user_code">Code</label>
            <input id="user_code" name="user_code" type="text" class="code" required autofocus placeholder="ABCD-EFGH"
                   maxlength="12" autocapitalize="characters" spellcheck="false" />
            <button type="submit" class="primary">Authorize</button>
          </form>`,
      }),
    );
  }

  // Claims the code for this account, so only this account can allow it.
  let status: string | null = null;
  try {
    const r = (await auth.api.deviceVerify({
      query: { user_code: code },
      headers: c.req.raw.headers,
    })) as { status?: string };
    status = r?.status ?? null;
  } catch {
    status = null;
  }
  if (status === null) {
    const p = plain("Code not found", "That code is not right, or it has run out. Run baalda login again for a new one.", 400);
    return c.html(p.html, p.status);
  }
  if (status !== "pending") {
    const p = plain("Code already used", "This code was already used. Run baalda login again for a new one.", 400);
    return c.html(p.html, p.status);
  }

  return c.html(
    page({
      title: "Sign in the command line?",
      body: `<h1>Sign in the command line?</h1>
        <p class="sub">You are signed in as <b>${esc(session.email)}</b>.</p>
        <p>Code: <b style="font-family:ui-monospace,monospace;font-size:1.2em">${esc(shown(code))}</b><br/>
           It must be the same code your command line shows.</p>
        <div class="err" style="display:block">Only allow this if you just ran <b>baalda login</b> yourself.
          If someone sent you this link or code, choose Don't allow: whoever runs that command line
          could open every vault you can.</div>
        <div id="msg" class="err" style="display:none"></div>
        <div id="choice">
          <button id="allow" type="button" class="primary">Allow</button>
          <button id="deny" type="button" class="btn ghost" style="margin-top:10px">Don't allow</button>
        </div>
        <p class="foot">You can sign it out at any time from the app: Account Settings, then Computers.</p>
        <script>
          const CODE = ${JSON.stringify(code)};
          const msg = document.getElementById('msg');
          async function send(path, done) {
            document.querySelectorAll('#choice button').forEach((b) => b.disabled = true);
            try {
              const res = await fetch(path, {
                method: 'POST', credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ userCode: CODE })
              });
              if (!res.ok) throw new Error();
              document.getElementById('choice').style.display = 'none';
              document.querySelector('h1').textContent = done;
              msg.style.display = 'none';
              document.querySelector('.err').style.display = 'none';
              document.querySelector('p').textContent = 'You can close this page and go back to your command line.';
            } catch {
              msg.textContent = 'That did not work. The code may have run out: run baalda login again.';
              msg.style.display = 'block';
              document.querySelectorAll('#choice button').forEach((b) => b.disabled = false);
            }
          }
          document.getElementById('allow').addEventListener('click', () => send('/api/auth/device/approve', 'Signed in'));
          document.getElementById('deny').addEventListener('click', () => send('/api/auth/device/deny', 'Not allowed'));
        </script>`,
    }),
  );
});
