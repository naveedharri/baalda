// SPDX-License-Identifier: Apache-2.0
//! Hover came back only after a click (macOS).
//!
//! While a window is resized or dragged, AppKit reads the mouse itself: the app
//! sees the press but never the release. A page left with a press it believes is
//! still held (a scrollbar along the window's edge, an embedded frame) gives
//! every mouse move to that part, so nothing else reacts to the mouse until the
//! next click.
//!
//! AppKit sends "mouse moved" only while no button is down. One that arrives
//! with a press still open means the release was lost: it is sent then.

/// Follows the left button; says when a release was lost.
#[derive(Default)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
struct Button {
    down: bool,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl Button {
    fn pressed(&mut self) {
        self.down = true;
    }
    fn released(&mut self) {
        self.down = false;
    }
    /// The mouse moved with no button held: true when a press was still open.
    fn moved(&mut self) -> bool {
        std::mem::take(&mut self.down)
    }
}

/// Watch this app's own mouse events for as long as it runs. Main thread only.
#[cfg(target_os = "macos")]
pub fn install() {
    use block2::RcBlock;
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventType};
    use std::cell::RefCell;
    use std::ptr::NonNull;

    let button = RefCell::new(Button::default());
    let watch = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        // SAFETY: AppKit hands over a live event for the length of the call.
        let e = unsafe { event.as_ref() };
        let lost = {
            let mut b = button.borrow_mut();
            match e.r#type() {
                NSEventType::LeftMouseDown => {
                    b.pressed();
                    false
                }
                NSEventType::LeftMouseUp => {
                    b.released();
                    false
                }
                _ => b.moved(),
            }
        };
        if lost {
            release(e);
        }
        event.as_ptr()
    });
    let mask = NSEventMask::LeftMouseDown | NSEventMask::LeftMouseUp | NSEventMask::MouseMoved;
    // SAFETY: the block returns the event it was given.
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &watch) };
    // Kept for the life of the app.
    std::mem::forget(monitor);
}

/// Send the missing release to every page in the app's windows, from a point
/// outside them, so it can't count as a click on anything.
#[cfg(target_os = "macos")]
fn release(moved: &objc2_app_kit::NSEvent) {
    use objc2::{ClassType, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSEvent, NSEventModifierFlags, NSEventType};
    use objc2_foundation::{NSObjectProtocol, NSPoint};

    let Some(mtm) = MainThreadMarker::new() else { return };
    let mut sent = 0;
    for window in NSApplication::sharedApplication(mtm).windows() {
        let Some(content) = window.contentView() else { continue };
        let Some(up) = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
            NSEventType::LeftMouseUp,
            NSPoint::new(-10.0, -10.0),
            NSEventModifierFlags::empty(),
            moved.timestamp(),
            window.windowNumber(),
            None,
            0,
            1,
            0.0,
        ) else { continue };
        let mut views = vec![content];
        while let Some(view) = views.pop() {
            if view.isKindOfClass(objc2_web_kit::WKWebView::class()) {
                view.mouseUp(&up);
                sent += 1;
            } else {
                views.extend(view.subviews());
            }
        }
    }
    log::info!("[mouse] a release was lost to a window move or resize; sent it to {sent} page(s)");
}

#[cfg(test)]
mod tests {
    use super::Button;

    #[test]
    fn a_normal_click_is_left_alone() {
        let mut b = Button::default();
        assert!(!b.moved());
        b.pressed();
        b.released();
        assert!(!b.moved());
    }

    #[test]
    fn a_lost_release_is_sent_once() {
        let mut b = Button::default();
        b.pressed();
        assert!(b.moved());
        assert!(!b.moved());
        b.pressed();
        b.released();
        assert!(!b.moved());
    }
}
