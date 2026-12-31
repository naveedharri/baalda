# The Baalda command line

`baalda` keeps a vault in sync with a folder on a computer that has no screen: a server, a container, a build machine. It uses the same sync as the desktop app, follows the same permissions and merges live with everyone else's edits. The notes are plain `.md` files, so an AI agent or a script can read and change them with ordinary tools.

Typical uses:

- an AI agent that works on a server, reading and writing a team folder;
- a read-only copy of a vault for a backup, a search index or a Git history;
- a team vault kept on a home server.

> Do not run the desktop app and the command line on the same folder at the same time. Each one refuses a folder the other one is using.

## Install

Needs Node.js 22 or newer, on macOS (Apple silicon or Intel), Windows 10 or newer (x64) or Linux (x64 or arm64, Ubuntu 22.04 / Debian 11 or newer; Alpine is not supported yet).

```bash
npm install -g @baalda/cli
baalda doctor
```

On Linux without the `ca-certificates` package (small container images often lack it) the command line uses certificates bundled with it. If your server uses your company's own certificate authority, install that package and add it there.

## Sign in

There are two ways, depending on who the command line works for.

**As yourself.** Run `baalda login`. It shows a short code and a web address. Open the address in any browser, sign in and allow the code, or type the code in the Baalda app under **Account Settings → Profile → Sign in a command line**. The command line then works like another computer signed in to your account: it can list your vaults, make new ones and sync any of them. It shows in **Your computers**, where you can sign it out at any time.

Only allow a code if you just ran `baalda login` yourself. If someone sends you a code or a link, choose **Don't allow**.

**As an agent, or for one vault only.** Make a token in the app: for an agent, an owner or admin adds an agent account (**Vault settings → People and access → Add agent**) and makes a token on its **Tokens** tab; for yourself, use **Vault settings → MCP**. A token reaches one vault and only what its person or agent can see there. Then either:

```bash
baalda login --with-token < token.txt      # saved on this computer
```

(in PowerShell: `Get-Content token.txt | baalda login --with-token`)

or set it for a service, without saving anything:

```bash
BAALDA_TOKEN=mcp_… BAALDA_SERVER=https://api.baalda.com baalda sync --watch
```

(in PowerShell, set them first: `$env:BAALDA_TOKEN = "mcp_…"`)

A token in `BAALDA_TOKEN` wins over a saved sign-in. Deleting the token in the app, or removing the agent, stops a running command line at once.

A server address without `https://` is refused when it is on the internet, since the sign-in would cross the network unprotected. Plain `http://` works for this computer, private network addresses and one-word names such as a Docker Compose service (`http://baalda-server:3010`). Set `BAALDA_ALLOW_HTTP=1` to allow it anyway.

Sign-ins are kept in `~/.config/baalda/credentials.json` (on Windows `%APPDATA%\baalda\credentials.json`), readable only by you. `BAALDA_CONFIG_DIR` changes the place. `baalda logout` signs out and forgets it.

For your own server, add `--server https://notes.example.com` to `baalda login` once; later commands use the last server you signed in to. You can be signed in to several servers at once: a folder always stays with the server it already syncs with, and different folders can sync with different servers at the same time.

Vault keys on your server are optional: the command line works with `BAALDA_VAULT_KEYS` off (the default) or on. `baalda doctor` shows which it is. With them off you need version 0.1.128 or later.

## Commands

| Command | What it does |
| --- | --- |
| `baalda login` | Sign in as yourself (`--with-token` reads a token from standard input) |
| `baalda logout` | Sign out on this computer |
| `baalda whoami` | Who the command line is signed in as |
| `baalda vaults` | Your vaults; `*` marks the one `sync` uses |
| `baalda use <vault>` | The vault `sync` uses when none is named |
| `baalda vault create <name>` | Make a new vault (not with a token) |
| `baalda sync [folder]` | Sync once and stop |
| `baalda sync --watch [folder]` | Keep syncing until stopped (Ctrl-C) |
| `baalda sync --background [folder]` | Keep syncing after the window is closed |
| `baalda stop [folder]` | Stop a sync that keeps going (`--all`: every one) |
| `baalda status [folder]` | What the last or running sync did |
| `baalda doctor [folder]` | Check this computer, the server and the folder |

Every command takes `--json`. `sync` also takes `--vault <name or id>`, `--mode mirror`, `--upload-folder` and `--timeout <minutes>` (for a single run, default 30). `--verbose` shows what the sync is doing.

The folder defaults to `~/Baalda Vaults/<vault name>`. If the Baalda app is on the same computer, give the command line a folder of its own, outside the app's vaults folder: the app looks there for its own copy, and only one of them can use a folder at a time. One `baalda sync` syncs one folder; for several vaults, run one per vault.

## Two ways to sync

**Both ways (the default).** Changes made in the folder go to the team, and the team's changes arrive in the folder. A person editing in the app and an agent editing the file at the same time are merged, not overwritten. The same rules as in the app apply: what the sign-in may only view can't be changed, and only the person who made a note (or an owner or admin) can delete it.

**Read-only copy (`--mode mirror`).** Nothing goes to the server, and the server itself refuses any change from this run. The team's changes arrive as usual. A file changed in the folder is put back to the team's version, a deleted file comes back, and a new file stays on this computer only. Use it for backups and anything that must never change the vault.

## Once or all the time

`baalda sync` runs until everything is in step, then stops. It is fine from a scheduled job.

`baalda sync --watch` keeps going and syncs each change within seconds. It runs in the window you started it in, until you press Ctrl-C or close the window.

`baalda sync --background` does the same without the window: it starts, says where its log is, and goes on after you close the terminal. `baalda status <folder>` shows how it is doing and `baalda stop` ends it (name the folder when more than one is syncing). It does not come back after the computer restarts: on a server, run it as a service (see below).

**Deleting files.** A file deleted while `--watch` is running is deleted for the team, under the same rules as the app. A file deleted while nothing is running comes back on the next run: a file that is simply missing could be a disk that isn't connected, so it is never treated as a delete. Deleting many files at once (more than 5, or more than a fifth of a large vault) is never sent; they are put back after 20 seconds. Delete for everyone in the app instead.

## Folders

- A new or empty folder is fine.
- A folder that already has files and was never synced is refused, so `baalda sync .` in the wrong place can't put your home folder or a code project into a team vault. Add `--upload-folder` when you do mean to upload it.
- A folder synced with another vault is always refused.
- Without `--vault`, a folder keeps the vault it already syncs, even after `baalda use` picks another default. A folder you copied from another computer syncs with the vault named in it, when you are in that vault.
- Two names in one folder that differ only in capitals (`Plan.md` and `plan.md`; only a Linux disk can hold both) are refused: Baalda counts them as one name, as Mac and Windows do. The run doesn't start, or stops if such a pair appears while it runs, and neither file is changed or sent. Rename one and run it again.
- Names Windows can't hold (`what?.md`, `CON.md`, a name that ends in a dot) are left out on Windows. They stay in the vault and on other computers.
- A folder that was synced before and is now missing is never made again (it may be on a disk that isn't connected). The command line stops and changes nothing.
- `.context/` inside the folder holds the sync's own state. Never edit it; leave it out of backups you restore over a live folder.

## What it tells you

Each change made to the files in the folder is one line:

```
[reconcile] deleted: Projects/plan.md (a teammate deleted it)
```

| Kind | What happened |
| --- | --- |
| `deleted` | A teammate deleted it, so it left this folder |
| `accessRemoved` | This sign-in can no longer see it (unshared), so it left this folder |
| `removed` | The server no longer lists the file for this sign-in (unshared or deleted) |
| `restoredFromServer` | It was missing here and came back from the server, or a delete was refused and it was put back |
| `keptLocally` | An edit here was not accepted (view-only, or a read-only copy) and the team's version was put back |
| `conflictKeptServer` | The same note was made in two places; the team's text was kept |
| `renamedConflict` | Two notes were made at the same path; this one was renamed |

The first ten of each kind are shown, then a count. Every line is also kept in `.context/cli-changes.log` in the folder.

Lines starting with `[notice]` say something worth knowing that isn't about one file, for example that a picture you can only view was put back. An error that repeats is printed once every ten minutes.

Videos and other files of 100 MB and up go one at a time beside everything else. Stopping the command only pauses them: the next run goes on where it stopped. It always leaves 5 GB free on the disk and says so when there is no room for the rest.

At the end of a single run, files that did not reach the server are listed with the reason (for example, a file type your plan doesn't sync). A `--watch` run says each one once, as it happens, as a `[not sent] <path>: <why>` line. `baalda status` shows the same, plus when the folder last synced.

A `--watch` run that loses the server for more than half a minute says so once, and says again when it is back. Changes made in the meantime are kept and go up then.

With `--json`, a command that fails also prints one JSON value, `{"ok": false, "error": "…", "exitCode": N}`, so a script always gets an answer.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Done (or stopped on request) |
| 1 | Failed; the message says why |
| 2 | Signed out, the token was deleted, or this sign-in no longer has access to the vault. The files stay. |
| 3 | The folder is missing. Nothing was changed. |
| 4 | This version is too old for the server. Update it: `npm install -g @baalda/cli` |
| 5 | Another app is syncing this folder |

A `--watch` run that can't reach the server, or finds it busy or restarting, keeps trying (5 seconds at first, then up to a minute apart, or later when the server asks for that); a single run stops with code 1. Stopping it (Ctrl-C, or the service manager) while it waits ends with code 0. A run that is told to stop for one of the reasons above never deletes the folder or its files.

## Run it as a service

**systemd** (`/etc/systemd/system/baalda.service`):

```ini
[Unit]
Description=Baalda sync
After=network-online.target
Wants=network-online.target

[Service]
User=baalda
Environment=BAALDA_SERVER=https://api.baalda.com
EnvironmentFile=/etc/baalda/token.env
ExecStart=/usr/bin/baalda sync --watch /srv/baalda/team
Restart=on-failure
RestartSec=30
RestartPreventExitStatus=2 3 4

[Install]
WantedBy=multi-user.target
```

`/etc/baalda/token.env` holds one line, `BAALDA_TOKEN=mcp_…`, readable only by root. `RestartPreventExitStatus` keeps it from starting again after the token was deleted, the folder went missing or an update is needed.

On Linux, watching a large vault needs enough file watches. `baalda doctor` says when the limit is too low; raise it with `sysctl fs.inotify.max_user_watches=524288`.

**Windows:** in Task Scheduler, make a task that starts when you sign in and runs `cmd /c baalda sync --watch C:\Baalda\team`. Stop it before you update the command line: Windows can't replace a program that is running.

**Docker Compose:**

```yaml
services:
  baalda:
    image: node:22-bookworm-slim
    command: sh -c "npm install -g @baalda/cli && baalda sync --watch /vault"
    environment:
      BAALDA_SERVER: https://api.baalda.com
      BAALDA_TOKEN: ${BAALDA_TOKEN}
    volumes:
      - ./vault:/vault
    restart: on-failure
```

## Keep a history with Git

The folder can be a Git repository: `.git` is never synced or touched. Add `.context/` to its `.gitignore`, then commit on a schedule:

```bash
cd /srv/baalda/team && git add -A && git commit -qm "Nightly copy" || true
```

A read-only copy (`--mode mirror`) is the safest source for this.

## Agents: read from disk, write with care

An agent reading many notes is fastest on the files themselves. For a change that must land exactly as intended, the MCP tools (`docs/MCP.md`) check the note's revision first; edits to the files are merged with what teammates write at the same moment.

The command line syncs the vault's files, not the team's skills. An agent gets those by connecting to the MCP endpoint with the same token.
