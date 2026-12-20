// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useStore } from "../store";
import { useNoticeSlot } from "./useNoticeSlot";
import { Banner } from "./Banner";
import { UpgradeDialog } from "./UpgradeDialog";

export function attachmentNoticeVisible(blocked: boolean, detected: boolean): boolean {
  return blocked && detected;
}

/**
 * Explanation for the attachment mirror's explicit Team refusal ("Not now"
 * hides it until the app starts again).
 * The file remains fully usable from disk; only its cross-device copy is
 * withheld. `showUpgrade` is capability-gated by the server so self-hosts do
 * not get a checkout action they cannot complete.
 */
export function AttachmentLocalOnlyNoticeView({
  show,
  showUpgrade,
  onUpgrade,
  onDismiss,
}: {
  show: boolean;
  showUpgrade: boolean;
  onUpgrade?: () => void;
  /** "Not now": hidden until the app starts again. */
  onDismiss?: () => void;
}) {
  return (
    <Banner
      show={show}
      className="attachment-sync-notice attachment-sync-notice-preview"
      role="status"
      tone="neutral"
    >
      {/* Drawn like the note-limit strip (.rd-notelimit): one card, an info tile,
          a title and one plain line, the shared upgrade button (2026-12-18). */}
      <span className="attachment-sync-copy">
        <strong className="attachment-sync-title">Only on this computer</strong>
        <span className="attachment-sync-body">
          On the Free plan, files you keep beside your notes stay on this computer. Notes, and the pictures and
          files inside them, still reach your team.
        </span>
      </span>
      {showUpgrade && onUpgrade && (
        <button type="button" className="vault-full-card-cta rd-notelimit-cta attachment-sync-cta" onClick={onUpgrade}>
          <span>Get file syncing</span>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </button>
      )}
      {onDismiss && (
        <button type="button" className="vault-full-card-later attachment-sync-later" onClick={onDismiss}>
          Not now
        </button>
      )}
    </Banner>
  );
}

/** "Not now" on the files notice lasts until the app starts again (2026-12-18):
 *  it shows on every standalone file, so a lasting one would nag. */
let dismissedThisSession = false;

export function AttachmentSyncNotice({
  detected = true,
}: {
  /** False/unknown callers keep the notice hidden until a local attachment exists. */
  detected?: boolean;
}) {
  const blocked = useStore((s) => s.attachmentSyncBlocked);
  const billingEnabled = useStore((s) => s.billingConfig?.enabled === true);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [dismissed, setDismissed] = useState(dismissedThisSession);

  // In the editor column it shares the one notice slot; it has a pending
  // choice (Upgrade) or states a lasting fact, so it never fades.
  const visible = useNoticeSlot("attachment-local-only", !dismissed && attachmentNoticeVisible(blocked, detected));
  return (
    <>
      <AttachmentLocalOnlyNoticeView
        show={visible}
        showUpgrade={billingEnabled}
        onUpgrade={() => setUpgradeOpen(true)}
        onDismiss={() => {
          dismissedThisSession = true;
          setDismissed(true);
        }}
      />
      {upgradeOpen && <UpgradeDialog onClose={() => setUpgradeOpen(false)} />}
    </>
  );
}
