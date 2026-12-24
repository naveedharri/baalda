// SPDX-License-Identifier: Apache-2.0
import { useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as ipc from "../lib/ipc";
import { useStore } from "../store";
import { effectiveHomeNote } from "../lib/pins";
import { lockBlocksCaller, lockScopesByPath } from "../lib/locks";
import { createDashboardBridge, dashboardUrl, DASHBOARD_PROTOCOL } from "../lib/dashboard/bridge";
import { dashboardHost, outsideOpener, pushDashboardTheme } from "../lib/dashboard/host";
import { allowedVersions, allowVersions, codeFromTheWeb, dashboardReadGate, pageVersion } from "../lib/dashboard/consent";
import { ConfirmDialog } from "./ConfirmDialog";
import { DashboardHeaderActionsContext } from "./DashboardHeaderActions";
import { invoke } from "@tauri-apps/api/core";
import "../styles/dashboard.css";

function snapshotFrame(frame: HTMLIFrameElement | null): Promise<void> {
  const source = frame?.contentWindow;
  if (!source) return Promise.resolve();
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const done = () => { clearTimeout(timer); window.removeEventListener("message", acknowledge); resolve(); };
    const acknowledge = (event: MessageEvent) => {
      if (event.source === source && event.origin === "null" && event.data?.channel === DASHBOARD_PROTOCOL && event.data.event === "snapshotAck" && event.data.id === id) done();
    };
    // A page without the optional SDK has no host-backed state to capture.
    const timer = setTimeout(done, 250);
    window.addEventListener("message", acknowledge);
    source.postMessage({ channel: DASHBOARD_PROTOCOL, event: "beforeReload", id }, "*");
  });
}

/** HTML is a synced note. Its scripts run in a separate opaque-origin frame. */
export function HtmlView({ path }: { path: string }) {
  const active = useStore((s) => !s.activeVirtualTab && s.openNote?.path === path);
  const headerActions = useContext(DashboardHeaderActionsContext);
  const isHome = useStore((s) => effectiveHomeNote(s)?.path === path);
  const vault = useStore((s) => s.vault);
  const titles = useStore((s) => s.titles);
  const locks = useStore((s) => s.locks);
  const tree = useStore((s) => s.tree);
  const lifts = useStore((s) => s.lifts);
  const userId = useStore((s) => s.session?.user.id);
  const syncEnabled = useStore((s) => s.syncEnabled);
  const state = useStore((s) => s.docSyncState);
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const [content, setContent] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [lease, setLease] = useState<string | null>(null);
  /** "Let this page read your notes?" while a read waits for the answer. */
  const [question, setQuestion] = useState<{ answer: (ok: boolean) => void } | null>(null);
  const owner = userId ?? "local";
  const frame = useRef<HTMLIFrameElement>(null);
  /** How often this view's page was handed out when its frame last finished loading. */
  const handedOut = useRef({ lease: "", loads: 0, strayedAt: 0 });
  const host = useRef<HTMLDivElement>(null);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const docId = titles.find((note) => note.path === path)?.id;
  const epoch = vault?.epoch;
  const readOnly = lockBlocksCaller(lockScopesByPath(tree, locks, userId, lifts), path) || ["read-only", "no-access", "deleted"].includes(String(docId ? state[docId] : ""));
  useEffect(() => {
    setLease(null);
    if (epoch == null || mode !== "preview") return;
    if (import.meta.env.MODE === "simulator") { setLease("synthetic-preview"); return; }
    let cancelled = false, granted: string | null = null;
    const release = (value: string) => { void invoke("dashboard_unmount_view", { lease: value, epoch }).catch(() => {}); };
    void invoke<string>("dashboard_mount_view", { path, epoch }).then((value) => {
      if (cancelled) release(value);
      else { granted = value; setLease(value); }
    }).catch((e) => { if (!cancelled) setError(String(e)); });
    return () => { cancelled = true; if (granted) release(granted); };
  }, [path, epoch, mode]);
  useEffect(() => {
    let cancelled = false;
    let loadNumber = 0;
    let loaded: string | null = null;
    setMode("preview"); setDirty(false); setContent(null); setError(null);
    const load = async (changed = false) => {
      const thisLoad = ++loadNumber;
      try {
        const value = await ipc.readNote(path, epoch);
        if (cancelled || thisLoad !== loadNumber || changed && dirtyRef.current) return;
        if (value === loaded) return;
        if (changed) await snapshotFrame(frame.current);
        if (cancelled || thisLoad !== loadNumber || changed && dirtyRef.current) return;
        loaded = value;
        setError(null); setContent(value); setDraft(value); setRevision((old) => old + 1);
      } catch (e) { if (!cancelled) setError(String(e)); }
    };
    void load();
    let unlisten: (() => void) | undefined;
    void ipc.onFileChanged((event) => {
      // `unchanged` compares against the index, which sync writes before the
      // watcher runs. The rendered page can still be older (even empty).
      if (event.path === path && event.kind !== "removed" && !event.gone && !dirtyRef.current) void load(true);
    }).then((fn) => { if (cancelled) fn(); else { unlisten = fn; void load(true); } });
    return () => { cancelled = true; unlisten?.(); };
  }, [path, epoch]);
  useEffect(() => {
    if (!docId || epoch == null || mode !== "preview" || !lease) return;
    let closed = false;
    const waiting: Array<(ok: boolean | null) => void> = [];
    // Reads wait until the person allowed every version of this page that the
    // view loaded (`lib/dashboard/consent.ts`).
    const allowReads = import.meta.env.MODE === "simulator"
      ? async () => {}
      : dashboardReadGate({
          owner,
          docId,
          served: () => invoke<string[]>("dashboard_view_served", { lease, epoch }),
          ask: () => new Promise<boolean | null>((resolve) => {
            if (closed) { resolve(null); return; }
            waiting.push(resolve);
            setQuestion({
              answer: (ok) => {
                setQuestion(null);
                resolve(ok);
                // The page's first reads gave up while it waited: run it again.
                if (ok) setTimeout(() => setRevision((old) => old + 1), 0);
              },
            });
          }),
        });
    const bridge = createDashboardBridge({
      source: () => frame.current?.contentWindow,
      current: () => useStore.getState().vault?.epoch === epoch && useStore.getState().openNote?.path === path,
      methods: dashboardHost(epoch, docId, () => host.current?.focus(), allowReads, outsideOpener(() => document.activeElement === frame.current)),
      reply: (message) => frame.current?.contentWindow?.postMessage(message, "*"),
    });
    const message = (event: MessageEvent) => { void bridge.handle(event); };
    window.addEventListener("message", message);
    const observer = new MutationObserver(() => { if (frame.current) pushDashboardTheme(frame.current); });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style"] });
    return () => {
      closed = true;
      for (const resolve of waiting) resolve(null);
      setQuestion(null);
      bridge.dispose(); observer.disconnect(); window.removeEventListener("message", message);
    };
  }, [docId, epoch, mode, path, revision, syncEnabled, userId, lease, owner]);
  // The frame holds the page Baalda handed out and nothing else. One that went
  // on to a website is brought back to the page, once; a page that keeps
  // leaving is closed. (Its bridge would otherwise answer whatever is there.)
  const frameLoaded = async () => {
    if (frame.current) pushDashboardTheme(frame.current);
    if (import.meta.env.MODE === "simulator" || !lease || epoch == null) return;
    const loads = await invoke<number>("dashboard_view_loads", { lease, epoch }).catch(() => null);
    const last = handedOut.current;
    if (loads === null) return;
    if (last.lease !== lease) { handedOut.current = { lease, loads, strayedAt: 0 }; if (loads > 0) return; }
    else if (loads > last.loads) { last.loads = loads; return; }
    const now = Date.now();
    if (now - handedOut.current.strayedAt < 10_000) {
      setLease(null);
      setError("This page tried to open a website in its place, so it was closed. Open it again to see it.");
      return;
    }
    handedOut.current.strayedAt = now;
    setRevision((old) => old + 1);
  };
  const save = async () => {
    if (readOnly || epoch == null) return;
    try {
      // A change to a page they had allowed, or one they wrote from nothing:
      // this version may read their notes. Somebody else's page they only
      // corrected asks like any other.
      const before = content ?? "";
      const theirs = !before.trim() || (docId ? allowedVersions(owner, docId).includes(await pageVersion(before)) : false);
      await ipc.writeNote(path, draft, epoch);
      if (useStore.getState().vault?.epoch !== epoch) return;
      if (docId && theirs) allowVersions(owner, docId, [await pageVersion(draft)]);
      setContent(draft); setDirty(false); setError(null); setRevision((old) => old + 1);
    } catch (e) { setError(String(e)); }
  };
  if (!vault) return null;
  const url = dashboardUrl(path, vault.epoch, document.documentElement.dataset.platform ?? "other");
  return (
    <div className="html-view dashboard-view" ref={host} tabIndex={-1}>
      {headerActions && active && !isHome && createPortal(<>
          <details className="dashboard-header-menu" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.removeAttribute("open"); }}>
            <summary className="icon-btn" aria-label="Dashboard options" title="Dashboard options" onMouseDown={(event) => event.stopPropagation()}>···</summary>
            <div className="dashboard-header-menu-items">
              <button type="button" onClick={(event) => { setMode(mode === "preview" ? "source" : "preview"); event.currentTarget.closest("details")?.removeAttribute("open"); }}>{mode === "preview" ? "View source" : "View dashboard"}</button>
              {!isHome && <button type="button" onClick={(event) => { window.dispatchEvent(new CustomEvent("baalda:set-home", { detail: { path, scope: "personal" } })); event.currentTarget.closest("details")?.removeAttribute("open"); }}>Set as my home</button>}
            </div>
          </details>
      </>, headerActions)}
      {mode === "source" && <div className="html-toolbar dashboard-toolbar">
        <button type="button" className="ghost-pill sm" onClick={() => setMode("preview")}>Back to dashboard</button>
        <div className="dashboard-toolbar-actions"><button type="button" className="primary sm" disabled={!dirty || readOnly} onClick={() => void save()}>{readOnly ? "View only" : dirty ? "Save" : "Saved"}</button></div>
      </div>}
      {error && <div className="dashboard-error" role="alert">{error}</div>}
      {mode === "preview" ? content === null || lease === null ? <div className="editor-empty">{error ? "Couldn’t load this dashboard." : "Loading…"}</div> : (
        <iframe ref={frame} key={`${path}:${epoch}:${revision}`} className="html-frame" title={path}
          sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
          src={import.meta.env.MODE === "simulator" ? undefined : `${url}?lease=${encodeURIComponent(lease)}&revision=${revision}`}
          srcDoc={import.meta.env.MODE === "simulator" ? content : undefined}
          onLoad={() => void frameLoaded()} />
      ) : <textarea className="html-source" value={draft} readOnly={readOnly} spellCheck={false}
        onChange={(event) => { setDraft(event.target.value); setDirty(event.target.value !== content); }}
        onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") { event.preventDefault(); void save(); } }} />}
      {question && (
        <ConfirmDialog
          title="Let this page read your notes?"
          tone="accent"
          confirmLabel="Allow"
          cancelLabel="Don't allow"
          onConfirm={() => question.answer(true)}
          onCancel={() => question.answer(false)}
        >
          <p>
            This page wants to read the notes you can open. A page can send what it reads outside Baalda, so
            allow it only if you trust the person who made it or last changed it. If the page changes, Baalda
            will ask you again.
          </p>
          {codeFromTheWeb(content ?? "") && (
            <p>
              Part of this page comes from the web each time it opens. Baalda can't see when that part changes.
            </p>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}
