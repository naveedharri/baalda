// SPDX-License-Identifier: Apache-2.0
import { StartVideoHost, WatchVideoButton } from "./StartVideo";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence } from "motion/react";
import { rememberOnboardingSeen, useStore } from "../../store";
import { copyText } from "../../lib/clipboard";
import { toast } from "../../lib/toast";
import type { TreeNode, VaultEpoch } from "../../lib/ipc";
import { vaultIsEmpty, writeStarterNotes } from "../../lib/vault/seed";
import { useAiSetupUrl } from "../../lib/aiSetupUrl";
import { personalizePrompt, removeTemplate, setupPrompt, VAULT_TEMPLATES, writeTemplate, type VaultTemplate } from "../../lib/vault/templates";
import { startGettingStarted } from "./GettingStarted";
import { clearStartDone, markStartDone, requestGuidesSettingAfterAuth } from "../../lib/gettingStarted";
import { StepCard, StepHead } from "./StepCard";
import { ArrowRight, BrainCircuitIcon, CheckMark, CopyIcon, ScratchIcon, TEMPLATE_ICONS, TemplateIcon } from "./icons";
import claudeLogo from "../../assets/agents/claude-color.svg";
import codexLogo from "../../assets/agents/codex.svg";
import cursorLogo from "../../assets/agents/cursor.svg";

// Where the start pop-up can open.
export type StartStep = "choose" | "ai" | "template";

/** What a start choice that failed part-way left in a vault: the same choice
 *  may finish there, since its writes only add missing files. */
let leftover: { epoch: VaultEpoch; key: string; shape: string } | null = null;
const treeShape = (tree: TreeNode | null | undefined): string => {
  const out: string[] = [];
  const walk = (n: TreeNode) => {
    for (const c of n.children ?? []) {
      out.push(`${c.isDir ? "d" : "f"}:${c.path}`);
      if (c.isDir) walk(c);
    }
  };
  if (tree) walk(tree);
  return out.sort().join("\n");
};

/** Run a start choice against the open vault, then open the note it returns.
 *  `key` names the choice, so a retry after a part-way failure can finish it. */
export async function applyStart(
  write: (epoch: VaultEpoch | undefined) => Promise<string | null>,
  key = "starters",
  opts: { stay?: boolean } = {},
): Promise<string | null> {
  const vault = useStore.getState().vault;
  if (!vault) return null;
  // Templates and starter notes are for an empty vault. An AI, sync or another
  // app may have written here since the pop-up opened: never write over that.
  await useStore.getState().refreshTree();
  const now = useStore.getState();
  if (now.vault?.epoch !== vault.epoch) return null;
  const ours = leftover && leftover.epoch === vault.epoch && leftover.key === key && leftover.shape === treeShape(now.tree);
  if (now.tree && !vaultIsEmpty(now.tree) && !ours) {
    throw new Error("This vault already has something in it, so nothing was added.");
  }
  let notePath: string | null;
  try {
    notePath = await write(vault.epoch);
  } catch (e) {
    await noteLeftover(vault.epoch, key);
    throw e;
  }
  if (!notePath) {
    await noteLeftover(vault.epoch, key);
    throw new Error("Couldn't write the notes. Check that you can save files in this vault's folder.");
  }
  leftover = null;
  // A way was chosen here: this vault never asks again, even emptied later.
  markStartDone(vault.path);
  await now.refreshTree();
  await now.refreshTitles();
  // A template's pop-up stays for its last step (a prompt to make it theirs).
  if (opts.stay) return notePath;
  now.setStartChoice(false);
  await now.openNoteByPath(notePath);
  startGettingStarted();
  return notePath;
}

async function noteLeftover(epoch: VaultEpoch, key: string): Promise<void> {
  await useStore.getState().refreshTree().catch(() => {});
  const st = useStore.getState();
  leftover = st.vault?.epoch === epoch ? { epoch, key, shape: treeShape(st.tree) } : null;
}

// One pop-up for the whole app. Opening it from an empty vault picks the step
// it starts on; a vault just created starts on the choice.
let nextStep: StartStep = "choose";
let openedFromEmpty = false;
let openedAgain = false;
// The vault opening the pop-up last showed over: an empty new vault asks again
// at most once per opening, never right after Back or a close.
let shownForEpoch: VaultEpoch | undefined;
/** Has the start pop-up already shown since this vault opened? */
export function startShownFor(epoch: VaultEpoch | undefined): boolean {
  return epoch !== undefined && shownForEpoch === epoch;
}
/** A new vault that never got a way to start (the app was quit while the
 *  pop-up showed) asks again when it opens empty. The same pop-up, except that
 *  Back only closes the vault: it was not made just now. */
export function openStartAgain(): void {
  nextStep = "choose";
  openedFromEmpty = false;
  openedAgain = true;
  useStore.getState().setStartChoice(true);
}
/** Open the start pop-up on a step (the empty vault's cards use this). */
export function openStart(step: StartStep): void {
  nextStep = step;
  openedFromEmpty = true;
  useStore.getState().setStartChoice(true);
}

/**
 * "How do you want to start?" Right after a new vault is created it pops up
 * over the app; the same three ways show in an empty vault (`EmptyVaultStart`).
 */
export function StartScreen() {
  const open = useStore((s) => s.startChoice);
  // Taken in the same render the pop-up opens in (not an effect after it), so
  // it is on screen in the very frame its vault is.
  const [ctx, setCtx] = useState<{ initial: StartStep; fromEmpty: boolean; again: boolean } | null>(null);
  if (open && !ctx) {
    shownForEpoch = useStore.getState().vault?.epoch;
    setCtx({ initial: nextStep, fromEmpty: openedFromEmpty, again: openedAgain });
    nextStep = "choose";
    openedFromEmpty = false;
    openedAgain = false;
  } else if (!open && ctx) {
    setCtx(null);
  }
  return (
    <>
    <StartVideoHost />
    <AnimatePresence>
      {open && ctx && (
        <StartModal
          key="start"
          initial={ctx.initial}
          fromEmpty={ctx.fromEmpty}
          again={ctx.again}
          onDone={() => {
            // Gone through: recorded for the account (nothing reads it to hide
            // the pop-up: every new vault asks).
            rememberOnboardingSeen();
            useStore.getState().setStartChoice(false);
          }}
        />
      )}
    </AnimatePresence>
    </>
  );
}

// Step 1 picks a way: an AI app on this computer, a template or starter notes.
// Step 2 is that way's own screen; starter notes need none.
// A template has a third: a prompt to make it theirs with an AI, which nothing
// waits for.
type Screen = "choose" | "template" | "personalize" | "copy";
const ORDER: Record<Screen, number> = { choose: 0, template: 1, personalize: 2, copy: 1 };

function StartModal({ initial, fromEmpty, again = false, onDone }: { initial: StartStep; fromEmpty: boolean; again?: boolean; onDone: () => void }) {
  const first: Screen = initial === "ai" ? "copy" : initial === "template" ? "template" : "choose";
  const [screen, setScreen] = useState<Screen>(first);
  const prev = useRef(screen);
  const dir = ORDER[screen] >= ORDER[prev.current] ? 1 : -1;
  useEffect(() => {
    prev.current = screen;
  }, [screen]);

  const vault = useStore((s) => s.vault);
  // The pop-up belongs to the vault it opened over. Another vault opening (a
  // link, a membership ending, a missing folder) closes it with nothing done:
  // never starter notes in, or a folder taken from, a vault nobody chose here.
  const openedEpoch = useRef(vault?.epoch);
  useEffect(() => {
    if (vault?.epoch !== openedEpoch.current) useStore.getState().setStartChoice(false);
  }, [vault?.epoch]);
  const name = vault?.name ?? "Your vault";
  const path = vault?.path ?? "";
  const guideUrl = useAiSetupUrl();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The template picked on its step; the button at the bottom right uses it.
  const [picked, setPicked] = useState<VaultTemplate | null>(null);
  const [copied, setCopied] = useState(false);
  // Once a prompt was copied, the first file that appears is the AI reaching
  // the vault. Only on a prompt screen: From scratch writes notes too.
  const [armed, setArmed] = useState(false);
  const build = useAiBuild(armed && screen === "copy");
  const onCopied = () => {
    setCopied(true);
    setArmed(true);
  };

  // The template written, and the note to open once they are done here.
  const [builtNote, setBuiltNote] = useState<string | null>(null);
  const [tplCopied, setTplCopied] = useState(false);
  // A template's prompt went to an AI at least once: unlike `tplCopied` (the
  // tick for the template shown now), a swap never clears it, since that AI
  // still holds this folder's path.
  const [tplGiven, setTplGiven] = useState(false);
  // The template already in the vault, when they went back from its last step.
  const [written, setWritten] = useState<VaultTemplate | null>(null);
  /**
   * Going back from a template's last step to another template or way: take
   * the first one out again, only while the vault holds exactly what it wrote
   * (`removeTemplate`). Anything changed since keeps it, and says so.
   */
  async function undoTemplate(): Promise<boolean> {
    if (!written) return true;
    const st = useStore.getState();
    const v = st.vault;
    if (!v || v.epoch !== openedEpoch.current) return false;
    await st.refreshTree().catch(() => {});
    const present = treeShape(useStore.getState().tree)
      .split("\n")
      .filter(Boolean)
      .map((l) => l.slice(2));
    try {
      await removeTemplate(written, name, present, v.epoch);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
    setWritten(null);
    setBuiltNote(null);
    setTplCopied(false);
    clearStartDone(v.path);
    await st.refreshTree().catch(() => {});
    return true;
  }
  async function start(write: Parameters<typeof applyStart>[0], key?: string, stay = false, tpl: VaultTemplate | null = null) {
    if (useStore.getState().vault?.epoch !== openedEpoch.current) return useStore.getState().setStartChoice(false);
    setBusy(true);
    setError(null);
    try {
      if (!(await undoTemplate())) return;
      const note = await applyStart(write, key, { stay });
      if (stay && note) {
        setBuiltNote(note);
        setWritten(tpl);
        goTo("personalize");
        return;
      }
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  // Back from the first screen of a just-created vault: it is still empty, so
  // take it away again (to the Recycle Bin) and return to the welcome screen.
  // A vault that already syncs, or that has anything in it, is only closed.
  async function leave() {
    const st = useStore.getState();
    const v = st.vault;
    if (!v || v.epoch !== openedEpoch.current) return st.setStartChoice(false);
    // Read it again first: an AI may have just written its first file here.
    await st.refreshTree().catch(() => {});
    const { tree, vault: still } = useStore.getState();
    if (still?.epoch !== v.epoch) return;
    let empty = tree !== null && vaultIsEmpty(tree);
    // Back past a template it added: take that out first, so an untouched new
    // vault still goes away as if nothing was picked.
    // Not once its prompt was copied: an AI may be about to personalize it.
    if (written && !empty && !tplGiven && (await undoTemplate())) {
      const after = useStore.getState().tree;
      empty = after !== null && vaultIsEmpty(after);
    }
    st.setStartChoice(false);
    // Once the prompt was copied an AI may be about to write here: keep the
    // folder (only closed), or the AI recreates one the app has forgotten.
    if (!empty || st.syncEnabled || armed || tplGiven || again) return st.closeLocalVault();
    try {
      await st.deleteLocalVault(v.path);
    } catch (e) {
      // The folder wouldn't go (something else has it open). The vault is
      // closed either way and stays in the recent list.
      console.warn("[start] couldn't remove the empty vault", e);
    }
  }

  const goTo = (to: Screen) => {
    setError(null);
    setScreen(to);
  };

  // A new vault's pop-up can't be closed while the vault is empty: a way has to
  // be picked (decided 2026-12-19; Back still takes the empty vault away). Once
  // something is in it (an AI writing, files dragged in) none of the ways can
  // write there any more, so it closes into the vault. Opened from the empty
  // vault's own cards it always closes: those cards stay there to pick from.
  const filled = useStore((s) => s.tree !== null && !vaultIsEmpty(s.tree));
  const closable = fromEmpty || filled;
  function dismiss() {
    if (busy) return;
    // The template is in: closing its last step is "Open my vault".
    if (screen === "personalize") return void openTemplateVault();
    const here = useStore.getState().vault?.epoch === openedEpoch.current;
    // A new vault closed into, or one an AI builds: it has started.
    if (here && (build.reached || !fromEmpty)) {
      if (path) markStartDone(path);
      startGettingStarted(build.reached ? { ai: true } : undefined);
    }
    onDone();
  }
  async function openTemplateVault() {
    const here = useStore.getState().vault?.epoch === openedEpoch.current;
    onDone();
    if (!here) return;
    if (builtNote) await useStore.getState().openNoteByPath(builtNote);
    startGettingStarted();
  }
  // "Turn this off": straight to its switch (Account Settings → Appearance →
  // Help when making a vault). The pop-up goes first, since it sits over every
  // settings window; the empty vault keeps its start cards if they leave it on.
  // Signed out there is no Account Settings: sign-in opens first, then it
  // takes them on to the switch (decided 2026-12-19).
  function openGuidesSetting() {
    if (busy) return;
    onDone();
    const st = useStore.getState();
    if (st.session) return st.requestAccountSettings("appearance");
    requestGuidesSettingAfterAuth(true);
    st.setAuthPrompt("sign-in");
  }
  // Opened from an empty vault, its first screen has nothing behind it.
  const canBack = !(fromEmpty && screen === first);

  const nextFor: Record<Screen, { label: string; run: () => void; off?: boolean; busy?: boolean } | null> = {
    // Choosing a way to start is the click itself.
    choose: null,
    // Pick one, then use it.
    template: {
      label: busy ? "Adding…" : "Use this template",
      off: !picked,
      busy,
      run: () => {
        if (!picked) return;
        // The same one, already in the vault: straight on to its last step.
        if (written?.id === picked.id) return goTo("personalize");
        void start((epoch) => writeTemplate(picked, name, epoch), `template:${picked.title}`, true, picked);
      },
    },
    // Copying is up to them: the vault is ready either way.
    personalize: { label: "Open my vault", run: () => void openTemplateVault() },
    // Once the AI has started writing, the last step is ticked and Continue is the only way on.
    copy: {
      label: "Continue",
      off: !build.reached,
      run: () => {
        if (path) markStartDone(path);
        void openBuilt(onDone);
      },
    },
  };

  return createPortal(
    <StepCard
      labelledBy="st-title"
      // A new vault opens with it: already there, no fade over its page.
      instant={!fromEmpty}
      paneKey={screen}
      dir={dir}
      step={ORDER[screen] + 1}
      total={screen === "template" || screen === "personalize" ? 3 : 2}
      // The template is written by then: nothing to go back to.
      back={
        canBack && !(screen === "copy" && build.reached)
          ? { label: "Back", run: () => (screen === "choose" ? void leave() : goTo(screen === "personalize" ? "template" : "choose")) }
          : null
      }
      next={nextFor[screen]}
      aside={screen === "choose" ? { label: "Turn this off?", title: "Stop asking this when you make a vault", run: openGuidesSetting } : null}
      onClose={closable ? dismiss : undefined}
      closeLabel={fromEmpty ? "Close" : "Close and open my vault"}
      onEscape={closable ? dismiss : undefined}
      busy={busy}
      pane={
        <>
          {screen === "choose" && (
            <>
              <div className="st-head-row">
                <StepHead id="st-title" title="How do you want to start?" sub="Pick one. You can change everything later." />
                <WatchVideoButton />
              </div>
              <div className="st-ways">
                <Way
                  onPick={() => {
                    setBusy(true);
                    void undoTemplate()
                      .then((ok) => ok && goTo("copy"))
                      .finally(() => setBusy(false));
                  }}
                  disabled={busy}
                  icon={<span className="st-opt-icon ob-tile-green"><BrainCircuitIcon size={22} /></span>}
                  title="With your AI"
                  pill="Recommended"
                  action="Set up with AI"
                  main
                  text="Your AI asks about your work, then builds the vault for you."
                  points={["Folders made for your work", "Claude Code, Codex or Cursor", "Or the Claude desktop app"]}
                />
                <Way
                  onPick={() => goTo("template")}
                  disabled={busy}
                  icon={<span className="st-opt-icon ob-tile-amber"><TemplateIcon /></span>}
                  title="From a template"
                  text="Pick a ready-made setup for your kind of work."
                  points={["8 setups to choose from", "Folders with a note in each", "Ready right away"]}
                  action="Choose a template"
                />
                <Way
                  onPick={() => void start(writeStarterNotes)}
                  disabled={busy}
                  icon={<span className="st-opt-icon ob-tile-blue"><ScratchIcon /></span>}
                  title="With starter notes"
                  text="Short notes that show how Baalda works."
                  points={["How Baalda works", "Keyboard shortcuts", "Working with AI and teams"]}
                  action="Add starter notes"
                />
              </div>
              {error && <p className="st-error" role="alert">{error}</p>}
            </>
          )}

          {screen === "template" && (
            <>
              <StepHead id="st-title" title="Pick a template" sub="You get its folders and a starting note in each. Rename anything later." />
              <TemplatePicker picked={picked} onPick={setPicked} disabled={busy} />
              {error && <p className="st-error" role="alert">{error}</p>}
            </>
          )}

          {screen === "personalize" && (
            <>
              <StepHead
                id="st-title"
                title={`Personalize your ${written?.title ?? picked?.title ?? ""} template`}
                pill="Optional"
                sub="Your vault is ready to use now. If you like, your AI can personalize it for your work: it asks a few questions, then fills in the notes."
              />
              <ol className="st-progress st-guide st-tpl-steps">
                <li className={`is-open is-${tplCopied ? "done" : "now"}`}>
                  <div className="st-guide-head is-static">
                    <span className="st-progress-dot" aria-hidden="true">
                      {tplCopied ? <CheckMark size={10} /> : <span className="st-progress-num">1</span>}
                    </span>
                    <span className="st-progress-words">
                      <span className="st-progress-label">Copy the prompt</span>
                      <span className="st-progress-sub">It tells your AI which vault and template to use.</span>
                    </span>
                  </div>
                  <div className="st-guide-help">
                    <PromptField
                      prompt={personalizePrompt(path, picked?.title ?? "", guideUrl)}
                      copied={tplCopied}
                      onCopied={() => {
                        setTplCopied(true);
                        setTplGiven(true);
                      }}
                    />
                  </div>
                </li>
                <li className={`is-open is-${tplCopied ? "now" : "todo"}`}>
                  <div className="st-guide-head is-static">
                    <span className="st-progress-dot" aria-hidden="true">
                      <span className="st-progress-num">2</span>
                    </span>
                    <span className="st-progress-words">
                      <span className="st-progress-label">
                        Paste it into your AI app
                        <span className="st-logos" aria-hidden="true">
                          <img src={claudeLogo} alt="" draggable={false} />
                          <img className="is-mono" src={codexLogo} alt="" draggable={false} />
                          <img className="is-mono" src={cursorLogo} alt="" draggable={false} />
                        </span>
                      </span>
                      <span className="st-progress-sub">
                        A new chat in the Claude app (Cowork or Code), Codex or Cursor. Answer its questions: it changes the notes itself, and you see them here.
                      </span>
                    </span>
                  </div>
                </li>
              </ol>
            </>
          )}

          {screen === "copy" && (
            <>
              <StepHead id="st-title" title="Set up with your AI" sub="Your AI asks about your work, then builds the vault for you." />
              <AiSteps
                copied={copied}
                build={build}
                prompt={<PromptField prompt={setupPrompt(path, guideUrl)} copied={copied} onCopied={onCopied} />}
                paste={
                  <>
                    Paste it into your AI app
                    <span className="st-logos" aria-hidden="true">
                      <img src={claudeLogo} alt="" draggable={false} />
                      <img className="is-mono" src={codexLogo} alt="" draggable={false} />
                      <img className="is-mono" src={cursorLogo} alt="" draggable={false} />
                    </span>
                  </>
                }
              />
            </>
          )}
        </>
      }
    />,
    document.body,
  );
}

/** The templates, one picked at a time: a radio group, so arrow keys move too. */
function TemplatePicker({
  picked,
  onPick,
  disabled,
}: {
  picked: VaultTemplate | null;
  onPick: (t: VaultTemplate) => void;
  disabled: boolean;
}) {
  const group = useRef<HTMLDivElement>(null);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const move = { ArrowRight: 1, ArrowDown: 2, ArrowLeft: -1, ArrowUp: -2 }[e.key];
    if (!move) return;
    const radios = [...(group.current?.querySelectorAll<HTMLButtonElement>("[role=radio]") ?? [])];
    const from = radios.indexOf(document.activeElement as HTMLButtonElement);
    const to = from + move;
    if (from < 0 || !radios[to]) return;
    e.preventDefault();
    radios[to].focus();
    onPick(VAULT_TEMPLATES[to]);
  };
  return (
    <div ref={group} className="st-tpls" role="radiogroup" aria-labelledby="st-title" onKeyDown={onKeyDown}>
      {VAULT_TEMPLATES.map((t, i) => {
        const ic = TEMPLATE_ICONS[t.id];
        const on = picked?.id === t.id;
        return (
          <button
            key={t.id}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on || (!picked && i === 0) ? 0 : -1}
            className={`st-tpl${on ? " is-on" : ""}`}
            onClick={() => onPick(t)}
            disabled={disabled}
            title={t.folders.map((f) => f.name).join(" · ")}
          >
            {ic && (
              <span className="st-tpl-icon" style={{ background: ic.bg, color: ic.fg }}>
                {ic.icon}
              </span>
            )}
            <span className="st-tpl-words">
              <b>{t.title}</b>
              <span className="st-tpl-blurb">{t.blurb}</span>
            </span>
            <span className="st-tpl-mark" aria-hidden="true">
              {on && <CheckMark size={11} />}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** One way to start. The whole card is the button; the one drawn inside it
 *  shows that it can be clicked before anyone hovers. */
function Way({
  onPick,
  disabled,
  icon,
  title,
  pill,
  text,
  points,
  action,
  main = false,
}: {
  onPick: () => void;
  disabled: boolean;
  icon: ReactNode;
  title: string;
  pill?: string;
  text: string;
  points?: string[];
  /** The words on the button drawn inside the card. */
  action: string;
  /** The recommended way: its button is the filled one. */
  main?: boolean;
}) {
  return (
    <button type="button" className="st-way" onClick={onPick} disabled={disabled}>
      <span className="st-way-top">
        {icon}
        {pill && <span className="ob-pill">{pill}</span>}
      </span>
      <span className="st-opt-title">{title}</span>
      <span className="st-opt-text">{text}</span>
      {points && (
        <span className="st-way-points">
          {points.map((p) => (
            <span key={p}>
              <CheckMark />
              {p}
            </span>
          ))}
        </span>
      )}
      <span className={`st-way-btn${main ? " is-main" : ""}`}>
        {action}
        <ArrowRight size={14} />
      </span>
    </button>
  );
}

/** The prompt on one line with its Copy button, like a link you share. It can
 *  always be copied again. */
function PromptField({ prompt, copied, onCopied }: { prompt: string; copied: boolean; onCopied: () => void }) {
  const [flash, setFlash] = useState(false);
  const copy = async () => {
    await copyText(prompt);
    onCopied();
    setFlash(true);
    setTimeout(() => setFlash(false), 1600);
  };
  return (
    <div className="st-field">
      <span title={prompt}>{prompt}</span>
      <button
        type="button"
        className={`ad-primary st-copy${flash ? " is-done" : copied ? " is-again" : ""}`}
        onClick={() => void copy()}
      >
        {flash ? <CheckMark size={14} /> : <CopyIcon />}
        {flash ? "Copied" : copied ? "Copy again" : "Copy"}
      </button>
    </div>
  );
}

type Build = { reached: boolean; notes: number };

/**
 * What the AI has really done, not a guess: it has
 * reached the vault once its first file appears, and the count is the notes
 * written since. Copying the prompt proves nothing, so it ticks nothing else.
 */
function useAiBuild(on: boolean): Build {
  const files = useStore((s) => (s.tree?.children ?? []).length);
  const notes = useStore((s) => s.titles.length);
  // Counted from when the prompt was copied, so only what appears after counts.
  const [base, setBase] = useState<{ files: number; notes: number } | null>(null);
  useEffect(() => {
    if (on && base === null) setBase({ files, notes });
  }, [on, base, files, notes]);
  const reached = on && base !== null && files > base.files;
  // The tree updates as files land; keep the note count in step with it.
  useEffect(() => {
    if (reached) void useStore.getState().refreshTitles();
  }, [reached, files]);
  return { reached, notes: reached && base ? Math.max(notes - base.notes, 1) : 0 };
}

/** Leave the pop-up for the vault the AI is building; it keeps writing. */
async function openBuilt(close: () => void) {
  const st = useStore.getState();
  await st.refreshTitles();
  const titles = useStore.getState().titles;
  const first = (titles.find((x) => x.path === "AGENTS.md") ?? titles[0])?.path ?? null;
  close();
  startGettingStarted({ ai: true });
  if (first) await useStore.getState().openNoteByPath(first);
  toast("Your AI is still building this vault. New notes appear as it writes them.", "neutral");
}

/** What each step means, in plain words, for someone who has never used an AI app this way. */
const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent || "");
const STEP_HELP: Record<string, ReactNode> = {
  copy: (
    <>
      <p>Press <b>Copy</b>, then paste it into your AI app in the next step.</p>
    </>
  ),
  paste: (
    <>
      <ol className="st-help-steps">
        <li>Start a new chat in the <b>Claude</b> app (<b>Cowork</b> or <b>Code</b>), <b>Codex</b> or <b>Cursor</b> and paste with <b>{isMac ? "⌘V" : "Ctrl+V"}</b>. Not the website: it can't reach your files.</li>
        <li>Answer its questions until it says it's done. It makes the folders and notes itself, and Baalda sees them by itself. There is nothing to save or move.</li>
      </ol>
    </>
  ),
};

/** Prompts to try once the vault is set up: they work in any vault. */
export const EXAMPLE_PROMPTS = [
  "Look through my Baalda vault and tell me what is on my plate today.",
  "Save these meeting notes in the right place in my Baalda vault: ",
  "Find everything in my Baalda vault about this topic and sum it up: ",
] as const;

/** How to come back to the vault tomorrow, and a first prompt to try. */
function DailyHelp({ onCopied }: { onCopied: () => void }) {
  return (
    <>
      <p>Next time, start your AI in this vault's folder. Then try one of these:</p>
      <div className="st-examples">
        {EXAMPLE_PROMPTS.map((p) => (
          <ExamplePrompt key={p} prompt={p} onCopied={onCopied} />
        ))}
      </div>
    </>
  );
}

function ExamplePrompt({ prompt, onCopied }: { prompt: string; onCopied: () => void }) {
  const [flash, setFlash] = useState(false);
  const copy = async () => {
    await copyText(prompt);
    onCopied();
    setFlash(true);
    setTimeout(() => setFlash(false), 1600);
  };
  return (
    <div className="st-field st-example">
      <span title={prompt}>{prompt}</span>
      <button type="button" className={`ad-primary st-copy${flash ? " is-done" : " is-again"}`} onClick={() => void copy()}>
        {flash ? <CheckMark size={14} /> : <CopyIcon />}
        {flash ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

/** Three numbered steps, each ticked only when it has really happened. Each
 *  opens to say how; the last one says how to use the vault from then on. */
function AiSteps({ copied, build, paste, prompt }: { copied: boolean; build: Build; paste: ReactNode; prompt: ReactNode }) {
  const [tried, setTried] = useState(false);
  const notesSoFar = `${build.notes} ${build.notes === 1 ? "note" : "notes"} so far`;
  const steps: { key: string; label: ReactNode; state: "done" | "now" | "todo"; sub?: string }[] = [
    { key: "copy", label: "Copy the prompt", state: copied || build.reached ? "done" : "now", sub: "It tells your AI which vault to use." },
    {
      key: "paste",
      label: paste,
      state: build.reached ? "done" : copied ? "now" : "todo",
      sub: build.reached
        ? `Your AI is building your vault: ${notesSoFar}. It keeps writing after you continue.`
        : copied
          ? "Baalda moves on by itself when your AI starts writing"
          : "Start a new chat and paste it there.",
    },
    {
      key: "use",
      label: "Use it every day",
      // Ticked once a first prompt is copied from it.
      state: tried ? "done" : build.reached ? "now" : "todo",
      sub: "How to come back to your vault, and a first prompt to try.",
    },
  ];
  // The step to do now starts open; a step the person opened stays theirs.
  const current = steps.find((x) => x.state === "now")?.key ?? (build.reached ? "use" : "copy");
  const [chosen, setChosen] = useState<string | null | undefined>(undefined);
  // When the step to do moves on, it opens, whatever was opened or shut before.
  const [chosenFor, setChosenFor] = useState(current);
  if (chosenFor !== current) {
    setChosenFor(current);
    setChosen(undefined);
  }
  const open = chosen === undefined ? current : chosen;
  return (
    <ol className="st-progress st-guide" aria-live="polite">
      {steps.map((x, i) => {
        const isOpen = open === x.key;
        // Only the paste step waits on something (the AI reaching the vault).
        const waiting = x.state === "now" && x.key === "paste";
        return (
          <li key={x.key} className={`is-${x.state}${waiting ? " is-wait" : ""}${isOpen ? " is-open" : ""}`}>
            <button
              type="button"
              className="st-guide-head"
              aria-expanded={isOpen}
              aria-controls={`st-help-${x.key}`}
              onClick={() => setChosen(isOpen ? null : x.key)}
            >
              <span className="st-progress-dot" aria-hidden="true">
                {x.state === "done" ? <CheckMark size={10} /> : <span className="st-progress-num">{i + 1}</span>}
              </span>
              <span className="st-progress-words">
                <span className="st-progress-label">{x.label}</span>
                {x.sub && <span className="st-progress-sub">{x.sub}</span>}
              </span>
              <span className="st-guide-more">{isOpen ? "Hide" : "How?"}</span>
              <svg className="st-guide-chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>
            {isOpen && (
              <div className="st-guide-help" id={`st-help-${x.key}`}>
                {x.key === "use" ? (
                  <DailyHelp onCopied={() => setTried(true)} />
                ) : x.key === "copy" ? (
                  <>
                    {prompt}
                    {STEP_HELP.copy}
                  </>
                ) : (
                  STEP_HELP[x.key]
                )}
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}