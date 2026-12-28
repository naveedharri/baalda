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

## What the AI can do

The AI can now `read_note`, `search_notes`, `create_note`, `edit_note` (targeted replace/insert/delete at exact anchors), `update_note`, and more. `read_note` returns a `revision`; pass it back as `expectedRevision` and a write against a note that changed in between is refused instead of merged. Its writes flow through the same sync engine, so if the note is open you'll watch the AI type in real time.

Files are in scope too: `search_notes` ranks the text extracted from your documents and spreadsheets alongside your notes (each hit says whether it is a `note` or a `file`), `list_attachments` lists the files it can reach, and `read_attachment_text` reads the words inside one. `search_notes` and `list_attachments` take an optional `folder` (subfolders included); files embedded in notes are stored outside the folders, so a folder search leaves them out. All three follow the same per-folder permissions as everything else.

The full tool list: folders (`list_folders`, `create_folder`, `move_folder`, `delete_folder`), notes (`list_notes`, `read_note`, `create_note`, `update_note`, `append_note`, `edit_note`, `move_note`, `delete_note`, `search_notes`), files (`list_attachments`, `read_attachment_text`, `move_file`, `delete_file`) team skills (`list_skills`, `get_skill`, `read_skill_file`), access and groups for owners and admins (`list_resource_access`, `manage_access`, `get_access_default`, `list_groups`, `manage_group`, `list_access_audit`), plus `list_vaults` and `whoami` (who the connection acts for, their role and the delete/rename rule that applies to them).