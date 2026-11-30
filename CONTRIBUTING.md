# Contributing to Baalda

Thanks for your interest in improving Baalda! Contributions of all
kinds are welcome: bug reports, docs, tests, and code.

## License of contributions (no CLA)

Baalda is licensed under the **Apache License 2.0**. We do **not**
require a Contributor License Agreement. By submitting a contribution
(a pull request, patch, or otherwise), you agree that your contribution
is provided under the same Apache-2.0 license as the project. This is
the standard GitHub "inbound = outbound" model.

Please only submit work that is your own or that you have the right to
contribute under this license.

A [DCO](https://developercertificate.org/) sign-off is appreciated but
not required. You can add one with `git commit -s`.

## Before you start a large change

For anything beyond a small fix, **open an issue first** so we can align on
approach. Baalda has a deliberate architecture (see below) and some
invariants are load-bearing. A quick discussion saves rework.

## Understanding the codebase

Read these before diving in:

- `CLAUDE.md`: the architectural overview and the invariants that matter.
- `docs/ARCHITECTURE.md`: how it works, the tech stack and the project layout.
- `docs/Baalda.md`: the docs index.
- `docs/specs/`: the design specs (source of truth).
- `docs/STATUS.md`: current build state.

Key invariants you must not break (details in `CLAUDE.md`):

- **Identity is `doc_id`, never a path.** Never resolve or store a note by path across layers.
- **The server stores binary Y.Doc only.** Markdown never travels the wire.
- **`.context/` is hidden and sacred.** Never walk, sync, or index it.
- **Debounce timings are load-bearing** (watcher/ingest ~150ms, egest ~300ms).

## Development setup

Prerequisites:

- **Node.js** ≥ 22 (with corepack: `corepack enable` activates the pinned pnpm)
- **Rust** & Cargo ([rustup.rs](https://rustup.rs))
- **Docker** (for the Postgres database)
- **Linux only**: Tauri's system dependencies plus `libdbus-1-dev`, the build
  header for the Secret Service keychain backend that stores the session token
  (Debian/Ubuntu: `libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev
  libxdo-dev libssl-dev libdbus-1-dev build-essential patchelf`)

Install dependencies once, from `app/`:

```bash
cd app
pnpm install
```

**Server** (from `app/apps/server/`):

```bash
cp .env.example .env      # adjust JWT_SECRET for anything real
pnpm run db:up            # start Postgres in Docker (host port 5439)
pnpm run migrate          # create the database schema
pnpm run dev              # HTTP API :3010 · sync WS at :3010/sync (a legacy dedicated :3011 also listens)
```

**Desktop** (from `app/`):

```bash
pnpm run dev:desktop      # launches the Tauri app (Vite on :1420)
```

Open a folder of Markdown files (or create a new one) and start writing. In the
app, point the server URL at `http://localhost:3010` to sync with your local server.

## Tests must pass

Run the relevant suites before opening a PR:

- Everything: `pnpm test` from `app/`.
- Server (`app/apps/server`): `pnpm test` (needs `db:up` + `migrate` first).
  ⚠️ This **wipes the dev DB**, so re-seed afterward.
- Desktop TS (`app/apps/desktop`): `pnpm test`. The bridge suites (`echo`,
  `concurrent`, `rewrite`, `roundtrip`) gate correctness of the whole product.
- Desktop Rust: `cargo test` in `src-tauri/`.

## Pull request checklist

- [ ] Discussed non-trivial changes in an issue first.
- [ ] Tests pass locally; new behavior has tests.
- [ ] New source files carry the SPDX header:
      `// SPDX-License-Identifier: Apache-2.0`
- [ ] No secrets, credentials, or `.env` files committed.
- [ ] Followed the existing code style of the files you touched.

## Reporting security issues

**Do not** open a public issue for vulnerabilities. See [SECURITY.md](SECURITY.md).

## Code of conduct

This project follows our [Code of Conduct](CODE_OF_CONDUCT.md). By
participating, you agree to uphold it.
