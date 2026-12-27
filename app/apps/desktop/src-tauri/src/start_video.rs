// SPDX-License-Identifier: Apache-2.0
//! The start pop-up's video ("Watch video") and a message's video. YouTube's embedded player plays
//! only when the page around it says which website it is on (it shows error
//! 153 otherwise), and the app's own page is not a website. So the player gets
//! a native view of its own, like the linked dashboards (`dashboard_remote.rs`):
//! no Baalda capabilities, one fixed page holding the YouTube player, given
//! baalda.com as its address. The page takes only a YouTube video id from the UI,
//! checked here, never a URL or text.
//! Windows keeps the player in the app's page, whose address is already a web one.
use crate::error::{AppError, AppResult};
use tauri::{Manager, Webview};

const LABEL: &str = "start-video";
#[cfg(any(target_os = "macos", target_os = "linux"))]
const BASE: &str = "https://baalda.com/";

/// The page: the YouTube player with Baalda's own quiet controls over it (only the
/// video until the mouse moves, captions off, the pointer hidden when still).
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn page(video: &str) -> String {
    include_str!("start_video.html").replace("{VIDEO_ID}", video)
}

/// Exactly a YouTube video id: it goes into the page's script as it is.
fn valid_id(video: &str) -> bool {
    video.len() == 11 && video.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[cfg_attr(windows, allow(dead_code))]
/// The page itself, the player and what it loads. Every frame's navigation
/// passes here on macOS, so YouTube's own frames must be let through.
fn allowed(url: &tauri::Url) -> bool {
    if url.as_str() == "about:blank" { return true; }
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() { return false; }
    let host = url.host_str().unwrap_or_default();
    host == "baalda.com"
        || ["youtube-nocookie.com", "youtube.com", "google.com", "googlevideo.com", "ytimg.com", "gstatic.com"]
            .iter()
            .any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

#[cfg_attr(windows, allow(dead_code))]
/// A link the player opens ("Watch on YouTube") goes to the browser.
fn opens_outside(url: &tauri::Url) -> bool {
    url.scheme() == "https"
        && matches!(url.host_str(), Some("www.youtube.com" | "youtube.com" | "youtu.be" | "m.youtube.com"))
}

#[derive(serde::Deserialize)]
pub struct Bounds { x: f64, y: f64, width: f64, height: f64 }
impl Bounds {
    fn validate(&self) -> AppResult<()> {
        if [self.x, self.y, self.width, self.height].iter().any(|v| !v.is_finite())
            || self.width < 1.0 || self.height < 1.0 || self.width > 20000.0 || self.height > 20000.0
            || self.x.abs() > 40000.0 || self.y.abs() > 40000.0 {
            return Err(AppError("Invalid video bounds".into()));
        }
        Ok(())
    }
}

fn authorize(view: &Webview) -> AppResult<()> {
    if view.label() != "main" { return Err(AppError("Only the main webview can show the video".into())); }
    Ok(())
}
fn existing(view: &Webview) -> Option<Webview> {
    view.app_handle().get_webview(LABEL).filter(|v| v.window().label() == view.window().label())
}

/// Whether this computer plays the video in its own view (else in the page).
#[tauri::command]
pub fn start_video_native() -> bool {
    cfg!(any(target_os = "macos", target_os = "linux"))
}

// Async is required by WebView2: child creation must not block the UI thread.
#[tauri::command]
pub async fn show_start_video(webview: Webview, bounds: Bounds, visible: bool, video: String) -> AppResult<()> {
    authorize(&webview)?;
    bounds.validate()?;
    if !valid_id(&video) { return Err(AppError("Invalid video".into())); }
    let rect = tauri::Rect {
        position: tauri::LogicalPosition::new(bounds.x, bounds.y).into(),
        size: tauri::LogicalSize::new(bounds.width, bounds.height).into(),
    };
    if let Some(viewer) = existing(&webview) {
        viewer.set_bounds(rect)?;
        if visible { viewer.show()?; } else { viewer.hide()?; }
        return Ok(());
    }
    if !visible { return Ok(()); }
    mount(&webview, rect, &video)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn mount(webview: &Webview, rect: tauri::Rect, video: &str) -> AppResult<()> {
    use tauri::{webview::WebviewBuilder, WebviewUrl};
    let blank = tauri::Url::parse("about:blank").map_err(|e| AppError(e.to_string()))?;
    let handle = webview.app_handle().clone();
    let viewer = WebviewBuilder::new(LABEL, WebviewUrl::External(blank))
        .on_navigation(allowed)
        .on_new_window(move |url, _| {
            if opens_outside(&url) {
                use tauri_plugin_opener::OpenerExt;
                let _ = handle.opener().open_url(url.as_str(), None::<&str>);
            }
            tauri::webview::NewWindowResponse::Deny
        });
    let html = page(video);
    let viewer = webview.window().add_child(viewer, rect.position, rect.size)?;
    viewer.with_webview(move |pw| {
        #[cfg(target_os = "macos")]
        unsafe {
            use objc2_foundation::{NSString, NSURL};
            use objc2_web_kit::WKWebView;
            let wk: &WKWebView = &*(pw.inner() as *const WKWebView);
            let base = NSURL::URLWithString(&NSString::from_str(BASE));
            let _ = wk.loadHTMLString_baseURL(&NSString::from_str(&html), base.as_deref());
        }
        #[cfg(target_os = "linux")]
        {
            use webkit2gtk::WebViewExt;
            pw.inner().load_html(&html, Some(BASE));
        }
    })?;
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn mount(_webview: &Webview, _rect: tauri::Rect, _video: &str) -> AppResult<()> {
    Err(AppError("The video plays in the page on this computer".into()))
}

#[tauri::command]
pub async fn close_start_video(webview: Webview) -> AppResult<()> {
    authorize(&webview)?;
    if let Some(viewer) = existing(&webview) { viewer.close()?; }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn u(s: &str) -> tauri::Url { tauri::Url::parse(s).unwrap() }

    #[test]
    fn lets_the_player_load_and_nothing_else() {
        assert!(allowed(&u("about:blank")));
        assert!(allowed(&u("https://baalda.com/")));
        assert!(allowed(&u("https://www.youtube-nocookie.com/embed/KI73txuiDCc?autoplay=1")));
        assert!(allowed(&u("https://rr3---sn-x.googlevideo.com/videoplayback")));
        assert!(allowed(&u("https://i.ytimg.com/vi/x/hq.jpg")));
        assert!(!allowed(&u("http://www.youtube.com/")));
        assert!(!allowed(&u("https://evil-youtube.com/")));
        assert!(!allowed(&u("https://youtube.com.evil.test/")));
        assert!(!allowed(&u("https://user:pw@www.youtube.com/")));
        assert!(!allowed(&u("tauri://localhost/")));
        assert!(!allowed(&u("file:///etc/passwd")));
    }

    #[test]
    fn takes_only_a_video_id() {
        assert!(valid_id("KI73txuiDCc"));
        assert!(valid_id("a-b_c-d_e-f"));
        for bad in ["", "short", "KI73txuiDCc1", "KI73txui\"Cc", "https://a.b", "KI73txui</s", "KI73txuiDé"] {
            assert!(!valid_id(bad), "{bad}");
        }
    }

    #[test]
    fn only_youtube_links_open_in_the_browser() {
        assert!(opens_outside(&u("https://www.youtube.com/watch?v=KI73txuiDCc")));
        assert!(opens_outside(&u("https://youtu.be/KI73txuiDCc")));
        assert!(!opens_outside(&u("https://example.com/")));
        assert!(!opens_outside(&u("http://www.youtube.com/watch")));
    }
}
