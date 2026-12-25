//! Write-only native clipboard, always on the MAIN thread.
//!
//! `NSPasteboard` is not thread-safe. WebKit writes it on the main thread (every
//! copy event's `clipboardData`), while `tauri-plugin-clipboard-manager` runs its
//! async commands on a tokio worker. A rich note copy does both back to back, and
//! the two writes racing inside AppKit crashed the app (SIGSEGV in
//! `_NSPasteboardDeclareTypes`, 0.1.68). Hopping onto the main thread serialises
//! our write with WebKit's.
//!
//! One `arboard::Clipboard` lives for the whole process: on Linux the selection
//! is served by that instance, so dropping it after each write would lose the
//! contents. It is only ever touched from the main thread.

use crate::error::{AppError, AppResult};
use std::sync::Mutex;
use tauri::AppHandle;

#[derive(Default)]
struct Board {
    clipboard: Option<arboard::Clipboard>,
    /// sha256 of the last secret written here, until it is cleared: the only
    /// text the app may take off the clipboard again.
    secret: Option<String>,
}

#[derive(Default)]
pub struct ClipboardState(Mutex<Board>);

fn opened(board: &mut Board) -> AppResult<&mut arboard::Clipboard> {
    if board.clipboard.is_none() {
        board.clipboard = Some(arboard::Clipboard::new().map_err(|e| AppError(e.to_string()))?);
    }
    Ok(board.clipboard.as_mut().expect("clipboard initialised above"))
}

fn write(state: &ClipboardState, text: &str, html: Option<&str>) -> AppResult<()> {
    let mut board = state.0.lock().unwrap_or_else(|e| e.into_inner());
    let clipboard = opened(&mut board)?;
    match html {
        Some(html) => clipboard.set_html(html, Some(text)),
        None => clipboard.set_text(text),
    }
    .map_err(|e| AppError(e.to_string()))
}

/// Asks the system to keep what is written out of clipboard histories (and, on
/// Windows, off the person's other computers).
fn out_of_histories(set: arboard::Set<'_>) -> arboard::Set<'_> {
    #[cfg(target_os = "macos")]
    {
        use arboard::SetExtApple;
        set.exclude_from_history()
    }
    #[cfg(target_os = "windows")]
    {
        use arboard::SetExtWindows;
        set.exclude_from_monitoring()
            .exclude_from_cloud()
            .exclude_from_history()
    }
    #[cfg(target_os = "linux")]
    {
        use arboard::SetExtLinux;
        set.exclude_from_history()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    set
}

fn write_secret(state: &ClipboardState, text: &str) -> AppResult<()> {
    let mut board = state.0.lock().unwrap_or_else(|e| e.into_inner());
    out_of_histories(opened(&mut board)?.set())
        .text(text)
        .map_err(|e| AppError(e.to_string()))?;
    board.secret = Some(crate::notefile::sha256_hex(text));
    Ok(())
}

fn clear_secret(state: &ClipboardState) -> AppResult<bool> {
    let mut board = state.0.lock().unwrap_or_else(|e| e.into_inner());
    let Some(secret) = board.secret.take() else {
        return Ok(false);
    };
    let clipboard = opened(&mut board)?;
    // Not text (an image, a file, empty): someone copied something else since.
    let Ok(current) = clipboard.get_text() else {
        return Ok(false);
    };
    if crate::notefile::sha256_hex(&current) != secret {
        return Ok(false);
    }
    clipboard.clear().map_err(|e| AppError(e.to_string()))?;
    Ok(true)
}

async fn on_main<T: Send + 'static>(
    app: AppHandle,
    work: impl FnOnce(&ClipboardState) -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    use tauri::Manager;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let state = handle.state::<ClipboardState>();
        let _ = tx.send(work(&state));
    })
    .map_err(|e| AppError(e.to_string()))?;
    rx.await
        .map_err(|_| AppError("clipboard work was dropped".into()))?
}

/// Put `text` (and optionally `html`, with `text` as its plain alternative) on
/// the system clipboard. There is deliberately no read command.
#[tauri::command]
pub async fn clipboard_write(app: AppHandle, text: String, html: Option<String>) -> AppResult<()> {
    on_main(app, move |state| write(state, &text, html.as_deref())).await
}

/// Put a secret (a token, a vault key's words) on the clipboard, out of its
/// histories, and remember its hash for `clipboard_clear_secret`.
#[tauri::command]
pub async fn clipboard_write_secret(app: AppHandle, text: String) -> AppResult<()> {
    on_main(app, move |state| write_secret(state, &text)).await
}

/// The timed wipe after copying a secret: clears the clipboard only while it
/// still holds what `clipboard_write_secret` put there last. The page names
/// nothing, so it cannot ask what the clipboard holds.
#[tauri::command]
pub async fn clipboard_clear_secret(app: AppHandle) -> AppResult<bool> {
    on_main(app, clear_secret).await
}
