// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { toast } from "../../lib/toast";
import { writeStarterNotes } from "../../lib/vault/seed";
import { ArrowRight, BrainCircuitIcon, ScratchIcon, TemplateIcon } from "./icons";
import { applyStart, openStart } from "./StartScreen";
import { rememberOnboardingSeen } from "../../store";

/**
 * A vault with no notes and no folders shows the same three ways to start as
 * the pop-up after Create vault, in the editor column.
 */
export function EmptyVaultStart() {
  const [busy, setBusy] = useState(false);

  const writeFirst = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await applyStart(writeStarterNotes);
      // A way was chosen: the start pop-up never shows again.
      rememberOnboardingSeen();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ob-empty">
      <h1 className="ob-empty-title">This vault is empty</h1>
      <p className="ob-empty-lede">Pick how to start. You can still write anything yourself.</p>
      <div className="ob-empty-grid">
        <button type="button" className="ob-empty-card" onClick={() => openStart("ai")}>
          <span className="ob-empty-card-head">
            <span className="ob-start-icon ob-tile-green ob-tile-44"><BrainCircuitIcon size={26} /></span>
            <span className="ob-pill">Recommended</span>
          </span>
          <span className="ob-empty-card-title">With your AI</span>
          <span className="ob-empty-card-body">Your AI asks about your work, then builds the vault for you.</span>
          <span className="st-way-btn is-main">Set up with AI<ArrowRight size={14} /></span>
        </button>
        <button type="button" className="ob-empty-card" onClick={() => openStart("template")}>
          <span className="ob-start-icon ob-tile-amber ob-tile-44"><TemplateIcon /></span>
          <span className="ob-empty-card-title">From a template</span>
          <span className="ob-empty-card-body">Pick a ready-made setup for your kind of work.</span>
          <span className="st-way-btn">Choose a template<ArrowRight size={14} /></span>
        </button>
        <button type="button" className="ob-empty-card" onClick={() => void writeFirst()} disabled={busy}>
          <span className="ob-start-icon ob-tile-blue ob-tile-44"><ScratchIcon /></span>
          <span className="ob-empty-card-title">With starter notes</span>
          <span className="ob-empty-card-body">Short notes that show how Baalda works.</span>
          <span className="st-way-btn">Add starter notes<ArrowRight size={14} /></span>
        </button>
      </div>
    </div>
  );
}
