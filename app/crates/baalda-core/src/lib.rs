//! Baalda's vault disk layer, shared by the desktop app (`apps/desktop/src-tauri`)
//! and the headless client (`crates/baalda-node`). Nothing here knows about a
//! window: events go out through [`events::EventSink`].

pub mod attachments;
pub mod cmd;
pub mod host;
pub mod error;
pub mod events;
pub mod extract;
pub mod extract_worker;
pub mod index;
pub mod large_files;
pub mod notefile;
pub mod ops;
pub mod parse;
pub mod stats;
pub mod sync_lock;
pub mod sync_rules;
pub mod tree;
pub mod vault;
pub mod watcher;
