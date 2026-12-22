<div align="center">

# Baalda CLI

**Keep a Baalda vault in sync with a folder, from the command line.**

For servers, AI agents and backups. Your notes stay plain `.md` files.

[![npm](https://img.shields.io/npm/v/@baalda/cli?style=flat-square&color=7c5cff)](https://www.npmjs.com/package/@baalda/cli)
[![node](https://img.shields.io/node/v/@baalda/cli?style=flat-square&color=7c5cff)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/@baalda/cli?style=flat-square&color=7c5cff)](https://github.com/naveedharri/baalda/blob/main/LICENSE)

[Website](https://baalda.com) · [Full guide](https://github.com/naveedharri/baalda/blob/main/docs/CLI.md) · [GitHub](https://github.com/naveedharri/baalda) · [Report a problem](https://github.com/naveedharri/baalda/issues)

</div>

---

[Baalda](https://baalda.com) is a team second brain on plain Markdown files. The desktop app is where people write. This command line does the same syncing on a computer with no screen:

- **Give an AI agent your team's notes.** It reads and writes ordinary files, and people see the changes as they happen.
- **Keep a read-only copy** for backups, search or a Git history.
- **Run a vault on your own server**, always up to date.

Edits made at the same moment are merged, not overwritten, and everyone's permissions apply as they do in the app.

## Install

```bash
npm install -g @baalda/cli
```

Needs Node.js 22 or newer.

| | Supported |
| --- | --- |
| **macOS** | Apple silicon and Intel |
| **Linux** | x64 and arm64 (Ubuntu 22.04, Debian 11 or newer) |
| **Windows** | Windows 10 or newer, x64 |

Alpine Linux is not supported yet.

## Quick start

```bash
baalda login            # shows a code; allow it in your browser or the app
baalda vaults           # the vaults you can sync
baalda sync ./notes --vault "My vault" --watch
```

Changes now travel both ways within seconds. Press `Ctrl-C` to stop; your files stay.

To keep it going after you close the window, use `--background` instead of `--watch`, and `baalda stop` to end it.

No vault yet? Make one with `baalda vault create "My vault"`.

> If the Baalda app is on the same computer, give the command line a folder of its own. Only one of them can use a folder at a time.

## Commands

| Command | What it does |
| --- | --- |
| `baalda login` | Sign in as yourself |
| `baalda logout` | Sign out on this computer |
| `baalda whoami` | Show who is signed in |
| `baalda vaults` | List your vaults |
| `baalda use <vault>` | Choose the vault to sync by default |
| `baalda vault create <name>` | Make a new vault |
| `baalda sync [folder]` | Sync once and stop |
| `baalda sync [folder] --watch` | Keep syncing until stopped |
| `baalda sync [folder] --background` | Keep syncing after the window is closed |
| `baalda stop [folder]` | Stop a sync that keeps going |
| `baalda status [folder]` | Show what the last or running sync did |
| `baalda doctor [folder]` | Check this computer, the server and the folder |

Useful options for `sync`:

| Option | What it does |
| --- | --- |
| `--vault <name>` | Which vault to sync |
| `--mode mirror` | Read-only copy: nothing is sent, and changes made here are put back |
| `--upload-folder` | Allow a folder that already has files in it |
| `--json` | Answer in JSON, for scripts (works with every command) |

Run `baalda --help` for the rest.

## AI agents and servers

Give each agent its own token, so it sees only what you share with it:

1. In the app, open **Vault settings → People and access → Add agent**.
2. Choose what it can see, then copy a token from its **Tokens** tab.
3. Start it with that token:

```bash
export BAALDA_SERVER=https://api.baalda.com
export BAALDA_TOKEN=mcp_...
baalda sync /srv/notes --watch
```

Delete the token in the app and the command line stops at once.

The full guide has ready-made [systemd and Docker Compose](https://github.com/naveedharri/baalda/blob/main/docs/CLI.md#run-it-as-a-service) examples.

## Read-only copy

```bash
baalda sync ./backup --vault "My vault" --mode mirror
```

Nothing is ever sent to the vault, so this is the safe choice for backups and scheduled jobs. The folder can also be a [Git repository](https://github.com/naveedharri/baalda/blob/main/docs/CLI.md#keep-a-history-with-git).

## Good to know

- **Deleting:** a file deleted while `--watch` is running is deleted for the team. One deleted while nothing is running comes back.
- **Many files at once:** deleting a lot of files together is never sent. They are put back.
- **Wrong folder:** a folder that already has files is refused unless you add `--upload-folder`.
- **Your own server:** sign in once with `baalda login --server https://notes.example.com`.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Done |
| `1` | Failed; the message says why |
| `2` | Signed out, or no access any more |
| `3` | The folder is missing |
| `4` | Update needed: `npm install -g @baalda/cli` |
| `5` | Another app is using this folder |

## License

[Apache-2.0](https://github.com/naveedharri/baalda/blob/main/LICENSE)
