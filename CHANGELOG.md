# Changelog

All notable changes to Baalda are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Undo "No access" for everyone.** Owners and admins can right-click a folder or note that was closed to everyone and
  choose Remove "No access" for everyone. AI tools can do the same with `manage_access` and the mode `inherit`.
- **A list of every file type that syncs**, in `docs/FILE_TYPES.md`. Copying files in also names the ones Baalda can't
  share, so nobody finds out later.
- **Large videos in folders.** A folder can now take many large videos at once. They are copied in one after another,
  with a count and a Stop button, and then sync one at a time beside everything else, so notes and small files never
  wait. Closing the app, sleep or a lost connection only pauses them. Baalda checks for free space first and says when
  a computer is too full. People who run a server can set the limit per video, up to 5 GB (`MAX_VIDEO_MB`).
- **Your team's skills in AI apps (#449).** Connect Baalda to an AI app that supports Skills over MCP, such as Claude,
  and the skills your team shares with you appear there as real skills. ChatGPT and other apps keep reading them with the
  skill tools. A skill's page says when an app can't load it. See `docs/MCP.md`.
- **Search inside one folder (#477).** The search API and the MCP tool `search_notes` take an optional `folder`: that
  folder and its subfolders, notes and files, picked before the best results are chosen. A server that can do it lists
  `search-folder` in `GET /health` `features`; an older one ignores the option and searches the whole vault.
- **Search results a page at a time (#481).** The search API answers `nextCursor` when there is more; send it back as
  `cursor` for the next page. The MCP tool `search_notes` does the same with `limit` and `cursor`. A server that can do
  it lists `search-pages` in `GET /health` `features`.
- **One AI connection for several vaults (#479).** When an AI app connects by signing in, tick every vault it may reach.
  Each call works in one of them, with your own access there. Connect the app again to change the choice. Leaving a vault
  ends the connection to that vault only. A token still belongs to one vault.
- **Continue with ChatGPT.** A server with a sign-in client from OpenAI can offer it beside Google and Microsoft.
  It shares only your name and email, never your conversations. The button stays hidden everywhere else.
- **The Baalda command line (beta, #435).** `baalda` keeps a vault in sync with a folder on a computer with no
  screen, such as a server: for AI agents, backups and team folders. Sign in as yourself with a short code you
  allow in the app or a browser, or use an agent's token. It syncs both ways by default, or keeps a read-only copy
  with `--mode mirror`, once, all the time, or in the background (`--background`, `baalda stop`). It runs on
  macOS, Windows and Linux. See `docs/CLI.md`.
- **Messages from Baalda in a small card.** A message can now sit at the bottom right instead of covering the page,
  with a picture, a video, links, or a short question you can answer in one click. Closing it is always fine. For
  people who run a server: see `docs/MESSAGES.md`.
- **Watch video on the start screen.** A "Watch video" button beside the start question opens a short how-to video
  inside the app. It can be made small in a corner or closed at any time.
- **A Plus plan**, between Free and Team, for one or two people who need more room: one price for the account,
  unlimited synced vaults, more notes and attachments, and standalone file sync. Moving from Plus to Team happens
  at once, paying only the difference. The Upgrade window shows all three plans, with Team marked as the most popular.
- **A notice when a vault is full on Free.** A card at the bottom of the sidebar says when a vault on Free
  is almost full or full, and a note that stays on this computer because the vault is full says so at its top,
  with a way to upgrade. Notes already in the vault keep syncing. A vault that was in use before the limit came
  in keeps all its notes and gets extra room on top.
- **A better start for new vaults.** Each new vault asks how you want to start: with your AI (copy one prompt and
  it builds the vault around your work), from one of 8 templates, or with starter notes. An empty vault offers the
  same three.
- **Getting started.** A small list, opened from the top bar, for a first note, sync, connecting an AI and inviting
  someone. Each step ticks itself when you do it, and you can fold the list or hide it for good.
- **Comments (#391).** Leave a comment in a note with Cmd/Ctrl+Shift+M or /Comment: it is written as
  `%%Your name: text%%` and shows as a small bubble with your name. Reply by adding one right after it. AI tools
  read and answer comments the same way, by editing the note. Public pages leave comments out.
- **AI tools know who they work for (#423).** While you're signed in to a synced vault, Baalda keeps a small file,
  `.context/whoami.md`, in the vault folder: who you are, your role, which places you can only view, and what you
  may delete or rename. AI tools working in the folder can read it. Connected AI tools get the same answer from the
  new MCP tool `whoami`. The file stays on your computer and goes when you sign out.
- **Agent tokens in one step, and copy a token again.** Adding an agent now makes its first token and shows it
  to copy. A token can be copied again later from its row (MCP, or the agent's Tokens tab); tokens made
  before this show once only.
- **Delete my account (#453).** Account Settings → Profile → Delete account. It says first what will happen,
  then deletes the vaults only you use, leaves the others, stops a paid plan and signs out every computer.
  A vault other people use must be given away or deleted first. Notes on your computers stay.
- **Transfer ownership (#452).** The owner can offer a vault to another member (Vault Settings → General →
  Transfer ownership). They accept or decline from a notice in the app; nothing changes until they accept.
  A vault on Team goes only to someone on Team. The new owner's plan takes the vault over, and the old owner
  stays in it as an admin.
- **Secrets from files (#445).** A self-hosted server can read each secret from a file (`JWT_SECRET_FILE`,
  `DATABASE_URL_FILE`, …), the way Docker, Compose and Kubernetes secrets are passed in. A file that can't be
  read stops the server at start.
- **Sign-up for your own domains only (#447).** A self-hosted server can let only addresses at its own email
  domains create an account (`SIGNUP_EMAIL_DOMAINS=example.com,example.org`), by password, Google or Microsoft.
  Existing accounts keep signing in, and the app shows the allowed domains under Sign up.
- **No more key steps.** The server now keeps each vault's encryption key itself, wrapped under one master key
  kept outside the database (`VAULT_MASTER_KEY`). Notes stay encrypted in the database and its backups. A new
  computer or a new member opens a vault at once: no waiting for a teammate, no approving a computer, no
  24-word key to save. AI tools (MCP) connect from the browser without the app, and tokens and public links work
  with every app closed. Self-hosts: set `VAULT_MASTER_KEY` and keep a copy offline (see docs/VAULT_KEYS.md).
- **New sign-in notice.** A sign-in on another computer while you are signed in shows a short notice on your other
  computers and sends one email; it never blocks the sign-in. "Sign it out" ends that sign-in at once. Account Settings → Profile lists every computer signed
  in to your account, with Sign out.
- **Make a new join code.** Owners and admins can replace a vault's join code (Invite people → Join code →
  Make a new code). The old code stops working at once; people who already joined keep their access.
- **Sign in with Microsoft (#404).** Work, school and personal Microsoft accounts can sign in with Continue with
  Microsoft, in the app and on the page AI tools use to connect, once the server has a Microsoft app set up
  (`MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`; `MICROSOFT_TENANT_ID` limits it to one company). A Microsoft
  sign-in joins an existing account with the same email only when Microsoft vouches for the address (always for a
  personal Microsoft account; for a work account when its company owns the address's domain). A server can
  also turn off new password accounts (`DISABLE_PASSWORD_SIGNUP=true`): the app hides Sign up and new people use
  Google or Microsoft, while existing passwords keep working. A Google or Microsoft sign-in that the server refuses
  now says why in the app instead of waiting until it times out. Account Settings → Profile lists the ways an
  account can sign in (Password, Google, Microsoft).
- **Agent accounts (#435).** Owners and admins can add an agent (a name, then what it can open): a vault member that is not a person, with no email
  or password, for an AI tool that works on its own (on a server, say). It gets access like anyone (its own level,
  access groups, shared folders), and its tokens, made on its page, reach only what it can. Removing it stops its
  tokens at once; what it wrote stays. Free includes one agent on top of its 2 people; on Team agents take no seat. The Upgrade window lists
  agent accounts on both plans and no longer adds a line about the people already in your vaults.
- **Zoom the whole app (#438).** ⌘ (Ctrl on Windows and Linux) with + or − makes everything bigger or smaller
  in 10% steps, from the normal size up to 150%; ⌘0 goes back to 100%. Ctrl + mouse wheel works
  too on Windows and Linux. A short message says the new size and offers Reset. Each computer remembers its own
  level, also set in Account Settings → Appearance → Zoom.

### Changed
- **A page asks to read your notes only once.** After Allow it does not ask again, also when the page changes.
- **Notes start at a width of 120 characters** instead of the full window. A width you or your vault chose stays.
- **New sign-in card.** It says why it is open (turning on sync, joining a vault, accepting an invitation), shows the
  vault it is about, and keeps the self-hosted server one click away. The top bar is flat, with a line under it.

- **An invitation link asks first** when you are already signed in: “Join this vault?”
- **A folder remembers which server it belongs to**, and asks once before it syncs with another address.
- **A new version of a picture that other notes show** needs Can edit on those notes too.
- **An AI token can have an end date:** 30 days, 90 days or a year. Without one it works until you remove it.
- **Taking someone out of a vault makes a new join code.**
- **Self-hosting:** a blank setting counts as not set, and the Coolify stack passes the usual optional settings on. Both
  setup guides say how to choose who can make an account.
- **Performance, reliability and security improvements** across the app, the server and the command line.

### Fixed
- **Personalizing a template with your AI leaves only your notes.** The prompt now tells the AI to take out the template's
  example notes and the folders you don't need, after showing you the plan.
- **A replaced picture now shows everywhere (#480).** Replacing a picture in `attachments/` with a new one of the same
  name could leave the old one on other computers and on shared pages. Every computer, open note and shared page now
  shows the newest. When two people replace it at once, the team's version stays and Baalda says so.
- **A large upload no longer stops halfway.** When the connection went quiet without closing (a Wi-Fi change, a computer
  that slept), the rest waited until the app was opened again. It now goes on by itself within a few minutes.
- **Reverting a vault with a folder closed to everyone** works again for an owner or admin who can open that folder.
  When something really is hidden from them, the message names the folder.
- **"Set as my home" and "View source"** in a dashboard's ··· menu work on a Mac.
- The revert window now says what happens to files: they come back too, and files added since then stay.
- New note at the top of a vault you can't add to now tells you to make it in a folder you can edit.
- **Two notes or files with the same name are both kept.** When two people add different ones under one name, the
  second becomes `plan (1).md` or `video (1).mp4`, then `(2)`, also when both are made at the same moment. A file dropped onto a name already in the folder is numbered the
  same way (it used to be `video 2.mp4`).
- **Moving files and folders around is more reliable.** A folder moved to the Trash leaves the team's computers in
  seconds, files in a folder you rename while they are still syncing always arrive, folders that trade names keep
  their own sharing, and a new file never gets mixed up with one that used to be there. A copy of a large video no
  longer uploads again.
- **Freeze vault root** now reaches every open app at once, without restarting it, and never goes back to its old
  setting when the connection drops. An owner or admin whose own access doesn't include the top of the vault is
  told where to change it, instead of to ask an owner.
- **Every note in a folder you drop into the sidebar syncs at once.** A few could show "didn't sync" because they were
  sent before their folder, and then stayed on your computer for a while.
- **Opening Baalda with no internet.** Your account stays, marked Offline, instead of "Local only" and a sign-in
  button; notes open at once, no banner asks you to try again, and syncing starts by itself when you are back online.
- **Two computers with different versions of the same attachment no longer keep sending theirs over and over.**
- **Things keep reacting to the mouse after you resize the window or come back to the app (Mac).** Sometimes
  nothing lit up under the mouse until it was clicked. The app now notices this and puts it right.
- **The window can be moved by its top while a pop-up is open.**
- **The same space under the properties in every note**, also when the text starts on the very next line.
- **Edits saved at the same moment (#471).** The server no longer drops an edit that is saved while it is tidying
  up that note's history, and a device that connects again is always sent it.
- **Exporting a vault, folder or note to the place it is already in makes a copy beside it.** It used to empty the
  original. Importing or exporting a folder into itself no longer goes on without end, and big files import without
  using much memory.
- **Baalda is faster**, most of all with many notes or files: turning on sync, joining a vault, opening one, adding or
  deleting many items, small files, search, and changes made by other programs.
- **Files deleted in the app stay deleted**, also when they were a large part of the vault.
- **New notes keep their name and text** when they are renamed, moved, deleted or edited in the first seconds after
  they are made, also on teammates' computers.
- **A deleted note stays deleted.** A note, folder or file deleted or renamed on disk at the same moment a teammate's
  change came in could come back for everyone.
- **Pictures whose name ends in the wrong type now sync.** A JPEG saved as `.png`, for example, stayed on one computer.
- **Less needless asking in the background**: the app no longer repeats requests that can't succeed yet.
- **AI tools** get a plain answer when a vault is full, and no longer have to name the vault when they reach only one.
- **Many notes renamed at once arrive everywhere.** After a script or an AI renamed most of a vault's notes, other
  computers could keep the old names.
- **A vault folder that OneDrive, iCloud or Dropbox also copies**, or that two apps have open, no longer ends up with the same
  text twice in a note.
- **Every note opens**, however deeply its text is nested, and notes or sync rules with very odd text no longer slow the app.
- **A note renamed from "Untitled" is found by its new name** in search and by AI tools.
- **Your vaults and settings are kept** when the computer goes off or the disk is full while they are being saved.
- **Picking a suggestion for `[[` no longer adds two brackets too many.**
- **Two programs writing the same note at the same time keep every edit.** When programs or AI tools on two computers
  changed one note many times a second, some lines could go missing.
- **The command line on your own server.** It now also works when the server doesn't use vault keys, keeps each folder
  with the server it belongs to, never syncs one folder twice, and says so when the vault was deleted.
- **New vaults show up by themselves.** A vault you make, join or lose on another computer or with the command line now
  appears in (or leaves) your vault list at once, with no restart.
- **Signing in a command line looks right.** The code box and buttons in the app and on the web page match the rest.
- **Deleting the vault you have open works on Windows.** Windows refused to move the folder while Baalda still had
  files open in it.
- **Notes an AI moves land in one place on Windows.** When a note or folder was moved by someone else (or an AI
  tool) while another program on a Windows computer had the file open, that computer kept the old copy, wrote the
  note a second time at its new place, and could bring a deleted folder back for everyone ("Folder was kept").
  The note now waits where it is and moves as soon as the file is free, with any edits made meanwhile.
- **Changes reach a note that another program has open.** When a teammate's or an AI's change could not be
  written into a note because another program had its file open (Windows), the file stayed behind until the
  note's next change. It is now written as soon as the file is free, and the "Couldn't save" notice clears.
  A failed save no longer leaves a hidden copy of the file beside it.
- **Quieter, faster server restarts.** Work the server does on its own (search updates, clean-ups, billing and
  invitation checks, attachment sweeps) runs when something calls for it or when its turn comes, no longer all at once
  at every start; pending search updates are kept across a restart. Search answers only notes and files that match.
- **Links open when clicked (#448).** A web address in a note opens in your browser even when it is written
  without `https://`, in `<...>` or in capitals, and a bare address or `<https://...>` is clickable too. A
  Markdown link to another note (`[text](Other%20note.md)`) opens that note. A link that can't open says so in
  the log instead of doing nothing.
- **Security fixes.** Invitations and join codes are harder to misuse, and content hidden from someone stays out
  of their reach in more places (attachments, Trash and diagrams in notes). A link in a note can no longer move
  the app's window to a web page; web links open in your browser.

- **Dashboards keep answering on big vaults (#437).** A dashboard that asked many things at once was refused
  ("Too many pending requests"), and one stuck answer could block every later one. Now every question is answered,
  requests past 20 wait their turn instead of being refused, and a stuck one is answered with an error before the page
  gives up. Checking what you may read no longer downloads the vault's whole list for each question: the answer is
  reused for up to 15 seconds while Baalda is connected (dropped at once when your access changes) and 2 seconds
  otherwise, and saving the page's scroll position or widget state doesn't ask at all. On a 6,000-note vault, 100
  reads one after another took 35 seconds and now take under half a second; 800 questions at once are all answered
  in under a second.
- **The backlinks card stays inside the window (#442)** and lists each linking note once.
- **Keyboard shortcuts work as soon as the window is in front**, without a first click, after opening or reloading.
- **MCP: Can edit everything reaches the top of the vault.** Someone on Can edit everything (a person or an agent)
  can now create notes and folders at the top level over MCP, as in the app. Before, only owners and admins could.
- **Moving a picture by copying it and deleting the old folder no longer undoes itself.** When a file's
  folder was deleted and the same file appeared in a new folder within a few seconds (a copy-then-delete
  move, as across disks), the deleted folder and file came back and the new copy disappeared. Files moved
  into a brand-new folder now register that folder first, and a sync pass never moves a file back to
  where it was just moved from.
- **A deleted folder no longer comes back when a picture in it was still downloading.** A download
  that failed (a slow connection, or the folder deleted meanwhile) left the folder it had made, empty; the
  app then registered it as a new folder and it came back on everyone's computer. A failed download now
  removes the empty folders it made.
- **MCP names files where they are now.** `list_attachments`, `read_attachment_text` and file hits in `search_notes`
  gave a renamed or moved file's old path, so reading it by its real path failed.
- **Home and pinned rows line up with the notes below:** the same ⋯ in the same place, and the Home row has no grey
  background, with the same hover colour as the other rows.
- **Attachment downloads no longer overload the server (#343).** Opening an `attachments/` file uses the same
  reference check as the attachment list and asks the notes that link the file first (`blob_refs`). Before, every
  download read the full text of every note the person could read; since 0.1.113 that is everyone's path in a vault
  with a Private item, and a file no note mentions hit the statement timeout every time. A note that names thousands
  of attachment paths (an HTML app, say) no longer makes the list or a download time out either: the check reads the
  shorter of a note's reference excerpt and its text, and no longer costs the square of the paths a note names. A file
  whose path ends part way into its own folder's name (`attachments/attach` beside `attachments/attachments/…`)
  is no longer refused. Who may open what is otherwise unchanged. The attachment shadow log says each disagreement
  once per vault every 10 minutes, with counts, instead of once per request.
- **Public link pages show the note's files (#434).** Videos and audio now play on the page instead of showing as
  broken pictures; PDFs and documents open or download from a link. A picture beside the note, a file renamed or
  moved after it was added, a name with spaces and a picture size (`![x|300](…)`) all load. The heading is the
  note's file name, as in the app (a note renamed from "Untitled" kept "Untitled"). The link now opens only the
  files its page shows, not any path written somewhere in the note.
- **A note with a very long unclosed link is indexed again.** A link like `![](attachments/…` that runs on for
  thousands of characters was read as one path too long to store, which failed the note's whole link update (its
  other attachments and note links stayed out of date) and stopped a vault-wide link rebuild at that note. Such
  runs are now skipped: no file path is that long.
- **View-only notes.** The status chip at the top no longer says "Read-only" (it only says how syncing is going), and
  the view-only banner sits in line with the faces of who is here, above the title at any window size, without naming
  who can edit.
- **New vaults never send plain text.** A vault this computer can encrypt is keyed before the first sync sends
  anything, and a vault that "Turn on sync" creates is keyed before its first note goes up. Before, a new vault's
  first notes reached the server unencrypted in the seconds before the key was set.
- **Windows stall during sync with many folders (#428, PR #430).** The folder swap check indexes its evidence once
  per check instead of scanning every folder for every note, so a vault with thousands of folders no longer blocks
  the window for seconds.
- **Big graphs move smoothly and settle.** On vaults over 8,000 notes the layout leaves out the overlap check (about
  420 of every 495 ms per step on a 10,000-note vault), notes glide between layout updates, a setting change settles
  in seconds instead of about 40, and a filter change keeps the current layout instead of starting over. Links fade
  further as their number grows, so a big graph is no longer a white disc.
- **The globe is solid.** Its surface is drawn (it was hidden under the graph's background), the far side is hidden,
  and only links with both ends on the front are drawn.
- **Loaders and graph panel.** The skills lists on a member, a group and a skill's Shared with tab load with a skeleton
  like Activity's instead of a blue box, and the graph panel's filter box, Color by switch and shape tiles use the
  panel's own greys instead of a blue tint.

### Changed
- **Upgrade window.** The Free plan card lists its real note and attachment limits, which come from
  the server; the yearly price is shown per seat per month; feature lists show ticks; the plans sit in the
  middle of the window. Adding a second agent on Free offers the upgrade right there.
- **A deleted vault leaves every member's computer.** When the owner deletes a vault, it is removed from the other
  members' computers too, the same as being removed from it; a computer that was closed does it when it next opens.
  "Make local only" still leaves everyone's copy.
- **The graph opens on Ring.** Ring is the default shape; saved graph settings keep their tuned values and move to
  Ring once.
- **0.1.125 (silent).** A Plus plan, a better start for new vaults with templates and Getting started, clearer limits on Free, and more reliable drag and drop in the sidebar.
- **0.1.124 (silent).** More reliable sync when another program has a note or file open, and when an AI tool moves notes and folders.
- **0.1.123 (silent).** Comments in notes, AI tools told who they work for, giving a vault to someone else, deleting your own account, and self-host options for sign-up domains and secrets from files.
- **0.1.123 (silent).** Comments in notes, AI tools know who they work for, delete your account, give a vault to someone else, agent tokens in one step, quieter and faster server restarts, more reliable sync.
- **0.1.122 (silent).** The server keeps each vault's key, so new computers, new members and AI tools need no key steps; a notice for new sign-ins; more reliable sync.
- **0.1.121 (silent).** Performance, reliability and search improvements.
- **0.1.120 (silent).** Security updates.
- **0.1.118 (silent).** Attachment downloads no longer overload the server (#343), public link pages show the
  note's files (#434), pinned rows hold the star, the graph opens on Ring, and view-only notes get a cleaner status chip.
- **0.1.117 (silent).** New vaults are encrypted before their first note, the Windows stall with many folders (#428),
  smooth big graphs and a solid globe, skeleton loaders for skills lists, updates that wait for every platform's
  build, and release builds that retry Mac jobs GitHub never gave a machine.
- **0.1.116 (silent).** The Windows app builds again: its WebView2 bindings match the version Tauri 2.12 uses, so
  Windows gets the 0.1.115 changes.
- **0.1.115 (silent).** Security updates (`hono` 4.13.23 and `@hono/node-server` 2.1.11 on the server; `zip` 9 and
  the updater plugin 2.14 with Tauri 2.12 in the desktop), Linux plays local audio and video embeds and the AppImage
  bundles its media plugins (#424), and a shorter README.
- **0.1.114 (not silent).** Access groups (with templates on the empty Access groups page; join codes can add people to
  groups) and a per-person access model (Can edit everything / Can view everything / only what's shared), vault sync
  rules as a `.baaldaignore` file with code files syncing by default, the Account Settings → Vaults card grid with
  local-first New vault, folder moves, renames, swaps and rings that keep each folder's notes and sharing, the
  save-your-key popup once after a vault's first sync, a What's New video that opens on YouTube, staging builds that open
  What's New with the commits since the previous staging build, and access removals and returns that finish cleanly
  while a share is still downloading or being edited.
- **Scoped members' attachments, again (0.1.94, #343).** The attachment list for members without vault-wide
  access no longer reads the full text of every note they can read: each note keeps a small
  reference excerpt (`note_index.ref_text`, migration 063, the text after each place a path can
  start), so a vault of multi-megabyte HTML notes costs its references, not its text. Same answer;
  notes not yet excerpted are read in full and backfilled in the background. Migration 063 also
  splits attachment rows that a copied file adopted before 0.1.92, which kept the re-upload loop
  going for those objects.
- **Agent Skills (0.1.94).** Share a skill with specific people (Everyone row plus per-person Required /
  Optional / No access, migration 062; hidden skills leave the list, page, manifest and MCP);
  drop a `.zip` or `.skill` on the Team grid to upload; new skills start Required; failed installs
  retry every 10 minutes up to 3 times; Use team version can replace another owner's folder (backed
  up first).
- **Security (0.1.93).** Desktop `rustls` 0.23.45 → 0.23.46 (Dependabot alerts on session debug output, brotli
  certificate decompression, ServerHello key-exchange poisoning, ECH rejection).
- **Postgres tuning (0.1.92).** The server sets `work_mem` to 16 MB on its own connections
  (`PG_WORK_MEM`) so small sorts stop spilling to disk; migration 061 indexes `blobs.org_id` and
  enables `pg_stat_statements` where the database role allows it; DEPLOY.md notes memory limits
  for Postgres on usage-billed hosts.
- **Scoped members' attachments (0.1.92, #343).** The attachment list for members without vault-wide
  access no longer times out on large vaults (one set-based text scan instead of per-embed offsets);
  an attachment copied into a folder now registers as its own file and gets its own server row, so
  changing or deleting the copy no longer removes the attachment and sets off re-uploads.
- **Settings polish (0.1.91).** Vault Settings → MCP: new tokens are created in a dialog that shows
  the token with Claude Code, Codex (`codex mcp add`) and other-app setup, so the page no longer
  jumps; Revoke asks first; a banner links Baalda's listing in Claude's connector directory on the
  managed server. Plan & Billing shows people as cards with picture and last active instead of their
  vaults. Account Settings → Vaults header buttons match the app's other page headers.
- **Agent Skills (0.1.90).** "Add to team" and marketplace imports (one skill or Import all) start as
  Required, so they install on everyone's computer; a skill new to a device glows for every member,
  not only the admin who added it; the desktop re-checks skills every 2 minutes and when the app
  comes back to the front, since the live frame only covers the open vault.

### Added
- **Agent Skills (0.1.89).** Vault Settings → Agent Skills: owners and admins create, upload (.zip),
  import from GitHub marketplaces (Anthropic, OpenAI and BenAI built in) and publish versioned team
  skills; Baalda installs them into Claude (`~/.claude/skills`) and Codex, Cursor, Gemini CLI, Copilot
  and OpenCode (`~/.agents/skills`), Required or Optional per skill, live on every member's app.
  "On this device" lists the skills already on the computer and adds any to the team. Account Settings
  → AI tools shows each tool's state. Server: migration 060, `/api/skills`, the `skills-changed` vault
  frame and MCP `list_skills`/`get_skill`/`read_skill_file`. See `docs/SKILLS.md`.
- **Push-to-talk in the side panel (0.1.89).** The talk button moved from the toolbar into the side
  panel's tab strip, replacing the duplicate Versions tab; who is talking still shows in the toolbar.
- **A version before any large deletion (server).** When one edit removes most of a note, the
  server first keeps the note as it was, shown in Version History as "Before large deletion".
  Owners and admins can also list notes damaged by past sync bugs (emptied, or full of repeated
  punctuation), review the proposed version for each and restore the ones they choose
  (`GET/POST /api/vaults/:vaultId/recovery`, `pnpm run recover:notes`). Every restore can be
  undone from Version History (#200).
- **Reset local copy (desktop).** Settings → Vaults (on the open synced vault's row) and the Health
  diagnostic tools offer "Reset local copy": after a confirm that names any notes whose changes
  haven't reached the server, Baalda stops sync, permanently deletes this device's folder of the
  vault and restores it from the Remote Vault. Nothing changes for the team. Rust refuses anything
  but the open vault root itself (no link, home folder, vaults folder or folder without `.context`)
  (#228).

### Fixed
- **Attachment list for members with folder access (0.1.89, #338).** The list no longer times out in
  large vaults for members without vault-wide access; the permission filter is set-based with the
  same results.
- Hiding Home unsets the personal Home and disables Home startup/navigation on
  this device. Publishing vault Home adds view access without imposing a lock
  on owners, admins or existing editors; ordinary Access controls remain in charge.
- Shared Home and pins resolve canonical synced identities, recover missed updates on reconnect,
  and follow changes while viewing the shared Home. Publishing Home waits for content sync and
  atomically adds the normal read-only file share when no explicit file permissions exist.
  HTML previews reload on changed content even when the filesystem event is already indexed;
  duplicate content leaves interactive frames intact. Pinned rows have more breathing room,
  and New note / New folder lead both sidebar context menus.
- **A view-only note stays view-only while it reconnects (desktop).** Each time the open note's
  connection renewed (its token refresh, any access change in the vault, a network blip), the app
  briefly reported the vault's "Synced" in place of the note's view-only grant. For up to about
  two seconds the View-only banner disappeared, the note flickered and could be typed into, even
  though the sidebar still showed the padlock. The server already refused those edits; the app now
  keeps the note read-only for the whole reconnect, and a note this session already knows is
  view-only opens read-only from its first frame.
- **A missing vault folder can be recovered in place (desktop).** When the open vault's folder is
  moved, renamed or deleted, the banner now says "This vault's folder is missing. It was moved,
  renamed or deleted." and offers **Restore here** (recreate it at the same path and sync
  everything down) and **Locate folder…** (pick where it went), plus **Switch vault**. A local-only
  vault gets Locate folder… only. While the folder is missing the open tabs close, the sidebar
  shows "Folder missing" instead of the path, the sync pill reads "Paused" instead of "Synced",
  and Settings → Vaults shows a "Folder missing" badge with the same two actions. Launching with a
  synced vault's folder already gone shows the same wording and actions in the Set-up prompt; both
  paths run the existing set-up logic. A local-only vault's vanished folder is now detected too (#228).
- **The Access panel no longer says "Shared" for a person in a Private vault (desktop).** Viewing
  one person's access now shows a level (Can edit / Can view / No access) instead of the vault-mode
  words, so an owner who keeps full access in a Private vault reads "Can edit", not "Shared". The
  Set-access tiles for Specific people use the same words, Everyone's Private tile says "Hidden
  from the team. You and admins keep access.", and "No access" is disabled when the only person
  chosen is you and you own or administer the vault.
- **A note renamed outside the app in the same second as an edit kept its identity (desktop).** The
  edit's push made the server announce `registry-changed`, and that frame ran a registry pull inside
  the rename's 2.5 s grace window: the new name registered as a brand-new note and the old one was
  re-materialized from the server. The frame's pull now waits for the delete drain whenever a note
  delete is pending, exactly as it already did for a vanished folder (#221).
- **Reorganising a vault with the app open (desktop).** A folder moved or renamed outside the app
  (Finder, `mv`, a script) arrives as one watcher event for the folder, so it used to be missed:
  every note under it got a second identity. The watcher now reports `gone` on `tree` changes, and
  the delete drain pairs a vanished registered folder with a new one by sub-path and content hash
  (at least 80% byte-identical) and applies ONE server folder move, keeping every id. A vault root
  that is renamed, moved or unmounted now stops every structural step, refuses Rust writes that
  would re-create it, and shows a banner to reopen it. A live delete above the blast-radius cap asks
  "Delete for everyone" or "Restore" instead of being silently undone. The first pass after opening
  shows a one-time notice when renames, moves or deletes were made while the app was closed (#221).
- **Symbolic links no longer fork notes or overwrite newer text (desktop).** A link inside a vault
  is treated as absent by every identity check (materialize, the delete drain, the watcher), and
  note writes are refused at or through a link instead of landing on the real file; refusals show
  in Health, which also warns about links in the vault and flags two notes that resolve to one
  file. Egest is now a compare-and-swap: a file that changed since the doc last saw it is merged in
  rather than overwritten. Vaults opened through a symlinked or non-canonical root (such as
  `/var` on macOS) receive watcher events again (#216).
- **MCP connectors now always ask which vault to use (server).** A client that was already signed
  in in the browser skipped the vault picker, so its connection failed on every call for anyone
  in more than one vault. Such a connection now also returns a clear "no vault selected" error (#211).
- **Crash when copying from a note (macOS).** Rich copies wrote the system clipboard from a
  background thread while the webview wrote it on the main thread; the race could crash the app.
  The native write now runs on the main thread (the clipboard plugin is replaced by a write-only
  `clipboard_write` command), and selections without attachments are copied synchronously with no
  native write at all, which also removes the spurious "Could not copy attachments" toast.
- **Selections inside code blocks are visible again (desktop).** CodeMirror sets the selection
  layer's z-index inline, which overrode the theme and hid the highlight under the code-block well.

### Changed
- **Leftover edit history is reclaimed automatically (desktop).** Local history for notes the vault
  no longer has used to wait for a manual Reclaim in Health. The same sweep that runs at vault open
  now also runs while a live session is idle: 5 s after a registry pull, and right after a delete
  drain or a revocation removes a note (at most once per 5 s, pinning every doc still in flight).
  Health no longer lists "Leftover edit history" or offers Reclaim; the Local history summary
  still reports the amount.
- Wiki-links to notes that do not exist are greyed out and no longer create a note when clicked (desktop).
- **Cleaner banner buttons (desktop).** Banner actions are compact pills of one height; secondary
  actions such as "Keep as local vault" and "Open Health" are outlined instead of a grey box, and
  the banner text is softer so the heading stands out.
- **AI (Beta) settings page hidden (desktop).** Removed from the Vault Settings menu behind a
  `SHOW_AI_TAB` flag; any request for it opens Health instead. The code is unchanged.
- **Calmer sync status (desktop).** The "N notes didn't sync" banner is gone, and the top pill only
  reads "Synced" or "Syncing N/M": per-note failures no longer turn it amber or leave it stuck. A
  mapped note the server did not name on connect counts as synced everywhere. Sidebar folders show
  x/y only during a run and settle to green dots, with tooltips matching the badge. The Health page
  drops the status card, stat row and "Copy diagnostics"; its comparison counts text notes, files,
  folders and file storage on the same basis on both sides; and "Needs attention" is one
  de-duplicated list ("Only on this computer", "Only on the Remote Vault", then issue groups with
  one-line rows and bulk actions). The Health entry carries a grey count for failures that need the
  user. The Cloud note-limit upgrade strip is kept.

### Security
- Remove the vulnerable `sprintf-js` dependency (GHSA-hp3w-g68c-fv3c) by overriding
  Mammoth's CLI parser with `argparse` 2.0.1, which retains its v1 compatibility
  API without depending on `sprintf-js`. DOCX preview conversion is unchanged.
- **Dependency updates.** All 40 open Dependabot alerts resolved by bumping `nodemailer` (7 → 9),
  `hono`, `undici`, `vitest`, `@dicebear/initials`, `nanoid`, `postcss`, `browserslist` and
  `baseline-browser-mapping`; no source changes.

### Fixed
- **Setting whole-vault access for specific people returned HTTP 500 (server).** The vault branch
  of `clearResourceOverrides` skipped parameter `$2`, which Postgres cannot type (`42P18`); it now
  numbers its parameters without a gap. Everyone, folder and file selections were unaffected.
- **Shared binaries flipped between teammates' versions (desktop + server).** Doc-bound tree
  binaries now sync three-way against a per-file base persisted in `.context/config.json`
  (`fileBases`): only-server-changed downloads, only-local-changed uploads with `baseSha`, and no
  base / all-differ keeps the server copy after saving the local one to `.context/trash`
  (`copy_to_trash`). Intent and the legacy POST refuse a stale base with 409 `stale_base`; clients
  sending no base are unchanged. Two devices holding different bytes used to re-upload over each
  other forever because `retireSupersededDocBlobs` keeps one version per doc.
- **Deleted notes re-registered forever (desktop + server).** Registering an id the server holds
  soft-deleted now answers `note_deleted` (409 / per-item conflict, no `registry-changed`
  broadcast) instead of a no-op `created`; `planInbound` keeps suppressing a tombstoned id whose
  local copy was kept; `whenSynced` rejects as soon as a doc turns terminal and `ContentUploader`
  records it as a permanent failure instead of waiting 10 s per slot.
- **Binary upload refusals (desktop).** 0-byte files are settled instead of registered and refused
  (`invalid_size`) every pass; 400/403 upload refusals are surfaced like 413/415 instead of retried;
  a file deleted from disk before its bytes uploaded now removes its bare `files` row.
- **Vault channel hello timeout.** The desktop loads its manifest before opening the socket so
  `hello` goes out immediately; the server's `HELLO_TIMEOUT_MS` is 30 s (was 10 s).
- **Billing: live subscriptions on deleted vaults.** A webhook that leaves a live, non-cancelling
  subscription on a tombstoned vault owned by a local user requests cancel-at-period-end at the
  provider (best-effort, idempotent, logged).
- **Shared-note sync reliability (desktop + server).** A note's file is merged only after the first
  server pull (three-way against the pre-pull state), so an edit already on the server can no longer
  be re-inserted; a persisted per-note disk base stops an older file from undoing newer text; the
  open/close handoff between the editor and background sync no longer runs two copies of a note;
  typed changes are trimmed to the text that actually differs; server content replacement applies
  only the changed span.

### Added
- **Sidebar: Name (Z–A) and per-folder sort (desktop).** A third sort, Name (Z–A), puts dated
  notes like `2026-09-23` newest first (folders reverse too). Right-click a folder → "Sort this
  folder by" to give it (and everything under it, until a deeper folder sets its own) a sort of
  its own; "Vault default" drops it. It replaces the base sort for that subtree — a hand-made
  drag-and-drop arrangement still sits on top. Device-local, per vault (`context.folderSort:`),
  and it follows folder renames.
- **Make a vault local only (server + desktop).** `GET /api/orgs/:orgId/unsync-preview`
  (owner; counts notes/files/folders/`attachmentBytes`/members/publicLinks/mcpTokens/
  checkpoints plus the live `subscription` `{status, currentPeriodEnd, cancelAtPeriodEnd}`),
  `POST /api/orgs/:orgId/unsync` (`{confirmName}`; 409 `name_mismatch` and NOTHING is
  touched, 403 `owner_only`, 404 `vault_not_found`, 502 `subscription_cancel_failed`), and
  `GET /api/orgs/:orgId/status` (404 `vault_not_found` vs 403 `not_a_member` — the one probe
  that tells "the owner made it local only" apart from "that folder is someone else's").
  The teardown is `deleteVaultEverywhere`, SHARED with `DELETE /api/orgs/:orgId` so a second
  hand-written purge cannot drift from its table list: money first (a provider that will not
  cancel aborts with a 502 before anything is destroyed), then the rows, then every session's
  `activeOrganizationId` nulled. `GET /api/folders|/notes|/files` now answer **404
  `vault_not_found`** for a vault row that is gone instead of `200 []` — an empty listing
  reads as "everything you hold was revoked" and the inbound planner would remove the lot,
  so the listing has to throw. Desktop: a danger-zone action in Vault Settings behind a
  type-the-name confirm, `lib/vault/unsyncPlan.ts` for the local half, a
  `VaultUnsyncedBanner` and `stampedOrgGone` in the store for a folder whose vault is gone.
  The `.md` files on disk are never touched.
- **Bulk note deletes.** `POST /api/vaults/:vaultId/notes/delete-batch` soft-deletes up to
  `batchMaxNotes` ids in one request: scoped to the vault (an id with no live `notes` row
  here never reaches the resolver), per-doc `effectivePermission` through the shared
  `ResolverCache`, `NoteDeleteResult` `deleted` | `denied` | `error` per id, ONE
  `registry-changed` for the batch, and `evictDoc` off the response path. The desktop's
  `registry.deletePaths` takes it above `BULK_THRESHOLD_DOCS`.
- **Bulk sync engine (server + desktop).** Above `BULK_THRESHOLD_DOCS` (25) the desktop
  registers folders/notes/files through `POST /api/vaults/:id/{folders,notes,files}/batch`,
  pushes content through `POST /api/vaults/:id/docs/batch` (base64 Yjs V1, per-item
  `effectivePermission`, `expectEmpty` re-checked under the per-doc lock so a seeded push
  can never double a teammate's text), and downloads a whole vault through a paged, gzipped
  bootstrap (`POST /api/vaults/:id/bootstrap` + `GET …/bootstrap/:sid?cursor=`) applied by one
  Rust IPC per page (`apply_bootstrap_batch`), which writes a file only over nothing
  (missing or 0 bytes), reports identical bytes `unchanged` (still committing the CRDT rows,
  the crash-mid-page idempotency), and answers `conflict` for differing content so the
  per-doc merge path handles it. Server-only notes materialize through one
  `materialize_notes_batch` IPC per chunk. Registry reads gain keyset pagination
  (`limit`/`after`); the vault channel hello gains `mode: "live-only"`. Resume state lives
  on `VaultSyncConfig.bootstrap`; a 404 on any bulk route is a terminal `server_too_old`
  error with no silent per-note fallback. Migration 030, env keys `BATCH_MAX_*` /
  `BOOTSTRAP_*` (see `docs/DEPLOY.md`). 5,000 docs bootstrap in ~0.7 s server-side with a
  constant 5 queries per page.

- **Heal and bulk actions on the Health checks (desktop).** A failing check row now
  carries the whole-check buttons its items allow: "Delete all" on empty or unreadable
  notes, "Save copies" on unreadable and oversized ones, "Empty trash", and a single
  accented **Heal** on the six findings Baalda can fix itself — rebuild the index
  (stale index, markdown not picked up), reclaim leftover history, reset the history of
  every heavy note, create the empty notes a broken `[[wikilink]]` points at, and rename
  illegal Windows filenames to legal ones through the path that preserves `doc_id`.
  Destructive runs confirm once, with the true count, in the page's existing dialog;
  the row then reports "Deleted 11 of 12 · 1 failed" inline (never only a toast), lists
  what it left alone and why, and the checks re-run afterwards. Case collisions, long
  paths, duplicate titles, broken properties blocks and missing embeds stay MANUAL on
  purpose, and each now says so in its own "What to do". Wording and the per-check
  action table live in `lib/health/checks.ts`; the planning, skip rules and execution
  loop are pure and injected (`lib/health/checkActions.ts`), so all of it is tested in
  Node with no vault underneath.
- **Files in the Access panel.** `GET /vaults/:id/access-tree` now returns the
  vault's `files` rows beside its notes, and the panel lists them with the
  sidebar's own glyph. They were already enforceable — one
  `shares.resource_type = 'file'` namespace, one `effectivePermission`,
  `locateDoc` reading `notes` and `files` in one union — so a `.pdf` obeyed its
  folder's grant while being the one thing in the vault whose access could not
  be seen or set. `AccessEntry.kind` splits `note` from `file` for the glyph
  and the noun; `accessResourceType` maps both back to the server's one `file`
  type, so nothing about the wire changed. The local-tree fallback emits a file
  row only for a path this device has registered (no `files` id, no share to
  name), and a hidden root `attachments/` blob has no row at all.
- **`S3_KEY_PREFIX` (server, operator-only).** Optional prefix on every NEW blob object
  key (`<prefix>/vaults/<vaultId>/<sha256>`), so staging and production can share one
  bucket. Slashes are stripped, `..` is refused at startup, and rows keep storing the
  full key — reads, deletes, GC and `migrate-blobs` still resolve objects written under
  any earlier prefix.
- **Tree binaries sync (desktop, Stage A).** `list_binaries` walks the whole vault for
  registry binary formats (not only `attachments/`), sharing the `attachment_hashes`
  cache; each tree binary is registered as a server `files` row via `POST /api/files`
  with the local `files.id` (persisted under `files` in `.context/config.json`) and
  uploaded with `docId` so the server's resolver ACL applies. Downloads of tree paths go
  through `write_tree_binary` (its own guard; `ensure_attachment_rel` untouched for
  server-supplied `attachments/` paths) and are remembered for one watcher echo. Any
  `syncAs: attachment` change now routes to attachment sync instead of the note path.
  Extracted text is pushed to `PUT /api/vaults/:id/blobs/:blobId/text` after
  `files-indexed`. Rename of a tree binary still does not propagate (pinned test; Stage B).
- **Attachment transport (desktop).** `AttachmentSync.pass` uses the server's
  `intent → PUT → complete` flow when offered (404 ⇒ legacy POST, remembered per server
  URL): a dedupe hit sends zero bytes, 402 aborts the pass with one toast, 413/415 skip
  the file permanently, `upload_incomplete` retries the PUT, multipart parts carry ETags.
  Bytes move through Rust (`attachments.rs upload_file`/`download_file`, `reqwest` with
  `redirect::Policy::none()`, no bearer on presigned URLs, hash-as-you-write into a
  `.tmp` then rename). `list_attachments` caches `(size, mtime, sha256)` in
  `attachment_hashes` inside `.context/index.sqlite` and hashes misses with the streamed
  `sha256_file`, so a vault of videos is no longer re-read on every reconcile.
- **Search over files.** `index.rs` gains a tier-2 `files`/`files_fts`/`file_text`
  schema for every surfaced non-note file; `extract.rs` pulls text from txt/csv/json/
  code, html (tag-stripped), docx/xlsx/pptx (`zip` + `quick-xml`) and zip entry names,
  with size caps, an unzip guard, `catch_unwind` around parsers and control-char
  stripping so binary-derived text can never forge a `<mark>`. Extraction runs on one
  per-vault worker thread (`extract_worker.rs`) outside the index mutex, cached by
  sha in `file_text`. `search_all` merges both FTS tables (notes win ties); results
  carry `kind`/`ext`, and `SearchPanel` badges file hits. `get_file_text` IPC and a
  coalesced `files-indexed` event are the hooks for the server-side `blob_text` pass.
- **Format registry + viewers.** `src/lib/formats.ts` is the single authority for
  what a file is (surface/open/embed/mime/syncAs/maxBytes), kept in lockstep with
  Rust `vault.rs ALLOWED_EXTS`/`NOTE_EXTS` by `formatsLockstep.test.ts`. `FilePreview`
  routes to lazy viewers: video/audio (native), csv (`lib/csv.ts`), code (read-only
  CM6), docx (mammoth through `editor/sanitizeHtml.ts`), xlsx (`read-excel-file`),
  and a `FileCard` fallback so nothing surfaced is a dead click. In-note embeds gain
  media, csv and file-chip widgets. Drop/paste accept any registry format and refuse
  oversize files with a toast before writing.
- **Note family indexed and openable.** `index.rs` indexes all seven note extensions
  (only markdown runs tag/wikilink parsing); `.txt`/`.markdown`/`.mdx` open in the
  editor (txt without the markdown grammar); imported `.txt` is no longer renamed.

### Changed
- **"Baalda Steward" is now "Baalda Assistant".** UI copy, docs and the `Steward*`
  components/identifiers were renamed; the `housekeeper` engine names, API paths, env
  vars and stored keychain/localStorage keys are unchanged.
- **Existing vaults keep letting new teammates in.** Migration 032 gave every vault a
  Private default for people who join later, which silently shut newcomers out of a vault
  whose posture is Shared. Migration 033 seeds that default once from each existing vault's
  current posture — Shared stays Shared, Read-only stays Read-only, Private and never-shared
  stay Private — and never touches a vault whose default has already been set. Vaults created
  from here on still start Private for future members.
- **The Health page's activity strip looks forward.** The heat-map ran GitHub's
  trailing twelve months, so a young vault was 52 columns of grey with two coloured
  cells in the far right. It now spans the 1st of last month through the end of the
  month three ahead (`HEATMAP_FORWARD_MONTHS` in `lib/health/heatmapRange.ts`, a pure
  range/grid module): five months, today near the middle, and the days that have not
  happened drawn as dashed `data-future` cells that never take a heat level.

### Fixed
- **A member re-registered thousands of hidden folders every ~10 s (server + desktop).** A path
  whose folder/note/file the caller cannot see was "adopted" with its id — naming private items
  to anyone who sent the path — and the next pull's ACL-filtered listing pruned it again, so the
  client re-sent it forever (prod: ~3,900 folders per pass). Adopt-by-path now answers
  `not_readable` (no id, no path): folders exactly when the folder listing hides them, notes and
  files when an item-level Private hides them. The desktop remembers those paths (`hiddenPaths`,
  `AttachmentSync.unreadable`), stops re-sending them, records no failure and touches no file;
  a path becomes ordinary again once the server lists it or it leaves the disk.
- **`ready.empty` starved docs above the lowest 2,000 ids (server + desktop).** `listEmptyDocs`
  was `ORDER BY id LIMIT 2000`, so the same slice was named on every connect; it is now a random
  sample past the cap. The client asks for the next slice after any pass that pushed something,
  not only a pass with zero failures.
- **Sign-in rate limiting shared one bucket for every user (server).** Behind Railway's proxy
  chain `x-forwarded-for` holds several addresses and Better Auth resolved no IP; it now reads
  `x-real-ip` first.
- **MCP scripts retried a bad token forever (server).** After 20 rejections of the same token in
  10 minutes, `POST /api/mcp` answers 429 with `Retry-After`; keyed by token hash, never by IP,
  and a token-less OAuth discovery request is never limited.
- **Free vaults retried standalone files forever (server).** A blob upload whose path resolved
  to neither a registered `files` row nor `attachments/` answered 400 `invalid_rel_path` BEFORE
  the plan check, hiding the 402 `attachment_sync_requires_pro` the desktop reacts to (notice +
  stop retrying). Both upload routes now answer the plan first when the vault cannot sync files.
- **Files stuck "syncing" after a false disk delete (desktop + server).** The binary delete
  queue read ANY failed `file_stat` as "deleted" and removed the server's `files` row for
  files that never left disk; the device then kept the dead id and every upload got 400
  `invalid_rel_path` forever. Now a new Rust `binary_exists` answers `false` only for a
  real not-found, the drain refuses a delete the disk listing still names, a 400
  `invalid_rel_path` on an id'd upload drops the dead id and re-registers once, and
  `DELETE /api/files/:id` writes a `file_tombstones` row like a folder delete.
- **Access panel is fast on large vaults.** Per-person summaries no longer resolve every note
  with ~5 queries per person: `loadAccessIndex` preloads the organization's share rows and
  structure once per request and the unchanged resolver (`resolveAccessForUser`) reads them in
  memory — `tests/access-index.test.ts` pins it to the per-query answers across all four vault
  postures. New `POST /api/orgs/:orgId/access/summaries` answers every visible row in one
  request (the desktop batches row badges, falls back per row on older servers), and people
  selections settle for 300 ms before resolving instead of re-resolving the vault per click.
  Everyone view no longer labels a folder "Restricted" when one person is read-only: it keeps
  the team badge and says "Read-only for <name>". Assistant without a provider key now shows
  one "Connect a provider" prompt instead of a disabled Scan button.
- **Revoked binaries are removed only once this device has confirmed the server holds
  their bytes.** A `files` row is minted before the upload and the upload can be refused
  for good (Free plan, blob ceiling, full quota), so the row was never proof of possession.
  The registry now persists `filesConfirmed` in `.context/config.json` (set only by a
  completed upload, a download, a dedupe adoption or a ready-blob listing match), announces
  only confirmed ids in `hello.files`, and `removeRevokedBinary` leaves an unconfirmed file
  on disk with an `orphan` failure, mirroring the note rail's `isPushed` refusal. Older
  configs load unconfirmed and settle on the next listing pass without re-uploading.
- **Server CRDT store.** `compact()` runs under a per-doc advisory lock in one transaction
  with a `seq` guard, so two racing compactions can no longer overwrite a newer snapshot
  and delete its log (committed edits were lost). `loadDocState`/`loadDocDiff` read snapshot
  + log in one `REPEATABLE READ` transaction, so a compaction landing between the two reads
  can no longer serve a truncated doc and cache its state vector as authoritative. A failed
  `appendUpdate` in Hocuspocus `onChange` is logged instead of crashing the process
  (`unhandledRejection`/`uncaughtException` guards in `index.ts`).
- **Blobs.** The orphan sweep no longer collects doc-backed tree files (`doc_id IS NULL`);
  the object-deletion drain skips keys a live row still references; two identical tree
  files get their own rows (migration 029 replaces the `(vault, sha)` unique with per-doc /
  attachment partials) so deleting one no longer destroys the other's bytes; a folder
  move rewrites `files.path` and `blobs.rel_path`; a folder delete removes its files and
  writes `file_tombstones` so `/access-check` answers `none` for them; superseded rows for
  an edited file are retired; the direct upload route derives the S3 object key so it
  works against an S3/R2 server. Desktop: `diffAttachments` never downloads onto a path the
  disk already occupies, so an edited attachment is not overwritten by its older server copy.
- **Desktop bridge.** Local-only vaults reconcile a persisted-empty doc against a file that
  gained content while the app was closed (the first keystroke used to erase it);
  `VaultDocStore.promote` waits for an in-flight cold apply (one bridge per doc_id);
  `save_yjs_snapshot` truncates the update log only up to a watermark the bridge saw
  (`appendYjsUpdate` returns the rowid, `loadYjsState` reports `lastUpdateId`); atomic writes
  use unique temp names; `drainEgest` serializes; `settleServerEmpty` also checks the local
  CRDT before marking a doc pushed; a read-only doc keeps a `.context/trash` copy of an
  on-disk edit it cannot send.
- **Server permissions / versions.** `scopedDocs` includes the per-user vault-scoped grant
  (readable set ≡ resolver); revert runs content writes after COMMIT, skips a 23505 note
  re-insert, and refuses a revert that would soft-delete more than `max(5, 20%)` notes
  (409 `revert_too_destructive`); `noteSizeRefusal` compares bytes; migrations take an
  advisory lock; `canWriteBlob` asks `canEditDoc` first.
- **Tests.** The server suite pins `BLOB_STORAGE=postgres` in a vitest setup file so a dev
  `.env` pointing attachments at a real bucket does not change what the suite asserts.
- **A re-shared file took a restart to come back, and downloaded in silence
  (desktop).** The blob mirror was driven by local disk events alone — a watcher
  change, the delete queue, and the one pass inside `enable` — so no server-side
  signal ever scheduled it: a note whose access returned was materialized by the
  `reauth` pull in seconds, while the `.docx` beside it waited for an unrelated
  file to change or for the app to relaunch (the same silence hid a teammate's
  newly added binary). `handleServerReauth`, `handleServerRevoked` and a registry
  pull that changed something now each schedule a (debounced, coalesced) pass,
  and that pass reports itself: it announces its downloads to the vault's
  `SyncProgressReporter`, so the header counts files beside notes and refuses to
  stamp `done` while bytes are still moving, and it badges each incoming path
  `queued` → `syncing` → `synced` — which the folder roll-up credits even before
  the file exists on disk, since a file the sidebar has no row for yet still has
  a folder. Per-file byte progress is deliberately not surfaced: the Rust
  streaming download hashes into a temp file and renames, and emits no progress
  events.
- **Dev only: the app stopped reporting its sync status after a hot reload.** `useStore`
  and `syncManager` are module singletons, and every listener that connects them (badge
  status, progress, per-doc and per-file dots, registry map, presence) is registered once
  per page load, in `initAuth`. A Vite HMR round that re-executed `store.ts` or the sync
  layer therefore produced a fresh, listener-less pair that nothing re-initialised: the
  vault opened and the channel connected, but the header read "not connected" until the
  webview was reloaded by hand. Both modules now reload the page on a hot update instead
  of running half-wired. No effect on packaged builds, where a module is evaluated once.
- **Renaming a synced file could fork it into two `files` rows (desktop +
  server).** When the rename's grace window closed against an unreachable
  server, the delete queue dropped the candidate ("listing failed — leave the
  server alone"), so the new path looked brand new and the upload pass
  registered a SECOND row for it — while the blob, a dedupe hit, stayed bound to
  the first (`doc_id` adoption is NULL→set only). One file, two doc_ids, and
  Private set on whichever row the panel happened to show did nothing on disk.
  A failed listing (or a refused move) now KEEPS the candidate for up to three
  windows instead of falling through, and `ensureFileRow` mints no new id while
  one is unsettled; a dedupe hit whose blob names another row whose path is gone
  from this disk is treated as that file renamed — the duplicate row is dropped
  and the original adopted onto the new path, which also heals a fork an earlier
  session already wrote to `.context/config.json`. Two files that merely hold
  identical bytes are untouched (still one blob, two rows). Server-side, a
  dedupe hit rebinds a blob whose `files` row has been DELETED, so bytes are
  never stranded on an id the resolver cannot answer for.
- **A file set to Private stayed on the disk of everyone who lost access
  (desktop + server).** A note leaves via `ready.revoked` → the inbound plan;
  a `files` row had no route at all, so a `.pdf` set to Private stopped syncing,
  left every teammate's sidebar, and remained fully readable in any viewer on
  their disk forever. Three gaps, all closed. `hello` now carries a `files`
  array of tree-binary doc ids beside the state-vector `manifest` (a binary has
  no CRDT, so it has no state vector to advertise), and
  `revokedFromManifest` names them under the same `REVOKED_CAP`.
  `POST /vaults/:id/access-check` unions `files` with `notes`, so a revoked
  binary is ANSWERED rather than left out — an unanswered id reads as "no second
  opinion", which kept the whole group on disk. And `planInbound` gained a
  binary pass: a named binary is removed via Rust `delete_file`, or moved to
  `.context/trash/<stamp>/` when this user uploaded it, then `forgetFileId`s its
  mapping. (`files` has no `created_by` and the doc is absent from every listing
  by the time the answer is needed, so authorship is learned where the row is
  created — the blob mirror's upload path — and persisted beside the notes' in
  `.context/config.json`; a DOWNLOADED binary is explicitly not claimed.) Deliberately narrower than a note's route — a binary has no listing to
  be absent from, so it is never removed on absence and always owes the
  access-check round trip, whatever the cap says; the note cap still counts notes
  only, so binaries can never loosen it. The removal claims its own watcher echo
  (`BinaryDeleteQueue.suppressNext`), or the delete queue would have read it as a
  user delete and answered with `DELETE /api/files/:id`, destroying the owner's
  copy. `GET /vaults/:id/blobs` already filtered the bytes out, so nothing
  downloads back (pinned). The blob listing's `docId` is now recorded on
  download too, which is what gives a teammate's binary a doc id on this device
  and so lets a later revocation of it be named at all. The Access panel's
  Private copy says what actually happens.
- **Deleting a synced file brought it back (desktop + server).** Binary identity
  was the sha256 and nothing else, so a file removed from the vault — in the
  sidebar or in Finder — was, to `diffAttachments`, content the server had and
  this device did not: the next pass downloaded it again. Deletes now propagate.
  New `DELETE /api/files/:id` (member + the `canWriteBlob` gate that let the
  bytes be uploaded; idempotent 204) removes the `files` row AND the blobs whose
  `doc_id` it is, so the file leaves `GET /vaults/:id/blobs`, the readable set
  and the access tree at once — a hard delete, because `files` has no tombstone
  and no client removes a local binary on the strength of a missing row. On the
  desktop, `lib/sync/binaryDeletes.ts` mirrors the note queue's rails
  (`drainDiskDeletes`, #93): a 2.5s window, the DISK — not the watcher event,
  which is a bare `tree` for every binary — decides at the end of it, a rename
  is paired by content and MOVES the `files` row (`POST /api/files` with the
  same id) instead of forking its identity, the server must already hold the
  bytes, and more than `max(5, ceil(binaries × 0.2))` vanishing at once abandons
  the batch with a toast. An `attachments/` drop goes through
  `DELETE /api/blobs/:id` unforced, so a 409 `blob_referenced` leaves an image
  a note still embeds alone. `AttachmentSync` skips a download while a delete is
  pending, which is what stops the 400ms pass resurrecting the file mid-window.
  No trash copy, deliberately: a binary's bytes live only in the file that was
  deleted, so the only copy left to keep is the one we were asked to remove.
- **Packaged-build CSP.** `frame-src 'none'` blocked the PDF embed, the file preview
  and `HtmlView` in installed builds, there was no `media-src`, and Windows serves the
  asset protocol at `http://asset.localhost`, which `img-src` never allowed. Pinned by
  `src/__tests__/csp.test.ts`.

### Performance
- **Batched sync is no longer only the first-enable path.** The live import
  (`runLocalChangePush`, the debounced drain of notes that arrive while the app is open)
  and `runBulkSync` both route through `DocBatchPusher` once a run holds at least
  `BULK_THRESHOLD_DOCS` (25) docs, so an import lands in batches instead of one WebSocket
  connect per note. `DocBatchPusher` reports `deferred` (items the run did not finish, which
  the session re-queues) apart from `transportError` (the whole request failed — a 404 on a
  bulk route is still the terminal `server_too_old`), and the registry's new
  `noteServerCreated` hook — fed by `createNote`'s **201 created vs 200 adopted** answer, the
  single-note twin of the batch route's `created`/`adopted` — hands the session the ids the
  server just made, which hold no CRDT and can therefore be seeded in bulk rather than pulled.
- **Attachments transfer in parallel.** `BINARY_CONCURRENCY` 6 under a 32 MiB
  `BYTES_IN_FLIGHT_BUDGET` (six large videos at width 6 would otherwise be 1.2 GB in flight),
  `MULTIPART_CONCURRENCY` 4 within a single file, and a probe-first pass that asks what the
  server already holds before reading bytes off disk.
- **Disk deletes are one round trip.** The blast-radius cap (`max(5, ceil(mapped * 0.2))`) is
  judged FIRST — before any trash copy or server call — the recovery copies and the local
  deletes then run pooled instead of serially, and the server rows go through the new
  `delete-batch` above the bulk threshold. Write-all-then-delete still holds per note: a doc
  whose bytes could not be kept never reaches the delete.
- **Hocuspocus `flushDelay` 300 ms** (`FLUSH_DELAY_MS`) instead of per-update sends, with an
  explicit `flushPending` on every deliberate teardown (destroy, token-refresh reconnect) so
  the last window's ops cannot be dropped by the close.
- **The registry listings are prefetched** (`prefetchListings`/`takeListings`): the folder and
  paged note reads start during the connect window and are consumed once by the pull.
- **`settleServerEmpty` asks `fileStat`** rather than reading the file, pooled 8 wide; a doc is
  only settled when the file AND the local doc are empty, so a failed `materializeContent`
  cannot badge a 0-byte file as synced.
- **Progress and checkpoint cadence follow the bulk run**, not each item, and `patchTitles` is
  bounded: above `PATCH_TITLES_MAX` paths it does one `refreshTitles` instead of that many
  concurrent `get_note_meta` invokes contending for the Rust index mutex, and below it runs
  through a pool rather than an unbounded `Promise.all`.
- **Registry pages up to `PAGE_LIMIT_MAX` (5000)**, and `writeConfig` skips a rewrite whose
  bytes are identical — a 5,000-note `.context/config.json` is ~500 KB and a checkpoint fires
  on a timer as well as a count, so most ticks during a bulk run were re-serializing an
  unchanged map several times a second.
- **Server: `docs/batch` defers indexing.** Index work is queued and drained at a quiet point
  (`flushIndexQueue`) instead of running inline per doc; `registry-changed` is coalesced per
  vault inside the vault channel; and a bulk push arms no version timers at all
  (`NO_VERSION_SOURCES`), so an import cannot schedule one idle-capture per note.
- **Server: `ResolverCache` + an `unnest` register.** `registerNotes` inserts a chunk with one
  `INSERT … SELECT FROM unnest(…) ON CONFLICT` and the permission algebra memoises its inputs
  across the batch, so 200 notes cost ~10 queries rather than per-note round trips.
- **`PG_POOL_MAX` default 20 → 30.** During an import a registration batch holds one slot, each
  pushed doc up to two, a bootstrap page one (×`BOOTSTRAP_CONCURRENCY`) and each vault-channel
  backfill runs 6 wide; a couple of importers plus a few joining devices reached 20, after
  which `connectionTimeoutMillis` failed requests at 5 s while Postgres itself was idle.
- **Time to connect, on launch and on every vault switch.** The vault channel is
  now opened during the PRIME window, in parallel with `registry.reconcile()`,
  instead of after it (`docSession.ts enable`). The collection id is the only
  thing the socket needs and the prime has already read it out of
  `.context/config.json`, so waiting cost the user the reconcile's whole serial
  HTTP chain first. Safe because `enabled` and `pulledOnce` both stay false until
  the reconcile returns, which is what gates uploads, `markLive` and the
  revocation/disk-delete paths. Alongside it: the vault token is minted
  concurrently with the TCP/TLS handshake rather than after `onopen`; the folder
  and note listings are prefetched optimistically against the cached collection id
  in parallel with the `listVaults` call that validates it; and `initAuth` no
  longer holds the landing behind the member roster and both invitation lists
  (`refreshVault({ rosterInBackground: true })` resolves once `organizations` is
  published). New `[boot]` marks cover the whole WS phase — `channel-start`,
  `socket-open`, `token-minted`, `hello-sent`, `channel-ready` — because nothing
  after `reconcile-done` was measurable before.
- **`ready` no longer merges the whole vault's CRDT history on every connect.**
  `loadDocDiff`'s only fast answer lived on `doc_snapshots.state_vector`, which
  exists solely for docs past `COMPACTION_THRESHOLD` (50) lifetime updates — so an
  ordinary note took the slow path every time: an EXISTS probe, a snapshot read,
  the full `doc_updates` log and a `Y.mergeUpdates` over its history, usually only
  to conclude the client was already current. For a few-hundred-note vault that is
  thousands of queries and hundreds of single-threaded merges in front of one
  `ready` frame. Migration 025 adds `doc_state_vectors`, whose `upto_update_id`
  watermark makes the cached vector trustworthy: a reader trusts it only when it
  matches the log's current max id, so a racing append can never be mistaken for
  "nothing changed". Written by the read path (self-backfilling for existing
  docs); `appendUpdate` and `compact` deliberately do NOT maintain it — two
  concurrent appends could stamp a watermark covering an update the vector never
  saw, and a vector that is trusted and wrong withholds ops silently.
- **Startup and note loading, Rust side.** CRDT state, state-vector manifests
  and attachment bytes now cross the desktop IPC boundary as raw bytes in both
  directions (framed; `src/lib/ipcCodec.ts` ↔ `commands.rs`) instead of JSON
  number arrays — the largest measured doc was 17.7 MB of CRDT shipped as
  ≈62 MB of JSON text per open. Thirteen config/vault commands moved off the
  main (painting) thread and the parsed app config is cached in `AppState`, so
  `app_config_dir` + `create_dir_all` is one syscall pair per process rather
  than per call. The open-time index rebuild now skips folder rows whose parent
  and name are unchanged (1,458 pointless writes per open on the measured
  vault), and folder churn alone no longer triggers a whole-vault link
  re-resolution pass. `open_vault` reports per-phase timings (on `VaultInfo`
  and as one log line) and `rebuild` logs one line unconditionally. Release
  builds now use thin LTO, one codegen unit and a stripped binary.

### Fixed
- **Linux re-indexed an idle vault forever (#155, reported and diagnosed by
  @cjpatten).** `notify`'s inotify backend subscribes with `WatchMask::OPEN`
  next to CREATE/MODIFY/DELETE, so every *read* of a file or directory produces
  an `EventKind::Access` event. `watcher.rs` forwarded every event's paths to
  the drain thread and `plan_batch` classifies any existing `.md` as `modified`
  (it only asks whether the path exists) — and indexing a batch reads the notes
  in it, which emitted a fresh round of Access events, which re-indexed them. An
  untouched 503-note vault ran `index_notes` 264–335 times a minute and wrote
  ~32 MB/s into `.context/index.sqlite`. The watcher callback now drops an event
  iff it is `EventKind::Access(_)`, is not `Access(Close(AccessMode::Write))` and
  carries no Rescan flag (`watcher.rs should_forward`). `Close(Write)` is kept
  because on inotify it is the reliable end-of-write signal for editors that
  write in place; a Rescan-flagged event is kept because it means the backend's
  queue overflowed and the batch must still be re-indexed. macOS/FSEvents and
  Windows never emit Access, so their behaviour is unchanged. Three unit tests
  in `watcher.rs` pin the three groups.
- **An unchanged file is no longer re-indexed or re-synced (#155, defence in
  depth).** The incremental index path had no content check: every path handed
  to `Index::index_notes` was read, parsed and rewritten across `notes`,
  `notes_fts`, `note_tags` and `links`, then included in the scoped
  `resolve_links` pass — even when the bytes were byte-for-byte what was already
  indexed. `rebuild` has always skipped unchanged files (by mtime); only the
  incremental path paid. `index_one` now hashes the file it just read and
  compares it against the `sha256` the row already holds for that same path: a
  match writes nothing at all, refreshing only `notes.mtime` (single-column
  UPDATE, so `rebuild`'s mtime skip still fires) and returning
  `IndexedNote::Unchanged`, which keeps the doc out of `touched` — a batch of
  untouched files runs no link pass. A NULL `sha256`, a row at a different path
  and a file with no row are all treated as changed. `index_notes` returns an
  `IndexOutcome { failures, unchanged }`, the watcher forwards the unchanged
  paths as `unchanged: true` on the matching `modified` entries of
  `files-changed` (entries are never dropped: the TS side needs exactly one echo
  per materialised path, and a `modified` is what cancels a pending disk
  delete), and the `index_notes` log line now reports the unchanged count. The
  event source behind #155 is fixed at the watcher; this makes any other
  spurious source — a backup, git or cloud-sync tool rewriting identical bytes,
  or Windows reporting an attribute change as `Modify(Metadata)` — cost one read
  and one hash instead of the whole index. Six tests in `index.rs` and two in
  `watcher.rs`.
- **"Syncing" on note open, third cause — the provider handshake.** Hocuspocus
  reports `onUnsyncedChanges` for the sync-step/awareness messages it queues
  while the socket comes up, and `DocSync` turned any count > 0 into
  `pending`, which the pill renders as "Syncing…" for the length of the
  connect. `DocSync` now ignores the count until `provider.isSynced`. The first
  cut then re-read the count in `onSynced`, which moved the flash rather than
  removing it: `startSync` resets the count to 1 for the sync-step it sends,
  and the server's sync-step-2 flips `synced` while that unit is still
  outstanding (its `SyncStatus` ack answers our step 2, sent after), so every
  clean open reached `onSynced` with count 1 and painted "Syncing…" until the
  ack plus the 700 ms settle — and re-stamped "Synced · just now" on the way
  out. `DocSync` now watches the Y.Doc for local updates made during the
  handshake (anything whose origin is not the provider) and lets `onSynced`
  take over the indicator only for those. Four tests in `docSyncAuth.test.ts`,
  one of them the real wire order.
- **"Syncing" on note open, second cause.** Opening a note connects its doc;
  the server's version capture stamps `last edited` on the first change of a
  session and broadcasts `registry-changed`; every client then re-pulls the
  registry, and `syncStructure` announced `phase("registering", 0)` even with
  nothing to create — the pill showed "Syncing" for one listing round-trip. The
  announcement is now gated on `missingFolders + missingNotes > 0`; the initial
  `reconcile` keeps its own early "life" announcement. Server behaviour is
  unchanged (the stamp is what makes `notes.updated_at` truthful, #104).
- **"Syncing" flash on every note open/switch.** `ContentUploader.run()`
  announced `phase("uploading", n)` and stamped every queued doc `queued`
  BEFORE the per-note ingest fast-path decided whether anything had changed, so
  a local-change run made of nothing but our own egest echo flipped the pill
  to "Syncing 0/1" and straight back. New `lazyPhase` option (set by
  `runLocalChangePush`): the phase is announced — sized to the notes not yet
  settled — the first time a note needs `connect()` or fails; quiet settles
  before that neither change the phase nor bump the previous phase's counters,
  and still stamp `synced`. Three tests in `contentUpload.test.ts`. Each
  local-change queue site now records a `push-queued` timeline entry naming
  the trigger (changed on disk while closed / renamed on disk / merged an
  outside edit), so "why did it sync?" is answerable from the Health page.
- **Tab bar:** no hover fill on inactive tabs; `.tab-close` has equal margins
  and no UA padding; the active card's fillets are back at `--tab-radius`
  (14px) and start ON the border column, so the card's straight side turns
  into the arc instead of continuing past it (the "stubs").
- **Sidebar sync marks hidden until the server answers** (`sidebarMarksVisible`
  in `syncRollup.ts`, consulted by `FileTree`'s index memo). An offline launch
  drew a hollow dot on every note and a "0/N" wave on every folder: the registry
  stamps notes `queued` as it tries to register them and, offline, nothing ever
  resolves the stamp. With `syncStatus` in `offline` / `connecting` / `error` /
  `no-access` the tree draws no marks; `read-only` and the per-doc terminal
  states count as answers. The wave tracker is not reset, so counters resume
  rather than restart when the channel returns.
- **Run stuck at "Syncing" when the vault channel settled before the reconcile
  returned.** Since the prime-window change (v0.1.60) the channel starts before
  `registry.reconcile()`, so on a small vault its `ready` and the backfill's
  idle edge both land while the reconcile is still running. `beginDownloadPhase`
  then armed a phase whose only exit — `handleInboundIdle` — had already fired,
  and the 30 s watchdog stood down because `vaultStatus` was `synced`. It now
  takes the edge immediately when the channel is already synced AND the backfill
  is settled (the `synced` guard keeps an unconnected engine, which also reports
  settled, from ending the phase early). Regression test in
  `docSessionEnablePhases.test.ts` fails against the staging copy.
- **A signed-out synced vault looked exactly like a healthy one** (#145, part 1).
  The vault opened, notes rendered, edits were accepted, and the only hint was
  the corner pill — which a user missed for days while external edits and
  server-side MCP edits diverged, then merged as interleaved text on re-auth.
  A full-width `NotSyncingBanner` now sits across the top of the note pane
  (under the main header, above the editor) whenever the open folder is a
  SYNCED vault (`openFolderIsSynced`, the folder's own `.context/config.json`
  stamp, so it answers while signed out) and either `authStatus` is not
  `signed-in` / there is no session — "Signed out — your changes are not
  syncing" with a Sign in button that opens the existing auth card — or a note
  is open with `syncStatus === "no-access"`. It stays silent while auth is
  still loading, for local vaults, and for plain offline/reconnecting, which
  the pill owns. The shared `Banner` slot moved out of `App.tsx` into
  `components/Banner.tsx` so all four banners are literally one component. The
  banner also fires when the session lapses MID-RUN, which is the reporter's
  actual case: a 401 at any token mint (per-doc provider, the 60 s pre-expiry
  refresh, the vault channel's connect/reauth) reaches one
  `SessionRejectionGuard` (`lib/sync/sessionGuard.ts`) that coalesces the burst,
  re-checks the session with `GET /api/auth/get-session`, and only on "gone"
  flips the store to `signed-out` (vault stays open, editor keeps working, sync
  stops minting) and drops the keychain token; a transient 401 with a still-valid
  session changes nothing. The reporter's second ask — conflict copies instead
  of character-level merges on re-auth — is not part of this change.
- **The session token never survived a restart on Windows or Linux.** keyring 3
  has no default credential store: only `apple-native` was enabled in
  `src-tauri/Cargo.toml`, so every other platform silently fell back to the
  crate's in-memory mock and the app started signed out on every launch (#136,
  and the Linux half of #129). `windows-native` (Credential Manager) and
  `sync-secret-service` + `crypto-rust` (D-Bus Secret Service, the only Linux
  store that outlives a reboot) are now on; both release workflows install
  `libdbus-1-dev` for it. `keychain.rs` asks the built store for its
  persistence at first use and logs an error if a future feature edit ever
  reinstates the mock, and a unit test pins the feature list.
- **A note materialized from the server carried two identities for life.**
  `writeNoteIfMissing` let Rust's indexer mint a fresh `notes.id` for the new
  file and nothing rebound it to the server's `doc_id`, so `Editor.tsx` keyed
  its bridge by the index id while `DocSync` keyed by the registry id — two
  `Y.Doc`s, two local CRDT logs, one `.md` (6,469 of 6,496 notes in one joined
  vault; a 286 MB `index.sqlite`). The materialize step now calls
  `ipc.rebindNoteId` right after the file is created and before anything can
  open it (#147). Forward fix only: vaults forked by older builds are not
  repaired here.
- **Two paths for one note pinned the header at "Syncing 0/N" forever.**
  `POST /api/notes` with a `doc_id` the vault already holds at another path is
  an idempotent no-op that echoes the canonical `rel_path`; the bulk
  create-missing-notes pool ignored the echo and mapped the LOCAL path to that
  id, so `byPath` carried two keys for one identity, `byDocId` pointed at the
  stale copy, both were persisted to `.context/config.json`, and every pull
  re-registered the alias (resetting the `registering` counter to 0/N) while the
  canonical file lost its badge (#129, client half; the server's reauth loop was
  #140). The pool now refuses to map a path the server says is a duplicate,
  records it once as "already registered at <path>" and remembers it so the pull
  stops asking; `setMapping` enforces one path per `doc_id`; config load dedupes
  aliases minted by older builds; pruning an alias no longer deletes the
  canonical path's reverse entry; and `planInbound` refuses a rename onto a path
  another local note already occupies instead of planning one Rust rejects on
  every pass. The stale file is left on disk, unmapped.
- **An external edit merged by `hydrate`'s debounced ingest could be marked
  synced without ever leaving the device.** `NoteBridge.hydrate` arms a 150 ms
  ingest to reconcile a file that moved on while the doc was closed; if it fired
  while `ContentUploader.pushOne` was still awaiting its own `readFile`, the
  uploader's `ingestNow()` found the file already merged, answered `false`, and
  the no-socket fast path called `markPushed`. The bridge now remembers a disk
  merge no `ingestNow()` caller has been told about and reports it on the next
  call (#104). The write shapes themselves (`>`, `>>`, create) were never
  distinguishable — verified with a real FSEvents probe — and the reporter's
  "never arrives" was `notes.updated_at`, which the server stamped at most once
  a minute per editor; the row is now stamped on EVERY stored edit and only the
  vault-wide `registry-changed` broadcast stays throttled. `runLocalChangePush`
  also re-queues its batch when a newer run supersedes it.
- **A Windows join failed with a bare "The system cannot find the file
  specified. (os error 2)" on both folder-setup buttons.** `AppError`'s blanket
  `From<io::Error>` dropped the operation and the path, so three different
  `create_dir_all`/`write` calls on the vault-open path produced the same
  message (#128). `error::io_ctx(op, path)` now renders "Couldn't create the
  folder <path>: <os error>" and logs it; every I/O call on that path uses it.
  Release builds write a rotating log file (`LogDir`, 2 MB, keep one:
  `~/Library/Logs/com.baalda.context/baalda.log`,
  `%LOCALAPPDATA%\com.baalda.context\logs\baalda.log`). `config_path` probes
  the app config dir for writability and falls back to `app_local_data_dir`
  when a redirected or offline roaming profile refuses it.
- **A teammate who joined a vault never showed up on the owner's sidebar.**
  Presence was the one caller that fell back to the LOCAL index id when the
  registry had no mapping yet (a note opened while the post-join reconcile was
  still running), the server dropped the unreadable id silently, and the value
  was cached and replayed on every reconnect for the rest of the session (#125).
  `setViewing` now records the PATH; the doc id is resolved through the registry
  at every send, re-announced (coalesced, only when the resolved id changed)
  when the map changes, and the fallback is `null`, never a local id. Presence
  and the sidebar's `peersForNode` resolve paths case-insensitively via
  `getMappingCi`, and a frame for an unmapped path warns once per session.
- **Switching between two locked notes took the whole app down to a blank
  window.** `ReactWidget.toDOM`/`updateDOM` call `flushSync` from inside a
  CodeMirror DOM update (deliberately — it is what makes CM6 measure a widget's
  real height on the first frame), and React answers a `flushSync` by flushing
  the WHOLE app root's pending passive effects, not just the widget's own tree.
  So `Editor`'s `[readOnly]` effect re-entered the update it had itself started
  and CodeMirror threw `Calls to EditorView.update are not allowed while an
  update is in progress`. Only locked notes reached it: opening the first one
  populates the `locks` store (via the `read-only` status → `refreshLocks`), so
  every locked note after it is built read-only from frame one, and the
  teardown's transient vault-channel `"synced"` then flipped `readOnly`
  false→true — two reconfigures, each rebuilding the note-header widgets whose
  decorations key off `state.readOnly`. All three compartment reconfigures now
  go through `lib/editor/effectDispatch.ts`, which defers to a microtask (after
  the update unwinds, still before paint) and drops the transaction if the note
  was switched meanwhile. `<Editor>` is additionally wrapped in an
  `ErrorBoundary` — it had none, which is why a single throw cost the entire
  window with no message anywhere, in a release build that carries no logging.
- **The teardown's phantom `"synced"` granted edit access to a note that never
  had it.** `syncManager.closeCurrent()` nulls its own status and re-emits, so
  between one note's teardown and the next note's `openDoc` the badge falls back
  to the vault channel's — normally `"synced"`. `Editor`'s `[syncStatus]` effect
  read that as a grant and set `hadEditAccessRef`, which permanently disabled the
  pre-verdict keystroke rollback for the rest of the session: anything typed on a
  later locked note before its read-only verdict landed stayed in the local
  Y.Doc, egested to the `.md` and forked against the server. Now gated on
  `bridgeRef.current`, which is null for exactly that window.
- **The note loading skeleton only covered the second half of an open.** The
  editor column branched on `openNote`, which `openNoteByPath` sets only after
  `getNoteMeta` and `registerNote`; `openingNotePath` — set on the click — was
  read by the sidebar row and the tab bar but never by the editor. On a first
  open there was no `<Editor>` mounted at all, so the column showed "Select a
  note" for the whole wait. Both now render the skeleton. Its hold also drops
  from 180ms to 90ms: that number was tuned against a dev build, where
  StrictMode double-invokes the open effect and the pane therefore sits empty
  about twice as long as in a release build — an open landing between the two
  painted a bare pane and then the text, which is the "loader works locally, not
  in production" report. `[data-immediate]` now zeroes the delay instead of
  killing the animation, so the bars no longer snap to full opacity mid-fade.
- **A client reauthed itself over its own registry writes.** Every
  `registry-changed` ran `refreshAcl({ reauth: "if-changed" })` with no origin
  self-exclusion, so a client's own pull registering notes grew its own readable
  set, fired `reauth` straight back at it, tore the open note's provider down and
  back up, and published the next `registry-changed`. An idle client did this nine
  times in half an hour. The recompute still runs; the announcement is suppressed
  for a change this connection authored (`reauth: "never"`).
- **The sync badge described the open note, not the vault.** `emitStatus` gave one
  note's provider status priority over the vault channel, so every file you opened
  repainted the vault-wide pill "connecting" and every provider bounce strobed it.
  The note now speaks for the app only when it has something the channel cannot
  express (`read-only`, `no-access`, `deleted`, `too-large`); its ordinary connect
  churn stays on its own sidebar row. A drop out of a settled state is also held
  ~400ms, so a reconnect that resolves inside the window is never painted, and a
  deliberate token re-mint no longer reports itself as `offline`.
- **A vault switch dropped inbound updates permanently.** `drainInbound` caught a
  Rust `vault-mismatch` per frame and carried on, so a whole backfill was discarded
  one doc at a time — and because a dropped frame never advances the doc's state
  vector, the server re-offered exactly the same ops on the next connect, forever
  if the engine outlived its epoch. A stale epoch now stops the engine.
- **A view-only note could never finish syncing.** `ContentUploader.pushOne`
  waited for a flush ack that a read-only grant will never produce, failed, and so
  never reached `markPushed` — coming back on every `ready.behind`. It now takes
  the same exemption `confirmOpenDoc` has always taken.
- **Reconnects paused for seconds and never said why.** The backoff ladder spent
  ~3.5s across three laps before discovering a server that was already back; the
  first retry is now near-immediate (50ms) with the jittered ladder from the
  second onward. `ws.onerror` discarded its event and `closeSocket` detached
  `onclose` before the close frame could land, which is why every failure logged
  as a bare "socket error" with no cause; the close handler now survives the
  detach, and the server sends real close codes (`4401` auth, `4400` protocol)
  so a refused credential stops the ladder instead of being retried.

### Changed
- **Activity as a per-day heat-map.** `vault_stats` gains `activity.days`
  (371 calendar days = 53 week columns, oldest first, today last) cut at the caller's local
  midnight (`todayStartMs`, new optional command arg; `None` ⇒ rolling 24 h
  windows) because Rust has no timezone table to guess with. `format.ts
  activityGrid` lays the series out GitHub-style — a column per week, Sunday-
  first rows, month labels where a month's first day falls, today ringed — and
  `HealthActivity` renders it with five accent shades and a Less/More legend.
  The weekly strip is gone; `activity.weeks` stays in the payload.
- **Content width defaults to full** (`prefs.ts EDITOR_MEASURE_UNSET`). A device
  with no stored choice — and a blank or unreadable value — reads `"full"`; a
  stored measure is untouched, and the legacy "Readable line length" switch still
  migrates (`off` → full, anything else → 88ch). `EDITOR_MEASURE_DEFAULT` (88)
  stays the clamp's NaN fallback and the slider's readable stop.
- **Main window sized to the screen on launch** (`lib.rs fit_window_to_screen`,
  before reveal so the first frame is already right): 79% × 88% of the current
  monitor's work area in logical pixels, centered, never below the config's
  1200×800 unless the screen is smaller, capped at 2000×1400.
- **Pressing Private seals the vault, for the person who pressed it too.** The
  control used to express Private by DELETING the vault's grant row, and absence
  already meant something else: a vault that was never shared, which is the
  private-by-default space `created_by` exists for, where people keep the notes
  they wrote. One state, two meanings, wanting opposite answers about
  authorship — so Private spared the author, and in a vault you set up yourself
  you wrote nearly every note in it, which made it a setting you could press and
  see nothing happen. `PUT /orgs/:orgId/team-access { mode: "private" }` now
  upserts an org-principal **`denied`** row on the vault resource (all three
  modes upsert one row in place, so `grantId` is stable and there is no instant
  mid-transaction where the vault reads as never-shared), and
  `resolver.vaultBaseline` reports it as a fourth posture, `sealed`. Sealed
  skips the role shortcut AND authorship: nobody reads anything until something
  is shared by name or a folder is shared with the team, which still lifts —
  sealed is a floor, not a wall, and that is the one thing an item set Private
  does differently, since there the point is to withdraw one item from a team
  that can otherwise reach it. Creation closes with reading
  (`vaultRootWritable`, `canEditFolder`): a note you make in a sealed vault is a
  note you instantly cannot open, so the root refuses one unless a per-user
  vault-scoped `edit` grant lifts you. Sealing narrows even from no row at all,
  so it kicks every live socket and broadcasts the ACL change, which ranking by
  grant alone would have missed (`denied` and absence both rank 0). A vault that
  merely never had a grant is untouched and keeps working exactly as it does
  today — pressing the button is what upgrades it.
- **Private means the same thing at every scope, owners and admins included.**
  An item set to Private already dropped them (the org `denied` row resolves
  above the role branch), but the vault-wide Private posture did not: with no
  org grant on the vault, `effectivePermission` still short-circuited
  owner/admin to `edit`, and `vault-docs.ts vaultAccess` answered
  `vaultWide: true` for the role before reading a single grant — the widest
  bypass in the system, feeding the readable set, the folder tree, blob reads,
  the graph, MCP search, the registry pull and the vault channel's
  `ready.revoked`. So one word meant two different things depending on which
  control you reached for, and the person who set it was the one person who
  could not observe it working. The role shortcut is now withdrawn under a
  Private posture in `effectivePermission`, in `resolveAccessForUser` (the "who
  can access" list, which must agree branch for branch), in `vaultAccess` (the
  early return is gone; the role reaches vault-wide read through the org grant
  like everyone else) and in `canEditFolder`. **Authorship survives** — everyone
  keeps the notes and folders they created, which is what the Private card has
  always promised members — and it deliberately does not survive an *item* set
  to Private: an item is one thing you withdraw from the team, while the posture
  is the state every vault sits in from birth, and a Private vault that dropped
  authorship too would be unreadable to the person who just made it. Managing
  access is untouched and role-based (`shares.ts canManage`), so an owner can
  always put it back. Two gates that used to ride on the role closed with it:
  minting a public link now requires read access as well as the management gate
  (publishing a note you cannot open would put it on the open web), and a
  whole-vault checkpoint revert requires vault-wide read (403
  `no_vault_wide_access`) because a partial revert restores the structure whole
  and the contents in part. Fixtures that seeded a vault directly were quietly
  testing a Private vault driven by an owner; they now seed the org grant
  `POST /api/vaults` creates, and `seedFolder` takes a creator like `seedNote`.
- **The "Entire vault" control reads what the team can actually reach.** Setting
  every folder and note to Private one at a time left the control saying
  **Shared**, because a per-item Private is a `denied` row on that item and
  never touches the vault row above it — two controls answering one question,
  and the one at the top was answering about a row. `lib/accessMode.ts`
  `effectiveVaultMode` now rolls the root items up: when they unanimously agree
  on a mode the posture disagrees with, that mode is what the control marks
  active and a line underneath names the posture. Unanimity, not the maximum —
  an item with no row of its own really is whatever the posture says, so one
  Private folder among many leaves "Shared" the honest answer. Root items are a
  sufficient sample because nothing under a Private folder is reachable however
  it is marked. Three pieces of copy that promised owners and admins keep access
  were wrong and are fixed, including the item-Private confirm, which had been
  describing the opposite of what the server did since the org deny was added.
- **The Access panel's vault-level control enforces a mode instead of merely
  defaulting to it.** "This vault, by default" wrote one `shares` row on the
  vault resource and left every per-folder and per-note override standing, so
  "set the whole vault to Shared" quietly skipped everything anyone had ever
  overridden — which people read, correctly, as the control not working. It is
  now labelled **Entire vault** and calls `PUT /api/orgs/:orgId/team-access`,
  which in one transaction deletes every org-principal row on every folder and
  file in the vault's collections and then writes the new vault row (none, for
  Private). Per-**user** rows are untouched: people shared with by name keep
  their access. The confirm names what it is about to replace with exact counts
  (`accessMode.ts` `overrideCountPhrase` — "This replaces 3 folder settings and
  1 note setting"), and the toast afterwards quotes the server's own `cleared`
  count, because a teammate can add an override between the confirm and the
  write. Wording moved with it: `MODE_LABEL` makes `open` **"Shared"**
  everywhere (one hint in the detail pane still said "Open", which read as a
  fourth state nobody could find), and the per-member tri-state's "Default" is
  now **"Inherited"**. `docs/specs/04-team-collaboration.md` lost its stale
  "Private by default" paragraph, which still described the posture reversed on
  2026-08-07, and gained the two-control model.
- **"Readable line length" is now a Content width slider.** The two-state switch
  could only answer 88ch or the whole window; the slider runs 60–120ch in steps
  of 4 with one stop past the end that means full width (`lib/editorMeasure.ts`
  `sliderToMeasure`), and applies live as an inline `--editor-measure` on
  `.editor-column` rather than the old `data-measure="full"` attribute — so
  `--editor-pad-x` and its consumers still follow with no JavaScript at all.
  `context.readableLineLength` is read once to migrate a device that still has
  it ("off" ⇒ Full) and never written again; the new key is
  `context.editorMeasure`. The Suspense-fallback `EditorSkeleton` column takes
  the same style, so its bars no longer sit at the default 88ch and jump
  sideways when the real note lands. The graph panel's private restyling of the
  native range input was lifted into app-wide `.range-input` / `.range-value`
  rather than copied.
- **Settings rows have height and dividers.** `.menu-row` is the account
  popover's row rendered on a surface eight times the size, and at the popover's
  4px padding a column of them reads as one paragraph, with no line between the
  control you meant to reach and the one below it. A row that is a DIRECT child
  of `.settings-content` now gets `min-height: 40px`, `var(--sp-3)` vertical
  padding and a hairline between siblings. Side padding goes to zero rather than
  up, so rows stay aligned with the section headings above them;
  `.settings-footer-row` still wins on specificity, and rows nested inside a
  card (the billing plan, the Updates tab) are deliberately untouched because
  their container already spaces them.
- **The editor's default measure is 88ch, down from 120ch — a visible
  narrowing.** Past roughly ninety characters the eye loses the start of the
  next line; this is where every typographic rule of thumb, and Obsidian's own
  default, lands. Settings → Appearance → "Content width" moves it, and dragging
  that slider past its last stop, to Full, restores the full width.
- **`indentUnit.of("  ")`** is now set explicitly, so `lists.ts`'s Tab/Shift-Tab,
  `indentOnInput` and every CodeMirror indent command share one answer to "how
  wide is a level". `lists.ts` lost its dead `listEnter` command and the unused
  half of `parseItem` along with it: lang-markdown registers
  `insertNewlineContinueMarkup` at `Prec.high`, so ours could never run.
- **Markdown markers moved to a new faint tier.** `--text-faint` (light
  `#bfbfc8`, dark `#55555f`) is defined in all three `tokens.css` colour blocks
  — `:root`, `[data-theme="dark"]` and the `prefers-color-scheme` pre-hydration
  block, and missing the third would flash light markers on a dark cold start.
  `t.meta`, `t.processingInstruction`, `t.contentSeparator`, `t.labelName` and
  `t.comment` all consume it, as do `.cm-bullet` and `.cm-gutters`. Code tokens
  inside fences map onto the existing palette (`--accent`, `--success`,
  `--warning`, `--link`); `defaultHighlightStyle` is never imported, because it
  ships hardcoded colours that ignore the theme. New tokens alongside:
  `--highlight-bg` (the `==` wash), `--callout-tint`, `--editor-fold-gutter`,
  `--indent-guide` / `--indent-guide-active`.
- **Bullets stay dots on the active line.** The `ListMark` case now runs ahead of
  the scope checks: a marker that changes shape under the caret is exactly the
  flicker Stage 3 exists to remove, and Backspace still deletes the real `-`
  (`deleteMarkupBackward`) because the decoration never touches the document.
  Task items keep the old rule — the raw `- [ ]` has to come back for editing,
  and `tasks.ts` drops its checkbox on the same line rule.
- **Launch no longer waits for the network.** The whole UI used to be gated on
  the session restore, which ends in the sync reconcile — a full disk walk, ~14
  serial HTTP round trips and three reads of a `.context/config.json` that is
  1.85 MB on a 6k-note vault — so the window sat on "Loading…" for seconds. The
  boot flag now covers only the vault open: the sidebar paints as soon as the
  tree is in the store, and `initAuth` runs detached behind a generation guard
  (`authInitGen`), so a sign-in/sign-out performed meanwhile always wins over
  the restore that lands after it. Inside the restore, the roster and the
  billing flag run in parallel, `refreshVault`'s three independent GETs run in
  parallel, and seat usage no longer gates the landing. `AccountMenu` gained an
  `authPending` state, so the identity bar names the open vault instead of
  claiming "Local · not synced" while the answer is still in flight.
- **Sync enables in two phases, so a first click is safe.** `SyncManager.enable`
  now primes the registry from the folder's own `.context/config.json` before
  any round trip (`VaultRegistry.primeLocal`), which makes every already-mapped
  note openable *with* a provider — pull-before-seed — while the structural
  reconcile is still running. The prime is a second, narrower flag than
  `enabled` on purpose: the watcher pipeline, the debounced registry pull and
  attachments stay off until the reconcile finishes, because a pull racing a
  reconcile is its own class of bug. A folder whose config carries no
  `organizationId` stamp, or a foreign one, refuses to prime. The landing and
  the vault switch pass `{ background: true }` and return at the prime; "Turn on
  sync" still waits for the whole enable. New pure `lib/sync/openGate.ts` holds
  the rule for a click that beats the prime (wait for a folder we know syncs;
  open at once for one we know is local, or when signed out), with a 3 s belt so
  nothing can wedge the first click.
- **`peek_vault_config` → `peek_vault_stamp`.** The launch path asked three
  times "which vault does this folder belong to?", and every answer shipped the
  folder's entire config — doc-id map included — over IPC to be JSON-parsed in
  the webview. The new command streams the file in Rust and returns just
  `{ organizationId, serverVaultId }`; `rediscoverVaultFolder` now takes those
  typed stamps instead of raw JSON. The registry still reads the full file —
  once per boot, shared between the prime and the reconcile.
- **The reconcile stopped doing work nobody used.** `GET /api/notes` was
  downloaded on every pass to answer one boolean only a just-created vault can
  act on (and `syncStructure` fetches the same endpoint again regardless), so it
  is now requested only when a seed is actually possible. `list_note_titles` —
  which parks on the SQLite write lock held by the background rebuild — became a
  memoized thunk that fires only when some on-disk note is unmapped or missing
  from the server: zero calls on a steady-state relaunch.
- **CRDT compaction counts bytes, not just rows.** The trigger was ">64 updates,
  checked at load", and on a 5,933-note vault it had never fired (busiest doc:
  58 updates) while 28 individual updates were over 1 MB each. `compactBytes`
  (1 MB) now fires alongside `compactThreshold`, and both are checked live as
  well as at load, so a paste or an AI rewrite no longer leaves megabytes of log
  to replay on every open of that note.
- **Billing → Transfer is a dialog, not a one-item menu.** Clicking Transfer on
  a Pro vault now opens a dialog that names the vault the subscription is
  leaving, lists every eligible destination as a selectable card with its seat
  count and Free plan, pre-selects the only candidate when there is just one,
  and explains what happens to both vaults before the confirm. When some owned
  vaults are missing it says why (already on Pro). `ConfirmDialog` gained a
  `confirmDisabled` prop so the confirm waits for a pick.
- **Faster launch, smaller app.** The window now stays hidden until the UI has
  actually painted, so no blank frame precedes the app (a Rust timer reveals it
  anyway after 1.5s if the webview never gets that far). The editor
  (CodeMirror), the illustrated avatars, the graph, the settings dialog, the
  welcome screen, and the sign-in and share dialogs each load on demand, which
  cuts the startup bundle from 2.05 MB to ~890 KB; the editor and avatar chunks
  are prefetched right after the first paint, so the first click still feels
  instant. Also targets the oldest supported WKWebView (Safari 13, matching
  `minimumSystemVersion` 10.15) instead of Vite's newer default, drops 3.2 MB
  of unreferenced brand art and Vite template SVGs from every installer, loads
  only the wordmark the current theme shows, and removes an unused font
  dependency.
- **New notes are created empty.** Rust `notefile.rs create_note` used to seed
  `# {stem}`, a visible duplicate of the title the app already shows. With it
  gone, the "title follows heading" rule (`lib/editor/titleFollow.ts`) went too:
  its whole premise was that seeded H1, and on a *legacy* note all it could do
  was silently rename the file while you typed over an old heading. Naming a new
  note happens in the note's own inline title (below), armed by the new shared
  `store.createNoteIn` — one create path for the sidebar's New-note button, the
  tab strip's `+` and ⌘N (which used to invent `Untitled ${Date.now()}`). The
  Rust *index* title is unchanged (frontmatter `title:` → first H1 → stem): it
  is what `[[wikilinks]]` resolve against and what `notes_fts` indexes, and it
  stays the search/link title while the UI shows the file name.
- **The note title is its file name, in one place.** The header's `.note-title`
  span is gone and the tab strip is the header's top row, so the two can no
  longer disagree about a note whose H1 and filename differ (they did). New
  `lib/notePath.ts` (`stemOf` / `noteLabel` / `sanitizeFileStem`) is the one
  label rule, shared by the tab strip, the sidebar rows, search results and
  backlinks. The active tab is marked by one soft highlight that slides between tabs (tabs never reorder). Added
  ⌘W (close), Ctrl-Tab / Ctrl-Shift-Tab (walk the strip in its visible order)
  and a `+` button.
- **Opening a note reveals it in the sidebar.** Store `requestReveal` + one
  `FileTree` effect: the folders above it are listed in ancestor order, the row
  scrolls into view and pulses once (nothing under `prefers-reduced-motion`).
  This generalises the rAF-retry `beginRename` the new-folder flow used, which is
  now one mechanism for both.

### Added
- **Files are first-class docs (server).** Migration 028 gives `blobs.doc_id` a
  meaning — the `files` row whose bytes a blob is — and adds `blob_text`, a derived,
  purgeable cache of the plain text a desktop extracted from a file (with the same
  256-dim `embed()` vector `note_index` stores), written through
  `PUT /api/vaults/:vaultId/blobs/:blobId/text` (204; 409 `sha_mismatch`, 413
  `text_too_large` past 1 MB) and cascading away with its blob and its vault. A blob
  with a `doc_id` is now authorised by `effectivePermission` rather than by
  `note_index.content LIKE '%path%'`, so a folder share, an org grant, a sealed vault,
  a per-user deny and a `locked` cap all reach a `.xlsx` exactly as they reach a `.md`
  — and `canWriteBlob` closes the folder-lock gap for it, because a registered file
  finally HAS a folder to resolve against. Hash-named `attachments/` drops keep the
  path heuristic unchanged. Search (`GET /vaults/:id/search` and MCP `search_notes`)
  ranks `blob_text` beside `note_index` and tags each hit `kind: "note" | "file"`, with
  the visibility rule inside the query so an unreadable file can never influence a
  readable one's score. `POST /api/files` accepts a client-supplied `docId`, adopts the row
  already at a path before anything else (so re-registration is idempotent, a second
  device converges on the first's id instead of tripping `files_vault_path_ci_uq`, and
  neither needs this server to know the folder yet — the `POST /notes` rule, applied one
  layer down) and otherwise treats the same id at a new path as a MOVE. MCP
  gains `list_attachments` and `read_attachment_text` (the extracted text, never the
  bytes) and `search_notes` gains `includeFiles`; `attach_file` is deliberately absent.
- **Blob lifecycle (server).** Migration 027 adds `blob_refs` (which notes reference
  which attachment path, derived by `index/indexer.ts` beside `note_index`, lowercased)
  and `blob_deletions`, a queue filled by an `AFTER DELETE` trigger on `blobs` so org
  delete, vault cascade, the new `DELETE /api/blobs/:id` (409 `blob_referenced` unless
  `force`) and GC all free S3 objects without knowing S3 exists. `gc.ts` drains the queue
  with backoff and runs an opt-in orphan sweep (`BLOB_GC_ENABLED`, guarded by note_index
  presence, a refs rebuild, and a per-run cap). Intent enforces `FREE_MAX_STORAGE_MB` for
  unsubscribed orgs when billing is on (402 `storage_limit_reached`); `GET
  /api/vaults/:id/storage` reports usage. `pnpm run blobs:migrate -- --copy|--cutover`
  moves BYTEA rows to S3 in two verified, idempotent phases.
- **S3 blob provider + presigned upload flow (server).** `src/blobs/s3-store.ts`
  (AWS SDK v3, `WHEN_REQUIRED` checksums, path-style for MinIO, `content-length`
  signed into every presign, never `x-amz-checksum-sha256` against a custom endpoint,
  presigned multipart above 100 MB). New `intent → PUT → complete` endpoints serve BOTH
  providers — Postgres via a same-origin PUT authorised by an HS256 upload token — so a
  dedupe hit costs zero bytes and every gate (ACL, rel_path, MIME, cap) runs before a
  byte moves. `GET /api/blobs/:id/url` hands the desktop a presigned or same-origin URL
  instead of a 302. Pending rows are swept by an advisory-locked 15-minute timer.
  `BLOB_STORAGE=s3` fails closed at boot when config is incomplete. Compose gains a
  `minio` profile; DEPLOY.md gains an "Attachments storage" section.
- **Updates install themselves, with the wall as the fallback.** The app no
  longer waits for a click to install an update it has already downloaded: it
  checks, downloads, installs and relaunches at a quiet moment. The blocking
  "Update required" screen is kept only for when that automatic install fails,
  so a user is never stranded on a build that cannot update itself.
- **Per-version release notes.** `docs/RELEASE_NOTES.md` is now a stack of
  `## <version>` sections, newest first, each holding 2–5 *combined* user-facing
  points rather than one bullet per change; an HTML comment at the top carries
  the authoring rules and is stripped before publishing. `release.yml`'s
  **Release notes** step extracts only the section matching
  `needs.gate.outputs.version` (falling back to the topmost section, then to the
  one-line placeholder) instead of `cat`ting the whole cumulative file, which is
  what made every update's What's New open on twelve bullets the user had
  already seen. `staging-release.yml` appends the topmost section under its
  tester warning, because at staging the version bump has not happened yet. New
  `lib/releaseNotes.ts` is the desktop backstop: `notesForVersion(body, version)`
  narrows a multi-section body to the received version (first section if nothing
  matches, whole body if there are no headings, HTML comments stripped) and
  `releaseNoteLines` now caps at five. `releaseNoteLines` moved there out of
  `lib/updater.ts`. Covered by `src/lib/__tests__/releaseNotes.test.ts`.
- **Health page: ignore, skip, take action.** `lib/health/ignore.ts` +
  `useHealthIgnores` keep a per-vault, per-device list (`localStorage`
  `context.healthIgnored:<vaultPath>`) of ignored check ids and dismissed issue
  keys. `HealthChecks` drops an ignored failing check from its groups and
  headline into an "Ignored · N" drawer with Show again; `HealthIssues` does the
  same for rows (plus "Ignore selected" in the bulk bar) and counts only live
  rows in its chips. Metric flags in the strip ("1 broken", "0 bytes",
  "reclaimable") are buttons that restore-if-ignored, open and scroll to the
  matching check (`CheckFocus`, nonce-keyed so a repeat click scrolls again).
- **Vault Settings → Health.** One page for "what is synced, what is not, why, and
  what is in this vault". A verdict card (`local` / `signed-out` / `no-access` /
  `offline` / `connecting` / `syncing` / `attention` / `healthy`, most urgent
  first) with Sync now, Refresh and Copy diagnostics; a five-stage pipeline
  diagram (files on disk → local index → local history → connection → server)
  that highlights the first degraded edge; a stacked synced/pending/failed/not-
  on-server bar built from the SAME `buildTreeSyncIndex` roll-up as the sidebar
  dots (so the two can never disagree); a Needs-attention list mapping every
  `syncFailures()` entry — too-large (permanent), transient upload failures,
  registry failures, plan limits, left-behind files, unregistered notes, orphan
  CRDT history — to a plain-language cause and per-row remedies (Retry, Open,
  Reveal, Reset history, Delete, Upgrade, Reclaim); and vault analytics from a new
  Rust `vault_stats` command (one walk under the tree's ignore rules + aggregate
  SQLite queries: notes/folders/attachments/other files with bytes, tags, resolved
  and broken links, index size, CRDT history size and orphans, the ten largest
  notes and files, the ten heaviest histories, and a 12-week modified-notes
  strip). New: `SyncManager.retryDoc(docId)` re-queues ONE note through the
  external-writer path (forgets its permanent failure, `unmarkPushed`, forces a
  connect) instead of re-pulling the whole registry; `syncFailures()` now carries
  `permanent` and hides a superseded failure for a doc already back in the
  local-change queue. Pure model in `lib/health/model.ts` (38 tests), Rust census
  in `src-tauri/src/stats.rs` (9 tests). Not a team tab: local vaults get the
  first three stages and every analytic.
- **Health page, round two — the app points at it, and every failure explains
  itself.** Entry points: a `SyncIssuesBanner` ("N notes didn't sync" → Open
  Health / Dismiss, keyed on `failedRunToken` so a dismiss silences one run, not
  the feature), the corner `SyncBadge` CTA becomes **See why** when a run ends in
  `error` (`syncBadgeAction`), and `NotSyncingBanner` gains an Open Health
  button; all open the dialog via a new store `requestSettings(tab)` request
  consumed by `AccountMenu` (`SettingsTab` moved to `lib/settingsTabs.ts`).
  Reasoning: every `HealthIssue` now carries `explanation` (meaning / what Baalda
  does next / what you can do / where the content is), a `facts` table and
  `autoRetries`; too-large tells a file over the cap from history over the cap
  (joined against the census) and leads with Reset history for the latter; new
  remedies `export-copy`, `copy-details`, `reregister`, `contact-owner`. New
  `SyncManager.syncLog()`/`onSyncLog` (a 200-entry `SyncLog` ring buffer fed at
  the existing status/progress/failure decision points via additive
  `ContentUploader.onFailure` and `VaultRegistry.setFailureListener` hooks) and
  `inspectDoc(docId)` behind a **Check a note** inspector whose verdict never
  says "confirmed" without the durable `isPushed` checkpoint. **Fifteen
  integrity checks** from a new Rust `vault_checks` command (`checks.rs`, one
  shared `census_files` walk with `stats.rs`): empty / unreadable (non-UTF-8,
  also scanning unindexed markdown) / broken-frontmatter / oversized notes,
  stale index rows, unindexed markdown, case collisions, Windows-illegal names,
  long paths, duplicate titles, broken links, missing embeds (resolved like the
  app resolves them), heavy history, orphan history, and `.context/trash`; plus
  `empty_trash` and `rebuild_index` commands. Definitions and copy live in
  `lib/health/checks.ts`. UI split into `HealthIssues/Checks/Inspector/
  Timeline/Stats`; the pipeline shows three cards (files on disk → connection →
  remote vault) and reveals index/history only when they are degraded.
- **Orphan history now means what Reclaim removes.** `vault_stats`/`vault_checks`
  take the registry's `docId → path` map (`liveDocs`) and call a CRDT doc an
  orphan only when NEITHER the local `notes` table nor the registry knows its
  id — the same live set `crdtGc.ts` hands `prune_yjs_docs`. Server-pulled notes
  carry a registry id the local table never assigned, so the page said "18
  reclaimable" next to a Reclaim that freed nothing.
- **Settings modal sized by the viewport** (`clamp(720px, 84vw, 1600px)` ×
  `clamp(560px, 88vh, 1120px)`) instead of a fixed 1200×860 that read as a small
  box on large displays.
- **"Remember email address" on the sign-in dialog** (#120). A `Switch` under the
  password field; when on, the address used at the last SUCCESSFUL sign-in
  prefills the field next time (invitation address still outranks it). Only the
  email is stored — `lib/rememberedEmail.ts`, two `localStorage` keys wrapped
  in try/catch like the other prefs; turning the switch off removes both at
  once, so unticking forgets immediately even if the dialog is then closed. The
  switch opens on its last state.
- **Mermaid diagrams.** A ```` ```mermaid ```` fence renders as a diagram in live
  preview; the caret inside the block reveals the source, like every other block
  widget (#132). `mermaid` 11.17 is loaded with one memoised dynamic `import()`
  the first time a note contains a diagram — the entry chunk grew by 88 bytes;
  the ~700 kB core plus one ~60 kB chunk per diagram type are fetched lazily and
  deliberately kept out of `prefetch.ts`. It runs at `securityLevel: "strict"`
  with `htmlLabels: false`, `suppressErrorRendering`, and the theme/CSS keys
  locked against `%%{init}%%` directives; the output goes through a mermaid-only
  scrubber (`editor/mermaid/sanitize.ts` — drops `script`/`iframe`/`on*`/
  `javascript:`, keeps the `<style>` and `style=` that ARE the diagram, which
  the note-HTML sanitizer would strip). Renders are validated with
  `mermaid.parse` first, debounced 300 ms, LRU-cached by source, and a failed
  render shows an inline error strip under the last good diagram instead of
  throwing into the editor. The slash menu gained a "Diagram" block.
  `fenceRenderKind` is now the single authority for which fences render
  (`livePreview.ts` and `codeFence.ts`).
- **A Coolify deploy path for self-hosters** (`deploy/coolify/`, contributed by
  [@JotaSXBR](https://github.com/JotaSXBR), #135, closes #97). Coolify — and any
  PaaS that runs `docker compose` with the REPO ROOT as the project directory —
  resolves `deploy/compose/docker-compose.yml`'s `context: ../..` two levels
  ABOVE the repo root, so the build fails before it starts. The new file is the
  same `postgres → migrate → server` stack with `context: .` and no published
  ports (Coolify's own Traefik terminates TLS and reaches the container on the
  internal network), leaving `deploy/compose/` untouched for the VPS + nginx path.
  `POSTGRES_PASSWORD` and `JWT_SECRET` come from Coolify's magic env vars, so a
  first deploy needs nothing typed in. Three Coolify-specific traps are documented
  in `deploy/coolify/README.md` because none of them are obvious from Coolify's
  docs: its parser reads `${VAR:?text}` as a PREFILLED DEFAULT, not bash's error
  message, so our guard clauses would have become literal garbage values; an unset
  `${VAR}` arrives as an EMPTY STRING rather than an absent key, which
  `config.ts`'s `required(name, fallback)` does not catch (`??` only fires on
  undefined), so the default has to live in the compose interpolation; and a
  since-fixed Coolify bug (v4.3.19) could corrupt a saved domain into a bare
  `https://`. Verified end-to-end on a live instance, desktop sync included.
- **`ready.revoked` — the server STATES a revocation on every connect.** The
  vault channel's `ready` frame gained `revoked` / `revokedTruncated`
  (`sync/vault-protocol.ts`), the third of its doc lists after `empty` and
  `behind`: the docs THIS CLIENT'S OWN hello manifest claims it holds that are
  not in its readable set any more. `vault-channel.ts` `revokedFromManifest` is
  set arithmetic over two things already in hand, so it costs **no query**, and
  `REVOKED_CAP = 2000` bounds it — bounded by what the client holds, never by
  the vault, so a member of a private vault full of docs they never had is named
  none of them, and every id named is one the client itself sent us. The desktop
  fires `onServerRevoked` inside the `ready` handler FIRST, ahead of
  `setStatus("synced")`, because that flip is what arms the reconnect's registry
  pull and recording the authority afterwards would be one pull too late.
  `docSession.handleServerRevoked` stamps `aclChangedAt`, records the set and
  queues an `acl-revoked` pull; `authoritativeRevoked()` hands it to the planner,
  which NARROWS the allow-list instead of lifting `revokeCap` wholesale: only
  docs the server named are exempt from the cap, and the residue is measured on
  its own size once they leave the group. What that agreement buys is narrow and
  worth stating exactly: `GET /api/notes` and `revokedFromManifest` both call
  `listReadableDocsInVault`, so the named list is ONE resolver read twice, at two
  moments over two transports. It catches a transient or racy short answer and
  nothing else — a regression inside that function would produce the short
  listing and the announcement together. The answer that can genuinely disagree
  is `access-check` (below), which every cap-lifted removal now waits for.
  The named set is a UNION for the vault session: `handleServerReauth` no longer
  clears it, and the live path feeds it too, because `refreshAcl` sends one
  `drop` per lost doc immediately before the `reauth` and `onServerDrop` records
  each id — so an announcement that names nothing (a lock toggled on a note this
  user cannot see) can never widen a three-note authority into a whole-vault
  one. A truncated list likewise keeps the 2000 ids it did carry as the
  allow-list rather than lifting wholesale; the residue rides the ordinary cap
  and the next connect names the next batch, so a very large revocation
  converges over a few connects. The DELETION cap is never lifted by any of it.
  Folders are separate: `folderLift` requires an authoritative pass that named
  NOTHING, because folder ids are not doc ids and neither the named list nor the
  access-check can speak about them — and folder removal is empty-only all the
  way down (`ipc.deleteFolderIfEmpty` is `remove_dir`, never recursive), so the
  worst a wrong folder revocation can do is take away directories holding
  nothing. Old clients ignore the new fields (`parseServerControl` rebuilds the
  frame from the keys it knows) and an old server's bare `ready` fires nothing.
- **`POST /api/vaults/:vaultId/access-check` — a second, differently computed
  answer before any file leaves the disk.** Member-gated, body `{ docIds }`
  capped at `ACCESS_CHECK_MAX = 2000` (the same bound the channel frame carries),
  replying `{ none }` computed per doc with `permissions/resolver.ts`
  `effectivePermission` — the resolver DUAL of the listing, so a bug in
  `listReadableDocsInVault` can no longer corroborate itself. It enumerates
  nothing: the response is a subset of what was asked. An id with no row in THIS
  vault is left UNANSWERED rather than reported unreadable — the client's rule for
  an unanswered id is to keep the file, and saying `none` for an id the caller
  reads perfectly well in a different vault would be a false confirmation on the
  one route whose whole job is to be a second opinion. There is deliberately no
  `deleted_at` filter: a soft-deleted note does have a row and should reach the
  resolver, which answers `none` for it through `locateDoc`, and a merely REVOKED
  doc always has a live row, so a real revocation is always answered. The ids run
  through a `runPool` at `config.backfillConcurrency` — the same width the vault
  channel backfills at — because `effectivePermission` is roughly seven queries
  per doc and awaiting them in series held one pool connection for thousands of
  sequential round trips (300 ids, same data: 1067 ms → 285 ms).
  The client pays for it only where it matters. `planInbound` emits
  `InboundPlan.needsAccessCheck` — the revoked entries that survive only because
  the cap was lifted, measured against the revoked group as it stood BEFORE any
  refusal, so a named survivor cannot skip corroboration just because the unnamed
  half blew its own cap and left it back under the line — and `applyInbound` runs
  `confirmRevocations` before anything is deleted: the resolver agreeing lets the
  removal stand; the resolver still granting pulls the entry out of `plan.trash`
  AND `plan.suppress` (so the next pass treats it as an ordinary note instead of
  freezing it out) and hands the id back through `InboundHost.revocationRefused`,
  which is the one way the named set ever shrinks; a request that throws removes
  nothing in the group. The call is chunked in slices of `ACCESS_CHECK_MAX` and
  the answers unioned, because the route 400s above the bound and a 400 reads as
  "no answer" — unchunked, every revocation on a vault of more than 2000 mapped
  notes was struck in full on every connect, forever. A throw on ANY slice fails
  the WHOLE group, never just that slice: the answers corroborate one decision,
  and acting on the half that came back would delete files on a partial second
  opinion. The bound is mirrored as `lib/api.ts ACCESS_CHECK_MAX` (the two
  packages cannot import each other) and pinned by `accessCheckBound.test.ts`,
  which reads the number out of the server source — drift there reinstates
  exactly that bug. `ApiClient.request` also gained a `timeoutMs`
  (`AbortController`, cleared in a `finally`) and `accessCheck` passes
  `ACCESS_CHECK_TIMEOUT_MS = 30_000`, so a wedged proxy reads as "no answer" and
  removes nothing rather than holding up the pull. A revocation small enough to
  have needed no lift still costs no round trip at all.
- **`tests/root-freeze.test.ts` pins the frozen-root contract**, 16 cases across
  both surfaces: the toggle's owner/admin gate, a plain member's root note and
  root folder refused with `code: "root_frozen"` while creation inside an
  existing root folder still works, a move out to the root refused through all
  four spellings (`folderId:null`, `relPath` alone, `parentId:null`, `path`
  alone), a `rel_path`/`folder_id` disagreement refused as a 400
  `path_folder_mismatch` rather than resolved to the root, a soft-deleted root
  note that cannot come back under a new doc_id, and MCP `create_note` /
  `create_folder` parity, which had no coverage at all. Every assertion reads
  the `notes`/`folders` tables rather than trusting the response body.
- **A read-only vault shows the padlock on every folder and note.**
  `GET /api/vaults/:vaultId/locks` now returns one synthetic row —
  `resource_type: 'vault'`, `permission: 'locked'`, id `vault:<orgId>` so it can
  never collide with a routable share id — when the vault's posture is `view`,
  while the stored row still says `view`. The rewrite is unambiguous precisely
  because a vault-scoped `locked` cannot exist in the table: it would collide
  with the vault GRANT on (`resource_type`, `resource_id`, `principal_type`,
  `principal_id`), which is why `isLocked` is folder/file only. So a `vault` row
  on the wire always means the Read-only posture and never a stored lock. The
  same response also carries the LIFTS — the `edit` rows on a folder or file
  that survive the posture: the org-principal ones plus the caller's OWN
  per-user ones, and nobody else's — because the padlock has to stop where
  someone's real access starts. `store.refreshLocks` splits the overlay three
  ways and keeps those in a separate `lifts` bucket, so no consumer of `locks`
  can ever see an `edit` row and offer to Unlock a grant. `lib/locks.ts`
  `lockScopesByPath` seeds every path in the tree from the posture
  (`hasVaultLock`) at a `vault` scope that outranks the per-person ones but sits
  below `all`, so only an item carrying an Everyone row of its own keeps the
  per-item wording; the badge reads "This vault is read-only — changes won't
  sync". It then subtracts each lifted subtree from that seed, and `vault` is
  the one scope `effectiveLockForPath` never INHERITS — the posture marks every
  path directly, so a path without the mark lacks it deliberately and a note
  freed by a personal grant cannot take the padlock straight back from its
  folder. Both panel consumers read through the new `itemLockRows`, and
  `Share.resourceType` widened to `"folder" | "file" | "vault"`. On a row whose
  padlock comes only from the posture (`vaultLockedOnly`) the context menu shows
  a disabled **"Locked by the vault"** entry rather than hiding one — the
  padlock is right beside it, and a vanished entry reads as a bug — the
  selection bar's Lock/Unlock pair hides outright, and the folder "empty" hint
  is back, because a vault-wide lock is no reason to stop saying a folder is
  empty. The padlocks update live, because the ACL frame already runs
  `refreshLocks`. The editor was ALREADY read-only under a read-only vault (the
  sync token says so); this is what makes the sidebar say it too, from the first
  frame.
- **`GET` / `PUT /api/orgs/:orgId/team-access`** (`http/routes/shares.ts`,
  owner/admin only, gated by `canManage` on the vault resource). GET reports the
  vault's mode, the grant row backing it, and every per-item org row that
  currently survives it — one request, because the Access panel has to state how
  many settings it will clear *before* the confirm, and a count assembled from
  several round trips is a count that can be wrong. PUT applies a mode to the
  whole vault in a transaction, then force-closes the sync sockets of exactly
  what NARROWED — a client reconnects and re-mints its own token, so a change
  that gives people more access arrives by itself. Grants rank `edit=2 >
  view=1 > everything else 0` (`locked`/`denied` grant nothing, they only cap,
  so clearing one kicks nobody): a cleared item row kicks its docs iff its rank
  exceeds the target's, and the vault posture kicks every doc iff it dropped, so
  Read-only→Shared kicks nobody and Shared→Private kicks everything. A narrowed
  posture already reaches every doc in the org's collections, which makes the
  per-item walks underneath it pure duplication — they are skipped; otherwise
  the items resolve in one batched `permissions/lookup.ts` `docsForResources`
  instead of a recursive walk apiece. The disconnects are best effort, one doc
  at a time: the write is already committed, so a transport that throws on one
  socket must not cost the caller a 500 or strand the docs behind it.
  `onAclChanged` fires per collection only on a real change, or an idempotent
  PUT would make every vault-channel subscriber recompute its readable set for
  nothing. It answers `{ mode, cleared, postureChanged, disconnectedDocs }`,
  where `cleared` counts ITEM rows only — the ones GET would have listed — and
  `postureChanged` is the separate yes/no of whether the vault row itself moved,
  because the desktop reports the two as different sentences. Org rows stranded
  on soft-deleted notes are swept in the same transaction, silently and outside
  that count: the user never saw them, a deleted doc has no live editors for the
  row to have been protecting, and left behind a restored note would come back
  carrying the very override the whole-vault change was made to remove. New
  `tests/team-access.test.ts` covers the clearing, the per-user survivors and
  the role gate.
- **Clicking a folder or note row scrolls its controls into view.** New pure
  `lib/scrollPlan.ts` finds the one ancestor that actually scrolls by computed
  style (`Element.scrollIntoView` moves EVERY scrollable ancestor, which inside a
  modal drags the page behind it too) and plans a target that guarantees the
  per-item mode buttons rather than just the pane's title — the pane opens with a
  breadcrumb, a title and up to two banners above them, so on a short window
  "scroll the pane to the top" still left the three buttons the click was about
  below the fold. An already-visible pane and a sub-pixel move both plan `null`,
  and `prefers-reduced-motion` drops the smooth behaviour.
- **A live miniature under the Content width slider**
  (`components/ContentWidthPreview.tsx` + `lib/editorMeasure.ts`
  `computePreviewColumn`). It measures the real editor pane and the real width of
  a `0` in the editor's body font — `ch` resolves at the element using the token,
  which is `.cm-line`, not the settings panel — runs the same arithmetic the
  browser runs for `--editor-pad-x`, and scales the answer down. A window too
  narrow to grant the measure being dragged towards therefore shows the column
  stop growing, which is the one thing a fixed illustration could never say.
- **Tables are edited in place, not as markdown source.** A GFM table is now
  always the rendered table (`lib/editor/table/`): the `"Table"` branch in
  `livePreview.ts` no longer yields to the active line, and clicking a cell
  mounts a React `<input>` holding that cell's RAW markdown inside the widget —
  the block never flips to `| a | b |`. Cell, row, column and alignment edits
  are pure span planners (`table/edit.ts`) over doc-absolute spans
  (`table/parse.ts`, which honours `\|` as a literal pipe and leaves ragged
  rows ragged), dispatched as ONE ordinary transaction per commit
  (`input.table`, no selection change), so a cell edit reaches the `.md`, the
  index and Yjs undo exactly like typing and touches only that cell's bytes.
  Cell content renders through the app's own GFM parser with no `innerHTML`
  anywhere; `[[wikilinks]]` are masked out before that parse so CommonMark
  cannot claim them as reference links. The React-in-a-CM6-widget lifecycle
  moved out of `noteHeader.ts` into `lib/editor/reactWidget.ts` and is now
  shared. A table's range is atomic (`table/atomic.ts`), so no arrow key can
  park the caret inside a block that never shows its source.
- **Folding, with the folds remembered.** `lib/editor/folding.ts` adds
  `codeFolding()` (an accent-soft `…` pill), `foldKeymap` and a hover chevron.
  No new fold *services*: `@codemirror/lang-markdown` already folds headings
  (`headerIndent`) and, through its blanket `foldNodeProp`, list items,
  blockquotes/callouts and fenced code with exactly the ranges the plan
  specified — a probe against the real parser confirmed it, so the hand-written
  `listItemFold`/`calloutFold` were dropped rather than added as a second
  authority. What IS ours is `foldOwner`, which decides where a chevron may
  appear: the same blanket prop also makes a hard-wrapped paragraph and a GFM
  table foldable, and a table's lines belong to an atomic block replace widget.
  The chevron is an absolutely-positioned widget translated out of the column by
  `--editor-fold-gutter` (**Plan A** — a `foldGutter()` would take real width
  from `.cm-content`, so the prose would shift sideways the first time a note
  grew a foldable heading). Persistence is **line anchors** — `{v:1, folds:
  [{line, text(80)}]}` — resolved by exact text at the remembered line, then a
  ±8-line scan, then dropped; never offsets. Saved debounced 500 ms (well clear
  of the bridge's 150/300 ms timings, and into `index.sqlite`, never the `.md`),
  and RESTORED by a synchronous dispatch in the same tick as `new EditorView`,
  with the state fetched in parallel with the bridge open, so no unfolded frame
  ever paints. `remoteCursors` skips a peer whose caret is inside a range we
  folded. New Rust table `note_ui_state (doc_id PK, state, updated_at)`,
  appended to `index.rs::migrate()`'s idempotent batch, untouched by `rebuild()`
  like the `yjs_*` tables, swept by `prune_yjs_docs` against the same live set;
  IPC `get_note_ui_state` / `set_note_ui_state`.
- **Tag autocomplete.** Typing `#` suggests the vault's existing tags, ranked by
  use count so a spelling that already exists wins over a new near-duplicate.
  Rust `Index::list_tags` (a `tags` ⟕ `note_tags` count, most-used first, ties by
  name) → `list_tags` command → `ipc.listTags` → store `tags`/`refreshTags`,
  refreshed from inside `refreshTitles` (same index, same moments).
  `ofm/hashtag.ts` gains `tagCompletions`, added to the SINGLE
  `autocompletion({override})` in `lib/editor/index.ts` — a second
  `autocompletion()` config would conflict with the slash and `[[` sources.
- **More editing keys.** `Mod-Shift-h` → `==highlight==`; `Mod-Alt-1…6` set a
  heading level and clear it when pressed again (`changeByRange` over every line
  a selection touches); `Shift-Enter` inserts a markdown hard break `"  \n"`
  (a distinct key name from Enter, so lang-markdown's `Prec.high` binding never
  sees it — but `defaultKeymap` DOES fill Enter's `shift` slot, which is why
  `formattingKeymap()` must stay ahead of it); `Mod-l` (`tasks.ts`
  `toggleTaskAtCursor`) ticks a task, gives a bare bullet a box, or turns a plain
  line into `- [ ] `, every touched line in ONE transaction. `toggleInline` now
  trims whitespace off the selection (`**word **` is literal asterisks in
  markdown, so the naive version silently produced nothing) and expands an empty
  selection to `state.wordAt`. `Mod-k` over a URL produces `[](url)` with the
  caret in the label. `commands.test.ts` drives all of it — plus the list
  continuation, renumbering and `deleteMarkupBackward` we deliberately did NOT
  write — through a real `EditorView`, so lang-markdown changing under us is a
  test failure rather than a bug report.
- **Indentation guides.** `lib/editor/indentGuides.ts`: a `Decoration.line`
  carrying `--indent-depth` plus a `::before` filled with a repeating gradient,
  inset by `--editor-pad-x` and full-height so a wrapped line's guides run down
  every row. **No dependency** — `@replit/codemirror-indentation-markers` was
  installed, spiked and removed: it steps its gradients in `ch`, and our editor
  is set in a proportional font where a space is about half a `ch`, so every
  guide landed inside the text; the step is baked into JS-generated
  `background-position`, so no stylesheet could move it. Its pseudo-element is
  also pinned at `left: 2px` (blind to `--editor-pad-x`) and drawn at
  `z-index: -1` (behind any line with its own background — our code well, our
  callout tint). Instead the step is MEASURED: a probe span of real spaces in
  `.cm-scroller` (never in `.cm-content`, which the DOMObserver watches) is laid
  out on every geometry change and published as `--indent-guide-step`, so the
  guides track a webfont landing and any zoom.
- **Two layout settings** (Settings → Appearance, device-local like the theme):
  **Readable line length** (on by default) and **Line numbers** (off by
  default — a gutter takes real width from the prose column). The width control
  has since become the Content width slider (see the Changed entry above): it
  now sets `--editor-measure` inline on `.editor-column` rather than flipping a
  single attribute, but it is still only that one token, which `--editor-pad-x`
  and therefore `.cm-line`, `cm-block-inset`, the fold chevrons and the loading
  skeleton all follow with no JS. `lineNumbers()` sits in a Compartment so the
  switch reconfigures the live view instead of rebuilding it (and with it the
  CRDT binding).

- **Live preview reveals one token at a time.** New `lib/editor/reveal.ts` holds
  the two scopes the editor now distinguishes: LINE (headings, quote markers,
  the task dash, block widgets) and TOKEN (`**`, `*`, `~~`, `==`, `%%`, `` ` ``,
  `[]()`, `![]()`), where `tokenOwner` walks at most six parents to the inline
  node a marker delimits and the marker unfolds only when a selection range
  touches THAT node. Adjacency is inclusive at both ends, so the markers you are
  typing never vanish from under the caret. A `focused` StateField (fed by
  `EditorView.focusChangeEffect`) means a BLURRED editor has no active line at
  all: click into the sidebar and the note reads as a finished page. The blanket
  active-line early return in `livePreview.ts buildDecorations` is gone, and the
  block-widget StateField is memoised on the ranges of the blocks whose
  rendering still depends on the selection (HTML blocks and fences; a table is
  always the editable widget) — before this, every arrow key re-parsed the whole
  document through `ensureSyntaxTree`.
- **Obsidian-flavoured syntax** (`lib/editor/ofm/`): `==highlight==` (a
  MarkdownConfig mirroring GFM Strikethrough's delimiter and flanking rules,
  refusing any run of three or more `=`), `%%comment%%` inline and `%%`-fenced
  blocks, and `#tag`. Comments stay VISIBLE — faint and italic — with only their
  `%%` folding away; a comment you cannot see is a comment you publish by
  mistake. The comment nodes are `OfmComment` / `OfmCommentMark` /
  `OfmCommentBlock`, never `Comment`/`CommentBlock`: @lezer/markdown owns those
  names and `configure()` SILENTLY skips a duplicate, so the collision would
  have been a feature that quietly did nothing (regression test: `<!-- -->`
  still yields `CommentBlock`).
- **Callouts.** `> [!note] Title`, and thirteen more types folded onto five
  semantic tokens (accent / success / warning / danger / secondary), unknown
  types falling back to `note`. A decoration layer over `Blockquote`, NOT a new
  parser — a callout is a blockquote everywhere else, and a second parser would
  be a second authority next to `blocks.ts`. Off the line the `[!type]` marker
  becomes an icon built with `createElementNS`; on it, the raw text returns
  (`livePreview.ts` yields the marker span, since lezer reads `[!warning]` as a
  shortcut-reference Link whose brackets would otherwise fold TOKEN-scoped).
- **Syntax-highlighted code fences with a Copy button.** `codeLanguages.ts` is a
  curated list of ~14 `LanguageDescription`s whose grammars are DYNAMIC imports
  — 0 KB on the startup path, fetched the first time a fence claims a language —
  deliberately not `@codemirror/language-data` (~40 packages for a note app).
  `codeFence.ts` adds one inline widget at the end of the opening fence line.
- **`#tags` agree with the index.** The editor's tag rule
  (`ofm/hashtag.ts`) and Rust's `TAG_RE` (`parse.rs`) now say the same thing,
  character for character: the `#` is not preceded by `[\p{L}\p{N}_/]`, the
  body is `[\p{L}\p{N}_/-]+` and holds at least one non-digit. `#2026goals` and
  `(#tag)` are tags; `#2026`, `foo#bar` and a heading's `#` are not. Six Rust
  tests pin the contract, because a tag you can see but cannot search for is
  worse than no tag at all.
- **Wiki-links show what they mean.** `[[Note|label]]` renders as `label`,
  `[[Note#Heading]]` as `Note › Heading`, and the brackets return under the
  caret. `wikilinks.ts` exports a `wikilinkRe()` FACTORY — the shared `/g`
  regex carried `lastIndex` between its two consumers and silently skipped
  every other match.
- **The note's name is an editable title above the body.** A CodeMirror block
  widget at position 0 hosting a React `<input>` (`lib/editor/noteHeader.ts`,
  `components/InlineTitle.tsx`), inset to the prose column through the same
  `--editor-pad-x` the body uses. Committing it is a **rename**
  (`store.renameNoteFileExact` → `ipc.renamePath` + `registry.renamePath` +
  `followNoteRename`), never a CRDT edit — the file name is the note's name, so
  a title living in the text would be a second identity. Validation refuses
  rather than sanitizes (`lib/editor/titlePlan.ts`: empty, `/ \ : * ? " < > |`,
  a leading dot, over 100 chars) and a collision keeps focus with an inline
  warning instead of silently landing you on `Name 1` — which is why
  `renameNoteFile` was split into a dedup half and an exact half. ⌘N and the
  sidebar's + now put the cursor in the new note's title rather than the
  sidebar's rename box.
- **A structured Properties panel over YAML frontmatter.** A block replace over
  the frontmatter range, in the same StateField, rendering one typed row per key
  (`components/properties/`): text, list, number, checkbox, date, datetime, tags
  and aliases, with chips for the list kinds and a `MenuSelect` type picker.
  Every edit is a **minimal span replacement** dispatched as an ordinary editor
  transaction (`lib/frontmatter/edit.ts`), so changing one value cannot reorder
  keys, drop a comment or reformat another property — and it reaches the file,
  the index and Yjs undo through exactly the same path as typing. The parser
  (`lib/frontmatter/parse.ts`) is a dependency-free flat-YAML subset with
  doc-absolute spans that **refuses** anything it cannot round-trip (nested maps,
  block scalars, anchors, duplicate keys, tabs); a refusal renders a banner over
  the untouched source, and nothing is ever written. `⌘;` adds a property from
  anywhere in the note, creating the block if there is none. Per-vault types live
  in `.context/types.json` (new `get_vault_types` / `set_vault_types` commands);
  name and value suggestions come from `list_property_keys` /
  `list_property_values`, computed in Rust over `notes.frontmatter` with
  `serde_json`. Display mode (Visible / Hidden / Source) is a device-local
  preference in Settings → Appearance, plumbed through a Compartment.
- **Boot instrumentation.** `lib/perf.ts` marks `script`, `react-mount`,
  `tree-ready`, `tree-painted`, `auth-resolved`, `sync-primed`, `sync-enabled`,
  `reconcile-done` and `index-ready` — one `performance.mark` plus one
  `[boot] <name> +Nms` line each, which `mirrorConsoleToTerminal` puts in the
  `tauri dev` terminal. `tree-painted` is the number the user feels;
  `reconcile-done` is the one that must not regress.
- **Leave a vault you don't own** (#121). Members and admins get a **Leave**
  action in Vault Settings → Vaults. The server ends the membership the same way
  an admin's removal does — membership row, shares granted to you, your live
  sync sockets, and the vault is unpinned from your sessions — and, when email
  is configured, tells the owner you left and sends you a receipt. On the
  device you leave from the vault goes for good: out of the switcher and
  recents, and its folder moves to the OS Trash instead of lingering as a local
  copy. The owner is refused (`409 owner_cannot_leave`) and pointed at Delete.
  New route `POST /api/orgs/:orgId/leave`; two new email templates.
- **Tabs for open files.** Every note you open now stays open as a tab in a
  strip under the header — click to switch, × or middle-click to close, and
  closing the active tab lands on its neighbour. Tabs follow renames and moves
  (yours and teammates'), close when their file is deleted, and are scoped to
  the vault (switching vaults starts a fresh strip).

### Fixed
- **The state-vector cache was seeded by a fire-and-forget write, and its test
  raced it.** `loadDocDiff`'s slow path ended in `void rememberStateVector(...)`,
  so the function RETURNED BEFORE the INSERT committed. `persistence.test.ts`'s
  "caches a doc's state vector" does a cold read and then immediately a warm one
  and asserts the warm read never touched the snapshot — which is only true if
  the write won the race. It often did not: measured locally, the row was still
  absent the instant the cold call returned **35 times out of 40**, and the
  unmodified suite failed 3 runs in 8. That is the intermittent
  `expected true to be false` at `persistence.test.ts:345` that reddened `main`
  while the SAME commit passed on `staging`. Awaiting the write settles it (0 in
  8). Nothing was ever wrong in production: the watermark guard means a late or
  out-of-order write is either correct or correctly DISTRUSTED — a vector is
  trusted only while `upto_update_id` still equals the log's `max(id)` — so no
  client was served a stale vector. What the `void` did cost was real though:
  the write escaped the pool's backpressure, so a big vault's first connect
  fired a burst of unobserved INSERTs against the same connections `runPool`
  was using for backfill reads.
- **`doc_state_vectors` was never truncated between server tests.** It was
  missing from `resetDb`'s table list while the table it describes,
  `doc_updates`, is truncated WITH `RESTART IDENTITY` — so a row left by an
  earlier test could carry a watermark that accidentally matched the next test's
  rewound log, and `loadDocDiff` would then trust a vector belonging to a
  different document. Not the cause of the flake above (adding it changed the
  failure rate not at all), but a cache the code trusts has to be reset with the
  log it describes.
- **One daily checkpoint could drown out every other server log.**
  `captureCheckpoint` walked a vault's notes and `console.warn`ed a line per
  note it skipped, for two reasons that are both ORDINARY at scale: a note
  whose CRDT has not reached the server yet (every freshly-synced client has
  thousands) and a note over `MAX_CHECKPOINT_DOC_BYTES`. On a 4,445-note vault
  in production that was thousands of lines from one routine housekeeping pass,
  which pushed the service past the host's 500 logs/sec ceiling — and over that
  ceiling messages are DROPPED, so a scheduled snapshot could cost us the logs
  for whatever else happened in that second. The two cases are now counted, not
  narrated: at most five ids apiece are sampled and the remainder summarised
  (`a, b, c …+97 more`) in a single line per vault that also reports how many of
  the vault's notes were captured. Knowing which individual note was skipped was
  never worth the rest of the log.
- **A note could double one block of its own text, geometrically, until it was
  megabytes of one paragraph.** `vaultDocStore.coldApply` opens a TRANSIENT
  bridge for a background note — a fresh `Y.Doc`, so a fresh clientID every
  time — hydrates it from the local CRDT store, folds in the `.md` on disk,
  applies the server's update and egests the result. Folding the file in first
  is a three-way merge and has to stay one (an AI that edited the file while no
  bridge was alive would otherwise be overwritten by the egest), but ingest
  turns file bytes into ops attributed to THIS client. So when the file already
  held the text of the update about to be applied — which is exactly what a
  local store that has fallen behind its own file looks like — that text was
  inserted TWICE, once as this client's fresh ops and once as the server's, and
  Yjs keeps both. The egest wrote the doubled text back to the file, so the next
  update through the same path doubled twice as much.
  A customer's `Map of Content.md` ran that eighteen times in an hour: eighteen
  updates, each from a different clientID, each re-inserting the whole current
  delta, 276 bytes → 8 MB, ending at 2^16 copies of one added block — 16 MB of
  Yjs state for a 686-byte note, 1,179,679 lines of 35 distinct ones. It is NOT
  the 2026-09-04 seed-vs-pull race (that duplicates the whole note, from two
  versions interleaved); this one duplicates only the delta and leaves the rest
  intact, which is what the line-frequency profile shows.
  `isExternalEdit` is the fix and it is exact rather than heuristic: ask what
  the update ALONE would make the text, and if the file already says that, the
  file is this loop's own echo, not an edit worth ingesting. Three more doors of
  the same family closed alongside it — `NoteBridge.drainIngest` now serialises
  its passes (two that overlap each diffed against the same text and each
  applied their own copy), re-diffs after the recovery snapshot's `await` (the
  one window between reading the doc and applying a diff computed from it), and
  refuses a whole-file insert into a doc still waiting for its first pull (a
  seed by another name, outside the pull-then-seed order). `destroy()` no longer
  drops updates the store never got: persistence was fire-and-forget and the
  teardown synchronous, which is how the local store ends up behind its own file
  in the first place — `whenPersisted()` closes that gap, and both cold apply
  and LRU retire await it. Pinned by `sync/__tests__/coldApplyDoubling.test.ts`
  and `bridge/__tests__/doubling-ingest.test.ts`.
- **The note size ceiling capped each message, not the note.** A note that
  doubles doubles from small, so every single update in the cascade above was
  comfortably under `MAX_NOTE_MB` and the cap never fired — which is how a 10 MB
  limit produced a 16 MB note. `beforeHandleMessage` now also refuses any write
  to a doc whose `Y.Text` is already over the cap (its own length counter, so
  O(1)), making the limit a wall rather than a step size: a doc under it always
  accepts one more message so it can be edited down, a doc over it accepts none
  and is a repair job (`POST /api/notes/:id/reset-crdt`). Extracted as
  `noteSizeRefusal` and pinned in `tests/repair-oversized-doc.test.ts`.
- **Read-only was enforced on the surfaces people type into, not on the ones
  they create with.** Three write paths asked only whether the caller was a
  MEMBER of the vault, so someone who could not change a single note in a folder
  could fill that folder with new ones. `POST /api/notes`, `/api/folders` and
  `/api/files` now go through a shared `permissions/http-gates.ts`
  `canCreateIn`, applied AFTER the parent is resolved so it judges the real
  parent: inside a folder it is exactly `canEditFolder`, byte for byte MCP's
  `folderWritePermission` already applied, so the two surfaces cannot drift; at
  the vault root it is `vaultRootWritable`, which refuses under the Read-only
  posture unless a per-user vault-scoped `edit` grant lifts that one caller —
  the same escape the resolver already honours for editing an existing root
  note. MCP had the mirror-image hole: its root branch returned `edit` for any
  admin, so in a Read-only vault an owner could not touch one existing note but
  could keep creating new ones at the top; it now checks `vaultRootWritable`
  too. `POST /api/vaults/:vaultId/blobs` was membership-gated as well and now
  calls `canWriteAttachment` — vault posture only, and documented as such,
  because a blob carries no `folder_id` and no ACL row of its own, so there is
  no folder to resolve a lock against. The idempotent adopt paths still run
  BEFORE every one of these gates, so a read-only client's sync reconcile
  re-registers what already exists exactly as before. Permission refusals carry
  `code: "no_write_access"`, and permission is checked BEFORE the `root_frozen`
  latch on purpose: "move it into a folder" is useless advice for someone who
  may not write to that folder either, and it would leak the latch to a caller
  with no write access at all — a caller who MAY write still gets `root_frozen`,
  which is the case the desktop's toast exists for. `POST /api/notes` naming an
  existing doc_id at a new path now answers 200 with the row's canonical
  `relPath`/`folderId` (the same shape the adopt paths use) instead of a 201
  echoing a path `ON CONFLICT (id) DO NOTHING` never wrote, so the client stops
  re-sending a location the server disagrees with. And `sync/hocuspocus.ts`
  `onAuthenticate` now re-resolves `effectivePermission` at connect instead of
  trusting the JWT's `readOnly` claim, which closes a replay window exactly as
  wide as `SYNC_TOKEN_TTL_SECONDS` (600 s by default): `disconnectDoc` closes
  live sockets the instant access narrows, but a kick is a disconnection, not a
  revocation, and the edit token the client still held let it reconnect as an
  editor. `none` now rejects the connection, anything short of `edit` connects
  read-only whatever the claim said, never the reverse (a regained grant still
  has to re-mint), and a resolver that throws fails CLOSED. New
  `tests/readonly-enforcement.test.ts` is the single place the read-only
  contract is proven end to end — 32 cases over sync-token minting, the
  Hocuspocus socket, every MCP write tool, the registry routes, versions, CRDT
  repair, blobs, public links and the vault channel, each run against all three
  ways read-only arises (an item or ancestor `locked` row, a bare `view` grant,
  and the vault-wide posture, which caps owners, admins and a note's own creator
  alike).
- **An external move to a frozen vault root was silently undone.**
  `VaultRegistry.renamePath` swallowed the server's 403 — `console.error` and
  return — so a note moved out to the root from outside Baalda was treated as
  renamed, rebound to the new path locally, and then quietly pulled back into
  its old folder by the next inbound pull, with nothing said to the person who
  moved it. Both catch blocks (the `api.updateFolder` branch and the
  `api.updateNote` one) now `recordFailure` with `reasonOf(e)` and
  `errorCode(e)`, keyed on the DESTINATION path because that is where the file
  now sits on disk. The existing one-toast-per-path explanation does the rest —
  "X can't sync — this vault's root is frozen. Move it into a folder to sync
  it." — and an ordinary 500 records a failure with a `null` code instead of
  vanishing into the console. New `__tests__/renameRefusal.test.ts` (5 cases)
  also pins that the path maps stay on the OLD path after a refusal, so the next
  pull can still reconcile them.
- **"Entire vault → Private" left every note sitting on the member's device.**
  The server was right all along — the readable set, the visible folders and
  both `/api/notes` and `/api/folders` come back empty, now asserted in
  `tests/team-access.test.ts` — and the desktop threw the answer away.
  `lib/sync/inbound.ts` `planInbound` carries a revocation circuit breaker,
  `revokeCap = max(20, ceil(mapped * 0.5))`, whose whole job is to disbelieve a
  shrunken listing: from the client a transport failure and a mass revoke look
  identical. A whole-vault revocation is 100% of the set, so it tripped the cap
  on every pass, and because `plan.suppress` still held those paths the member
  was left with a complete, permanently unsyncable copy of a vault they could no
  longer read. Per-item Private only ever worked because one folder fits under
  the cap. A revoked file now leaves the disk only when ALL SEVEN of these hold:
  (1) both listings of the pull returned 200 — a failure throws before planning;
  (2) the server ANSWERED the tombstone question (`tombstones !== null`); (3) the
  session is LIVE — vault channel `synced` plus a completed structure pull
  (`SyncManager.isLive`); (4) the server ANNOUNCED an access change within 60 s,
  either `ready.revoked` on connect or `acl-changed` → `reauth` live; (5) the doc
  is within the removal budget — either the revoked group fits under
  `revokeCap = max(20, ceil(mapped * 0.5))`, or the server NAMED this doc (a
  `ready.revoked` entry or a live `drop`) and is exempt from that cap; (6) when
  the cap lift is what saved it, the server's OTHER resolver answers "no access"
  too, via `POST /api/vaults/:vaultId/access-check` — a disagreement, or no
  answer at all, leaves the file; and (7) this device confirmed the doc's content
  upstream (`pushed`), or the file is empty on disk. The DELETION budget is
  untouched — that one guards work, not access. Revoked files are removed
  OUTRIGHT rather than trashed: the server holds every byte and the note returns
  the moment access does, while a copy in `.context/trash` would leave the
  ex-reader with exactly the readable `.md` the revocation exists to take away.
  The one exception is a note this user WROTE (below).
  That covered a member whose app was OPEN when the owner went Private, because
  it hangs off the live `reauth` frame. A member whose app was CLOSED at the
  time got no frame at all, so their next launch pulled with no authority and
  the revoked notes stayed readable on their disk until some unrelated ACL change
  happened to announce itself. `ready.revoked` (above) closes that half: the
  cleanup lands on the launch itself. Three gaps are known and left standing: on
  a vault with more than about 50 mapped folders a named-authority revocation
  leaves the emptied directories behind, because `folderLift` keeps the folder
  cap for a pass that named docs and the breaker abandons the group rather than
  draining it. A 0-byte materialized placeholder that was never opened holds no
  CRDT state, so `ready.revoked` cannot name it and it rides the ordinary cap —
  which is why the named list is a narrowing rather than a complete description.
  And a cold launch after an offline revocation still flashes one refusal per doc
  from the non-authoritative reconcile, for about a second, before the
  authoritative pull removes them.
- **A deleted folder reached a share-only member as a REVOCATION.**
  `registry/tree-ops.ts` `deleteFolderCascade` hard-deletes the `folders` rows
  while the notes under them are only soft-deleted, and the tombstone query
  resolved a folder share through the `folders` table — so once the row was gone,
  a member whose only grant ran through that folder got no tombstone, and "absent
  from both lists" is exactly how the desktop spells revoked. A deliberate delete
  therefore arrived as a loss of access: removed outright, with none of the trash
  path's gentleness. `permissions/vault-docs.ts` `listDocsInVault`'s
  `deleted: true` branch now recovers the ancestry from `folder_tombstones`,
  which still holds the deleted subtree's ids, paths and `deleted_at`, matched
  with `starts_with(lower(n.rel_path), lower(d.path) || '/')` and case-folded like
  every other path comparison in the system. The match is dated as well as
  spelled: `AND d.deleted_at >= n.created_at`, because folder shares survive the
  hard delete and a long-dead tombstone would otherwise keep claiming whatever
  later came to live at the same path. Compared against `created_at` rather than
  `deleted_at` deliberately — `deleteFolderCascade` soft-deletes the notes BEFORE
  it writes the folder tombstone, so the tombstone is always marginally the later
  of the two, and only "the note already existed when this folder died" expresses
  the intent. It is injected only for the
  tombstone question, so the hot `listReadableDocsInVault` path is unchanged and
  a live note's `folder_id` stays the only thing that decides it. New
  `tests/revocation-safety.test.ts` (9 cases) pins it, including a note under a
  deleted subfolder of a still-live shared folder, that a stranger still gets
  nothing, and the access-check route's own gating.
- **A revoked note you wrote yourself is now recoverable.**
  `InboundTrash.recoverable` is true for every `deleted` note and for a `revoked`
  note this user authored, and the executor then calls `ipc.trashNote` instead of
  `ipc.deleteFile`. Authorship cannot be read at plan time — a revoked doc is
  absent from the listing by definition — so it is learned in `syncStructure`
  from the listing's `created_by` (`learnAuthorship`, ahead of the inbound guard
  so a first pass with no baseline still learns it), accumulated like the
  baseline, and PERSISTED in `.context/config.json` as
  `authored: { userId, docIds }`. Without the persistence the exemption would
  have covered only a revocation that happened while the app was open, not the
  cold-launch case the path exists for; without the `userId` it would have been a
  leak, because that file travels with the vault and a device can be signed into
  another account tomorrow — inheriting someone else's list would write a full
  readable `.md` of THEIR note into THIS user's `.context/trash`, which is the
  one thing the outright removal exists to prevent. A record whose `userId` does
  not match the session is dropped rather than adopted (so is an older config's
  unattributed `string[]`), and `learnAuthorship` claims the list for the current
  user before adding to it. A stale entry costs a trash copy of a note the user
  did not write, which is the harmless direction. An item set to Private still
  beats authorship, per `docs/specs/04-team-collaboration.md`.
- **The no-undo delete can no longer be handed a directory.** The revocation
  branch called `ipc.deletePath`, whose Rust side is documented as recursive
  because the sidebar's folder Delete means that recursion. New Rust
  `notefile.rs delete_file` (plus `commands.rs`, `lib.rs` and `ipc.deleteFile`)
  refuses an ignored path with an `AppError` — `rel_path_is_ignored` FIRST, the
  same refusal `trash_note` and `delete_folder_if_empty` make, so `.context` is
  refused on its own merits and `.context/config.json` cannot slip through for
  being a file — then refuses a directory, and no-ops on a missing path; the
  revocation branch calls it instead. `delete_path` keeps its documented
  recursion and is now reachable only from the sidebar, where a person picked the
  folder themselves. The guard lives in Rust, not in the caller, so it cannot be
  refactored away from.
- **A revoked doc was re-announced on every reconnect, and its text stayed
  readable locally.** The removal only RELEASED the doc, which deliberately keeps
  its state vector, so the next `hello` still advertised it, `ready.revoked` named
  it again and `aclChangedAt` was re-stamped continuously — making "the server
  announced a change in the last minute" permanently true. `noteRemoved` now
  calls `docStore.drop(docId)` and `ipc.clearYjsDoc(docId, epoch)` on a `revoked`
  removal, so the id leaves the in-memory manifest for this session and the
  persisted CRDT rows leave `.context/index.sqlite`. That is also the right
  privacy answer: leaving the note's full text in the local log would keep
  readable exactly what deleting the `.md` took away.
- **The editor's width control had never actually worked.** `--editor-pad-x` —
  the inset every consumer follows — was composed on `:root` out of
  `var(--editor-measure)`, and a `var()` inside a custom property is substituted
  at computed-value time ON THE DECLARING ELEMENT: `:root`'s own 88ch was baked
  into the token stream before it inherited, so no override further down the tree
  could reach it. Neither the old
  `.editor-column[data-measure="full"] { --editor-measure: 100% }` rule nor the
  new inline measure changed a single line, which is why "Readable line length"
  off left the column exactly where it was. The declaration moved to
  `.editor-column` (`src/styles/tokens.css`) — the one element the override is
  set on — while `--editor-measure` and `--editor-gutter` stay `:root` defaults.
  `lib/__tests__/editorMeasure.test.ts` reads the stylesheet back and asserts
  both the selector and that the inset is declared exactly once, because a
  second declaration would reintroduce the ambiguity.
- **The Access page no longer paints Private and then jumps to Shared.** The
  vault mode was initialised to the Private end of the tri-state and corrected
  only when the shares GET landed, so every open of a Shared vault showed the
  opposite of the truth — on the cards AND on every row badge — for as long as
  the network took. The mode is now `null` until fetched: badges render a blank
  loading pill (`.access-badge.loading`), no card is marked active, and a write
  is refused (`vaultModeKnown`) because the confirm has to count overrides it has
  not fetched yet. New `lib/teamAccessCache.ts` remembers the last known mode per
  (server URL, vault) in `localStorage` for an instant correct first paint, keyed
  like `store.knownVaultsKey` because a vault id means nothing across two
  servers; it is never allowed to authorise a write.
- **A row badge and the item's own controls now give the same answer.** The
  badges read only the lock/deny overlay and then fell straight back to the vault
  mode, so a folder explicitly set to Shared inside a Private vault badged
  "Private" while the detail pane two inches away read the item's own share rows
  and said Shared. Both now call `lib/accessMode.ts` `effectiveTeamMode`, which
  mirrors `permissions/resolver.ts` at the ORG level: a `denied` on the item or
  any ancestor wins, then a `locked`, then the vault being open or an `edit`
  above, then the vault being read-only or a `view`, else private. It also
  reports where the answer came from, so the pane can name the folder that is
  deciding rather than sending someone to clear a row that is not.
- **The Properties-in-document dropdown had no styling.** Its `triggerClassName`
  was `role-trigger`, which matches no CSS anywhere — the member-role menus use
  `role-field-trigger` — so the one select on the Appearance tab rendered as a
  bare button beside properly framed controls.
- **Opening a note no longer flashes the whole app.** Three things fired on
  every click. The editor pane went bare for ~180 ms: the loading skeleton is
  held back so a 40 ms open never flashes one, but a note-to-note switch
  destroys the outgoing CodeMirror view first, so the delay showed an empty
  surface instead — `EditorSkeleton` now takes `immediate` and `Editor` sets it
  whenever a view was just torn down. The clicked sidebar row blinked: the
  `tree-reveal` pulse ended on `transparent` and, as a held animation end state,
  outranked `.selected` whatever the source order, so the row went bare and then
  snapped back to accent when the class dropped; the keyframes now land on the
  selection fill (a folder gets a variant that ends transparent), and a row that
  was already on screen is not pulsed at all — the selection is the signal. And
  the reveal re-listed every ancestor folder on every open, committing a fresh
  `tree` per level and re-sorting and re-rendering the whole sidebar mid-click;
  it now skips folders already carrying `childrenLoaded`, like `onToggle`. The
  row context value is memoized too — a fresh object literal there re-rendered
  every row on every `FileTree` render, and `FileTree` renders on every open.
- **Revealing a note in the sidebar glides instead of jumping.** `.filetree-scroll`
  sets `scroll-behavior: smooth` (react-window assigns `scrollTop`, which honours
  it; wheel scrolling is unaffected), the scroll is deferred one frame so the
  expanded rows start their `top` glide first, and it uses arborist's `"smart"`
  align so a visible row is left alone. Reduced-motion restores the instant
  scroll.
- **Opening a note in a never-synced folder no longer waits 3 s.** After a vault
  switch the open gate was re-armed and `openFolderIsSynced` reset to `null`,
  and nothing answered for an unstamped folder — so, while signed in, every
  note open sat out the full `SYNC_GATE_MS` belt ("opened … before sync
  primed"). `setVault` now peeks the folder's vault stamp and releases the gate
  for a folder that does not sync.
- **Selection rectangles bled ~58px into the margins.** CodeMirror's
  `drawSelection()` derives every selection rect from the *first* `.cm-line`'s
  computed padding and is blind to padding on `.cm-content` — which is where the
  centring inset lived, so a full-line or multi-line highlight started well left
  of the text and overran its right edge. The inset moved to `.cm-line` as the
  shared `--editor-pad-x` token (`.cm-content` stays full width, so a click out
  in the margin still places the caret); the blockquote bar, the fenced-code well
  and the `---` hairline are re-cut to paint inside the prose column now that a
  line box spans the sheet; and block replace widgets — tables, embedded HTML —
  get the same inset back through a shared `cm-block-inset` class. The code-block
  well is now a filled well without hairlines or rounded corners.
- **List item text was accent-coloured.** `@lezer/markdown` maps
  `"OrderedList/... BulletList/..."` to `tags.list`, and the `/...` hands the tag
  to every descendant — so a `t.list` colour painted the whole item's *text*
  rather than its marker. The rule is deleted rather than recoloured, so a list
  inside a blockquote correctly inherits the muted tier; the `•` bullet joins the
  faint marker tier. GFM task items were affected the same way and are fixed too.
- **YAML frontmatter rendered as a giant bold heading.** With no frontmatter
  parser, lezer reads `---` as a horizontal rule and `key: v\n---` as a Setext
  H2. New `lib/editor/frontmatter.ts` finds the region the same way Rust's
  `parse.rs split_frontmatter` does (parity-tested, CRLF included) and renders it
  as a compact dimmed source block whose fences hide while the caret is
  elsewhere; `blocks.ts` and both `livePreview.ts` builders now skip the range,
  so nothing else decorates inside it. Decorations only — no document change.
- **A note created empty and then filled while offline could never upload.**
  `contentWorkList` filters the `emptyEverywhere` verdict *before* it consults
  `serverEmpty`, and an egest from the note you have OPEN is suppressed in
  `handleLocalFileChanged` before the line that clears that verdict. So a note
  settled by `ready.empty`, then opened, typed into offline and closed, was
  skipped by every later `ready.empty` probe until an app restart. `openDoc` now
  clears the verdict when it takes over a doc. Previously reachable only for a
  0-byte inbound placeholder filled while open; with new notes created empty it
  would have been the common path.
- **A queued local-change push could park forever.** `runLocalChangePush`
  returned without re-arming its drain timer when the vault engine was not up
  yet, leaving the queued notes waiting on a timer nothing would set again. It
  now retries, exactly like the uploader-busy branch beside it.
- **Sidebar presence no longer waits out the backfill.** A client announced
  which note it was viewing only after the server's `ready` — i.e. after the
  entire vault download — and the roster round that reveals everyone *else* is
  triggered by that same first announce. On any real vault that read as
  "teammates don't show up" for many seconds on every launch and reconnect. The
  announce now rides right behind `hello`, and the server parks a frame that
  races its auth I/O and replays it once the connection is subscribed.
- **Public note links.** The share button now offers Private and Public: Public
  mints `https://<server>/p/<token>` — a server-rendered read-only page anyone
  with the link can open (images included, served token-scoped; never SVG).
  Revocable anytime from the same menu; revoked/unknown/deleted all serve one
  identical 404. New `public_links` table (migration 020) and an escape-first
  markdown renderer with no new dependencies.
- **Private links queue through sign-in.** A shared link opened while signed
  out now raises the sign-in dialog and opens the note right after auth; a link
  into a vault with no folder on the device parks on the folder prompt and opens
  once one is chosen. The wait for a first sync extends while sync is visibly
  working, and connectivity failures are named instead of implying no access.

### Changed
- Rebranded the project to Baalda (brand only; the internal
  "context" codename, storage identifiers, and bundle/keychain id are
  unchanged; see `docs/BRANDING.md`).

### Added
- Open-source project setup: Apache-2.0 `LICENSE`, `NOTICE`, `CONTRIBUTING.md`,
  `SECURITY.md`, `CODE_OF_CONDUCT.md`, `TRADEMARK.md`, and GitHub issue/PR
  templates.

## [0.1.30] - 2026-08-22

Access control, and the vault's shape.

### Added
- **Shareable note links.** A share icon in the note header copies
  `baalda://note/<vault>/<doc>`; opening it switches vault if needed and lands on
  the note. The link carries ids only, resolved against whoever opens it, and is
  keyed by `doc_id` so it survives every rename and move. Adds
  `tauri-plugin-deep-link` plus `tauri-plugin-single-instance`, so a click on
  Windows/Linux reaches the running app instead of starting a second one.
- **Private, at two scales** (`shares.permission = 'denied'`, migration 018) —
  the only row in the model that subtracts. Per-**member** it blocks one person
  and beats everything, authorship included. Per-**item** it takes a folder or
  note out of the team's reach, leaving only people shared with by name.
- **Freeze vault root** (Settings → General): a structural latch that closes the
  vault's top level to new folders and notes. Applies to everyone, lifted only by
  an owner/admin, and enforced on the HTTP registry *and* the MCP tools.
- **Reveal in Finder** on any note or folder in the sidebar (platform-labelled).
- `GET /api/vaults/:id/access-tree` — the vault's whole structure for the Access
  panel (owner/admin, ids and paths only, deliberately not ACL-filtered) so an
  item you have made Private stays administrable after its file leaves your disk.
- Item colours on the server (`folders.color` / `notes.color`), keyed by id.

### Changed
- **Access settings now apply to the person setting them.** The owner/admin and
  note-creator branches were shortcuts that ran before any grant was consulted,
  so a Read-only vault still let its owner edit and a Private folder still showed
  up for its author. Both are skipped under item-Private and under a Read-only
  vault. Managing shares stays role-gated, so an owner can always lift what they
  applied to themselves.
- **Losing access de-syncs the note from disk**, alongside the existing tombstone
  path. It only fires when the server actually answered about deletions, it moves
  the file to the vault's recoverable trash rather than destroying it, and it
  refuses any doc whose content the device never confirmed upstream. Revocations
  are capped separately from deletions and more loosely. Restoring access
  re-materialises the file.
- **Vault revert is owner *or* admin** — it is the recovery half of an action
  admins could already take.
- **Item colours sync to the team** and survive a rename; colours set before a
  vault gained sync are adopted upward once.
- The Access panel is a real tree: folders expand in place and pull their
  contents in on demand, which is what made the notes *inside* a folder reachable
  at all. Permission writes now say "Applying…" instead of appearing stuck.
- One popover select everywhere (`MenuSelect`, which `RoleSelect` now wraps),
  replacing the last native `<select>`; the freeze-root checkbox became an
  animated `Switch`; the account menu leads with **Home** instead of repeating the
  identity card its own trigger already shows.

### Fixed
- **Google sign-in failed with `account_not_linked` on any account created with a
  password.** Better Auth's `accountLinking.requireLocalEmailVerified` defaults to
  true and refuses to link while the local row is unverified — and with
  `requireEmailVerification` off, every password sign-up is unverified forever,
  which made the account-linking config dead code. Now set to false. Trade-off:
  without verification at sign-up an address can be squatted, so email
  verification remains the real fix and is still owed.
- The "who can access" list resolved through different branches than the enforcer
  and reported *No access* on a member's own note while the sync token granted
  edit. They now mirror each other.
- The Access panel's dropdown was clipped by the settings card, which becomes the
  containing block for `position: fixed` children because its entry animation
  keeps a `transform` applied. The menu is portalled to `<body>`.
- The Access item list no longer nests its own scroll region inside the settings
  page's, which sliced rows in half at the top edge.

## [0.1.0] - 2026-07-14

### Added
- Local-first desktop app (Tauri v2 + React/TS) with Markdown files as the
  source of truth.
- Markdown ↔ CRDT bridge (Yjs `Y.Text`) with echo-loop guards and convergence.
- Sync server (Hono HTTP + Hocuspocus WS + Postgres) for multi-device sync.
- Team collaboration: organizations, folder/file ACLs, presence, live cursors,
  attachments, locks, and join codes.
- MCP endpoint for AI clients, gated by the same per-file permissions.
- Local search (SQLite FTS5), backlinks, tags, and a graph view.
- Semantic search via a dependency-free hashed embedder.

[Unreleased]: https://github.com/naveedharri/baalda/compare/v0.1.30...HEAD
[0.1.30]: https://github.com/naveedharri/baalda/releases/tag/v0.1.30
[0.1.0]: https://github.com/naveedharri/baalda/releases/tag/v0.1.0
