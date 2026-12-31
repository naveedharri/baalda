# Ready answers to common questions

Each answer is written for a non-technical reader. Reuse the wording; trim to fit.

## What is Baalda, in one breath?
A notes app for teams where every note is a plain Markdown file on your own computer, your
teammates can edit the same note with you live, and an AI assistant can read and edit those
notes too. Think "Obsidian, but multiplayer and AI-friendly".

## Is it free?
The desktop app and the server are open source (Apache 2.0). Using it on your own computer is
free forever, and you can run your own server for free with no limits. The managed backend
(hosted by Baalda, the app's default) also starts free: up to 2 people and 1 synced vault, with
the AI connection point (MCP) included. Past that, upgrade to Team from inside the app.

## What does the paid plan cost, and can my team start today?
Yes, today. Sign up in the app, turn on sync, invite the team. Free covers 2 people and 1 synced
vault. For more, the owner opens Account Settings → Plan & Billing. Plus ($8 a month or $72 a
year, one price) gives up to 2 people more room: unlimited synced vaults, 100,000 notes, 10 GB of
attachments and standalone file sync, counted across the account. Team is $10 per seat per
month or $96 per seat per year, minimum 3 seats, one seat per person including the owner. One
Team account covers all the owner's vaults, with no limits on vaults, notes or attachments, and adds standalone file
sync. Moving from Plus to Team happens at once, paying only the difference. baalda.com/pricing is the place to ask questions or talk to the team, but nobody has to wait
for a call to get started.

## Can I leave a vault someone else owns?
Yes. Open Account Settings → Vaults, click **Leave** next to the vault and confirm. You lose access
straight away on every device you are signed in on, the vault leaves your switcher, and the folder
on that device goes to your computer's Trash rather than staying behind as a copy. The owner is emailed that
you left (and you get a receipt) when the server sends email. Nobody else's access changes. If you
want back in, ask the owner for a new invitation or join code. The owner of a vault cannot leave
it; they delete it instead. If you only want the vault off one computer but want to stay a member,
use **Remove from device**.

## What happens if our payment stops?
Once the paid period ends (or a failed payment runs out of its grace period), every vault on the
account keeps syncing read-only for everyone until the owner renews or gets back under the Free
limits. Notes stay editable on each computer and nothing is deleted.

## We already paid for Pro. Does our price change?
No. Existing subscriptions move to Team at the price you pay today, shown in the app as a legacy
discount. Seats you add later cost the regular Team price.

## I forgot my password.
On the sign-in screen choose **Forgot password?**, enter your email, and follow the link we
send (valid for one hour). Setting a new password signs out every other device. If you first
joined with Google or Microsoft, the same link lets you add a password. On a self-hosted server without
email set up, ask the person running it: they can set a new password from the server
(`pnpm run set-password`).

## Do I need an account?
No. You can open a folder and start writing with no account and no internet. An account is only
needed for sync between devices, team collaboration, and the hosted AI endpoint.

## Does it work offline?
Yes. Everything local (editing, search, backlinks, graph) works with no connection. When you
reconnect, your changes merge with everyone else's; there are no conflict dialogs. Opening the app
with no connection does not sign you out: your name stays, marked Offline, and your vault and notes
open as usual. Everything syncs by itself as soon as the connection is back. Files you delete while offline are deleted for the team
once you reconnect (subject to the usual rule that a member can only delete what they created);
a file deleted while the app is closed, or after the app was opened with no connection, comes back
instead, because Baalda can't tell that from a drive that isn't mounted yet. Deleting from Baalda's
own sidebar needs the connection when the app was online before.

## What happens if two people edit the same note at once?
Both edits are kept and merged character by character, live, with visible cursors. The same is
true when an AI edits a note while a person is typing in it.

## Where are my notes stored?
In a folder you choose on your disk (default `~/Documents/Baalda Vaults/<vault name>`). They are ordinary `.md`
files you can open in any editor, back up, or put in Git. A hidden `.context/` folder inside the
vault holds the search index and sync state; you can delete it and Baalda rebuilds it.

## What does the server store? Can Baalda read my notes?
The server stores the sync history as binary change records, not `.md` files, and each device
rebuilds its own files from that. Be honest here: note text, search and history are encrypted at
rest (AES-256, one key per vault). The server keeps each vault's key, locked under a master key
that is kept apart from the database, so a copy of the database or a backup alone shows no note
text, and nobody gets locked out of their own notes. The running server uses the key, which is how
server-side search, public links and the MCP endpoint work. So it is not end-to-end encrypted, and
someone holding both the database and the server's settings could read notes. File and attachment
contents and file and folder names are not encrypted. If you want full control, self-host.

## Can I use it with my Obsidian vault?
Yes. Open the folder. Markdown, folders, `[[wikilinks]]` and `#tags` carry over. Obsidian
plugins do not. See `file-formats.md` for what happens to non-Markdown files.

## Which platforms?
macOS (Apple Silicon and Intel), Windows 10/11, Linux (AppImage, .deb, .rpm). iOS is planned,
not available. The macOS build is signed and notarized; Windows and Linux builds are unsigned,
so a fresh Windows download shows a SmartScreen warning (More info → Run anyway). After the first
install the app updates itself: it checks, downloads, installs and restarts at a quiet moment,
verified with Baalda's own signing key, and then shows a short What's New for that version.

## How do I share notes with my team?
Sign in, turn on sync for your vault, then open Vault Settings → **People and access** →
**Invite people**. Add email addresses, choose a role and either an access level or access groups, or share the join
code. In a new vault members start on **No access**: they see what you share with them or with
their access groups. To give the whole team the same access, put everyone in one group (it can add
new members automatically) and set what it opens on its Access board. Each person can also get
their own level, and their profile's **Access** tab lets you pick folders one by one. Roles are
owner, admin, member.

## Can I share a note with someone who does not use Baalda?
Yes. "Copy link" on a note offers a public link: a read-only web page anyone with the link can
open. Revoke it any time (the note's maker can always take it down, even with view-only access now). There is also a private link that only works for teammates with access.

## Does editing the title at the top of a note rename the file?
Yes — that title *is* the file name. Type a new one and press Enter and the file is renamed on
disk; the tab, the sidebar and every list follow. Links to the note keep working, because Baalda
tracks notes by an internal id rather than by their path, so a rename never breaks a
`[[wikilink]]` or a backlink. Headings inside the note are ordinary headings and do not rename
anything. If the name is illegal (`/ \ : * ? " < > |`, or starting with a dot) or a neighbouring
note already uses it, you are told inline and nothing is renamed.

## Will Baalda rewrite my frontmatter?
Only the exact value you change. Editing a property in the Properties panel replaces those few
characters and nothing else — comments, quoting and key order all stay as you wrote them. And if
your frontmatter uses something Baalda's panel does not support (nested structures, multi-line
values, anchors, a repeated key), it does not try: it shows the raw text with a short note, and
leaves the file alone.

## Can I edit the vault folder from outside the app?
Yes, and it is a supported way to work. Create, edit, delete, rename and move `.md` files with any
tool — Finder, a script, an AI agent — and Baalda picks the change up and syncs it, merging an
outside edit with whatever a teammate is typing rather than overwriting it. A delete on disk takes
a couple of seconds to reach the team (long enough that an editor's save or a rename is not
mistaken for one). A deleted note is deleted for good: there is no Trash to restore it from. The
way back is a vault checkpoint (see version history). The
one folder to leave alone is the hidden `.context` folder inside the vault: that is Baalda's own
index and sync state.

## What happens when someone deletes a note I was editing offline?
Deleted means deleted. When you reconnect, the note is removed from your computer too, including
any edits you made to it while offline; no copy is kept, and Baalda tells you once in a summary
what it removed. There is no Trash. The way back is a vault checkpoint: owners and admins can
revert the vault to a checkpoint taken before the delete, which brings the note back with the text
it had then. The same applies when your access to a note is removed: the file leaves your
computer, unsent edits included. If two people create a note or add a file with the same name, both
are kept and the second one gets a number: `plan (1).md`, `video (1).mp4`. If the contents are
exactly the same, it stays one file.

## Can I rename, move or delete files and folders outside Baalda?
Editing the text of notes from any tool is fine at any time, even while Baalda is closed. For
renaming, moving and deleting, keep Baalda open (or use the sidebar, or the AI tools `move_note`,
`move_folder`, `delete_note` and `delete_folder`):
- With Baalda open, a note or a whole folder renamed or moved in Finder or by a script keeps its
  history, links and permissions.
- Removing a lot of notes at once makes Baalda ask: delete them for everyone, or restore them.
- Moving a note or folder to the top level of the vault needs the same right as creating there.
  Someone who can edit only one folder can't move things out of it to the top; Baalda puts the
  item back where it was and says so.
- If you rename or move the vault folder itself, Baalda stops syncing it and asks you to reopen it
  from its new location.
- Renames made while Baalda is closed are recognised on the next launch when the note's text is
  unchanged, so the note keeps its history. Deletes made while Baalda is closed are undone (the
  note comes back from the server); delete it again from the app to delete it for everyone.
  Baalda shows a short summary when it reconciles anything like this.
- Symbolic links (aliases made with `ln -s`) inside a vault are not supported; Baalda ignores them.

## How does the AI part work?
Two ways. (1) Local: because notes are plain files, any tool on your computer, for example
Claude Code, can edit them directly; Baalda notices the change and syncs it. (2) Remote: Baalda
has a built-in MCP endpoint (Model Context Protocol, the standard way AI assistants connect to
tools). Create a token in Vault Settings → MCP, give it to your AI client, and the AI can list,
search, read, create, update, move and delete notes, limited by the same permissions as a person.
Your team's skills come along too: as real skills in apps that support it (such as Claude), and through
the connection's tools in the others.
An app you sign in to (such as Claude or ChatGPT) can reach several of your vaults at once: tick them when you connect.
There is no built-in chat panel or bundled AI model; you bring your own AI.

## Is there version history?
Yes. Each note keeps versions (captured automatically after a pause in editing, and before any
revert) that you can preview and restore. Owners and admins can also take a checkpoint of the
whole vault and revert to it.

## Can I lock a note?
Yes. Lock a note or folder so it becomes read-only for everyone, including admins, until unlocked.

## What is the voice button?
Push-to-talk. Hold it to speak to teammates who are in the same vault. Nothing is recorded or
stored; if someone was offline they simply did not hear it.

## Does it have a graph view, backlinks, tags, search?
Yes to all. Full-text search runs locally and instantly. When a vault is synced there is also a
server-side word search (used by AI tools through MCP). Backlinks survive renames and moves because notes are tracked by a
stable id, not by filename.

## Can Baalda run on a server, without the app?
Yes, with the Baalda command line (beta): `npm install -g @baalda/cli`, then `baalda login` (or an
agent's token) and `baalda sync --watch`. It keeps a folder in sync both ways, or keeps a read-only copy
with `--mode mirror`. Good for AI agents on a server, nightly backups (the folder can be a Git repository)
and team folders. Don't use the app and the command line on the same folder at once; each refuses a folder
the other is using. Guide: `docs/CLI.md`.

## Is there a mobile app or web app?
Not yet. Desktop only; iOS is on the roadmap. Public note links open in any browser, read-only.

## Can I self-host?
Yes. The server is Node + Postgres. One-click deploy to Railway, a Docker Compose bundle, or
plain Docker; see `docs/DEPLOY.md`. The app asks which server on first run — "managed
service, or your own?" — and you enter your URL there; it is checked before it is saved.
Later you can change it in Account settings → Connection. To save your team the typing,
send them `https://<your-server>/open/connect`: clicking it opens Baalda and asks them to
confirm connecting to your server. A synced folder remembers the server it belongs to: opening it
while connected to another address asks once before anything syncs. Self-hosted servers have no plan limits.
Secrets (the signing secret, database address, mail and storage keys) can come from files, as
Docker, Compose and Kubernetes secrets do (`JWT_SECRET_FILE` and so on), and sign-up can be limited
to your own email domains (`SIGNUP_EMAIL_DOMAINS`). A setting left blank counts as not set. The
Coolify stack in `deploy/coolify` passes the same optional settings on.
Keep the server updated: the app updates itself, and when it needs something your server does not
offer yet it shows a notice at the bottom of the sidebar until you update the server (redeploy the
Railway project, or pull the latest code and rebuild the Docker image).

## What is NOT there (so you do not overpromise)?
Rich WYSIWYG block editing, in-app AI chat, comments and @mentions, end-to-end encryption,
a mobile app, Office file conversion, plugins, two-factor authentication, SSO, audit logs. Several are on the Phase 4 roadmap in
`docs/STATUS.md`; say "planned", never "available".