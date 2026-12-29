//! Baalda — desktop Rust core (Phase 0).
//! Rust owns all disk I/O; the React UI talks to it through the typed commands
//! registered here and reacts to `files-changed` / `vault-opened` events.

pub use baalda_core::attachments;
pub mod checks;
mod clipboard;
// `pub` so the integration tests can drive the batch appliers
// (`apply_bootstrap_entries`, `materialize_notes`) directly: they are the whole
// policy of the bulk sync path — the eligibility table, the path allowlist —
// and the `#[tauri::command]` wrappers around them are only frame decoding.
pub mod commands;
pub mod dashboard;
mod dashboard_remote;
mod start_video;
mod agent_runner;
pub use baalda_core::error;
pub mod folder_safety;
pub mod host_paths;
pub use baalda_core::extract;
pub use baalda_core::extract_worker;
pub mod import_export;
pub mod import_job;
pub use baalda_core::index;
pub mod keychain;
pub mod text_export;
pub use baalda_core::notefile;
pub mod oauth;
pub use baalda_core::parse;
mod lost_release;
mod nav_guard;
mod page_wake;
mod relaunch;
pub mod skills_sync;
mod state;
pub use baalda_core::stats;
pub use baalda_core::sync_rules;
pub mod trash;
pub use baalda_core::tree;
pub use baalda_core::vault;
pub use baalda_core::watcher;
pub use baalda_core::{events, ops};
#[cfg(windows)]
mod webview_recovery;

use state::AppState;
use tauri::Manager;

/// Forwards the watcher's and the extractor's events to the app's windows.
pub struct TauriSink(pub tauri::AppHandle);

impl TauriSink {
    pub fn shared(app: &tauri::AppHandle) -> events::Sink {
        std::sync::Arc::new(TauriSink(app.clone()))
    }
}

impl events::EventSink for TauriSink {
    fn emit_json(&self, event: &str, payload: serde_json::Value) {
        use tauri::Emitter;
        let _ = self.0.emit(event, payload);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// Open the main window at a size that suits the screen it lands on: about
/// 79% × 88% of the monitor's work area, centered, never smaller than the
/// 1200×800 in `tauri.conf.json` unless the screen itself is, and capped so a
/// 5K display does not get a 4,000-pixel-wide editor. The config's fixed
/// 1200×800 was right for a laptop and opened as a small box in the middle of
/// a 27" display. Logical pixels throughout, so Retina scaling is handled.
#[cfg(desktop)]
fn fit_window_to_screen(win: &tauri::WebviewWindow) {
    let monitor = match win.current_monitor() {
        Ok(Some(m)) => Some(m),
        _ => win.primary_monitor().ok().flatten(),
    };
    let Some(monitor) = monitor else {
        return;
    };
    let scale = monitor.scale_factor();
    if scale <= 0.0 {
        return;
    }
    let area = monitor.work_area();
    let avail_w = area.size.width as f64 / scale;
    let avail_h = area.size.height as f64 / scale;
    let floor_w = 1200.0_f64.min(avail_w);
    let floor_h = 800.0_f64.min(avail_h);
    let w = (avail_w * 0.79).clamp(floor_w, 2000.0_f64.max(floor_w));
    let h = (avail_h * 0.88).clamp(floor_h, 1400.0_f64.max(floor_h));
    if let Err(e) = win.set_size(tauri::LogicalSize::new(w, h)) {
        log::warn!("[window] could not size the window to the screen: {e}");
        return;
    }
    let _ = win.center();
    log::info!("[window] sized to {w:.0}×{h:.0} on a {avail_w:.0}×{avail_h:.0} work area");
}

pub fn run() {
    let builder = tauri::Builder::default();

    // Single-instance FIRST, and only on desktop. Without it, clicking a
    // `baalda://` link on Windows/Linux spawns a SECOND copy of the app with
    // the URL as an argv entry — two windows, two vault locks, one confused
    // user. With it the running instance is handed the URL and the duplicate
    // exits. On macOS the OS already routes links to the running app; the
    // plugin is harmless there and keeps one code path.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        // A second launch (Start menu, dock, a `baalda://` link) exits here
        // and hands over to this copy. Bring this copy's window forward —
        // showing it if it never got revealed — instead of doing nothing:
        // before, a relaunch while the first copy was still starting (or
        // hidden) looked exactly like the app failing to open (#351).
        log::info!("[window] another launch handed over to this one; revealing the window");
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
        } else {
            log::warn!("[window] another launch handed over, but the main window does not exist yet");
        }
    }));

    // The UI's own log. A `console.log` inside a WKWebView goes to the Web
    // Inspector and nowhere else, so anything the React layer measures about
    // itself is invisible to whoever is reading `tauri dev` — which is how two
    // wrong diagnoses of "the sidebar blinks while it syncs" survived as long as
    // they did. The frontend's `@tauri-apps/plugin-log` calls land next to the
    // Rust ones, so both halves of a symptom read as one timeline.
    //
    // Note `targets()`, not `target()`: the latter APPENDS to the plugin's
    // defaults (Stdout + LogDir), so the old `.target(Stdout)` here was really
    // "stdout twice, plus a file" rather than the stdout-only it reads as.
    //
    // Debug: the terminal, which is where a developer already is.
    #[cfg(debug_assertions)]
    let builder = builder.plugin(
        tauri_plugin_log::Builder::new()
            .level(log::LevelFilter::Info)
            .targets([tauri_plugin_log::Target::new(
                tauri_plugin_log::TargetKind::Stdout,
            )])
            .build(),
    );

    // Release: a rotating FILE, because a shipped app's stdout goes nowhere —
    // on Windows there is no console attached at all. Without it, a user whose
    // vault refused to open (#128) had nothing to send us but a screenshot of
    // the dialog, and the errors that matter most are the ones that happen on
    // machines we cannot reproduce.
    //
    //   macOS   ~/Library/Logs/com.baalda.context/baalda.log
    //   Windows %LOCALAPPDATA%\com.baalda.context\logs\baalda.log
    //   Linux   ~/.local/share/com.baalda.context/logs/baalda.log
    //
    // Bounded on purpose: 2 MB per file, KeepOne (the rotated file replaces the
    // previous one), so the app can never cost more than ~4 MB of disk here. At
    // `Info` this is app lifecycle plus every warn/error — including the
    // `io_ctx` failures from error.rs, which log themselves on the way to the
    // UI, so a failed open is in the file whether or not the user reports it.
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(
        tauri_plugin_log::Builder::new()
            .level(log::LevelFilter::Info)
            .max_file_size(2_000_000)
            .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepOne)
            .targets([
                // Kept so `open -a Baalda` / a terminal launch still shows the
                // same lines live; it is a no-op where nothing is attached.
                tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                    file_name: Some("baalda".into()),
                }),
            ])
            .build(),
    );

    builder
        .manage(agent_runner::AgentRunnerState::default())
        // What the person drops on the window is theirs to give (host_paths.rs).
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                window.state::<AppState>().host_paths.chosen(paths);
            }
        })
        .on_webview_event(|webview, event| {
            if let tauri::WebviewEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                webview.state::<AppState>().host_paths.chosen(paths);
            }
        })
        .register_asynchronous_uri_scheme_protocol("baalda-view", dashboard::handle_request)
        .plugin(tauri_plugin_opener::init())
        // Keeps the main window on the app (no address bar: a web page there
        // would look like Baalda).
        .plugin(nav_guard::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_process::init())
        // `baalda://` links. A teammate pastes one into chat; clicking it hands
        // the URL to this app, which resolves it against the *recipient's* own
        // account and access — the link carries ids, never content or a grant.
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            // How far startup got, for a machine we cannot reproduce on (#351):
            // the main window and its webview were built before this runs.
            log::info!(
                "[startup] Baalda {} setting up; main window {}",
                app.package_info().version,
                if app.get_webview_window("main").is_some() { "created" } else { "missing" }
            );
            agent_runner::warm_detection(app.handle());
            #[cfg(target_os = "macos")]
            lost_release::install();
            // Updater is desktop-only; register it here so mobile builds skip it.
            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;
            // Dev/Linux need a runtime registration: on macOS and Windows the
            // scheme comes from the bundle, which `tauri dev` never builds, so
            // without this a link is unopenable in development.
            #[cfg(any(windows, target_os = "linux"))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let _ = app.deep_link().register_all();
            }
            // The window starts hidden (`visible: false` in tauri.conf.json) so
            // nobody watches an empty frame while the bundle parses; the
            // frontend calls show() on its first paint. This is the dead-man's
            // switch: if the webview never gets that far — a JS crash, a broken
            // bundle — the window still appears, with whatever the webview
            // managed to render, instead of the app running invisibly. Tauri v2
            // window methods are callable off the main thread and show() on a
            // visible window is a no-op, so this needs no coordination.
            // A silent update restarted us while another app was in front:
            // hand focus straight back (see `relaunch.rs`).
            relaunch::apply_on_launch(app.handle());
            #[cfg(desktop)]
            if let Some(win) = app.get_webview_window("main") {
                // Windows draws the chrome in React so tabs and app controls
                // share one row. Apply before reveal; macOS/Linux keep their
                // existing window decorations and titlebar behavior.
                #[cfg(windows)]
                win.set_decorations(false)?;
                // A page Windows ended while Baalda sat in the background is
                // brought back instead of leaving a blank window.
                #[cfg(windows)]
                webview_recovery::install(&win);
                // While it is still hidden, so the first frame is already the
                // right size — resizing after reveal would visibly jump.
                fit_window_to_screen(&win);
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(1500));
                    if win.is_visible().unwrap_or(false) {
                        return;
                    }
                    log::warn!(
                        "[window] frontend never revealed the window in 1500ms; showing it anyway"
                    );
                    let _ = win.show();
                    let background =
                        win.app_handle().state::<relaunch::BackgroundLaunch>().get();
                    if !background {
                        let _ = win.set_focus();
                    }
                });
            }
            Ok(())
        })
        .manage(AppState::default())
        .manage(relaunch::BackgroundLaunch::default())
        // Native clipboard (`clipboard_write`): the webview's navigator.clipboard
        // is tied to WebKit's transient user activation, which an await (e.g.
        // minting a share link) outlives — a native call has no such rule.
        .manage(clipboard::ClipboardState::default())
        .invoke_handler(tauri::generate_handler![
            agent_runner::detect_agents,
            agent_runner::run_agent,
            agent_runner::cancel_agent,
            skills_sync::skills_targets,
            skills_sync::skills_scan,
            skills_sync::skills_install,
            skills_sync::skills_remove,
            skills_sync::skills_read_folder,
            skills_sync::skills_read_zip,
            skills_sync::skills_export_zip,
            skills_sync::skills_scan_device,
            skills_sync::skills_read_device_skill_md,
            skills_sync::skills_list_device_skill_files,
            skills_sync::skills_read_device_skill_file,
            dashboard::query_notes,
            dashboard::list_notes_by_tag,
            dashboard::list_notes_by_property,
            dashboard::dashboard_read_note,
            dashboard::dashboard_mount_view,
            dashboard::dashboard_unmount_view,
            dashboard::dashboard_view_loads,
            dashboard_remote::mount_dashboard_link,
            dashboard_remote::update_dashboard_link,
            dashboard_remote::unmount_dashboard_link,
            start_video::start_video_native,
            start_video::show_start_video,
            start_video::close_start_video,
            page_wake::wake_page,
            clipboard::clipboard_write,
            clipboard::clipboard_write_secret,
            clipboard::clipboard_clear_secret,
            relaunch::set_background_relaunch,
            relaunch::launched_in_background,
            commands::pick_vault,
            commands::open_vault,
            commands::get_last_vault,
            commands::clear_last_vault,
            commands::get_recent_vaults,
            commands::remove_recent_vault,
            commands::delete_vault,
            commands::reset_vault_local_copy,
            commands::delete_departed_vault,
            commands::create_vault,
            commands::is_vault,
            commands::list_tree,
            commands::get_sync_rules,
            commands::set_sync_rules,
            commands::read_rules_file,
            commands::write_rules_file,
            commands::excluded_hashes,
            commands::list_children,
            commands::read_note,
            commands::note_exists,
            commands::vault_root_state,
            commands::write_trash_copy,
            commands::copy_to_trash,
            commands::rebind_note_id,
            commands::heal_note_id,
            commands::write_note,
            commands::write_note_if_missing,
            commands::materialize_notes_batch,
            commands::apply_bootstrap_batch,
            commands::create_note,
            commands::create_folder,
            commands::ensure_folder,
            commands::rename_path,
            commands::flush_deferred_links,
            commands::delete_path,
            commands::delete_file,
            commands::delete_files_batch,
            commands::delete_folder_if_empty,
            commands::trash_note,
            commands::search_notes,
            commands::get_file_text,
            commands::list_file_rows,
            commands::get_backlinks,
            commands::graph_edges,
            commands::graph_edges_for,
            commands::get_note_meta,
            commands::resolve_wikilink,
            commands::list_note_titles,
            commands::append_yjs_update,
            commands::load_yjs_state,
            commands::save_yjs_snapshot,
            commands::save_yjs_state_vectors,
            commands::list_yjs_state_vectors,
            commands::prune_yjs_docs,
            commands::clear_yjs_doc,
            commands::get_disk_base,
            commands::set_disk_base,
            commands::list_disk_drift,
            commands::content_evidence,
            commands::swap_note_ids,
            commands::read_binary_file,
            commands::file_stat,
            commands::office_file_viewable,
            commands::is_real_pdf,
            commands::binary_exists,
            commands::write_binary_file,
            commands::write_tree_binary,
            commands::list_attachments,
            commands::list_binaries,
            commands::upload_attachment,
            commands::drop_partial_download,
            commands::fetch_large_piece,
            commands::finish_large_download,
            commands::hash_large_file,
            commands::list_partial_downloads,
            commands::list_transfer_states,
            commands::set_transfer_state,
            commands::vault_free_space,
            commands::download_attachment,
            commands::vault_stats,
            commands::vault_checks,
            commands::empty_trash,
            trash::list_trash_copies,
            trash::read_trash_copy,
            trash::delete_trash_copy,
            commands::rebuild_index,
            commands::read_external_file,
            commands::get_server_url,
            commands::set_server_url,
            commands::get_vaults_root,
            commands::set_vaults_root,
            commands::pick_vaults_root,
            commands::reset_vaults_root,
            commands::pick_folder,
            commands::pick_files,
            commands::pick_file,
            commands::save_file,
            commands::import_paths,
            commands::resume_imports,
            commands::stop_import,
            commands::export_path,
            commands::open_vault_in_root,
            commands::folder_exists,
            commands::peek_vault_stamp,
            commands::list_vaults_root_dirs,
            commands::get_vault_config,
            commands::set_vault_config,
            commands::get_vault_types,
            commands::set_vault_types,
            commands::set_agent_info,
            commands::clear_agent_info_everywhere,
            commands::list_property_keys,
            commands::list_property_values,
            commands::list_tags,
            commands::get_note_ui_state,
            commands::set_note_ui_state,
            commands::get_vault_epoch,
            keychain::keychain_set,
            keychain::keychain_get,
            keychain::keychain_delete,
            keychain::vault_secret_set,
            keychain::vault_secret_get,
            keychain::vault_secret_delete,
            text_export::save_text_file,
            oauth::google_oauth_listen,
            oauth::google_oauth_await,
            oauth::google_oauth_return_to_app,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
