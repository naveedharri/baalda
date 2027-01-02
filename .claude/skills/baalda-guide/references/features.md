# Baalda features, in plain words

Everything below is shipped unless marked **Planned**. Last verified against the repo on
2026-09-03 (desktop v0.1.42). When in doubt about a detail, check `docs/STATUS.md`.

## The idea

Baalda is a "team second brain". Three things that normally do not go together:

1. **Your notes are plain Markdown files on your disk.** No database lock-in. Open them in any
   editor, back them up, put them in Git. If Baalda vanished tomorrow you would still have
   everything.
2. **Teammates edit the same notes live**, with visible cursors, like a shared Google Doc.
3. **An AI can read and write the notes as a teammate**, either directly on disk or through a
   built-in connection point (MCP), and its edits merge with yours instead of overwriting.

Why nobody else does this: file-based note apps (Obsidian, Logseq) are single-player, and
collaborative apps (Notion, Confluence) keep your data in their database. Baalda bridges the two.

## Vaults

- A **vault** is a folder of notes. It can be **Local** (just a folder, no account), **Synced**
  (your folder, backed up and shared through a server) or **Remote** (a team vault you joined
  that Baalda downloads to your machine).
- Create a new vault, open any existing folder, or type a path (even a whole drive) on the
  welcome screen. Recent vaults are listed for quick switching.
- Every new vault you make asks how you want to start: **With your AI** (copy one prompt into Claude Code,
  Codex, Cursor or the Claude desktop app, and it builds the vault with you; its last step shows
  how to come back to the vault each day and gives prompts to copy and try), **From a template**
  (8 ready-made setups, then a prompt to copy so an AI fills it in for your work; nothing waits on it) or **With starter notes**. A small **Get started** list in the top bar then
  walks through a first note (already ticked when the starter notes, a template or the AI wrote
  some), sync, connecting an AI and inviting someone. Every new vault you make
  gets its own list (sync, inviting and AI are set up per vault), not vaults you join or open.
  Someone who used Baalda before this list existed, and has only vaults on their own computer that
  never synced, gets the same list as **Next steps** (their first step already ticked, sync next).
  The start question has to be answered: it can't be closed, only gone back from (which removes
  the empty vault, unless a prompt naming it was already copied to an AI: then the folder stays).
  Closing a template's last step opens the vault, like "Open my vault". "Hide for good" hides the list in that vault only; the X only folds it away
  into the top bar. Don't want any of this? Account Settings → Appearance → "Help when making a vault"
  turns it off on that computer: new vaults then start with the starter notes, with no start question and no list.
  The start question's first screen has a small "Turn this off?" link (top right) that goes straight
  there; signed out, it asks them to sign in first. The setting belongs to the computer, not the account.
- Default location for new vaults: `~/Documents/Baalda Vaults/<vault name>` (under Documents so it
  shows in the Finder/Explorer sidebar). Change the root in settings; existing vaults stay put.
  A `current` shortcut inside that root always points at the vault you have open, handy for
  scripts and AI tools.
- Importing an existing folder (for example an Obsidian vault) is a plain "open folder".
  Import files or folders into a vault, and export a note, a folder or the whole vault as files.
- Very large vaults load lazily (folders are read when you expand them), so size is not a
  problem. Marketing says "millions of notes" and "thousands of teammates"; the engineering
  docs are more measured: one server instance handles hundreds of concurrent users, thousands
  need several instances behind a load balancer with Redis, and a vault's live fan-out is sized
  for teams under about 50 people editing at once. Quote the measured numbers to a buyer.
- **Freeze vault root**: a setting that stops anyone, including owners, from adding new items at
  the top level once the structure is settled.
- **Deleting a vault** is the owner's call and it is permanent on the server: the notes, the
  history and everyone's access go. Your own `.md` files stay on your disk unless you also
  choose to move the folder to your computer's Trash. The other members' copies are removed from their
  computers, the same as when someone is removed from a vault (a computer that was closed does it when it
  next opens). "Make local only" is different: everyone keeps their copy. Deleting a vault never ends a Team subscription: the
  plan belongs to the owner's account, not to one vault.

## Writing

- Markdown editor with live preview (headings, lists, links, images, tables, code blocks render
  in place while you type). Inline HTML is rendered but sanitized. Clicking a link opens it: a web
  address (also `www.…` or a bare `https://…`) in the browser, a link to another note in Baalda.
- **Tables are edited like a table, not like text.** A table in a note shows as a real table
  and stays that way: click any cell to type in it, Tab and Shift-Tab step between cells, Enter
  drops to the next row and adds a new row when you are on the last one, and the arrow keys walk
  out of the table at the top and the bottom. Hovering shows a `+` for a new column or row, and
  right-clicking a cell offers insert row above/below, insert column left/right, delete row,
  delete column, and align the column left, centre or right. Bold, italic, code, links and
  `[[wikilinks]]` inside a cell render as themselves; clicking into the cell shows the markdown
  behind them. The file on disk stays ordinary Markdown — an edit rewrites only the cell you
  changed, so the spacing and alignment of every other cell are left exactly as you typed them.
- `[[Wikilinks]]` between notes, with a backlinks panel. Links survive renames and moves.
  Standard Markdown links to another note (`[text](Other%20note.md)`) count too: they show in
  backlinks and the graph like wikilinks.
- `#tags` inline or in frontmatter. Typing `#` suggests the tags the vault already uses, the
  ones you use most first, so a tag stays one tag instead of drifting into three spellings.
- **Folding.** Hover the left edge of a heading, a list item, a callout or a code block and a
  small `>` appears; click it to fold that section away, leaving a `…` you can click to bring it
  back. Baalda remembers what you folded per note, on this device, and restores it the next time
  you open the note — even if lines were added above it in the meantime. What you fold is a way
  of reading; it never changes the file.
- **Keyboard shortcuts** (beyond the usual ⌘N / ⌘W / ⌘F): ⌘B bold, ⌘I italic, ⌘E inline code,
  ⌘⇧X strikethrough, ⌘⇧H highlight, ⌘K link (select a URL first and the cursor lands where the
  words go), ⌘⌥1–⌘⌥6 heading level (press the same one again to clear it), ⌘L tick a task or turn
  any line into one, ⇧⏎ a line break inside a paragraph, ⌘; add a property, Tab / ⇧Tab indent a
  list item. Enter continues the list you are in and renumbers as you go.
- **Content width** (Settings → Appearance) sets how wide the text runs before it wraps: drag the
  slider between a narrow column and a comfortable one, or all the way to the end for the full
  window. It starts at 120 characters. A live preview shows the shape as you drag, and the setting is per-device. **Line
  numbers** live in the same place, off by default. Faint guides mark each level of a nested list.
- **Zoom** makes the whole app bigger: ⌘ + / ⌘ − (Ctrl on Windows and Linux) in 10% steps from the normal
  size (100%) up to 150%; ⌘0 goes back to 100%. Ctrl + mouse wheel also works on Windows and Linux.
  The same choice is in Account Settings → Appearance → Zoom. Each computer remembers its own level; nothing is
  shared with the team.
- Tabs for open notes, with a right-click menu (close, close others, close to the right, close
  all).
- Autosave. Undo/redo is shared correctly even during live collaboration.
- Paste or drag images and PDFs into a note; they embed in place (see `file-formats.md`).
- `.html` files open as a sandboxed, read-only rendered page (scripts never run) with a
  Preview/Source toggle; they do not get live co-editing. `.txt` and `.canvas` open as text.
- Light and dark themes. Colour-tag notes and folders in the sidebar; colours sync to the team.
- Right-click any note or folder: rename, delete, move, share, colour, reveal in
  Finder/Explorer, export. A note or folder that still carries an old lock also offers Unlock.

## The note's name, and its properties

- **A note's name is its file name, and it sits at the top of the note.** Click it and type to
  rename the file — the tab, the sidebar and every list follow, and links to the note keep
  working (notes are tracked by an internal id, not their path). A new note opens with its name
  selected, ready to type. Names with `/ \ : * ? " < > |`, a leading dot, or one already used by
  a neighbouring note are refused with a message, not quietly changed.
- **Properties** are the block of information at the very top of a Markdown file (what other
  apps call "frontmatter" or "YAML"). Baalda shows it as a small table you fill in, one row per
  property, with a type you can change from the icon at the left of the row:
  - **Text** · **List** · **Number** · **Checkbox** · **Date** · **Date & time** · **Tags** ·
    **Aliases**. Lists, tags and aliases show as chips: Enter adds one, × removes one.
  - `tags` is always the tags type, because that is what feeds tag search.
- `⌘;` (Ctrl-; on Windows/Linux) adds a property anywhere in a note, creating the block if the
  note has none.
- **It is still just text in your file.** Editing a property changes only that one value — your
  comments, your quoting, and the order of your keys are left exactly as they were.
- **If Baalda cannot read the properties, it shows them as plain text and never rewrites them.**
  That happens with nested structures, multi-line values, anchors, or a repeated key. You will
  see a short note saying so, and the text stays yours to fix by hand.
- **Three display modes**, in Settings → Appearance → "Properties in document": *Visible* (the
  panel), *Hidden* (nothing shown; the text is still in the file) and *Source* (plain YAML).
  This is a per-device choice, not a per-vault one.
- **The types you pick are remembered per vault, on that machine** (in the vault's hidden
  `.context` folder). A teammate opening the same vault sees types worked out from the values
  themselves until they choose their own — the same as Obsidian.

## Finding things

- **Full-text search** runs locally and instantly, with highlighted snippets.
- **Server search** for synced vaults (what AI tools use through MCP): it matches the words you
  type, ranks notes and files that hold more of them higher, and finds a word inside longer words
  ("plan" finds "planning"). It searches every note and file you can see, at any vault size, or only
  one folder and its subfolders when the AI tool or app asks for that. It
  matches words, not meaning: a search for "car" does not find "automobile". Meaning-based search
  is planned.
- **Backlinks** panel per note.
- **Graph view** of how notes link to each other (wikilinks and Markdown note links).

## Sync (your own devices)

- Sign in, turn on sync for a vault, and open the same vault on another machine. Changes
  converge in milliseconds when online; offline edits merge when you reconnect.
- Sync is always on in the background for the whole vault, not just the open note, so notes are
  already up to date before you click them.
- What travels: binary change records, never whole files. Each device rebuilds its own `.md`.
- Deleting a note's file on disk (in Finder, with `rm`, or by asking an AI to tidy the vault) while
  Baalda is open does remove it for the team, a couple of seconds later.
- Deleted means deleted: there is no Trash and no local copy. A deleted note leaves every device,
  including edits a teammate made to it offline. The way back is a vault checkpoint, which owners
  and admins can revert to; it brings deleted notes back with the text they had then.
  A delete of a note this device had not finished uploading is never propagated. Removing a lot at
  once (more than a fifth of the vault) makes Baalda ask first: "Delete them for everyone, or
  restore them?" If the whole vault folder disappeared (an unmounted drive), nothing is deleted and
  nothing is asked. Deleting inside the app is still the clearest way to remove a note everywhere.
- Renames and moves are tracked by a stable note id, so nothing forks or loses its history — that
  holds for a rename, or a whole folder moved in Finder or by a script, done outside the app
  while Baalda is open. A rename that only changes capitals (`notes` → `Notes`) reaches the team
  too, for notes and folders alike. Two folders that trade names (A becomes B and B becomes A)
  trade places for the team too, each keeping its notes and its sharing.
- If the vault folder itself is renamed or moved while Baalda is open, syncing that vault stops and
  a banner asks you to reopen it from its new location.
- Structure changes made while Baalda is closed (renames, moves, deletes) are not applied: edits
  are merged, but old names come back and new names appear as new notes. Baalda shows a notice
  when it sees this. Keep Baalda open when reorganising. The same applies to other files
  (PDFs, images, office documents). When a teammate deletes a file, a stale copy on another
  device is removed instead of being uploaded again.
- Multiple vaults per account. Switch between them from the account menu.

## Team collaboration

- **Invite** teammates from Vault Settings → **People and access** → **Invite people**: type
  one or more email addresses, pick their role and how much they can see (Can edit everything,
  Can view everything or No access), or hand out the **join code** shown in the same dialog. The
  access you pick is applied the moment they accept. Invitations expire after 7 days.
  On a server with email configured (the managed service does) the invitee gets an email with a
  link that opens Baalda on the invitation; otherwise People and access shows a **Copy link** for each
  pending invitation to paste into chat. An invitation also shows inside the app, but only once the
  person's email address is confirmed (Google and Microsoft sign-ins are; a password sign-up confirms
  through the email Baalda sends, or by opening the invite link, which always works). Someone already signed in who clicks an invite link
  is asked “Join this vault?” first. Someone invited
  by email who confirmed their address and uses the join code instead ends up in exactly the same
  place, with the invited role; with an unconfirmed address the code gives what it gives anyone.
  Only owners and admins see the list of waiting invitations. After too many wrong join codes in a
  row, Baalda asks the person to wait a few minutes before trying again. If a join code got out,
  an owner or admin can press **Make a new code** under the code: the old one stops working at
  once, and people who already joined keep their access. This can't be undone. Taking someone out of
  the vault makes a new code by itself, so share the code again after that.
- **Roles**: owner, admin, member.
- **Leaving a vault** (members and admins): Account Settings → Vaults → **Leave** on the vault, then
  confirm. Access ends on all your devices at once, the vault disappears from your switcher and
  recents, and its folder on that device moves to your computer's Trash (it is not kept as a local copy). The
  owner gets an email that you left and you get a receipt, on servers that send email. To come
  back you need a new invitation or join code. The **owner cannot leave**: they first give the
  vault to another member, or delete it. "Remove from device" is the gentler option: it only
  detaches the folder on that one device and keeps your membership.
- **Giving a vault to someone else** (transfer ownership): the owner opens Vault Settings →
  Vault Settings → General → **Transfer ownership**, then pick the person (not an agent). That person
  sees a notice (and an email) and presses Accept or Decline; nothing changes until they accept,
  the owner can cancel before then, and the offer ends by itself after 7 days. On accepting they
  become the owner and the old owner becomes an admin who can still edit everything (they can then
  leave). No notes, files or other people's access change. A vault on Team can only go to someone
  who is on Team too (offering it to someone on Free is refused, and so is accepting after leaving
  Team). The vault moves to the new owner's plan, so it must have room for one more synced vault
  and the vault's people; otherwise Accept says what is missing and the offer stays open. The old
  owner's own subscription stays theirs. Only one offer per vault at a time.
- **Deleting your account**: Account Settings → Profile → **Delete account…**. The window first
  says what will happen: vaults only you use are deleted from Baalda (their notes stay on your
  computer), you leave every other vault (what you wrote there stays with the team), and a paid
  plan stops (no further charges). If you own a vault other people use, you must first give it to
  someone else or delete it. You confirm by typing your email, and your password if your account
  has one. Every computer is signed out at once, you get a receipt by email, and it can't be undone;
  the notes already on your computers are never touched.
- **Profile pictures**: an uploaded picture, a picked character, or your Google photo; pictures
  from other web addresses are not shown.
- **Live presence**: coloured cursors and selections in the note, "who is viewing" avatars,
  and small presence dots in the sidebar showing who is in which note or folder. Ping a
  teammate to get their attention.
- **Sharing model**: members see what is shared with them, what their access groups open, and
  anything their own level gives. A new vault starts that way (members on **No access**): whoever
  creates it starts with **Can edit everything** as their own level, and so does anyone made an
  admin (both can be lowered later). Vaults created earlier keep what their members could already
  reach. There is no vault-wide "Default access" setting to change any more. Each person can be
  given their own level (**Can edit everything**, **Can view everything**, **No access**) or
  **Custom**: per-folder choices made in their profile. Their own Can edit or Can view combines
  with their groups (the higher one counts); their own No access ignores groups. Permissions cascade down folders, and
  "locked" still makes things read-only. **No access really means nobody**: not the owner, not an
  admin, not even the person who wrote the note, until someone gives them access, so an owner or
  admin without a level of their own sees only what is shared with them or their groups. Owners and
  admins can always manage access, including their own.
- **Access groups** (People and access → Access groups): name a group, add people, and set what it opens
  on the group's own Access board: Can edit, Can view or No access per folder or note, or
  everything at once. A group can open the whole vault and still give No access to one folder in
  it; that only limits what this group gives, never anyone's own access or another group's. Someone
  in several groups gets the highest. A group can be set so new members join it automatically.
  With no groups yet, the page offers templates (Everyone, Onboarding, Leadership, Contractors,
  Clients, Sales, Marketing, Engineering): each opens New access group with the name, the people
  and the new-members setting filled in; nothing is created until you finish it.
  Taking someone out of a group, deleting a group, or moving something to No access on a group's
  board asks first and says plainly what will leave people's computers. Creating a group takes two
  steps in one dialog: name and people, then what it can open; nothing reaches anyone until
  **Create group**. Wherever someone has their own setting that differs from what the group gives,
  the admin is asked once, per person: **Keep their own** (the default) or **Use the group's**.
  This popup appears when creating a group, when changing a group's access, and whenever people are
  added to a group (from the group's page, a person's profile or the ticked-people bar). It also
  names people whose own access is higher than the group's, even where the group gives nothing
  (a new, empty group gives No access), so the admin always sees that the group won't change them.
  Using the group's changes only that place: a setting of theirs on that very place is removed (for
  their own whole-vault level: they then get only what their groups give), and under a wider setting
  of theirs they get the group's level on just that place.
- **New members**: an invitation gives one of the three levels (**Can edit everything**, **Can view
  everything** or **No access**, which means nothing until something is shared with them or they
  join a group) or access groups, not both. There is no fourth "Only what's shared" or "Not shared"
  state; admins always start on
  Can edit everything. The Join code tab picks which groups people who join with the code are added
  to. If the person would see nothing yet, the invite says so. In a vault still on an older setting,
  the invite's default says what new members get there.
- The MCP screen in the app puts the AI rule plainly: "Connect any MCP-compatible AI client to
  this vault. It gets the same access you do: read, search, create, edit and delete notes and
  folders. Owners and admins can also manage the team's access from the same chat." For example,
  ask Claude or ChatGPT to share a folder with someone, make it view only for a group, or add
  someone to a group.
  Deleting a token cuts the AI off immediately. Each person can have up to 50 tokens in a vault.
  A new token can be given an end date (30 days, 90 days or 1 year); without one it works until deleted.
- **Locks**: new locks can no longer be created from the app; read-only access is now given per
  person on the People and access page. A note or folder locked before this change still shows a
  padlock and stays read-only for everyone, admins included, until an owner or admin right-clicks
  it (or selects several) and chooses Unlock. A folder can only be deleted when you can edit
  everything inside it, so a padlocked or view-only note never goes with its folder. Anything you can only view because you were given Can view
  (by name or through a group) shows a padlock too; it can't be unlocked, only changed on the
  People and access page.
- **Changing something you can only view**: if you change a note or a file (a picture, a PDF)
  that you can only view, for example from another app, Baalda can't send the change to the
  team. It puts the team's version back on your computer and tells you so.
- **Losing access** removes the note from the ex-reader's devices (the note itself stays on the
  server for everyone who can still read it); regaining access brings it back.
- Not built (deferred): comments and @mentions, activity feed, audit log, sub-teams or custom
  roles, SSO/SAML, two-factor authentication, mandatory email verification.
- **Public links**: turn a note into a read-only web page anyone with the link can read. Revoke
  any time; the person who made the note can always take its link down, even if they can only view
  it now. The page shows the note's pictures, plays its videos and audio, and offers its PDFs and
  other files as links; the page title is the note's file name. Only files the note shows are
  reachable through the link. SVG and HTML files show by name only. **Private links** (`baalda://note/...`) open a note for teammates who already have
  access; they carry no access themselves.
- **Push-to-talk voice**: hold a button to talk to everyone in the vault. Nothing is recorded.
- **People and access** (Vault Settings): one page for people and permissions. Everyone sees the
  member list; owners and admins also see and change access. A **People | Groups** switch sits above the list. Hovering a person's access says where it comes
  from (their groups, an older vault setting, or a level set just for them); their profile's Access
  tab says the same in one sentence. Each person's **⋯** menu has View profile, Manage access, Make admin or Make
  member, and Remove. Clicking a person opens their profile as a page inside Vault settings (a back
  link returns to the list). The profile has three tabs. **Personal info** shows name, email, role,
  when they joined and who invited them, when they were last active, and whether they are online
  now. **Access** has two views, picked with a small switch at its top-right and remembered on this
  device. **List** has a checkbox per folder; each change applies straight away.
  **Board** (the default) sets the same access with Can edit, Can view and No access columns: drag folders and
  notes between columns, set everything at once, or reset someone to what their groups give. Moving one item
  applies straight away and a short message says what changed. Baalda only asks "are you sure?" when a
  change would take access away completely (No access, Remove all, or Reset to groups only);
  giving someone view or edit access never asks. Access levels have colours everywhere: green for
  Can edit, amber for Can view, grey for No access. **Activity** lists what
  they did recently: joining, notes they created or edited, and access they were given. You only
  see notes you can open yourself. Owners and
  admins can see anyone's profile; members can see their own activity. A short tip points to the MCP tab for managing access by chatting
  with an AI assistant.

## History and recovery

- **Note versions**: captured automatically after roughly ten minutes of quiet following an edit,
  and always before a revert. Preview any version and restore it.
- **Vault checkpoints**: owners and admins can snapshot the whole vault and revert it later. Notes and files both come
  back; notes made since are deleted, files added since stay. The person reverting must be able to open everything.
- A local recovery snapshot is taken before a large external rewrite (for example an AI replacing
  most of a note).

## AI

- **Local agents** (Claude Code, Codex, any script): nothing to configure. They edit the `.md`
  files; Baalda notices and syncs. A human typing and an AI rewriting the same note merge.
  **Comments**: anyone (and any AI) can leave a comment in a note: Cmd/Ctrl+Shift+M or /Comment
  writes `%%Name: text%%`, shown as a yellow note with the name and that person's picture (or the AI tool's logo, for Claude, Codex, Cursor, Gemini or Grok). A reply is another comment right
  after it. Comments are part of the note's text (they sync, and anyone who can open the note sees them),
  same syntax as Obsidian comments; public links leave them out.
  While someone is signed in to a synced vault, Baalda keeps `.context/whoami.md` in the vault
  folder: who they are, their role, which places they can only view, and what they may delete or
  rename. An AI tool can read it to know what it may change. It never leaves that computer and is
  removed when they sign out. Baalda still checks every change: one it refuses is put back.
- **Remote / cloud agents** use the built-in **MCP endpoint** (`<server>/api/mcp`). Create a
  token in Vault Settings → MCP. Tools: list vaults, who am I (the person, role and rules),
  list/create/move/delete folders,
  list/read/search/create/update/append/edit/move/delete notes, list files and read their
  extracted text, and move/rename/delete files. The AI is bound by the exact same
  permissions as the person who created the token. If a note is open, you watch the AI type.
  Apps you sign in to instead (Claude, ChatGPT) can reach **several vaults with one connection**: tick them when you
  connect, and connect again to change it. A token always belongs to one vault.
- **The team's skills in AI apps**: with Baalda connected, the skills shared with you (Required and Optional)
  show up as real skills in apps that support the open "Skills over MCP" standard, such as Claude (chats and
  Claude Code). ChatGPT and other apps read the same skills through the connection's tools. Claude checks new
  skills first, so one can take up to a day to appear; on Claude Team and Enterprise plans an owner may have to
  turn this on. A skill's page in Baalda says when an app can't load it (too many files, too big). Details: `docs/MCP.md`.
- **Agent accounts** (for AI agents that run on their own, for example on a server): an owner or
  admin adds an agent in Vault Settings → People and access → Add agent, in two steps: a name
  (left empty, it gets one like "Agent Brown"), then what it can open, on its access board. It
  appears for the team only when Add agent is clicked; closing the window first leaves nothing
  behind, and on Free or Team it takes its place only then. An agent is a member
  that is not a person: no email, no password, it never signs in to the app. You give it access
  like anyone (Can edit everything, Can view everything, No access plus shared folders, or access
  groups). Clicking Add agent also makes its first token and shows it to copy; more tokens are
  made on its page (Tokens tab). Any token can be copied again later: open its row and click
  Copy (owners and admins for an agent's tokens; your own tokens only by you). Tokens made
  before this was possible show once only. The AI using a token can open only
  what the agent can. Removing the agent stops its tokens at once; what it wrote stays. When an
  admin leaves or becomes a member, the agent tokens they made or copied stop too, and the owner gets an
  email naming the agents that need a new one. Agents
  can't be made admins. Free includes one agent on top of its 2 people; on Team agents are
  unlimited and take no seat. Self-hosted servers have no limit. Not yet: setting up agents through MCP.
- **The Baalda command line (beta)** keeps a vault in sync with a folder on a computer with no
  screen, such as a server or a container (Linux, macOS or Windows; needs Node.js 22; not Alpine yet). Install it with
  `npm install -g @baalda/cli`. Sign in as yourself with `baalda login` (it shows a short code you allow
  in a browser or in the app: Account settings → Profile → Sign in a command line), or give it an
  agent's token, which reaches only that agent's vault and what the agent can see. It syncs both ways
  under the same rules as the app, or keeps a read-only copy (`--mode mirror`): nothing is changed for
  the team and edits made in that folder are put back. Run it once (from a scheduled job) or keep it
  running (`--watch`, or `--background` to go on after the window is closed and `baalda stop` to end it). A file deleted while it isn't running comes back on the next run; deleting
  many files at once is never sent. It never runs on a folder the app has open, and the app never opens
  a folder it is syncing. On Linux, a folder holding two names that differ only in capitals
  (`Plan.md` and `plan.md`) is refused until one is renamed, since Baalda counts them as one name.
  Full guide: `docs/CLI.md`.
- Bring your own model. Baalda ships no AI model, no API key requirement, and no chat panel.
- **Planned**: in-app AI panel, AI as a live collaboration peer, richer vector search.

## Accounts and security

- Email + password accounts (argon2id hashing). **Continue with Google** and **Continue with
  Microsoft** (work, school or personal Microsoft accounts) are available when the server has them
  configured. A self-hosted server can limit Microsoft sign-in to its own company, and can turn off
  new password accounts so new people join only with Google or Microsoft (existing passwords keep
  working). It can also let only addresses at its own email domains create an account
  (`SIGNUP_EMAIL_DOMAINS`); the app then shows those domains under Sign up. A Microsoft sign-in joins an existing account with the same email only when Microsoft
  vouches for the address (always for a personal Microsoft account; for a work account when its
  company owns the email's domain); otherwise it asks the person to sign in the way they did before.
  One email is one account: Password, Google and Microsoft are different ways into it, and Account
  Settings → Profile → Sign-in lists the ways that work for that account. **Forgot password?** on the sign-in screen emails a
  one-hour reset link when the server has email configured (the managed service does; a
  self-hosted server needs `EMAIL_FROM` + SMTP or Resend). An account created with Google or Microsoft
  can use the same link to set a password. Sign-up sends a confirmation email but it isn't required to
  sign in yet. No two-factor authentication.
- Session token lives in the operating system keychain, never in a file.
- Server stores binary sync records, not `.md` files, and synced notes are **encrypted at rest**: each synced vault has its own AES-256 key,
  and note text, the search index and version history are stored sealed under it. The server keeps
  each vault key locked under one master key kept outside the database (since 2026-12), so there are
  no key steps: no waiting for a teammate, no approving a computer, no key to save, and AI tools
  connect without the app. Not sealed: file and attachment contents, titles, file and folder names
  and paths, sizes, timestamps, membership and sharing records. It is **not end-to-end encrypted**:
  the running server uses the key for sync, search, public links and MCP. Details: `docs/VAULT_KEYS.md`.
- **New sign-in notice**: a sign-in on another computer shows a short notice on your other computers
  and sends one email (it never blocks the sign-in); "Sign it out" ends it at once. Account Settings → Profile → Your computers lists every sign-in.
- The macOS app is Developer-ID signed and notarized. Auto-updates on every platform are
  verified with Baalda's own signing key.
- No analytics or tracking in the app. The website (baalda.com) does use analytics: Google Analytics
  (cookies), Vercel Web Analytics and a self-hosted cookieless counter, listed on baalda.com/privacy.

## Platforms and install

- macOS (Apple Silicon + Intel, `.dmg`), Windows 10/11 (`.exe`, `.msi`), Linux x64 (`.AppImage`,
  `.deb`, `.rpm`). Windows/Linux builds are unsigned, so first launch may warn.
- **Updates itself.** Baalda checks for a new version, downloads it, installs it and restarts
  at a quiet moment, on every platform — nothing to click. Every update is verified with
  Baalda's own signing key. On the first launch after one, a short **What's New** shows a
  handful of points covering only the version you just received. To see your version or check
  for an update by hand, open Account settings → About (Vault settings no longer has an Updates
  tab). Releases at
  github.com/naveedharri/baalda/releases.
- **Planned**: iOS app. No web app for editing (public links are read-only pages).

## Hosting options

- **Local only**: no server, no account, free.
- **Self-hosted server**: Node + Postgres. Railway one-click, Docker Compose, or plain Docker.
  On the sign-in card, **Use a self-hosted server** takes the address; the URL is checked against
  the server before it is saved, and you can change it later in Account settings → Connection. An account belongs to one server, so the sign-in form
  always names the server it is signing you in to. Admins can send teammates one link,
  `https://<your-server>/open/connect`, which opens the app and asks them to confirm.
  No plan limits, and Google / Microsoft sign-in and billing are optional switches.
- **Managed server** at `https://api.baalda.com` (the default in the app). Same code as the
  self-hosted server. It is live and self-serve today: a team can sign up, sync and collaborate
  right away on Free, and upgrade to Team from inside the app when they need more people.
  - **Free**: $0, forever. Up to 2 people on the account (the owner counts) and 1 synced vault.
    Each vault can hold a set number of notes and a set amount of attachment storage; the app's
    Upgrade window shows the current numbers. A vault that was already in use before the note
    limit came in keeps all its notes and can add a set number more on top. When a vault is
    full, every note already synced keeps syncing; new notes stay on that computer only, with a
    notice on the note and in the sidebar, until there is room again. The app stops asking
    for each new note once the vault is full: it checks again now and then with a single
    note, and sends them all as soon as the owner upgrades or notes are deleted. When the attachment
    storage is full, a new file, or a new version that makes a file bigger, waits on that
    computer; every other file keeps syncing both ways. The AI connection point (MCP) is included,
    and so is one agent account (on top of the 2 people).
    Images and files embedded in notes (the `attachments/` folder) sync; standalone files in the
    sidebar need Team. Accounts that already had more vaults or members
    keep what they have; they just cannot add more without Team.
  - **Plus**: $8 a month, or $72 a year ($6 a month), one price for the whole account. Up to 2
    people (the owner counts), 10 agent accounts, unlimited synced vaults, 100,000 notes and 10 GB
    of attachments in total across the account, and standalone file sync. Every limit counts
    across all the account's vaults. Moving from Plus to Team happens at once on the same plan:
    only the difference for the time left is charged. A Plus vault can be given only to someone
    on Plus or Team.
  - **Team** (shown as "Most popular"): $10 per seat per month, or $96 per seat per year ($8 a month), with a minimum of 3 seats.
    Every person is a seat, the owner included; agent accounts are unlimited and take no seat. One Team account covers every vault the owner
    has, with unlimited vaults, unlimited notes and attachments, and unlimited people within the seats bought. Adds the Baalda
    Assistant and standalone file sync.
  - **How to buy**: Account Settings → Plan & Billing (the owner). Pick the number of seats and
    monthly or yearly; checkout opens in the browser. Seats can be added later from the same
    tab. When every seat is taken, new invitations are refused until the owner adds a seat;
    pending invitations hold a seat until they are accepted, expire or are cancelled.
  - **Usage**: each vault's Vault Settings → Usage shows its people, notes, attachments and files; Plan & Billing shows one totals line for the account.
  - **If payment stops**: once the paid period ends (or a failed payment runs out of grace),
    every vault on the account syncs read-only for everyone until the owner renews or gets back
    under the Free limits. Notes stay editable on each computer and nothing is deleted.
  - **Existing subscribers** keep the price they pay today, shown in the app as a legacy
    discount; seats added later cost the regular price.
  - **Cancel or change the plan** from Plan & Billing (the owner).
  - The public pricing page (baalda.com/pricing) may lag behind the app. The app is the source:
    tell people they can upgrade in-app now, and use the pricing page to talk to the team first.

## Licensing

Apache 2.0 for the whole app and core server. The `ee/` folder is reserved for future
commercial-only features under a separate licence. The Baalda name is a trademark; forks must
use their own name.

## Roadmap (Planned, not shipped)

From `docs/STATUS.md` Phase 4: rich WYSIWYG editing, vector/hybrid search, AI as a live CRDT
peer, end-to-end encryption, single sign-on beyond Google and Microsoft (ChatGPT only on a server whose operator has a client from OpenAI; Okta, Keycloak and other
OIDC providers), Microsoft group-based access and automatic removal of people a company disables, iOS. Also not built: comments and mentions,
plugins, Office file import.
