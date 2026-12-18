// SPDX-License-Identifier: Apache-2.0
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence } from "motion/react";
import { rememberOnboardingSeen, useStore } from "../../store";
import { copyText } from "../../lib/clipboard";
import { toast } from "../../lib/toast";
import type { VaultEpoch } from "../../lib/ipc";
import { vaultIsEmpty, writeStarterNotes } from "../../lib/vault/seed";
import { useAiSetupUrl } from "../../lib/aiSetupUrl";
import { setupPrompt, VAULT_TEMPLATES, writeTemplate, type VaultTemplate } from "../../lib/vault/templates";
import { startGettingStarted } from "./GettingStarted";
import { StepCard, StepHead } from "./StepCard";
import { ArrowRight, BrainCircuitIcon, CheckMark, CopyIcon, ScratchIcon, TEMPLATE_ICONS, TemplateIcon } from "./icons";
import claudeLogo from "../../assets/agents/claude-color.svg";
import codexLogo from "../../assets/agents/codex.svg";
import cursorLogo from "../../assets/agents/cursor.svg";

// Where the start pop-up can open.
export type StartStep = "choose" | "ai" | "template";

/** Run a start choice against the open vault, then open the note it returns. */
export async function applyStart(write: (epoch: VaultEpoch | undefined) => Promise<string | null>): Promise<void> {
  const vault = useStore.getState().vault;
  if (!vault) return;
  // Templates and starter notes are for an empty vault. An AI, sync or another
  // app may have written here since the pop-up opened: never write over that.
  await useStore.getState().refreshTree();
  const now = useStore.getState();
  if (now.vault?.epoch !== vault.epoch) return;
  if (now.tree && !vaultIsEmpty(now.tree)) {
    throw new Error("This vault already has something in it, so nothing was added.");
  }
  const notePath = await write(vault.epoch);
  if (!notePath) throw new Error("Couldn't write the notes. Check that you can save files in this vault's folder.");
  await now.refreshTree();
  await now.refreshTitles();
  now.setStartChoice(false);
  await now.openNoteByPath(notePath);
  startGettingStarted();
}

// One pop-up for the whole app. Opening it from an empty vault picks the step
// it starts on; a vault just created starts on the choice.
let nextStep: StartStep = "choose";
let openedFromEmpty = false;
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
  const [ctx, setCtx] = useState<{ initial: StartStep; fromEmpty: boolean } | null>(null);
  useEffect(() => {
    if (!open) {
      setCtx(null);
      return;
    }
    setCtx({ initial: nextStep, fromEmpty: openedFromEmpty });
    nextStep = "choose";
    openedFromEmpty = false;
  }, [open]);
  return (
    <AnimatePresence>
      {open && ctx && (
        <StartModal
          key="start"
          initial={ctx.initial}
          fromEmpty={ctx.fromEmpty}
          onDone={() => {
            // Gone through (a way chosen or the pop-up closed): never shown again.
            rememberOnboardingSeen();
            useStore.getState().setStartChoice(false);
          }}
        />
      )}
    </AnimatePresence>
  );
}

// Step 1 picks a way: an AI app on this computer, a template or starter notes.
// Step 2 is that way's own screen; starter notes need none.
type Screen = "choose" | "template" | "copy";
const ORDER: Record<Screen, number> = { choose: 0, template: 1, copy: 1 };

function StartModal({ initial, fromEmpty, onDone }: { initial: StartStep; fromEmpty: boolean; onDone: () => void }) {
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

  async function start(write: Parameters<typeof applyStart>[0]) {
    if (useStore.getState().vault?.epoch !== openedEpoch.current) return useStore.getState().setStartChoice(false);
    setBusy(true);
    setError(null);
    try {
      await applyStart(write);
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
    const empty = tree !== null && vaultIsEmpty(tree);
    st.setStartChoice(false);
    // Once the prompt was copied an AI may be about to write here: keep the
    // folder (only closed), or the AI recreates one the app has forgotten.
    if (!empty || st.syncEnabled || armed) return st.closeLocalVault();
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

  // Closing the pop-up of a just-created vault is a choice too: it gets the
  // starter notes, never an empty vault with nothing to show. Not once an AI
  // was given the prompt (it is building the vault), and not when opened from
  // the empty vault's own cards, which stay there to pick from.
  const startersOnClose = !fromEmpty && !armed;
  async function dismiss() {
    if (busy) return;
    if (startersOnClose && useStore.getState().vault?.epoch === openedEpoch.current) {
      setBusy(true);
      try {
        await applyStart(writeStarterNotes);
      } catch (e) {
        // Something is in the vault already (an AI, sync): just close.
        console.warn("[start] no starter notes on close", e);
      } finally {
        setBusy(false);
      }
    }
    onDone();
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
      run: () => picked && void start((epoch) => writeTemplate(picked, name, epoch)),
    },
    // Once the AI has started writing, the last step is ticked and Continue is the only way on.
    copy: { label: "Continue", off: !build.reached, run: () => void openBuilt(onDone) },
  };

  return createPortal(
    <StepCard
      labelledBy="st-title"
      paneKey={screen}
      dir={dir}
      step={screen === "choose" ? 1 : 2}
      total={2}
      back={canBack && !(screen === "copy" && build.reached) ? { label: "Back", run: () => (screen === "choose" ? void leave() : goTo("choose")) } : null}
      next={nextFor[screen]}
      onClose={() => void dismiss()}
      closeLabel={startersOnClose ? "Close and add starter notes" : "Close and open my vault"}
      onEscape={() => void dismiss()}
      busy={busy}
      pane={
        <>
          {screen === "choose" && (
            <>
              <StepHead id="st-title" title="How do you want to start?" sub="Pick one. You can change everything later." />
              <div className="st-ways">
                <Way
                  onPick={() => goTo("copy")}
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

          {screen === "copy" && (
            <>
              <StepHead id="st-title" title="Set up with your AI" sub="Copy this prompt into an AI app on this computer." />
              <PromptField prompt={setupPrompt(path, guideUrl)} copied={copied} onCopied={onCopied} />
              <AiSteps
                copied={copied}
                build={build}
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

/** Three steps, each ticked only when it has really happened. */
function AiSteps({ copied, build, paste }: { copied: boolean; build: Build; paste: ReactNode }) {
  const steps: { key: string; label: ReactNode; state: "done" | "now" | "todo"; sub?: string }[] = [
    { key: "copy", label: "Copy the prompt", state: copied || build.reached ? "done" : "now", sub: "It tells your AI which vault to use." },
    {
      key: "paste",
      label: paste,
      state: build.reached ? "done" : copied ? "now" : "todo",
      sub: copied && !build.reached ? "Waiting for your AI to start on this vault" : build.reached ? undefined : "Start a new chat and paste it there.",
    },
    {
      key: "build",
      label: build.reached ? "Your AI is building your vault" : "Your AI builds your vault",
      state: build.reached ? "done" : "todo",
      sub: build.reached
        ? `${build.notes} ${build.notes === 1 ? "note" : "notes"} so far. It keeps writing after you continue.`
        : "It asks about your work, then writes the folders and notes. They appear here as it goes.",
    },
  ];
  return (
    <ol className="st-progress" aria-live="polite">
      {steps.map((x) => (
        <li key={x.key} className={`is-${x.state}${x.state === "now" && x.key !== "copy" ? " is-wait" : ""}`}>
          <span className="st-progress-dot" aria-hidden="true">
            {x.state === "done" && <CheckMark size={10} />}
          </span>
          <span className="st-progress-words">
            <span className="st-progress-label">{x.label}</span>
            {x.sub && <span className="st-progress-sub">{x.sub}</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}