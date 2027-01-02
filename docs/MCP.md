# Connect an AI (MCP)

Baalda gives AI two ways into a vault. Both follow the same per-folder permissions as people, and both merge live with everyone else's edits.

## Local agents: no setup

Notes are plain `.md` files, so a local agent (Claude Code, Codex, any CLI tool) edits them right in the vault folder. The app's watcher picks up every change and syncs it to your team.

## Cloud and autonomous agents: the MCP endpoint

Agents that can't reach your disk use the **Model Context Protocol** endpoint. Any MCP client can work with your vault like a person, limited by the same permissions.

| Server | Endpoint |
| --- | --- |
| Managed service | `https://api.baalda.com/api/mcp` |
| Self-hosted | `https://<your-server>/api/mcp` |
| Local dev server | `http://localhost:3010/api/mcp` |

1. In the app, open **Vault settings → MCP** and create a token. A token belongs to one person and one vault.
   You can give it an end date; without one it works until you remove it.
   For an AI agent that works on its own (on a server, say), an owner or admin can instead add an **agent account**
   (Vault settings → People and access → **Add agent**) and create its tokens on the agent's **Tokens** tab. The agent
   is a member with no email or password; its tokens reach only what the agent was given (its own level, groups,
   shares), whatever the admin's own access. Removing the agent stops its tokens at once.
2. Register the endpoint with your AI client.

**Claude Code**

```bash
claude mcp add --transport http baalda https://api.baalda.com/api/mcp \
  --header "Authorization: Bearer mcp_…"
```

**Codex:** put the token in an environment variable (for example in your shell profile) and add the server to `~/.codex/config.toml`:

```bash
export BAALDA_MCP_TOKEN="mcp_…"
```

```toml
[mcp_servers.baalda]
url = "https://api.baalda.com/api/mcp"
bearer_token_env_var = "BAALDA_MCP_TOKEN"
```

**Apps you sign in to** (Claude, ChatGPT and others that connect without a token): add the endpoint in the app and sign in. A page then lists your vaults: tick every vault the app may reach. To change the choice later, connect the app again; your current choice is ticked.

## One connection, several vaults

An app you signed in to can reach every vault you ticked. Each call works in one of them:

- `list_vaults` names them all, and `whoami` gives your role in each.
- A call about a note, file or folder finds its vault by itself. Other calls take a `vaultId`; without one they are refused with `vault_required` and the list to choose from. Nothing is guessed.
- Each vault keeps its own access rules. A vault you did not tick answers as if it didn't exist, also when you are in it. Leaving a vault ends the connection to that vault only.
- When two vaults have a skill with the same name, the AI app loads the one from your older vault. `get_skill` with a `vaultId` reads the other.

A token (`mcp_…`) always belongs to one vault. Make one per vault, or sign in instead.

## Your team's skills in your AI app

Connect Baalda once, and the [skills](SKILLS.md) your team shares with you can appear in your AI app as real skills: the Required ones first, then the Optional ones. You get the ones meant for you, in the version your team uses. When your access to a skill ends, the app can't load it any more.

This uses the open **Skills over MCP** standard (`io.modelcontextprotocol/skills`), so it is not tied to one app. Each app decides when and how it supports it.

| App | What you get |
| --- | --- |
| Claude (web, desktop, phone) and Claude Code | Real skills. In Claude Code they are named `/baalda:<skill>` |
| Other apps that support the standard | Real skills, in the way that app shows them |
| ChatGPT, Codex and every other MCP app | The AI reads skills with the tools `list_skills`, `get_skill` and `read_skill_file`. Skills the desktop app installed for Codex keep working as before |

Good to know about Claude:

- **It can take a while.** A new skill or a new version may take up to a day to show in chats.
- **Claude checks skills first.** For connectors in its directory, Anthropic reads and scans the files of each skill version before it can be used, and may refuse one. It may also ask you to allow a new version.
- **Team and Enterprise plans.** An owner of your Claude organization may have to turn skills from connectors on.
- **Some skills don't fit.** At most 100 skills, 512 files and 16 MB per skill, and a `SKILL.md` of 1 MB. The skill's page in Baalda says so when one can't be loaded. It still installs on computers.
- **You may see a skill twice** in Claude Code: once installed by the Baalda app (`/name`) and once from the connector. They are the same skill. To hide the connector's copies, block them with a `Skill(mcp__<server>__*)` rule in `/permissions`.

## Versions

The endpoint speaks MCP `2026-07-28`. Apps that still start with `initialize` (`2025-11-25` and older) keep working and get the same answers. If you run your own server, `MCP_2026=off` turns the new version and skills off; notes keep working.

## What the AI can do

The AI can now `read_note`, `search_notes`, `create_note`, `edit_note` (targeted replace/insert/delete at exact anchors), `update_note`, and more. `read_note` returns a `revision`; pass it back as `expectedRevision` and a write against a note that changed in between is refused instead of merged. Its writes flow through the same sync engine, so if the note is open you'll watch the AI type in real time.

Files are in scope too: `search_notes` ranks the text extracted from your documents and spreadsheets alongside your notes (each hit says whether it is a `note` or a `file`), `list_attachments` lists the files it can reach, and `read_attachment_text` reads the words inside one. `search_notes` and `list_attachments` take an optional `folder` (subfolders included); files embedded in notes are stored outside the folders, so a folder search leaves them out. To read results a page at a time, pass `limit` to `search_notes`: the answer has a `nextCursor` while there is more, and you send it back as `cursor`. All three follow the same per-folder permissions as everything else.

The full tool list: folders (`list_folders`, `create_folder`, `move_folder`, `delete_folder`), notes (`list_notes`, `read_note`, `create_note`, `update_note`, `append_note`, `edit_note`, `move_note`, `delete_note`, `search_notes`), files (`list_attachments`, `read_attachment_text`, `move_file`, `delete_file`) team skills (`list_skills`, `get_skill`, `read_skill_file`), access and groups for owners and admins (`list_resource_access`, `manage_access`, `get_access_default`, `list_groups`, `manage_group`, `list_access_audit`), plus `list_vaults` and `whoami` (who the connection acts for, their role and the delete/rename rule that applies to them).