//! Keeps the app's main window on the app.
//!
//! The main window has no address bar (`titleBarStyle: Overlay`), so a web
//! page loaded into it looks exactly like Baalda: a link in a note that moved
//! it to a stranger's page could show a fake "sign in again" screen. Note HTML
//! is sanitized and the page refuses such clicks itself (`src/lib/linkGuard.ts`);
//! this is the last layer, for whatever gets past both.
//!
//! What each platform reports differs (wry 0.57):
//!   * Windows (WebView2 `NavigationStarting`) reports the MAIN FRAME only, so
//!     anything that is not the app is refused there and web links open in the
//!     browser.
//!   * macOS (WKWebView `decidePolicyForNavigationAction`) and Linux (WebKitGTK
//!     `decide-policy`) also report every iframe, and the app shows https
//!     frames on purpose (PDF embeds, linked dashboards). There only what no
//!     frame may load is refused, and `on_page_load`, which is main-frame only
//!     everywhere, sends a main window that started loading anything else back
//!     to the app (and the link to the browser).
//!
//! Linked dashboards are separate native webviews (`dashboard_remote.rs`, other
//! labels) that browse the web by design: left alone.

use std::sync::Mutex;

use tauri::plugin::{Builder, TauriPlugin};
use tauri::webview::PageLoadEvent;
use tauri::{Manager, Runtime, Url, Webview};
use tauri_plugin_opener::OpenerExt;

const MAIN: &str = "main";

/// The app's own address, from the main window's first load.
static APP_URL: Mutex<Option<Url>> = Mutex::new(None);

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Verdict {
    Allow,
    Block,
    /// Refuse, and open it in the browser or mail app instead.
    OpenOutside,
}

/// The app's own pages: `tauri://localhost` (macOS, Linux),
/// `http(s)://tauri.localhost` (Windows), and the Vite server in `tauri dev`.
pub(crate) fn is_app_url(url: &Url, dev_url: Option<&Url>) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => {
            url.host_str() == Some("tauri.localhost")
                || dev_url.is_some_and(|dev| dev.origin() == url.origin())
        }
        _ => false,
    }
}

/// Frames the app draws itself: attachments, HTML dashboards, srcdoc pages.
fn is_app_frame(url: &Url) -> bool {
    match url.scheme() {
        "asset" | "baalda-view" | "about" | "blob" => true,
        "http" | "https" => matches!(url.host_str(), Some("asset.localhost" | "baalda-view.localhost")),
        _ => false,
    }
}

fn opens_outside(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "mailto")
}

/// What the main webview's navigation handler answers. `main_frame_only`: the
/// platform reports only main-frame navigations (Windows).
pub(crate) fn navigation_verdict(url: &Url, dev_url: Option<&Url>, main_frame_only: bool) -> Verdict {
    if is_app_url(url, dev_url) {
        return Verdict::Allow;
    }
    if main_frame_only {
        // A blank page shows nobody's content, and refusing it could stop a
        // webview that starts there (untestable here).
        if url.scheme() == "about" {
            return Verdict::Allow;
        }
        return if opens_outside(url) && !is_app_frame(url) { Verdict::OpenOutside } else { Verdict::Block };
    }
    if is_app_frame(url) || url.scheme() == "https" {
        return Verdict::Allow;
    }
    // No frame the app shows is plain http, a file or another app's scheme;
    // the packaged CSP refuses such frames too. A mail link opens the mail app.
    if url.scheme() == "mailto" { Verdict::OpenOutside } else { Verdict::Block }
}

/// Whether a main-frame load that has started must be undone.
pub(crate) fn must_return(url: &Url, dev_url: Option<&Url>) -> bool {
    // about:blank cannot show anyone else's page; acting on it could loop at startup.
    !is_app_url(url, dev_url) && url.scheme() != "about"
}

fn dev_url<R: Runtime>(webview: &Webview<R>) -> Option<Url> {
    if tauri::is_dev() {
        webview.app_handle().config().build.dev_url.clone()
    } else {
        None
    }
}

/// Scheme and host only: a full address can carry a token.
fn describe(url: &Url) -> String {
    format!("{}://{}", url.scheme(), url.host_str().unwrap_or(""))
}

fn open_outside<R: Runtime>(webview: &Webview<R>, url: &Url) {
    if !opens_outside(url) || is_app_frame(url) {
        return;
    }
    if let Err(e) = webview.app_handle().opener().open_url(url.as_str(), None::<&str>) {
        log::warn!("[nav-guard] could not open {} outside the app: {e}", describe(url));
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("nav-guard")
        .on_navigation(|webview, url| {
            if webview.label() != MAIN {
                return true;
            }
            let dev = dev_url(webview);
            match navigation_verdict(url, dev.as_ref(), cfg!(windows)) {
                Verdict::Allow => true,
                Verdict::Block => {
                    log::warn!("[nav-guard] refused {}", describe(url));
                    false
                }
                Verdict::OpenOutside => {
                    log::info!("[nav-guard] opened {} outside the app", describe(url));
                    open_outside(webview, url);
                    false
                }
            }
        })
        .on_page_load(|webview, payload| {
            if webview.label() != MAIN || payload.event() != PageLoadEvent::Started {
                return;
            }
            let url = payload.url();
            let dev = dev_url(webview);
            if is_app_url(url, dev.as_ref()) {
                if let Ok(mut app) = APP_URL.lock() {
                    app.get_or_insert_with(|| url.clone());
                }
                return;
            }
            if !must_return(url, dev.as_ref()) {
                return;
            }
            let Some(home) = APP_URL.lock().ok().and_then(|app| app.clone()) else {
                return;
            };
            log::warn!("[nav-guard] main window started loading {}; back to the app", describe(url));
            open_outside(webview, url);
            let view = webview.clone();
            let _ = webview.run_on_main_thread(move || {
                if let Err(e) = view.navigate(home) {
                    log::error!("[nav-guard] could not return to the app: {e}");
                }
            });
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn app_pages_are_the_app() {
        let dev = u("http://localhost:1420");
        assert!(is_app_url(&u("tauri://localhost/"), None));
        assert!(is_app_url(&u("http://tauri.localhost/index.html"), None));
        assert!(is_app_url(&u("https://tauri.localhost/"), None));
        assert!(is_app_url(&u("http://localhost:1420/"), Some(&dev)));
        assert!(!is_app_url(&u("http://localhost:1420/"), None), "the Vite address is the app only in tauri dev");
        assert!(!is_app_url(&u("http://localhost:1421/"), Some(&dev)));
        assert!(!is_app_url(&u("tauri://evil.example/"), None));
        assert!(!is_app_url(&u("https://tauri.localhost.evil.example/"), None));
        assert!(!is_app_url(&u("https://example.com/fake-login"), None));
    }

    #[test]
    fn windows_keeps_the_main_frame_on_the_app() {
        assert_eq!(navigation_verdict(&u("http://tauri.localhost/"), None, true), Verdict::Allow);
        assert_eq!(navigation_verdict(&u("https://example.com/fake-login"), None, true), Verdict::OpenOutside);
        assert_eq!(navigation_verdict(&u("http://example.com/"), None, true), Verdict::OpenOutside);
        assert_eq!(navigation_verdict(&u("mailto:a@example.com"), None, true), Verdict::OpenOutside);
        assert_eq!(navigation_verdict(&u("file:///etc/passwd"), None, true), Verdict::Block);
        assert_eq!(navigation_verdict(&u("http://asset.localhost/x.png"), None, true), Verdict::Block);
        assert_eq!(navigation_verdict(&u("data:text/html,hi"), None, true), Verdict::Block);
        assert_eq!(navigation_verdict(&u("about:blank"), None, true), Verdict::Allow);
    }

    #[test]
    fn mac_and_linux_let_the_app_s_frames_load() {
        for frame in [
            "https://example.com/report.pdf",
            "asset://localhost/%2FUsers%2Fa%2Fb.pdf",
            "baalda-view://localhost/dash.html",
            "about:srcdoc",
            "about:blank",
            "blob:tauri://localhost/1234",
        ] {
            assert_eq!(navigation_verdict(&u(frame), None, false), Verdict::Allow, "{frame}");
        }
        assert_eq!(navigation_verdict(&u("http://example.com/"), None, false), Verdict::Block);
        assert_eq!(navigation_verdict(&u("file:///etc/passwd"), None, false), Verdict::Block);
        assert_eq!(navigation_verdict(&u("baalda://open/note/a/b"), None, false), Verdict::Block);
        assert_eq!(navigation_verdict(&u("mailto:a@example.com"), None, false), Verdict::OpenOutside);
    }

    #[test]
    fn a_main_frame_that_left_goes_back() {
        assert!(must_return(&u("https://example.com/fake-login"), None));
        assert!(must_return(&u("http://localhost:1420/"), None));
        assert!(must_return(&u("data:text/html,hi"), None));
        assert!(!must_return(&u("tauri://localhost/"), None));
        assert!(!must_return(&u("about:blank"), None));
    }
}
