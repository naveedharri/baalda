# Architecture

How Baalda is put together, for contributors. The rules that must not break are in [`CLAUDE.md`](../CLAUDE.md); the design specs are in [`specs/`](specs/).

## How it works

The core idea in one sentence: **the `.md` file on disk is the durable source of truth, and a live CRDT keeps every open copy in sync.**

- When you (or an AI) change a file, a watcher turns the change into CRDT **operations**.
- When a teammate edits the shared note, those operations flow back and are written to your file.

Every change funnels through the same CRDT as operations, never whole-file overwrites. Whether it comes from a person typing, an AI rewriting a paragraph, or a teammate across the world, edits **merge** instead of overwriting each other.

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/bridge-dark.svg">
  <img alt="Markdown on disk and a live CRDT kept in sync by a two-way bridge of operations" src="assets/bridge-light.svg" width="760">
</picture>

</div>

Everything else (the desktop app, the search index, the sync server) is a rebuildable layer on top of your files.

The full design of the bridge is in [`specs/03-sync-engine.md`](specs/03-sync-engine.md).

## Tech stack

| Layer | Choice | Why this one |
| :--- | :--- | :--- |
| Desktop shell | **Tauri v2** (Rust core) | Real filesystem access behind a web UI, in a fraction of Electron's footprint |
| UI | **React + Vite + TypeScript** | Typed IPC boundary to Rust; the UI never touches the disk itself |
| Editor | **CodeMirror 6** | The buffer *is* the Markdown: no rich-text model to translate through |
| Files & watcher | **Rust** (`std::fs` / `tokio::fs`) | Atomic writes plus a debounced watcher, so edits from an AI or `git` are noticed |
| Local index | **SQLite** (FTS5 search + backlinks + tags) | Entirely derived: deletable, and rebuilt from the `.md` files on demand |
| Real-time sync | **Yjs** CRDT + **Hocuspocus** server | A human typing and an AI rewriting a paragraph merge as operations, not overwrites |
| Database | **Postgres** (binary sync store) | Holds opaque Yjs updates only; your Markdown never travels the wire |
| Accounts & teams | **Better Auth** (argon2id, organizations) | Vaults map onto organizations, with per-folder permissions layered on top |
| AI access | **MCP** (Model Context Protocol) endpoint | Cloud agents get a vault through the same ACL that governs people |

## Project structure

```
app/
├── apps/desktop/   Tauri v2 app: Rust core (src-tauri/) + React/Vite/TS UI (src/)
└── apps/server/    Node/TS: Hono HTTP + Hocuspocus sync + Postgres + Better Auth + MCP
docs/               Product overview, build status, specs, and reference research
```

