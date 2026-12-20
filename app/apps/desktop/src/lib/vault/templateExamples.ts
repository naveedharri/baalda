// SPDX-License-Identifier: Apache-2.0
// One filled example note per template folder (2026-12-19). A fresh template
// vault used to hold only blank templates and indexes, so its graph was a row
// of lonely dots. Each example is short, plainly marked as an example, and
// links to the folder's template and to the examples in the other folders, so
// the vault opens onto a connected graph and shows how notes link up.
// `templateExamples.test.ts` holds every [[link]] to a note the template writes.

export type ExampleNote = { name: string; body: string };

const mark = "*An example, to show how notes link up. Change it or delete it.*";

/** Template id → folder name → its example note. */
export const TEMPLATE_EXAMPLES: Readonly<Record<string, Readonly<Record<string, ExampleNote>>>> = {
  software: {
    Product: {
      name: "Search in the app",
      body: `---
type: feature
status: building
owner: Sam
---

${mark}

## Problem

People can't find old notes. Three customers asked for it on the [[Weekly planning]] call.

## Proposal

One search box at the top that looks through titles and text. Built on the choice in [[Use one database]].

## Release

Goes out with the steps in [[How we release]]. Started from the [[Feature template]].
`,
    },
    Build: {
      name: "How we release",
      body: `${mark}

## Steps

1. Check the open work from [[Weekly planning]] is done.
2. Ship the build and post a note in the team chat.
3. Watch for problems for one hour.

## Who can do it

Anyone who finished the [[Onboarding checklist]]. Last used for [[Search in the app]]. Based on the [[Runbook template]].
`,
    },
    Decisions: {
      name: "Use one database",
      body: `${mark}

- **Decided:** we keep everything in one database for now.
- **Why:** it is simpler, and [[Search in the app]] needs it.
- **Who:** the team, on the [[Weekly planning]] call.

Logged in the [[Decision log]].
`,
    },
    Meetings: {
      name: "Weekly planning",
      body: `---
type: meeting
attendees: [Sam, Ada]
---

${mark}

## Notes

- Customers keep asking for [[Search in the app]].
- We agreed to [[Use one database]].

## Action items

- [ ] Sam: write the release steps in [[How we release]]
- [ ] Ada: update the [[Handbook]]

Made from the [[Meeting template]].
`,
    },
    Team: {
      name: "Onboarding checklist",
      body: `${mark}

- [ ] Read the [[Handbook]]
- [ ] Join the [[Weekly planning]] call
- [ ] Do one release with [[How we release]]
`,
    },
  },
  agency: {
    Clients: {
      name: "Northwind Coffee",
      body: `---
type: client
status: active
owner: Mia
---

${mark}

A small coffee chain with four shops. Current work: [[Northwind spring campaign]]. First call: [[Northwind kickoff call]].

Made from the [[Client template]].
`,
    },
    Projects: {
      name: "Northwind spring campaign",
      body: `---
type: project
client: Northwind Coffee
status: in progress
---

${mark}

## Brief

Posters and social posts for the new spring drinks, for [[Northwind Coffee]].

## Timeline

- [x] Kickoff ([[Northwind kickoff call]])
- [ ] First draft
- [ ] Delivery

Follows [[Two rounds of changes]]. Made from the [[Project template]].
`,
    },
    Meetings: {
      name: "Northwind kickoff call",
      body: `---
type: meeting
attendees: [Mia, Abe]
---

${mark}

## Notes

- [[Northwind Coffee]] wants a warm, simple look.
- Agreed the plan for [[Northwind spring campaign]].

## Action items

- [ ] Mia: first draft by Friday

Made from the [[Meeting template]].
`,
    },
    Decisions: {
      name: "Two rounds of changes",
      body: `${mark}

- **Decided:** every project includes two rounds of changes.
- **Why:** endless changes made projects run late.
- **Who:** the whole team, see [[Who works on what]].

First used on [[Northwind spring campaign]].

Logged in the [[Decision log]].
`,
    },
    Team: {
      name: "Who works on what",
      body: `${mark}

| Person | Works on |
|---|---|
| Mia | [[Northwind Coffee]] |
| Abe | Design for [[Northwind spring campaign]] |

More in the [[Handbook]].
`,
    },
  },
  consulting: {
    Clients: {
      name: "Harbor Dental",
      body: `---
type: client
status: active
---

${mark}

A dental practice with two offices. Work so far: [[Harbor Dental proposal]], then [[Harbor Dental booking review]].

Made from the [[Client template]].
`,
    },
    Engagements: {
      name: "Harbor Dental booking review",
      body: `${mark}

## Goal

Fewer missed appointments at [[Harbor Dental]].

## What we found

- Reminders go out too late.
- Notes from the [[Harbor Dental first call]] match this.

Agreed in the [[Harbor Dental proposal]]. Made from the [[Engagement template]].
`,
    },
    Proposals: {
      name: "Harbor Dental proposal",
      body: `${mark}

## The problem

[[Harbor Dental]] loses about one appointment a day.

## What we will do

A four-week review of how bookings work, written up in [[Harbor Dental booking review]].

Based on the [[Harbor Dental first call]]. Made from the [[Proposal template]].
`,
    },
    Meetings: {
      name: "Harbor Dental first call",
      body: `---
type: meeting
---

${mark}

## Notes

- [[Harbor Dental]] wants fewer missed visits.
- Next step: send the [[Harbor Dental proposal]].

Made from the [[Meeting template]].
`,
    },
  },
  wiki: {
    Wiki: {
      name: "Tools we use",
      body: `${mark}

- Chat for quick questions, this vault for anything worth keeping.
- Ask for a new tool in the [[All hands]] meeting.
- New here? Start with the [[New starter guide]].

Rules for time away are in [[Time off]]. Made from the [[Wiki page template]].
`,
    },
    Policies: {
      name: "Time off",
      body: `${mark}

## The rule

Ask at least two weeks ahead, and add it to the team calendar.

## Why

So the work keeps moving. Agreed in [[Fridays are remote]] and the [[All hands]].

Made from the [[Policy template]].
`,
    },
    Meetings: {
      name: "All hands",
      body: `---
type: meeting
---

${mark}

## Notes

- We agreed [[Fridays are remote]].
- Reminder: [[Time off]] needs two weeks' notice.
- New page: [[Tools we use]].

Made from the [[Meeting template]].
`,
    },
    Decisions: {
      name: "Fridays are remote",
      body: `${mark}

- **Decided:** everyone works from home on Fridays.
- **Why:** fewer meetings, more quiet time.
- **Who:** everyone, at the [[All hands]].

See also [[Time off]]. Logged in the [[Decision log]].
`,
    },
    Team: {
      name: "New starter guide",
      body: `${mark}

1. Read the [[Handbook]].
2. Read [[Tools we use]] and [[Time off]].
3. Come to the next [[All hands]].
`,
    },
  },
  sales: {
    Accounts: {
      name: "Bluebird Logistics",
      body: `---
type: account
stage: talking
---

${mark}

A delivery company with 200 drivers. Open deal: [[Bluebird yearly plan]]. Last call: [[Bluebird demo call]].

Made from the [[Account template]].
`,
    },
    Deals: {
      name: "Bluebird yearly plan",
      body: `---
type: deal
account: Bluebird Logistics
stage: proposal sent
---

${mark}

For [[Bluebird Logistics]]. They liked the [[Bluebird demo call]], but worried about price: see [[Objections]].

Made from the [[Deal template]].
`,
    },
    Calls: {
      name: "Bluebird demo call",
      body: `---
type: call
---

${mark}

## Notes

- [[Bluebird Logistics]] needs it working before summer.
- Used the [[Discovery questions]]; the price worry is in [[Objections]].

## Next step

- [ ] Send the [[Bluebird yearly plan]]

Made from the [[Call template]].
`,
    },
    Playbook: {
      name: "Discovery questions",
      body: `${mark}

1. What happens today when this goes wrong?
2. Who else cares about fixing it?
3. When does it need to be fixed by?

Worked well on the [[Bluebird demo call]]. Answers to push-back are in [[Objections]].
`,
    },
  },
  marketing: {
    Campaigns: {
      name: "Spring launch",
      body: `---
type: campaign
status: planned
---

${mark}

## Goal

200 sign-ups in April.

## Pieces

- [[Spring launch blog post]]
- Two emails, written in our [[Brand voice]]

Built on [[What customers told us]]. Made from the [[Campaign template]].
`,
    },
    Content: {
      name: "Spring launch blog post",
      body: `---
type: content
status: draft
---

${mark}

Part of the [[Spring launch]]. Opens with a quote from [[What customers told us]], and keeps to [[Words we use]].

Made from the [[Content template]].
`,
    },
    Brand: {
      name: "Words we use",
      body: `${mark}

| Say | Don't say |
|---|---|
| simple | seamless |
| your team | users |

More on how we sound in [[Brand voice]]. Used in the [[Spring launch blog post]].
`,
    },
    Research: {
      name: "What customers told us",
      body: `${mark}

- "I just want it to work on Monday morning."
- "Setup took too long."

Shaped the [[Spring launch]] and the [[Spring launch blog post]]. Made from the [[Research template]].
`,
    },
  },
  personal: {
    Daily: {
      name: "Example day",
      body: `${mark}

## Today

- [ ] Book flights for [[Trip to Lisbon]]
- [ ] Go for a run, see [[Running tips]]

## Notes

Slept well. Felt better after the run: good for [[Health]].

Made from the [[Daily template]].
`,
    },
    Projects: {
      name: "Trip to Lisbon",
      body: `---
type: project
status: planning
---

${mark}

- [ ] Flights
- [ ] Somewhere to stay
- [ ] Find a running route ([[Running tips]])

Planned on [[Example day]]. Made from the [[Project template]].
`,
    },
    Areas: {
      name: "Health",
      body: `${mark}

What I want: sleep well, run three times a week.

Related: [[Running tips]], [[Example day]]. Made from the [[Area template]].
`,
    },
    Resources: {
      name: "Running tips",
      body: `${mark}

- Start slower than feels right.
- Rest days count.

Helps with [[Health]] and the [[Trip to Lisbon]]. Made from the [[Resource template]].
`,
    },
  },
  research: {
    Courses: {
      name: "Intro to statistics",
      body: `---
type: course
status: in progress
---

${mark}

## This week

- Averages and spread
- Read [[Sleep and memory]] for the class talk

Books for this course: [[Statistics books]]. Study tip: [[Spacing out practice helps]]. Made from the [[Course template]].
`,
    },
    Papers: {
      name: "Sleep and memory",
      body: `---
type: paper
---

${mark}

## Claim

People remember more after a night's sleep.

## Why it matters

Backs up [[Spacing out practice helps]]. Read for [[Intro to statistics]].

Made from the [[Paper template]].
`,
    },
    Notes: {
      name: "Spacing out practice helps",
      body: `${mark}

Short study sessions over several days beat one long one.

Source: [[Sleep and memory]]. Related: [[Intro to statistics]].
`,
    },
    "Reading list": {
      name: "Statistics books",
      body: `${mark}

- [ ] A friendly first book on statistics
- [ ] A book of worked examples

For [[Intro to statistics]]. More to read: [[To read]].
`,
    },
  },
};
