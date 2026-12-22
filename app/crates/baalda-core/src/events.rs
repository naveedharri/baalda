//! Where the watcher and the text-extraction worker report what they did.
//!
//! The desktop app forwards each event to its window; the headless client hands
//! it to Node. Neither module knows which one it is talking to.

use serde::Serialize;
use std::sync::Arc;

/// Receives one named event with a JSON payload.
pub trait EventSink: Send + Sync + 'static {
    fn emit_json(&self, event: &str, payload: serde_json::Value);
}

pub type Sink = Arc<dyn EventSink>;

/// Serialize `payload` and hand it to the sink. A payload that can't be
/// serialized is dropped with a log line (none of ours can fail).
pub fn emit<T: Serialize>(sink: &Sink, event: &str, payload: T) {
    match serde_json::to_value(payload) {
        Ok(v) => sink.emit_json(event, v),
        Err(e) => log::warn!("[events] could not encode {event}: {e}"),
    }
}

/// A sink that drops everything (tests, one-shot commands).
pub struct NoSink;

impl EventSink for NoSink {
    fn emit_json(&self, _event: &str, _payload: serde_json::Value) {}
}
