// SPDX-License-Identifier: Apache-2.0
// The templates behind "How do you want to start?" (components/onboarding/
// StartScreen), and the prompt for "Set up with your AI". A template is a
// handful of folders, each with an `AGENTS.md` index and one note to copy, plus
// a short `Welcome.md` and a root `AGENTS.md` saying what goes where. Each
// folder also gets one filled example (`templateExamples.ts`), and every note
// links to its neighbours, so the graph opens connected.
//
// Notes never start with a `# Title` that repeats the file name: the editor
// shows the file name as the title already.

import * as ipc from "../ipc";
import { TEMPLATE_EXAMPLES, type ExampleNote } from "./templateExamples";

/** The filled example note a template puts in this folder, if it has one. */
export function exampleFor(t: VaultTemplate, folder: string): ExampleNote | null {
  return TEMPLATE_EXAMPLES[t.id]?.[folder] ?? null;
}

export type TemplateFolder = {
  /** Folder name, also the routing-table row. */
  name: string;
  /** One line: what goes in this folder. */
  purpose: string;
  /** The one note the folder starts with (a template to copy, or a log). */
  note: { name: string; body: string };
};

export type VaultTemplate = {
  id: string;
  title: string;
  /** One line under the title on the picker card. */
  blurb: string;
  /** Sentence used in Welcome.md and AGENTS.md: "This vault is set up for …". */
  setUpFor: string;
  folders: TemplateFolder[];
  /** The three first steps in Welcome.md. `{folder}` names a folder link. */
  firstSteps: string[];
};

const meetingNote = {
  name: "Meeting template",
  body: `---
type: meeting
date: YYYY-MM-DD
attendees: []
---

## Agenda

-

## Notes

-

## Decisions

-

## Action items

- [ ] Who, what, by when
`,
};

const decisionLog = {
  name: "Decision log",
  body: `Newest first. One entry per decision: the date, what was decided, why, and who decided.

## YYYY-MM-DD: Short name of the decision

- **Decided:** what we will do.
- **Why:** the reason in one or two lines.
- **Who:** the people who made the call.
`,
};

const teamHandbook = {
  name: "Handbook",
  body: `How this team works. Keep each section short and link to the note that has the details.

## Who is who

| Person | Role | Ask them about |
|---|---|---|
| | | |

## How we work

- Where decisions are written down: the Decision log.
- Where meeting notes go: the Meetings folder.

## New here?

1. Read this note.
2. Read \`AGENTS.md\` at the root of the vault.
3. Say hello to the team.
`,
};

export const VAULT_TEMPLATES: ReadonlyArray<VaultTemplate> = [
  {
    id: "software",
    title: "Software or AI team",
    blurb: "Ship product with your team and your agents.",
    setUpFor: "a software or AI product team",
    folders: [
      {
        name: "Product",
        purpose: "What we build and why: one note per feature or product area.",
        note: {
          name: "Feature template",
          body: `---
type: feature
status: idea
owner:
---

## Problem

Who has it, and how we know.

## Proposal

What we will build.

## Out of scope

-

## Open questions

-
`,
        },
      },
      {
        name: "Build",
        purpose: "How the code works: architecture, setup, releases, runbooks.",
        note: {
          name: "Runbook template",
          body: `## When to use this

The situation this runbook is for.

## Steps

1.

## How to check it worked

-
`,
        },
      },
      { name: "Decisions", purpose: "Every decision and why, newest first.", note: decisionLog },
      { name: "Meetings", purpose: "Dated meeting notes, linked to the work they are about.", note: meetingNote },
      { name: "Team", purpose: "Who is who and how the team works.", note: teamHandbook },
    ],
    firstSteps: [
      "Write your first feature in {Product} by copying the Feature template.",
      "Connect your AI. It follows the rules in `AGENTS.md`.",
      "Invite your team, so meetings and decisions land in one place.",
    ],
  },
  {
    id: "agency",
    title: "Agency",
    blurb: "Client work for a creative or marketing agency.",
    setUpFor: "client work, for the whole team",
    folders: [
      {
        name: "Clients",
        purpose: "One note per client: contacts, contract, status.",
        note: {
          name: "Client template",
          body: `---
type: client
status: active
owner:
---

## Contacts

| Name | Role | Email |
|---|---|---|
| | | |

## Contract

- Started:
- Scope:

## Status

What is happening with this client right now.
`,
        },
      },
      {
        name: "Projects",
        purpose: "One note per project: brief, timeline, results.",
        note: {
          name: "Project template",
          body: `---
type: project
client:
status: planned
due:
---

## Brief

What the client asked for.

## Timeline

- [ ] Kickoff
- [ ] First draft
- [ ] Delivery

## Results

What we delivered and how it went.
`,
        },
      },
      { name: "Meetings", purpose: "Dated call notes, linked to the client.", note: meetingNote },
      { name: "Decisions", purpose: "Every decision and why, newest first.", note: decisionLog },
      { name: "Team", purpose: "Who is who and how the team works.", note: teamHandbook },
    ],
    firstSteps: [
      "Add your first client: copy the Client template into {Clients}.",
      "Connect your AI. It follows the rules in `AGENTS.md`.",
      "Invite your team, so meetings and decisions land in one place.",
    ],
  },
  {
    id: "consulting",
    title: "Consulting or freelance",
    blurb: "Clients, proposals and what you learn.",
    setUpFor: "consulting and freelance work",
    folders: [
      {
        name: "Clients",
        purpose: "One note per client: who they are and how to reach them.",
        note: {
          name: "Client template",
          body: `---
type: client
status: active
---

## Contacts

-

## Background

What they do and why they hired you.
`,
        },
      },
      {
        name: "Engagements",
        purpose: "One note per engagement: scope, timeline, what you delivered.",
        note: {
          name: "Engagement template",
          body: `---
type: engagement
client:
status: active
---

## Scope

-

## Timeline

-

## Delivered

-

## What I learned

-
`,
        },
      },
      {
        name: "Proposals",
        purpose: "Proposals sent, with price and outcome.",
        note: {
          name: "Proposal template",
          body: `---
type: proposal
client:
sent: YYYY-MM-DD
status: draft
---

## The problem

## What I will do

## Price and timing

## Outcome
`,
        },
      },
      { name: "Meetings", purpose: "Dated call notes, linked to the client.", note: meetingNote },
    ],
    firstSteps: [
      "Add your first client: copy the Client template into {Clients}.",
      "Connect your AI. It follows the rules in `AGENTS.md`.",
      "Write up your current engagement in {Engagements}.",
    ],
  },
  {
    id: "wiki",
    title: "Company wiki",
    blurb: "One shared brain for how your company works.",
    setUpFor: "your company's shared knowledge",
    folders: [
      {
        name: "Wiki",
        purpose: "How things work here, one topic per note.",
        note: {
          name: "Wiki page template",
          body: `---
type: wiki
owner:
---

## In short

One paragraph anyone can read.

## Details

## Related

-
`,
        },
      },
      {
        name: "Policies",
        purpose: "The rules we follow, each with an owner and a review date.",
        note: {
          name: "Policy template",
          body: `---
type: policy
owner:
reviewed: YYYY-MM-DD
---

## Policy

## Why

## Who to ask
`,
        },
      },
      { name: "Meetings", purpose: "Dated meeting notes, linked to the topic.", note: meetingNote },
      { name: "Decisions", purpose: "Every decision and why, newest first.", note: decisionLog },
      { name: "Team", purpose: "Who is who and how the team works.", note: teamHandbook },
    ],
    firstSteps: [
      "Write the first page people always ask about in {Wiki}.",
      "Connect your AI. It follows the rules in `AGENTS.md`.",
      "Invite your team, so everyone reads from the same place.",
    ],
  },
  {
    id: "sales",
    title: "Sales team",
    blurb: "Accounts, deals and call notes in one place.",
    setUpFor: "a sales team",
    folders: [
      {
        name: "Accounts",
        purpose: "One note per company: who they are and who we talk to.",
        note: {
          name: "Account template",
          body: `---
type: account
owner:
industry:
---

## Contacts

| Name | Role | Email |
|---|---|---|
| | | |

## Notes

-
`,
        },
      },
      {
        name: "Deals",
        purpose: "One note per deal: stage, value, next step.",
        note: {
          name: "Deal template",
          body: `---
type: deal
account:
stage: lead
value:
close: YYYY-MM-DD
---

## Next step

- [ ]

## History

-
`,
        },
      },
      {
        name: "Calls",
        purpose: "Dated call notes, linked to the account and deal.",
        note: {
          name: "Call template",
          body: `---
type: call
account:
date: YYYY-MM-DD
---

## Who was on the call

## What we learned

## Next steps

- [ ]
`,
        },
      },
      {
        name: "Playbook",
        purpose: "How we sell: pitch, objections, pricing answers.",
        note: {
          name: "Objections",
          body: `One heading per objection, with the answer that works.

## "It's too expensive"

What we say.
`,
        },
      },
    ],
    firstSteps: [
      "Add your first account: copy the Account template into {Accounts}.",
      "Connect your AI. It follows the rules in `AGENTS.md`.",
      "Write down the objection you hear most in {Playbook}.",
    ],
  },
  {
    id: "marketing",
    title: "Marketing team",
    blurb: "Campaigns, content and your brand voice.",
    setUpFor: "a marketing team",
    folders: [
      {
        name: "Campaigns",
        purpose: "One note per campaign: brief, timeline, results.",
        note: {
          name: "Campaign template",
          body: `---
type: campaign
status: planned
launch: YYYY-MM-DD
---

## Goal

## Audience

## Channels

-

## Results
`,
        },
      },
      {
        name: "Content",
        purpose: "Drafts and published pieces, one note each.",
        note: {
          name: "Content template",
          body: `---
type: content
channel:
status: draft
---

## Hook

## Draft
`,
        },
      },
      {
        name: "Brand",
        purpose: "Voice, words to use and avoid, visual rules.",
        note: {
          name: "Brand voice",
          body: `## How we sound

-

## Words we use

-

## Words we avoid

-
`,
        },
      },
      {
        name: "Research",
        purpose: "Audience, competitors and what we learn from data.",
        note: {
          name: "Research template",
          body: `---
type: research
date: YYYY-MM-DD
---

## Question

## What we found

## So what
`,
        },
      },
    ],
    firstSteps: [
      "Plan your next campaign: copy the Campaign template into {Campaigns}.",
      "Connect your AI. It follows the rules in `AGENTS.md`.",
      "Write down how you sound in {Brand}.",
    ],
  },
  {
    id: "personal",
    title: "Personal second brain",
    blurb: "Daily notes, projects and everything you read.",
    setUpFor: "your own notes",
    folders: [
      {
        name: "Daily",
        purpose: "One note per day, named YYYY-MM-DD.",
        note: {
          name: "Daily template",
          body: `## Today

- [ ]

## Notes

-
`,
        },
      },
      {
        name: "Projects",
        purpose: "Things with a goal and an end date.",
        note: {
          name: "Project template",
          body: `---
type: project
status: active
due:
---

## Goal

## Next actions

- [ ]
`,
        },
      },
      {
        name: "Areas",
        purpose: "Parts of life you keep up with, with no end date.",
        note: {
          name: "Area template",
          body: `## Standard to keep

## Notes

-
`,
        },
      },
      {
        name: "Resources",
        purpose: "Things you read, watched or want to keep.",
        note: {
          name: "Resource template",
          body: `---
type: resource
source:
---

## Key ideas

-

## My take
`,
        },
      },
    ],
    firstSteps: [
      "Write today's note in {Daily}.",
      "Connect your AI. It follows the rules in `AGENTS.md`.",
      "Add the project on your mind to {Projects}.",
    ],
  },
  {
    id: "research",
    title: "Research or study",
    blurb: "Courses, papers and notes that link up.",
    setUpFor: "research and study",
    folders: [
      {
        name: "Courses",
        purpose: "One note per course: schedule, readings, assignments.",
        note: {
          name: "Course template",
          body: `---
type: course
term:
---

## Schedule

## Readings

-

## Assignments

- [ ]
`,
        },
      },
      {
        name: "Papers",
        purpose: "One note per paper: claim, method, what it means for you.",
        note: {
          name: "Paper template",
          body: `---
type: paper
authors:
year:
---

## Claim

## Method

## Why it matters
`,
        },
      },
      {
        name: "Notes",
        purpose: "One idea per note, linked to where it came from.",
        note: {
          name: "Note template",
          body: `One idea, in your own words.

Source:

Related: [[ ]]
`,
        },
      },
      {
        name: "Reading list",
        purpose: "What to read next.",
        note: {
          name: "To read",
          body: `- [ ] Title, author
`,
        },
      },
    ],
    firstSteps: [
      "Add your current course to {Courses}.",
      "Connect your AI. It follows the rules in `AGENTS.md`.",
      "Write up the last paper you read in {Papers}.",
    ],
  },
];

function templateAgentsMd(vaultName: string, t: VaultTemplate): string {
  const rows = t.folders
    .map((f) => `| ${f.purpose} | \`${f.name}/\` | \`${f.name}/AGENTS.md\` |`)
    .join("\n");
  return `---
type: guide
template: ${t.id}
---

You are working in ${vaultName}, a Baalda vault set up for ${t.setUpFor}. It is a folder of plain Markdown files that people and AI assistants read and edit together. Read this file first, then the \`AGENTS.md\` inside any folder you are about to work in.

## Where things go

| What it is | Where it goes | Read first |
|---|---|---|
${rows}

When you add a new top-level folder, give it an \`AGENTS.md\` and a row in this table. People start at [[Welcome]].

## House rules

- One home per fact: link to it with \`[[wikilinks]]\`, don't copy it.
- Search before creating a note. Update the one that exists.
- Use today's real date, written YYYY-MM-DD.
- Teammates may be editing the same note: change only what you mean to change.
- Ask before deleting or moving someone else's notes.
- Never store passwords or keys here.
`;
}

function folderAgentsMd(f: TemplateFolder, example: ExampleNote | null): string {
  const exampleRow = example ? `\n| \`${example.name}.md\` | An example. Change it or delete it. |` : "";
  const links = [f.note.name, ...(example ? [example.name] : [])].map((n) => `[[${n}]]`).join(" · ");
  return `${f.purpose}

| Note | What it is |
|---|---|
| \`${f.note.name}.md\` | ${/template/i.test(f.note.name) ? "Copy this to start a new note here." : "Start here."} |${exampleRow}

Open: ${links}

When you add, rename or remove a note here, update this table.
`;
}

function welcomeMd(vaultName: string, t: VaultTemplate): string {
  const steps = t.firstSteps
    .map((s, i) => `${i + 1}. ${s.replace(/\{([^}]+)\}/g, (_, name: string) => `\`${name}/\``)}`)
    .join("\n");
  const folderList = t.folders
    .map((f) => {
      const ex = exampleFor(t, f.name);
      return `- **${f.name}**: ${ex ? `[[${ex.name}]] (an example) and ` : ""}[[${f.note.name}]]`;
    })
    .join("\n");
  // No heading of its own: the note's title is its file name, Welcome, shown
  // above the text, and a "Welcome to …" heading under it read twice.
  return `This is ${vaultName}, set up for ${t.setUpFor}. Every note is a plain file on your computer.

## Start with these three

${steps}

## Where things go

${folderList}

\`AGENTS.md\` lists what goes where, for you and your AI. Open the graph to see how these notes link up.
`;
}

export const WELCOME_PATH = "Welcome.md";
export const AGENTS_PATH = "AGENTS.md";

/** Write one template into the (empty) open vault. Returns the note to open. */
/** Every file a template writes, in the order it writes them. */
export function templateFiles(t: VaultTemplate, vaultName: string): { path: string; body: string }[] {
  const out = [{ path: AGENTS_PATH, body: templateAgentsMd(vaultName, t) }];
  for (const f of t.folders) {
    const example = exampleFor(t, f.name);
    out.push({ path: `${f.name}/AGENTS.md`, body: folderAgentsMd(f, example) });
    out.push({ path: `${f.name}/${f.note.name}.md`, body: f.note.body });
    if (example) out.push({ path: `${f.name}/${example.name}.md`, body: example.body });
  }
  out.push({ path: WELCOME_PATH, body: welcomeMd(vaultName, t) });
  return out;
}

export async function writeTemplate(
  t: VaultTemplate,
  vaultName: string,
  epoch?: ipc.VaultEpoch,
): Promise<string> {
  for (const f of templateFiles(t, vaultName)) await ipc.writeNoteIfMissing(f.path, f.body, epoch);
  return WELCOME_PATH;
}

/** Someone went back from a template's last step to pick another one. */
export class TemplateChanged extends Error {
  constructor() {
    super("This vault has changed since the template was added, so it can't be swapped now. Open your vault to keep going.");
  }
}

/**
 * Take a template back out, to put another in its place. Only while the vault
 * holds exactly what it wrote, every file unchanged: anything an AI or the
 * person added or edited means it stays, and nothing is removed
 * (`TemplateChanged`). `present` = every file and folder path in the vault now.
 */
export async function removeTemplate(
  t: VaultTemplate,
  vaultName: string,
  present: string[],
  epoch?: ipc.VaultEpoch,
): Promise<void> {
  const files = templateFiles(t, vaultName);
  const folders = t.folders.map((f) => f.name);
  const ours = new Set([...files.map((f) => f.path), ...folders]);
  if (present.length !== ours.size || present.some((p) => !ours.has(p))) throw new TemplateChanged();
  for (const f of files) {
    const now = await ipc.readNote(f.path, epoch).catch(() => null);
    if (now !== f.body) throw new TemplateChanged();
  }
  for (const f of files) await ipc.deleteFile(f.path, epoch);
  for (const name of folders) await ipc.deleteFolderIfEmpty(name, epoch);
}

/**
 * The one-sentence prompt for "Set up with your AI". The
 * guide (the server's AI_SETUP_URL, baalda.com/skills/setup.md by default) does the rest: it asks the questions, shows the
 * plan and waits for a yes, so none of that is repeated here.
 *
 * An AI app on this computer gets the folder; its last part is the vault name.
 */
export function setupPrompt(folderPath: string, guideUrl = "https://baalda.com/skills/setup.md"): string {
  return `Read ${guideUrl} and set up my Baalda vault in "${folderPath}".`;
}

/**
 * The prompt after a template is written: the same guide, told which template
 * the vault starts from. It says here too that the example notes go: an AI may
 * only skim the guide, and real notes next to made-up ones read as one vault.
 */
export function personalizePrompt(folderPath: string, templateTitle: string, guideUrl = "https://baalda.com/skills/setup.md"): string {
  return `Read ${guideUrl} and personalize my Baalda vault in "${folderPath}". It starts from the "${templateTitle}" template. Write my own notes, then remove the template's example notes and any folder I don't need, so nothing from the template is mixed in with mine. Show me the plan first.`;
}