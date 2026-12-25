//! Loopback listener for desktop Google / Microsoft sign-in (spec 04 §7).
//!
//! Google consent can't redirect into the Tauri webview, so it runs in the
//! system browser and lands on a short-lived `http://127.0.0.1:<port>/…` URL
//! this module serves. The two commands split the flow so the TS layer can slot
//! the server round-trip in between:
//!
//!   1. `google_oauth_listen` binds an ephemeral loopback port, spawns a thread
//!      that waits for the single browser redirect, and returns the port. The TS
//!      layer then asks the server for the Google authorize URL (embedding this
//!      port in the callback) and opens it in the browser.
//!   2. `google_oauth_await` blocks until the redirect arrives (or times out)
//!      and returns the one-time `code` (or the OAuth `error`).
//!
//! Everything stays on 127.0.0.1, so the token handoff never leaves the machine
//! and no OS firewall prompt is triggered.

use crate::error::{AppError, AppResult};
use crate::state::AppState;
use serde::Serialize;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{Manager, State};
use uuid::Uuid;

/// Ok(code) on a successful redirect, Err(message) on an OAuth error or a
/// malformed/absent redirect.
pub type OauthResult = Result<String, String>;

/// How long the browser flow may take before we give up waiting.
const FLOW_TIMEOUT: Duration = Duration::from_secs(180);

/// How long one visitor may stay silent, and how much of its request is read.
const READ_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_REQUEST_LINE: u64 = 8 * 1024;
/// Visitors answered at the same time; one more is turned away.
const MAX_OPEN_CONNECTIONS: usize = 16;

/// Returned by `google_oauth_listen`: the loopback port plus a single-use
/// `state` nonce the caller must embed in the callback URL. The redirect the
/// browser lands on must echo this exact value or the callback is rejected —
/// this is what stops a co-resident local process from injecting its own
/// authorization code (login CSRF) by racing to the ephemeral port.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OauthListen {
    pub port: u16,
    pub state: String,
}

/// Bind a loopback listener and start waiting for the OAuth redirect in the
/// background. Returns the chosen port + the `state` nonce the caller must put
/// in the callback URL (see {@link OauthListen}).
#[tauri::command]
pub fn google_oauth_listen(state: State<AppState>) -> AppResult<OauthListen> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| AppError::new(format!("oauth: bind loopback: {e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| AppError::new(format!("oauth: local addr: {e}")))?
        .port();

    // High-entropy single-use nonce (122 random bits) — unguessable, so a local
    // attacker cannot forge a matching callback.
    let nonce = Uuid::new_v4().to_string();
    let expected = nonce.clone();

    let (tx, rx) = mpsc::channel::<OauthResult>();
    *state
        .oauth_rx
        .lock()
        .map_err(|_| AppError::new("oauth: state poisoned"))? = Some(rx);

    std::thread::spawn(move || wait_for_answer(listener, expected, tx, FLOW_TIMEOUT));

    Ok(OauthListen { port, state: nonce })
}

/// Answer visitors until one brings this sign-in's own answer, or time is up.
fn wait_for_answer(
    listener: TcpListener,
    expected: String,
    tx: mpsc::Sender<OauthResult>,
    timeout: Duration,
) {
    // Non-blocking accept so the thread can honour the deadline and never
    // lingers forever if the user abandons the browser.
    if listener.set_nonblocking(true).is_err() {
        let _ = tx.send(Err("could not arm loopback listener".into()));
        return;
    }
    let deadline = Instant::now() + timeout;
    // Each visitor is answered on its own thread: one that says nothing (a
    // browser opening a spare connection) or carries another `state` never
    // ends the wait for the real answer.
    let answered = Arc::new(AtomicBool::new(false));
    let open = Arc::new(AtomicUsize::new(0));
    while !answered.load(Ordering::Acquire) {
        if Instant::now() >= deadline {
            let _ = tx.send(Err("timed out waiting for sign-in".into()));
            return;
        }
        match listener.accept() {
            Ok((stream, _)) => {
                let _ = stream.set_nonblocking(false);
                if open.fetch_add(1, Ordering::AcqRel) >= MAX_OPEN_CONNECTIONS {
                    open.fetch_sub(1, Ordering::AcqRel);
                    continue; // dropped: closes it
                }
                let (tx, expected) = (tx.clone(), expected.clone());
                let (answered, open) = (answered.clone(), open.clone());
                std::thread::spawn(move || {
                    if let Some(result) = handle_connection(stream, &expected) {
                        if !answered.swap(true, Ordering::AcqRel) {
                            let _ = tx.send(result);
                        }
                    }
                    open.fetch_sub(1, Ordering::AcqRel);
                });
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(e) => {
                let _ = tx.send(Err(format!("loopback accept failed: {e}")));
                return;
            }
        }
    }
}

/// Wait for the redirect and return the one-time code. Errors if the flow
/// returned an OAuth error, timed out, or `listen` was never called.
///
/// `async` + `spawn_blocking` is load-bearing: the receive blocks for up to the
/// flow timeout, and a *synchronous* command would run that on the main thread
/// and freeze the whole webview until it returns (so nothing — not even a Cancel
/// button — could respond). Off the main thread the UI stays live throughout.
#[tauri::command]
pub async fn google_oauth_await(state: State<'_, AppState>) -> AppResult<String> {
    // Take the receiver out (dropping the guard) before we await — a MutexGuard
    // can't be held across an await point, and the receiver moves into the task.
    let rx = {
        let mut guard = state
            .oauth_rx
            .lock()
            .map_err(|_| AppError::new("oauth: state poisoned"))?;
        guard
            .take()
            .ok_or_else(|| AppError::new("oauth: no listen in progress"))?
    };

    // A hair longer than the listener's own deadline so we surface its message
    // rather than a bare channel timeout.
    let recv = tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(FLOW_TIMEOUT + Duration::from_secs(5))
    })
    .await
    .map_err(|e| AppError::new(format!("oauth: await task failed: {e}")))?;

    match recv {
        Ok(Ok(code)) => Ok(code),
        // The UI keys its wording off "Sign-in failed: <code>" (signInErrorCopy.ts).
        Ok(Err(msg)) => Err(AppError::new(format!("Sign-in failed: {msg}"))),
        Err(RecvTimeoutError::Timeout) => Err(AppError::new("Sign-in timed out")),
        Err(RecvTimeoutError::Disconnected) => {
            Err(AppError::new("Sign-in was interrupted"))
        }
    }
}

/// Bring the window that started this OAuth flow back to the foreground.
///
/// The frontend calls this only after the one-time code has been exchanged and
/// its session token has been stored. Keeping the return inside this process
/// avoids a `baalda://` handoff selecting a production/staging/dev install that
/// did not start the flow. Window-manager focus policy can still refuse the
/// request, so every operation is best-effort and can never turn a completed
/// sign-in into an authentication error.
#[tauri::command]
pub fn google_oauth_return_to_app(app: tauri::AppHandle) {
    let Some(window) = app.get_window("main") else {
        log::warn!("[oauth] sign-in completed but the main window was unavailable");
        return;
    };

    if let Err(e) = window.unminimize() {
        log::warn!("[oauth] could not unminimize the app after sign-in: {e}");
    }
    if let Err(e) = window.show() {
        log::warn!("[oauth] could not show the app after sign-in: {e}");
    }
    if let Err(e) = window.set_focus() {
        log::warn!("[oauth] could not focus the app after sign-in: {e}");
    }
}

/// The Baalda wordmark (ink version — the "BAALDA" lettering with the neural
/// connection forming the second A), pre-encoded as a `data:` URI so the loopback
/// page is fully self-contained. Mirrors `apps/desktop/src/assets/
/// baalda-wordmark-ink.png`; regenerate with `base64` if the asset changes.
const WORDMARK: &str = include_str!("assets/wordmark-ink.datauri");

/// Brand-styled CSS for the callback page — light baalda.com aesthetic: airy
/// off-white canvas, soft signature-green glow, the Baalda wordmark as the mark,
/// Radio Canada Big display + Inter body. The `__ACCENT__` token is swapped per
/// outcome (green success, warm red failure). No user input is ever interpolated
/// into the page.
const PAGE_CSS: &str = r#":root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;
color:#14141a;-webkit-font-smoothing:antialiased;
font-family:"Radio Canada Big",-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif;
background:radial-gradient(760px 460px at 50% -12%,rgba(87,189,156,.16),transparent 60%),
radial-gradient(620px 420px at 92% 114%,rgba(87,189,156,.08),transparent 60%),#f6f7f9}
.card{text-align:center;padding:2.75rem 1.75rem;max-width:27rem;
animation:rise .6s cubic-bezier(.16,1,.3,1) both}
.wordmark{width:190px;max-width:66%;height:auto;display:block;margin:0 auto 30px;
filter:drop-shadow(0 10px 24px rgba(20,20,26,.12))}
h1{display:flex;align-items:center;justify-content:center;gap:10px;
margin:0 0 12px;font-size:1.4rem;font-weight:700;letter-spacing:-.02em;color:#14141a}
.pip{width:24px;height:24px;border-radius:999px;display:inline-grid;place-items:center;
background:__ACCENT__;color:#fff;flex:none;box-shadow:0 3px 9px color-mix(in srgb,__ACCENT__ 45%,transparent)}
.pip svg{width:14px;height:14px}
p{margin:0 auto;max-width:23rem;font-size:.97rem;line-height:1.55;color:#5f5f6b;
font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
@keyframes rise{from{opacity:0;transform:translateY(10px) scale(.985)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.card{animation:none}}"#;

/// Build the full callback page. `ok` selects the accent + status pip; the Baalda
/// wordmark is the mark. `title`/`body` are static copy (never user-supplied), so
/// the page is XSS-free by construction.
fn render_page(ok: bool, title: &str, body: &str) -> String {
    let accent = if ok { "#57bd9c" } else { "#dd6a52" };
    let pip = if ok {
        r#"<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>"#
    } else {
        r#"<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 7v6"/><path d="M12 16.6v.3"/></svg>"#
    };
    let css = PAGE_CSS.replace("__ACCENT__", accent);
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\
         <title>{title} · Baalda</title><style>{css}</style></head>\
         <body><main class=\"card\">\
         <img class=\"wordmark\" src=\"{wordmark}\" alt=\"Baalda\">\
         <h1><span class=\"pip\">{pip}</span>{title}</h1><p>{body}</p>\
         </main></body></html>",
        wordmark = WORDMARK,
    )
}

/// Read the request line, extract `code`/`error`/`state` from the query,
/// verify the `state` matches the nonce this sign-in was started with, and
/// reply with a small status page.
///
/// The `state` check is the CSRF guard: only the callback carrying our
/// single-use nonce is trusted. A local process that races to the loopback
/// port with its own `?code=` (and no/foreign `state`) is refused, so it cannot
/// sign the user into the attacker's account.
///
/// `None` when the visitor was not this sign-in's answer: the wait goes on.
fn handle_connection(
    mut stream: std::net::TcpStream,
    expected_state: &str,
) -> Option<OauthResult> {
    stream.set_read_timeout(Some(READ_TIMEOUT)).ok()?;
    stream.set_write_timeout(Some(READ_TIMEOUT)).ok()?;
    let mut reader = BufReader::new(stream.try_clone().ok()?.take(MAX_REQUEST_LINE));
    let mut request_line = String::new();
    reader.read_line(&mut request_line).ok()?;

    // "GET /cb?code=…&state=… HTTP/1.1"
    let target = request_line.split_whitespace().nth(1).unwrap_or("");
    let query = target.split_once('?').map(|(_, q)| q).unwrap_or("");

    let mut code: Option<String> = None;
    let mut error: Option<String> = None;
    let mut state: Option<String> = None;
    for pair in query.split('&') {
        match pair.split_once('=') {
            Some(("code", v)) => code = Some(v.to_string()),
            Some(("error", v)) => error = Some(v.to_string()),
            Some(("state", v)) => state = Some(v.to_string()),
            _ => {}
        }
    }

    // Reject any callback whose state does not match the nonce we issued —
    // before trusting its code. Constant work either way; the nonce is a UUIDv4.
    if state.as_deref() != Some(expected_state) {
        let html = render_page(
            false,
            "Sign-in failed",
            "That didn't go through. Close this tab and try again from the app.",
        );
        let response = format!(
            "HTTP/1.1 400 Bad Request\r\nContent-Type: text/html; charset=utf-8\r\n\
             Content-Length: {}\r\nConnection: close\r\n\r\n{}",
            html.len(),
            html
        );
        let _ = stream.write_all(response.as_bytes());
        let _ = stream.flush();
        return None;
    }

    let (ok, title, body, result) = match (&code, &error) {
        (Some(c), _) => (
            true,
            "Finishing sign-in",
            "Baalda is completing sign-in and will return to the front automatically. If it doesn't, open Baalda yourself.",
            Ok(c.clone()),
        ),
        (None, Some(e)) => (
            false,
            "Sign-in failed",
            "That didn't go through. Close this tab and try again from the app.",
            Err(e.clone()),
        ),
        (None, None) => (
            false,
            "Sign-in failed",
            "That didn't go through. Close this tab and try again from the app.",
            Err("missing authorization code".to_string()),
        ),
    };

    let html = render_page(ok, title, body);
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n{}",
        html.len(),
        html
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();

    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::net::TcpStream;

    /// Serve one sign-in with a fixed expected nonce, returning the result.
    fn serve_once(expected: &'static str) -> (u16, mpsc::Receiver<OauthResult>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel::<OauthResult>();
        std::thread::spawn(move || {
            wait_for_answer(listener, expected.into(), tx, Duration::from_secs(4))
        });
        (port, rx)
    }

    /// Drive a full listen → browser-redirect → await cycle over a real socket.
    #[test]
    fn round_trips_the_code() {
        let (port, rx) = serve_once("nonce-1");
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .write_all(b"GET /cb?code=abc123&state=nonce-1&scope=email HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .unwrap();
        // Drain the response so the server-side write doesn't error.
        let mut buf = String::new();
        let _ = stream.read_to_string(&mut buf);

        assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap(), Ok("abc123".into()));
        assert!(buf.contains("Finishing sign-in"));
        assert!(!buf.contains("Signed in"));
        assert!(!buf.contains("abc123"));
    }

    #[test]
    fn surfaces_oauth_error() {
        let (port, rx) = serve_once("nonce-1");
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .write_all(b"GET /cb?error=access_denied&state=nonce-1 HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .unwrap();
        let mut buf = String::new();
        let _ = stream.read_to_string(&mut buf);

        assert_eq!(
            rx.recv_timeout(Duration::from_secs(2)).unwrap(),
            Err("access_denied".into())
        );
        assert!(!buf.contains("Finishing sign-in"));
    }

    #[test]
    fn rejects_callback_with_wrong_state() {
        // An attacker racing the loopback with their own code but no/foreign
        // state must be refused — the code is never surfaced.
        let (port, rx) = serve_once("real-nonce");
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .write_all(b"GET /cb?code=attacker_code&state=guessed HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .unwrap();
        let mut buf = String::new();
        let _ = stream.read_to_string(&mut buf);

        assert!(buf.contains("Sign-in failed"));
        // Its own answer still gets through afterwards.
        assert!(rx.recv_timeout(Duration::from_millis(200)).is_err());
        let mut own = TcpStream::connect(("127.0.0.1", port)).unwrap();
        own.write_all(b"GET /cb?code=mine&state=real-nonce HTTP/1.1\r\n\r\n").unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap(), Ok("mine".into()));
    }

    #[test]
    fn a_silent_or_endless_visitor_does_not_hold_up_the_answer() {
        let (port, rx) = serve_once("real-nonce");
        let _silent = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let mut endless = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let _ = endless.write_all(&[b'a'; 64 * 1024]);
        let mut own = TcpStream::connect(("127.0.0.1", port)).unwrap();
        own.write_all(b"GET /cb?code=mine&state=real-nonce HTTP/1.1\r\n\r\n").unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap(), Ok("mine".into()));
    }

    #[test]
    fn rejects_callback_with_no_state() {
        let (port, rx) = serve_once("real-nonce");
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .write_all(b"GET /cb?code=attacker_code HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .unwrap();
        let mut buf = String::new();
        let _ = stream.read_to_string(&mut buf);

        assert!(buf.contains("Sign-in failed"));
        assert!(rx.recv_timeout(Duration::from_millis(200)).is_err());
    }
}
