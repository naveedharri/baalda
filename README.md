https://github.com/user-attachments/assets/d7522035-63f6-49a2-b0ec-f1b23755caa3

<div align="center">

# Baalda

**A team second brain on plain Markdown files. Edit together in real time, and let your AI read and write the same notes.**

[Website](https://baalda.com) · [Download](https://baalda.com/download) · [Docs](docs/Baalda.md) · [Pricing](https://baalda.com/pricing)

![License](https://img.shields.io/badge/license-Apache%202.0-blue) ![Release](https://img.shields.io/github/v/release/naveedharri/baalda)

</div>

## What is Baalda?

Baalda is a desktop app for your team's notes and knowledge. Every note is a plain `.md` file in a folder on your computer, and the same notes stay in sync with your teammates as you type.

- **Plain Markdown files.** Your notes are ordinary files you own. Open them in any editor or keep them in Git.
- **Live collaboration.** Edit the same note together with live cursors. Folders, renames and moves sync too.
- **Your AI as a teammate.** A local agent (Claude Code, Codex) edits the files directly. Cloud agents connect over MCP.
- **Private by default.** Share a folder or a single note with one person or a group, as view or edit. AI follows the same rules.
- **Works offline.** Search, links and tags run locally. Changes sync when you are back online.
- **Open source and self-hostable.** Apache-2.0. Use the managed service or run your own server.

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-access-dark.png">
  <img alt="A group access board: folders and notes sorted into Can edit, Can view and No access" src="docs/assets/readme-access-light.png" width="680">
</picture>
</div>

## How it works

The `.md` file on disk is the source of truth. A live CRDT keeps every open copy in sync, so edits from a person, an AI and a teammate merge instead of overwriting each other.

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-team-dark.png">
  <img alt="You, Ayesha and Bilal, plus Claude Code, Codex and Gemini, all editing the same Markdown note" src="docs/assets/readme-team-light.png" width="680">
</picture>
</div>

## Download

Get Baalda for macOS, Windows or Linux at **[baalda.com/download](https://baalda.com/download)**. The app updates itself.

> **Windows:** the installer is not code-signed yet, so SmartScreen may warn you. Click **More info**, then **Run anyway**.

## Connect your AI

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-claude-dark.png">
  <img alt="Baalda works with Claude: a connector for Claude, Claude Code and any MCP client" src="docs/assets/readme-claude-light.png" width="680">
</picture>
</div>

**Local agents** need no setup. Point Claude Code, Codex or any CLI tool at your vault folder and it edits the notes directly. Your team sees the changes live.

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-ai-dark.png">
  <img alt="Local agents edit the vault files directly; cloud agents such as Claude and ChatGPT connect over MCP" src="docs/assets/readme-ai-light.png" width="680">
</picture>
</div>

**Cloud agents** use MCP. Create a token in **Vault settings → MCP**, then add the server, for example in Claude Code:

```bash
claude mcp add --transport http baalda https://api.baalda.com/api/mcp \
  --header "Authorization: Bearer mcp_…"
```

On your own server, use your server URL plus `/api/mcp`. The AI gets the same access as the person who made the token. More in the [MCP guide](docs/MCP.md).

## Self-host

The server is the same code that runs the managed service: Node and Postgres.

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/baalda-server?utm_medium=integration&utm_source=button&utm_campaign=baalda)

Or on your own machine:

```bash
cd deploy/compose
cp .env.example .env      # set POSTGRES_PASSWORD, JWT_SECRET, BETTER_AUTH_URL
docker compose up -d
```

Then set the server URL in the app's sign-in screen. TLS, backups, upgrades and every setting: [docs/DEPLOY.md](docs/DEPLOY.md).

## Contributing

Issues and pull requests are welcome. Build steps and tests are in [CONTRIBUTING.md](CONTRIBUTING.md), how it fits together in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), and the design docs in [docs/](docs/). Report security issues through [SECURITY.md](SECURITY.md).

## License

Baalda is open source under the [Apache License 2.0](LICENSE), with no CLA. The Baalda name and logo are trademarks, see [TRADEMARK.md](TRADEMARK.md). The [`ee/`](ee/) folder holds commercial features under a separate license.
