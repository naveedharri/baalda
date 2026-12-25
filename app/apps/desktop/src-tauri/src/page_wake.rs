// SPDX-License-Identifier: Apache-2.0
//! Tell the page again that its window is the active one (macOS).
//!
//! WebKit gives a page mouse moves only while it believes its window is the
//! active one, and learns that from AppKit's "became key" notice. A page that
//! missed one reacts to clicks but to nothing else. `src/lib/pageFocus.ts`
//! asks for this when the window is active and the page says it is not.

use tauri::Webview;

use crate::error::{AppError, AppResult};

#[tauri::command]
pub fn wake_page(webview: Webview) -> AppResult<()> {
    if webview.label() != "main" {
        return Err(AppError("Only the main webview can ask for this".into()));
    }
    #[cfg(target_os = "macos")]
    webview.with_webview(|platform| unsafe {
        use objc2_app_kit::{NSWindow, NSWindowDidBecomeKeyNotification};
        use objc2_foundation::NSNotificationCenter;
        let Some(window) = (platform.ns_window() as *const NSWindow).as_ref() else { return };
        // Only ever repeats what is true: never makes a window active.
        if window.isKeyWindow() {
            NSNotificationCenter::defaultCenter()
                .postNotificationName_object(NSWindowDidBecomeKeyNotification, Some(window));
        }
    })?;
    Ok(())
}
