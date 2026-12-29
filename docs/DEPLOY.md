# Deploying the Baalda server

The server (`app/apps/server`) is a self-hostable Node + Postgres service: a Hono
HTTP API and the Hocuspocus sync WebSocket, both served on a single public port.
This guide covers running it with plain Docker and deploying it to Railway.
Everything here is optional. The desktop app works fully offline with no server
at all, and you can always use the managed backend from [baalda.com](https://baalda.com)
instead of self-hosting: set the server URL in Settings to `https://api.baalda.com`.

## Ports

The server binds one HTTP port (`PORT`, default `3010`) that serves the
REST/auth API, the per-note sync WebSocket at `/sync` and the vault channel at
`/vault-sync`. That is the only port a deployment needs to expose, and the only
one the desktop app (0.1.42+) ever dials — it derives both WebSocket URLs from
the server URL by appending the path, whatever the port. `HOCUSPOCUS_PORT`
(default `3011`) still listens for anything else that dials the dedicated
Hocuspocus port directly, but nothing in this repo needs it reachable.

> Desktop builds before 0.1.42 bumped an explicit `:3010` in the server URL to
> `:3011` for per-note sync. On a single-port deploy that port is unreachable,
> so folder structure synced while note content never uploaded (issue #79).
> Update the app; no server change is needed.

## Option A: plain Docker

The image is built from the repo root because the server is one workspace of
a pnpm monorepo and needs the workspace root's `package.json` /
`pnpm-lock.yaml` / `pnpm-workspace.yaml` to resolve its dependencies.

### Build

```bash
docker build -f app/apps/server/Dockerfile -t baalda-server .
```

### Run

```bash
docker run -p 3010:3010 \
  -e DATABASE_URL=postgres://context:context@your-postgres-host:5432/context \
  -e JWT_SECRET="$(openssl rand -base64 32)" \
  -e BETTER_AUTH_URL=https://your-domain.example \
  baalda-server
```

Run migrations once before (or on) first boot:

```bash
docker run --rm \
  -e DATABASE_URL=postgres://context:context@your-postgres-host:5432/context \
  -e JWT_SECRET="$(openssl rand -base64 32)" \
  baalda-server node dist/db/migrate.js
```

Migrations are idempotent (tracked in a `_migrations` table), so re-running
them on every deploy is safe and a normal part of a redeploy flow.

### docker-compose

A minimal stack with Postgres and a one-shot migrate step before the server
starts:

```yaml
services:
  postgres:
    image: postgres:16
    environment:
      POSTGRES_USER: context
      POSTGRES_PASSWORD: context
      POSTGRES_DB: context
    volumes:
      - baalda-postgres:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U context"]
      interval: 5s
      timeout: 5s
      retries: 10

  migrate:
    build:
      context: .
      dockerfile: app/apps/server/Dockerfile
    command: ["node", "dist/db/migrate.js"]
    environment:
      DATABASE_URL: postgres://context:context@postgres:5432/context
      JWT_SECRET: change-me-32-bytes-minimum
    depends_on:
      postgres:
        condition: service_healthy

  server:
    build:
      context: .
      dockerfile: app/apps/server/Dockerfile
    ports:
      - "3010:3010"
    environment:
      DATABASE_URL: postgres://context:context@postgres:5432/context
      JWT_SECRET: change-me-32-bytes-minimum
      BETTER_AUTH_URL: http://localhost:3010
    depends_on:
      migrate:
        condition: service_completed_successfully

volumes:
  baalda-postgres:
```

Generate a real `JWT_SECRET` for anything beyond local testing:
`openssl rand -base64 32`.

## Option B: Railway

The server's Railway settings are checked in as Infrastructure as Code at
`app/.railway/railway.ts` — Dockerfile build, pre-deploy migration, `/health`
check, restart policy and a 1 GiB memory cap — so Railway needs almost no manual
configuration:

1. Create a new Railway project, add a **Postgres** database service, and add a
   service that deploys this repo from GitHub.
2. On the server service, set the environment variables:
   - `DATABASE_URL`: reference the Postgres service's connection string
     (Railway lets you wire this as a variable reference instead of copying
     a literal value).
   - `JWT_SECRET`: generate one with `openssl rand -base64 32`.
   - `BETTER_AUTH_URL`: the server's public HTTPS URL (Railway gives you a
     `*.up.railway.app` domain, or attach your own).
   - `PORT`: explicitly set `8080`, and use **8080** as the public domain's
     target port under Settings → Networking.
3. Apply the checked-in settings from a clone. Needs the Railway CLI 5.42 or
   newer and a `pnpm install` in `app/` (which brings the `railway` SDK):

   ```bash
   cd app
   railway link            # choose the project, its environment and the server service
   railway config plan     # preview — only that service's build/deploy settings change
   railway config apply
   ```

   The file is scoped to the server service (`export const partial`), keeps every
   variable the service already has (`preserve()`) and never touches Postgres,
   volumes or domains. It pins the GitHub source to `naveedharri/baalda` (a
   project whose name contains "staging" deploys the `staging` branch, anything
   else `main`); a fork changes that one string. The settings then live on the
   service, so this is only re-run when the file changes.
4. Deploy (`apply` triggers one). `preDeployCommand` runs `node dist/db/migrate.js`
   before every deploy and the health check is `/health`, so Railway won't cut
   over traffic until migrations have run and the server is answering.
5. Expose only the one HTTP port. Check the public domain's target port is
   **8080**, matching `PORT`, then open `https://<your-domain>/health`.
   A successful deployment healthcheck alone does not verify public routing.

> **No `railway.json`.** The repo used to carry Railway's older "Config as
> Code" file; Railway stops reading it everywhere on 2026-12-01, so it is gone and
> `app/.railway/railway.ts` is the only source. A service that never had the IaC
> applied builds with Railpack, runs no migrations, and answers every sign-in
> with HTTP 500 (`relation "user" does not exist`): apply it before the first deploy.

Then point the desktop app at it — see
[Point the desktop app at your server](#point-the-desktop-app-at-your-server)
for the first-run step, Settings → Connection, and the invite link.

### Postgres memory on usage-billed hosts

On a host that bills memory per GB-minute (Railway, for example), the Linux page
cache of the Postgres service counts toward billed RAM, and it grows toward the
size of the database over time even though Postgres itself needs little:
`shared_buffers` plus `work_mem` for each sort or hash running at that moment
(the server sets `work_mem` per connection from `PG_WORK_MEM`, default `16MB`).
Setting a memory limit of about 2–3 GB on the Postgres service makes the kernel
drop cold cache instead of billing for it. On a VM or with Docker Compose this
does not matter: the cache is freed on demand and costs nothing extra.

### Option B (one-click)

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/baalda-server?utm_medium=integration&utm_source=button&utm_campaign=baalda)

Template [**`baalda-server`**](https://railway.com/deploy/baalda-server) — two
services, no manual configuration:

| Service | What the deploy does |
| --- | --- |
| `Postgres` | Railway's Postgres, volume at `/var/lib/postgresql/data` |
| `baalda` | Builds `app/apps/server/Dockerfile` from this repo, gets an HTTPS domain |

The template must explicitly set `PORT=8080` and its public domain's target port
to **8080**, and pin `RAILWAY_DOCKERFILE_PATH`. The three instance-specific
variables are Railway template expressions, so
**every deployment gets its own values** rather than inheriting the publisher's:

```
DATABASE_URL=${{Postgres.DATABASE_URL}}
JWT_SECRET=${{secret(32)}}
BETTER_AUTH_URL=https://${{RAILWAY_PUBLIC_DOMAIN}}
PORT=8080
RAILWAY_DOCKERFILE_PATH=app/apps/server/Dockerfile
```

Paste that into the template's **Raw Editor** exactly as written — unquoted, and
with no spaces around `=`. Railway's ENV parser keeps what it is given: padding
around `=` can land a **leading space inside the value** (a `BETTER_AUTH_URL` of
` https://…` breaks every invitation link), and `JWT_SECRET="…"` can bake literal
quote characters into the signing secret. Reopen the Raw Editor after saving and
check it shows five lines — pasting twice silently leaves duplicates.

`${{secret(32)}}` is what makes the template safe to publish at all — a literal
secret baked into a public template would let anyone mint a sync token for any
note on every instance deployed from it. Billing stays off
(so there are **no** vault or member limits), Google and Microsoft sign-in stay
hidden until you add their credentials ([Sign in with Google or Microsoft](#sign-in-with-google-or-microsoft)), and Redis is only needed to run several instances.

Once it's up, open the desktop app: its first-run step asks whether your notes
live on the managed service or **your own server**, and the generated
`*.up.railway.app` URL goes there. You can also send your team
`https://<that URL>/open/connect` and let them click it.

**Password recovery:** outbound email is optional and is not configured by the
template. To enable **Forgot password?**, add `EMAIL_FROM` and either
`SMTP_URL` or `RESEND_API_KEY`; see [Outbound email](#outbound-email-password-reset-invitations).
That section also covers administrator password recovery without email.

### Existing Railway deployment returns 502

The earlier template fixed the domain target at **3010** but omitted `PORT`
and the Dockerfile builder. A Railpack deployment could therefore listen on
**8080** while its domain still forwarded to **3010**. This can show as Online
with a passing healthcheck while the desktop reports it cannot reach the server.

Set `PORT=8080` in the **baalda** service's Variables and change the existing
domain's target port to **8080** under Settings → Networking, then redeploy.
Keep the existing domain so `BETTER_AUTH_URL` and clients' saved URLs stay valid.
Confirm `https://<your-domain>/health` responds successfully. An existing setup
using **3010** for both values is also valid; the two values must agree.

The server and Docker image retain their `3010` default for local and Compose
deployments. Railway's explicit service variable overrides that default.

### Maintaining the template

The service config lives in Railway's template editor, **not** in this repo — the
only parts version-controlled here are `app/.railway/railway.ts` (builder,
pre-deploy migration, healthcheck) and the Dockerfile. Changing the required env vars means
editing the template in the dashboard too, or one-click deploys will boot
misconfigured.

For the `baalda` template service, set
`RAILWAY_DOCKERFILE_PATH=app/apps/server/Dockerfile` and keep the build context
at the repository root. Railway uses this variable to detect the Dockerfile
([Railway Dockerfile documentation](https://docs.railway.com/builds/dockerfiles)).
Set the pre-deploy command to `node dist/db/migrate.js`, the healthcheck
to `/health`, `PORT=8080`, and the public domain target to **8080**. The checked-in
IaC is not automatically applied when someone clicks the template button.
After saving, inspect the published template again and verify those settings;
repository changes alone do not repair the marketplace template or existing
deployments.

Use the dashboard to edit the template's service configuration and apply its
staged changes. Current Railway CLI versions also support
`railway templates publish` / `update` for marketplace metadata; those commands do not expose the
service configuration. See [Railway template CLI documentation](https://docs.railway.com/cli/templates).

⚠️ **Publishing changes the URL.** An unpublished template is reachable at a random
code (`/deploy/CZ25Mu`); publishing moves it to the vanity slug (`/deploy/baalda-server`)
and the old code stops resolving — it silently serves Railway's generic landing page
rather than 404ing, so a stale button looks fine in Markdown and is dead on click.
After any republish, re-check the link:

```bash
curl -sL https://railway.com/deploy/baalda-server | grep -o '<title>[^<]*</title>'
# expect: <title>Deploy &amp; Host Baalda Server | Railway</title>
```

> ⚠️ **Never use "generate template from this project" on the project that runs
> the managed instance.** That flow copies a real project's service configuration,
> and publishing it would push a public marketplace template built from production
> — env values, domain and all. Always compose the template fresh, as above.

## Option C: Coolify

Coolify (and similar PaaS Docker Compose tools) run `docker compose` with the
**repo root** as the project directory, not the directory the compose file
lives in. That breaks [`deploy/compose/docker-compose.yml`](../deploy/compose)'s
`build.context: ../..`, which assumes you run `cd deploy/compose && docker
compose up` — Coolify instead resolves that path two directories *above* the
repo root and the build fails with `lstat /app: no such file or directory`.

[`deploy/coolify/docker-compose.yml`](../deploy/coolify) is the same stack
(Postgres → migrate → server) with `build.context: .`, built for that project
directory, and with no ports published — Coolify's own Traefik proxy
terminates TLS and reaches the container on the internal network instead.
Tested end-to-end on a live Coolify instance: build, all three services
healthy, a custom domain with a real Let's Encrypt certificate, and the
desktop app signing in and syncing through it.

1. **New Resource → Docker Compose** (**Public Git Repository** works for a
   public repo, no credentials needed), point it at this repository (or your fork).
2. **Base Directory:** `/` (repo root) — this is what makes `context: .` in
   the compose file resolve correctly.
3. **Docker Compose Location:** `/deploy/coolify/docker-compose.yml`.
4. Deploy — no env vars to fill in first. `POSTGRES_PASSWORD` and
   `JWT_SECRET` come from Coolify's magic env vars
   (`SERVICE_PASSWORD_64_POSTGRES`, `SERVICE_REALBASE64_64_JWT`);
   `BETTER_AUTH_URL` resolves to a placeholder (`http://localhost:3010`) via
   the compose file's own `:-` default, so the stack comes up on its own.
   `migrate` must complete successfully before `server` starts, so a deploy
   never briefly answers requests against an old schema. `server` also
   declares Coolify's `SERVICE_FQDN_SERVER` magic env var, so a domain
   (targeting its exposed port `3010`) is generated and assigned to it
   automatically; if that doesn't happen, assign one by hand (Service →
   `server`, Port → `3010`, Protocol → `https`, with the domain's DNS `A`
   record already pointed at your Coolify server).
5. Once it's up, set `BETTER_AUTH_URL` to the real domain from step 4
   (`https://…`, no trailing slash, no port) in the `server` service's own
   Environment Variables — not a global Coolify setting — and redeploy. Until
   then, auth/invitation links point at the placeholder instead. The sync
   WebSocket rides the same port at `/sync`, so nothing else needs routing.

   Three Coolify-specific gotchas this file already works around — see
   [`deploy/coolify/README.md`](../deploy/coolify/README.md#gotchas-we-hit-testing-this)
   for the full detail if you're customizing it: `${VAR:?text}` means
   "prefilled default", not "error message", unlike bash; an unset `${VAR}`
   reaches the container as an **empty string**, which this server reads as not
   set; and a since-fixed Coolify bug
   ([#11664](https://github.com/coollabsio/coolify/issues/11664), fixed in
   **v4.3.19**) could corrupt a saved domain into a bare `https://`, aborting
   every deploy with `The string 'https://' is no valid url.` — if you hit
   that exact error, update Coolify.

Full walkthrough and the differences from `deploy/compose`:
[`deploy/coolify/README.md`](../deploy/coolify/README.md).

## A staging instance

Nothing in the server distinguishes staging from production — a staging instance
is just **a second deployment of this same server with its own database**, set up
exactly as above. Give it its own `DATABASE_URL`, its own `JWT_SECRET` (sharing
one would let a token minted on either instance authenticate on the other) and a
`BETTER_AUTH_URL` matching its own public URL.

The desktop side picks it up at **build** time rather than at runtime. The
frontend's `DEFAULT_SERVER_URL` (`app/apps/desktop/src/lib/api.ts`) honours a
`VITE_SERVER_URL` inlined by Vite, and `.github/workflows/staging-release.yml`
sets that from a repo Actions variable named `STAGING_SERVER_URL`, so the
**Baalda Staging** app it publishes defaults to your staging instance with nothing
for the tester to configure. See `docs/RELEASE.md` → *Staging*.

Two consequences worth stating plainly:

- **A published staging build reveals its server URL.** Vite inlines the value
  into the JS bundle and the installer is a public prerelease asset, so anyone who
  downloads it can read the URL out. A staging instance is internet-facing and
  needs the same auth posture as a production one — it is not protected by being
  hard to find.
- **Vaults do not move between instances.** A vault's `.context/config.json`
  binds that folder to one server's vault id and doc-id map, so a folder used
  against staging must not also be opened against production. Use separate
  folders, not separate accounts.

Migrations are idempotent and tracked in `_migrations`, so a staging instance is
also the natural place to run a new migration first: deploy the branch there,
confirm `/health` and a real sync round-trip, then promote.

## Environment variables

| Variable | Required | Default | Notes |
|---|---|---|---|
| `DATABASE_URL` | yes | `postgres://context:context@localhost:5439/context` | Postgres connection string. |
| `PG_POOL_MAX` | no | `30` | Postgres connections this instance pools. Keep the total across all instances under the server's `max_connections`; a pool below `BACKFILL_CONCURRENCY` lets one vault reconnect starve the HTTP routes. |
| `PG_WORK_MEM` | no | `16MB` | Memory one sort or hash step may use before spilling to disk, set on every connection this server opens. Keep `(PG_POOL_MAX + 10) × this × 3` under the Postgres server's memory. |
| `JWT_SECRET` | yes | dev-only insecure default | Better Auth crypto **and** sync JWT signing. Generate with `openssl rand -base64 32`. Rotating it invalidates all sessions and sync tokens. |
| `BETTER_AUTH_URL` | yes | `http://localhost:3010` | Public base URL used for auth links (email verification, invitations). Must match the URL clients actually use. |
| `PORT` | no | `3010` | HTTP API port. Serves the sync WebSocket at `/sync` too. This is the only port a deployment needs to expose. |
| `HOCUSPOCUS_PORT` | no | `3011` | Legacy dedicated Hocuspocus port, used in local dev and by older clients. Not required in production. |
| `SYNC_TOKEN_TTL_SECONDS` | no | `600` | Per-doc sync JWT lifetime. |
| `COMPACTION_THRESHOLD` | no | `50` | Number of pending CRDT updates before the server compacts into a snapshot. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | no | unset | Turns on **Continue with Google** ([Sign in with Google or Microsoft](#sign-in-with-google-or-microsoft)). |
| `MICROSOFT_CLIENT_ID` / `MICROSOFT_CLIENT_SECRET` | no | unset | Turns on **Continue with Microsoft** (same section). |
| `CHATGPT_CLIENT_ID` / `CHATGPT_CLIENT_SECRET` | no | unset | Turns on **Continue with ChatGPT** (same section). OpenAI gives out the client on request; leave the secret unset for a public client. |
| `MICROSOFT_TENANT_ID` | no | `common` | Which Microsoft accounts may sign in: `common` (work and personal), `organizations` (work only), `consumers` (personal only), or your company's tenant id to let only your own staff in. |
| `DISABLE_PASSWORD_SIGNUP` | no | `false` | `true`: no new email+password accounts; new people use Google or Microsoft. Existing passwords keep working. |
| `SIGNUP_EMAIL_DOMAINS` | no | unset | Comma-separated email domains (`example.com,example.org`). Only addresses at these domains may create an account, by password, Google or Microsoft. Existing accounts keep signing in. ([Only your company's people](#only-your-companys-people)) |
| `CORS_ORIGINS` | no | unset | Comma-separated list of allowed origins, if you serve a web client from a different origin. |
| `OPENAI_API_KEY` | no | unset | Optional upgrade path for semantic search embeddings; the server works fully offline without it. |
| `REDIS_URL` | no | unset | **Multi-instance only.** Unset ⇒ single-instance (in-memory fanout), which is the default and covers hundreds of concurrent users. Set ⇒ the vault replication channel and the Hocuspocus editing path both fan out via Redis so N instances stay consistent (spec 05 §5). |
| `BACKFILL_CONCURRENCY` | no | `6` | Max docs streamed concurrently to a freshly-connected vault subscriber. |
| `VAULT_SYNC_PATH` | no | `/vault-sync` | WebSocket path for the background vault replication channel (served on `PORT`). |
| `BATCH_MAX_NOTES` | no | `200` | Items one `POST /api/vaults/:id/notes/batch` may carry. Past it the request is refused with `batch_too_large`; the desktop chunks to this number. |
| `BATCH_MAX_FOLDERS` | no | `500` | Same, for `folders/batch`. Higher than notes because a folder row is cheaper — no per-item permission walk on a resolved parent. |
| `BATCH_MAX_FILES` | no | `200` | Same, for `files/batch`. |
| `BATCH_MAX_DOCS` | no | `100` | Items one `POST /api/vaults/:id/docs/batch` (CRDT content push) may carry. |
| `BATCH_MAX_DECODED_BYTES` | no | `4194304` | Total **decoded** update bytes one `docs/batch` may carry (4 MiB). The route also takes a 16 MB body limit; this is the heap bound behind it. |
| `BOOTSTRAP_MAX_PAGE_BYTES` | no | `4194304` | Byte budget for one bootstrap page (4 MiB). A single doc larger than a page ships alone rather than being refused. |
| `BOOTSTRAP_MAX_PAGE_DOCS` | no | `256` | Doc budget for one bootstrap page, for a vault of many tiny notes. |
| `BOOTSTRAP_CONCURRENCY` | no | `4` | Bootstrap pages built at once across this instance. Past it a page request answers 503 + `Retry-After` (`bootstrap_busy`). Raise only alongside the container's memory: a page is merged and gzipped in heap before a byte is sent. |
| `BOOTSTRAP_TTL_HOURS` | no | `24` | How long a bootstrap session's materialised doc list stays valid. Past it a page request answers 410 `session_expired` and the client re-POSTs with a fresh `have`. |
| `POLAR_ACCESS_TOKEN` | no | unset | **Billing (optional).** Unset ⇒ billing fully disabled: no upgrade UI in clients, no free-tier limits — every self-hosted vault is unlimited. Set (with the vars below) ⇒ subscriptions via [Polar](https://polar.sh): per-vault Pro, or per-seat Team with `BILLING_MODEL=team`. Self-hosters leave every billing variable below unset. |
| `POLAR_WEBHOOK_SECRET` | with billing | unset | Signing secret of a Polar webhook endpoint pointed at `https://<your-domain>/api/billing/webhook` (raw format, `subscription.*` events). |
| `POLAR_PRODUCT_MONTHLY_ID` | with billing | unset | Polar product id for the per-vault monthly plan. Kept set under the Team model so subscriptions bought earlier are still classified. |
| `POLAR_PRODUCT_YEARLY_ID` | with billing | unset | Polar product id for the per-vault yearly plan. Same as above. |
| `BILLING_MODEL` | no | `vault` | `vault` = per-vault Pro with the `FREE_MAX_*` caps; `team` = one Team account per owner, sold per seat, with Free at 2 people and 1 synced vault. Only meaningful with billing on. |
| `POLAR_PRODUCT_TEAM_MONTHLY_ID` | with `team` | unset | Polar seat-based product, per seat per month. |
| `POLAR_PRODUCT_TEAM_YEARLY_ID` | with `team` | unset | Polar seat-based product, per seat per year. |
| `TEAM_PRICE_MONTHLY_CENTS` / `TEAM_PRICE_YEARLY_CENTS` | no | `1000` / `9600` | Per-seat prices shown in the app and seat previews. Polar's product price is what is charged. |
| `TEAM_MIN_SEATS` | no | `3` | Smallest seat count a Team checkout accepts. |
| `POLAR_PRODUCT_PLUS_MONTHLY_ID` / `POLAR_PRODUCT_PLUS_YEARLY_ID` | no | unset | Team model: Polar products for the Plus plan (one price for the account, no seats). Plus is offered only when both are set. |
| `PLUS_PRICE_MONTHLY_CENTS` / `PLUS_PRICE_YEARLY_CENTS` | no | `800` / `7200` | Plus prices shown in the app. Polar's product price is what is charged. |
| `PLUS_PEOPLE` / `PLUS_AGENTS` | no | `2` / `10` | Plus: people (the owner counts) and agent accounts on the account. |
| `PLUS_SYNCED_VAULTS` | no | `0` | Plus: synced vaults on the account; `0` = no limit. |
| `PLUS_NOTES` / `PLUS_STORAGE_MB` | no | `100000` / `10240` | Plus: live notes and attachment storage, counted across every vault of the account; `0` notes = no limit. |
| `FREE_PEOPLE` / `FREE_SYNCED_VAULTS` / `FREE_AGENTS` | no | `2` / `1` / `1` | Team model, Free plan: people, synced vaults and agent accounts per account. Accounts that already hold more keep what they have. |
| `ABUSE_MAX_NOTES` / `ABUSE_MAX_STORAGE_MB` | no | `1000` / `500` | Team model: the Free plan's per-vault limits on live notes and attachment storage (402 `note_limit_reached` / `storage_limit_reached`). The app reads them from `GET /api/billing/config` and shows them in the Upgrade window, so changing them needs no new release. Team vaults have no limit. Never applied with billing off. |
| `FREE_STORAGE_EXISTING_EXTRA_MB` | no | `500` | Team model, Free plan: a vault that already existed when the attachment limit came in keeps every file it had and may add this many MB more before the limit applies to it. Vaults made later get `ABUSE_MAX_STORAGE_MB`. Files already on the server are never refused, and a new version of a file the server already holds is never held back. |
| `AI_SETUP_URL` | no | `https://baalda.com/skills/setup.md` | The guide the app's "Set up with your AI" prompt points an AI at. The app reads it from `GET /health` and uses only an https address on baalda.com or on this server's own host. |
| `UPGRADE_REMINDER_HOURS` | no | `168` | Team model, Free plan: after someone chooses "Not now" on the full-vault card, how many hours pass before it shows again. Another note held back for the limit brings it back at once. The app reads it from `GET /api/billing/config`, so changing it needs no new release. |
| `FREE_NOTES_EXISTING_EXTRA` | no | `1000` | Team model, Free plan: a vault that already existed when the note limit came in keeps every note it had and may add this many more before the limit applies to it. Vaults made later get `ABUSE_MAX_NOTES`. Notes already on the server are never refused, whatever the numbers. |
| `POLAR_SERVER` | no | `sandbox` | `sandbox` or `production` Polar environment. |
| `FREE_MAX_VAULTS` | no | `2` | Per-vault model only. Free-tier cap on unsubscribed vaults for new accounts (only enforced when billing is enabled). Migration 031 records the previous three-vault allowance for accounts that already exist. |
| `FREE_MAX_MEMBERS` | no | `3` | Per-vault model only. Free-tier cap on members + pending invitations per unsubscribed vault (only enforced when billing is enabled). Gates new invitations and join-code redemptions only; lowering it never removes existing members. |
| `BAALDA_VAULT_KEYS` | no | `off` | `on` enables vault keys: content is stored encrypted under a per-vault key the server protects with `VAULT_MASTER_KEY`. Off ⇒ the server behaves exactly as before. Not end-to-end encryption, and attachment bytes are not covered. See [VAULT_KEYS.md](VAULT_KEYS.md). |
| `VAULT_MASTER_KEY` | no | generated when vault keys are on | Base64 of 32 random bytes (`openssl rand -base64 32`); or `VAULT_MASTER_KEY_FILE`. **Set it yourself before the first start with vault keys, and keep a copy offline**: lose it and every encrypted note, backups included, is unreadable. Change it only by naming the old key in `VAULT_MASTER_KEY_PREVIOUS`. See [VAULT_KEYS.md](VAULT_KEYS.md). |
| `CLIENT_HELD_VAULT_KEYS` | no | on | Leave unset. `off` ends older apps' key steps at once and cannot be undone. |
| `ACCOUNT_KEY_PEPPER` | no | generated when vault keys are on | Base64 of at least 32 random bytes (`openssl rand -base64 32`). Lets a person's password unlock their account key on a new computer, and peppers login hashes. **Set it yourself for the strong version**: it then never touches the database, so a stolen database alone cannot test passwords. Unset with `BAALDA_VAULT_KEYS` on, the server generates one on first start and keeps it in the database (`server_secrets`), so password unlock works out of the box, but a stolen database then includes it. Unset with vault keys off: login hashing is unchanged. **Never change or remove it once used**: the server records a fingerprint and refuses to start with a different one (or none), because every peppered sign-in would break. Do not set it over a generated one (the server refuses that too), and never reuse `JWT_SECRET`. |
| `KEY_RECOVERY_PUBLIC_KEY` | no | unset | Optional launch safety net. The public half of a recovery key pair made with `npx tsx scripts/key-recovery.ts keygen <file>` (in `app/apps/server`); keep the private half offline, never on the server. Set ⇒ every vault key gets a recovery copy sealed to it, and `scripts/key-recovery.ts rescue` can re-issue a key to a locked-out member. While it is set, whoever holds the private key can read any vault. Unset ⇒ no copies, and every existing copy is deleted (at boot). |
| `KEY_RECOVERY_ADMIN_TOKEN` | no | unset | At least 32 characters; required by the rescue script's `/api/admin/key-recovery` routes. A grant also needs the vault key itself, so the token alone grants nothing. |
| `VAULT_KEY_CONVERSION` | no | `off` | With `BAALDA_VAULT_KEYS=on`, `on` lets desktops at or above `MIN_CLIENT_VERSION` key vaults (new and existing). Turn on only after every member runs a desktop that supports vault keys. |
| `BLOB_STORAGE` | no | `postgres` | Where attachment BYTES live: `postgres` (zero config) or `s3`. See [Attachments storage](#attachments-storage). An unrecognised value, or `s3` with an incomplete bucket config, is a fatal startup error. |
| `MAX_BLOB_BYTES` | no | `26214400` | Hard ceiling for one attachment on the Postgres provider, in bytes (25 MB). A heap bound, not a taste one — that provider buffers the whole value, ~3.7x, in a 512 MB heap. Raise it only alongside the container's memory. |
| `MAX_INFLIGHT_UPLOAD_BYTES` | no | `2 × MAX_BLOB_BYTES` | Total upload-body bytes admitted at once. Beyond it uploads queue, then shed with 503. Never lower than `MAX_BLOB_BYTES`. |
| `MAX_BLOB_BYTES_DIRECT` | no | `524288000` | Ceiling for one attachment on S3 (500 MB). A product decision, not a heap bound: the bytes never enter this process. Per-category caps still apply; videos have their own setting, below. |
| `MAX_VIDEO_MB` | no | `500` | Ceiling for one video in a folder on S3, in MB, at most `5120` (5 GB). With `MAX_BLOB_BYTES_DIRECT` set too, the lower one counts. |
| `BLOB_MIME_ENFORCE` | no | `reject` | `reject` answers 415 for a Content-Type Baalda does not know; `warn` logs and stores it. Use `warn` first on an existing server to see what enforcement would refuse. |
| `BLOB_PENDING_TTL_MINUTES` | no | `60` | How long an abandoned upload holds its content's dedupe slot before the sweep removes it. An upload in parts can be picked up again and is kept a day without news, a week in all. Always on: looked at when an upload could expire (and every 6 h at least), serialized across instances by an advisory lock. |
| `FREE_MAX_STORAGE_MB` | no | `1024` | Per-vault model only (the Team model uses `ABUSE_MAX_STORAGE_MB`). Free-tier attachment storage per unsubscribed vault (only enforced when billing is enabled; a vault with an active subscription is unlimited). Over it, `intent` answers 402 `storage_limit_reached`. Lowering it never deletes anything. |

| `BLOB_GC_ENABLED` | no | `false` | Delete stored attachments no note references any more. **Off by default** — see [Attachment garbage collection](#attachment-garbage-collection). The deletion *queue* (objects whose row a vault or org delete already removed) is always on and is not affected by this. |
| `BLOB_GC_ORPHAN_DAYS` | no | `30` | How long an unreferenced attachment must have existed before it is collectable. An attachment is uploaded before the note embedding it is written, and that note may arrive days later from a device that was offline. |
| `BLOB_GC_INTERVAL_MS` | no | `21600000` | Minimum gap between orphan sweeps (6 h). The always-on sweeps run after deletes and uploads, with a backstop every 6 h (or this interval, if shorter); the orphan pass runs on that backstop. |
| `BLOB_GC_MAX_DELETES_PER_RUN` | no | `200` | Hard ceiling on deletions in one orphan sweep — the blast radius if the reference table is wrong. |
| `S3_BUCKET` | with `s3` | unset | Bucket name. Create it first — the server never does. |
| `S3_ACCESS_KEY_ID` | with `s3` | unset | Access key. |
| `S3_SECRET_ACCESS_KEY` | with `s3` | unset | Secret key. Set via env only, never committed. |
| `S3_REGION` | no | `us-east-1` | AWS region. Cloudflare R2 wants `auto`. |
| `S3_ENDPOINT` | no | unset | Unset ⇒ real AWS S3. R2: `https://<account-id>.r2.cloudflarestorage.com`. MinIO: your host. |
| `S3_FORCE_PATH_STYLE` | no | `false` | `true` for MinIO and anything else without bucket-per-subdomain DNS. |
| `S3_KEY_PREFIX` | no | unset | Path prefix for NEW object keys (`<prefix>/vaults/<vaultId>/<sha256>`), so two deployments can share one bucket. Leading/trailing slashes are stripped; `..` is a fatal startup error. Rows store the full key, so changing it never strands existing objects. |
| `S3_PRESIGN_UPLOAD_TTL_SECONDS` | no | `900` | Lifetime of an upload URL. Also the lifetime of the Postgres provider's signed same-origin PUT. |
| `S3_PRESIGN_DOWNLOAD_TTL_SECONDS` | no | `300` | Lifetime of a download URL. |
| `S3_PROXY_DOWNLOADS` | no | `false` | `true` streams downloads through this server instead of redirecting to the bucket. Needed when clients cannot reach the bucket (a MinIO on a private subnet); costs egress twice. |

Notes and embedded attachments sync on Free, within the configured storage limit.
Attachment bytes use the configured blob provider (Postgres or S3-compatible storage,
including R2); Markdown retains portable attachment links rather than inline binary data.
When billing is enabled, standalone file sync requires an active paid plan: Pro on the
vault under `BILLING_MODEL=vault`, or a Team account under `BILLING_MODEL=team`
(including the `past_due` grace period). Migration 031 preserves only
the previous three-vault allowance for accounts that already exist when it runs;
its legacy `attachment_sync` column does not grant blob transfer. Existing blobs
are not deleted, and blob deletion remains available after a downgrade so stored
data can still be cleaned up. Billing-disabled self-hosts remain unlimited.
| `S3_CHECKSUM_MODE` | no | `auto` | `auto` \| `sha256` \| `md5` \| `none`. `auto` = sha256 on real AWS, md5 against any custom endpoint (R2 implements only `Content-MD5`). |
| `S3_MULTIPART_THRESHOLD_BYTES` | no | `104857600` | Where a single PUT becomes a presigned multipart upload (100 MB, AWS's own threshold). |
| `S3_MULTIPART_PART_BYTES` | no | `16777216` | Bytes per multipart part (16 MB). Raised automatically if an object would need more than 10 000 parts. |
| `DEEP_LINK_SCHEME` | no | `baalda` | URL scheme of the desktop app the server's pages bounce into. Set `baalda-staging` on the server behind the Staging app so production and staging links open the right app on a machine that has both. |
| `EMAIL_FROM` | for email | unset | **Outbound email (optional).** Sender address, e.g. `Baalda <no-reply@example.com>`. With this and ONE transport below, password reset ("Forgot password?"), sign-up verification and invitation emails switch on. Unset ⇒ email off and none of those is offered (invitations are shared as a link instead). |
| `SMTP_URL` | one transport | unset | Any SMTP server: `smtp://user:pass@host:587` (STARTTLS) or `smtps://user:pass@host:465` (TLS). An `smtp://` server outside your own network must offer STARTTLS; add `?requireTLS=false` for one that can't. |
| `RESEND_API_KEY` | one transport | unset | [Resend](https://resend.com) API key — the HTTPS alternative to SMTP. |
| `EMAIL_TRANSPORT` | no | inferred | Force `smtp` \| `resend` \| `log` \| `memory` instead of inferring from the credential set. `log` prints emails to stdout (local dev); `memory` is the test suite's; both are refused in production. |

> Billing note: the Polar organization must have **allow multiple subscriptions per customer** enabled
> (Organization settings, or `PATCH /v1/organizations/:id` with `subscription_settings.allow_multiple_subscriptions: true`),
> otherwise a customer's second vault upgrade is rejected at checkout.

Billing needs no manual cleanup, and in particular none after a vault is deleted.
`DELETE /api/orgs/:orgId` asks the provider to cancel at the **end of the current
period** *before* it deletes anything: if the provider refuses, the vault is kept
and the route answers `502 subscription_cancel_failed`. The `subscriptions` row
then outlives the vault as a **tombstone** (migration 024 dropped the cascade
from `organization` and added `deleted_at` / `org_name` / `owner_user_id`), so a
late `subscription.*` webhook is stored and acknowledged instead of failing on a
foreign key and being retried by the provider forever. Webhooks resolve their row
by provider subscription id first, which is also what makes a transferred
subscription land on the vault that now holds it. Tombstones are what the owner
sees under "From deleted vaults", and `GET /api/billing/mine` re-reads stale
active rows from the provider, so our Postgres and the provider converge on their
own — never edit `subscriptions` by hand to fix a mismatch.

See `app/apps/server/.env.example` for the same list with inline comments.

### Secrets from files

Any secret setting can be read from a file instead: set `NAME_FILE` to the
file's path and leave `NAME` unset. This is how Docker and Compose secrets,
Swarm secrets and Kubernetes secret volumes hand values to a container, and it
keeps them out of `docker inspect` and the compose file.

```yaml
services:
  server:
    environment:
      JWT_SECRET_FILE: /run/secrets/baalda_jwt_secret
    secrets:
      - baalda_jwt_secret

secrets:
  baalda_jwt_secret:
    file: ./secrets/jwt_secret
```

It works for `DATABASE_URL`, `JWT_SECRET`, `ACCOUNT_KEY_PEPPER`,
`VAULT_MASTER_KEY`, `VAULT_MASTER_KEY_PREVIOUS`, `KEY_RECOVERY_ADMIN_TOKEN`,
`BAALDA_ADMIN_TOKEN`, `SMTP_URL`, `RESEND_API_KEY`, `REDIS_URL`,
`OPENAI_API_KEY`, `POLAR_ACCESS_TOKEN`, `POLAR_WEBHOOK_SECRET`,
`GOOGLE_CLIENT_SECRET`, `MICROSOFT_CLIENT_SECRET`, `S3_ACCESS_KEY_ID` and
`S3_SECRET_ACCESS_KEY`.

- A newline at the end of the file is dropped (`echo secret > file` adds one).
- The server runs as the image's `node` user (uid 1000), so the file must be
  readable by it (for example `chmod 444`, or owned by uid 1000).
- The server refuses to start if the file can't be read or is empty, or if
  `NAME` is also set to a different value. The same value in both is fine.
- Moving a secret into a file doesn't change it: the server reads exactly the
  value it read before, so nobody is signed out.
- The bundled `deploy/compose` file passes `JWT_SECRET` from `.env`; to use a
  file there, replace that line with `JWT_SECRET_FILE` as above.

## Attachments storage

Images, PDFs and every other file dropped into a note are **attachments**. Their
bytes have to live somewhere, and there are two answers.

**Postgres (the default, and nothing to configure).** The bytes are a column of
the `blobs` table: one database, one backup, no bucket, no credentials. This is
the right choice for most self-hosts. Its ceiling is `MAX_BLOB_BYTES` (25 MB per
file) and that number is a **heap bound**, not a policy — `node-postgres` has no
binary parameter protocol, so an N-byte attachment costs roughly 3.7N of this
process's memory at peak. Raising it without raising the container's memory is
how you get an OOM under two concurrent uploads.

**S3-compatible object storage (`BLOB_STORAGE=s3`).** AWS S3, Cloudflare R2,
MinIO, or anything else that speaks the same API. Clients upload and download
**straight to the bucket** through short-lived presigned URLs, so a 500 MB video
never passes through this server: the request it handles is a few hundred bytes
of JSON. Files over `S3_MULTIPART_THRESHOLD_BYTES` (100 MB) upload as presigned
multipart, so a failure costs one part rather than the whole transfer, and an
interrupted upload goes on with the parts still missing. The bucket has to let
the server list the parts of an upload (`s3:ListMultipartUploadParts`); without
that, large files still upload but start again after an interruption.

The provider is recorded on **every blob row at upload time**, never read from
the environment at download time. Switching `BLOB_STORAGE` back to `postgres`
therefore leaves everything written while S3 was on fully readable; it only
changes where the NEXT attachment goes. (Moving existing bytes between the two
is a separate migration script, and is not part of this release.)

### Turning S3 on

Create the bucket first — the server never creates one — then set:

```bash
BLOB_STORAGE=s3
S3_BUCKET=your-bucket
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
```

plus the endpoint bits for your provider:

| Provider | Settings |
|---|---|
| **AWS S3** | Leave `S3_ENDPOINT` unset; set `S3_REGION` to the bucket's real region. |
| **Cloudflare R2** | `S3_REGION=auto`, `S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com` |
| **MinIO** | `S3_ENDPOINT=https://your-minio-host`, `S3_FORCE_PATH_STYLE=true` |

Two deployments (staging and production, say) can share one bucket by giving
each a different `S3_KEY_PREFIX` — set `S3_KEY_PREFIX=staging` on the staging
server and leave it empty in production, and neither one's keys can land on the
other's.

The server **fails closed**: `BLOB_STORAGE=s3` with any of the three required
vars missing is a fatal startup error naming what is absent, not a silent
fallback to storing bytes in the database.

The Compose bundle keeps MinIO in a separate, explicitly included file.
Plain `docker compose up -d` uses PostgreSQL and needs no MinIO credentials.
For MinIO, set `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD` in `.env`, then run
from `deploy/compose`:

```bash
docker compose -f docker-compose.yml -f docker-compose.minio.yml up -d minio
docker compose -f docker-compose.yml -f docker-compose.minio.yml exec minio sh -c 'mc alias set local http://localhost:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" && mc mb --ignore-existing local/baalda'
```

This starts the object store only. Follow the
[Compose MinIO setup guide](../deploy/compose/README.md#optional-minio-storage)
to configure the server's `BLOB_STORAGE` and `S3_*` settings, publish a
client-reachable endpoint, and restart with both Compose files. Upload URLs
must be reachable by clients even if downloads are proxied by the server.

### Bucket CORS

Only needed if a **browser context** uploads directly — a webview fallback, or a
future web client. The desktop app's own transport is a native HTTP client and
sends no `Origin`, so a bucket with no CORS config works fine for it.

```json
[
  {
    "AllowedOrigins": ["tauri://localhost", "http://tauri.localhost", "https://your-app-origin"],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["content-type", "content-length", "content-md5"],
    "ExposeHeaders": ["etag"],
    "MaxAgeSeconds": 3000
  }
]
```

`ExposeHeaders: ["etag"]` is not optional for multipart: the client has to read
each part's `ETag` to complete the upload, and a browser hides it otherwise.

### Troubleshooting

| Symptom | Cause |
|---|---|
| `getaddrinfo ENOTFOUND your-bucket.your-host` | Path-style addressing is off. Set `S3_FORCE_PATH_STYLE=true` (MinIO and most self-hosted gateways). |
| Every upload 403s with `SignatureDoesNotMatch`, immediately | Clock skew. Presigned URLs are signed against **this server's** clock; more than ~15 minutes from the bucket's and every signature is rejected. Run NTP. |
| Every upload 403s, and the URL contains `x-amz-checksum-sha256` | You set `S3_CHECKSUM_MODE=sha256` against a non-AWS endpoint. R2 implements only `Content-MD5`. Use `auto` (the default) or `md5`. |
| Uploads fail with `InvalidRequest` / an XML checksum error on an older MinIO | Update MinIO, or check you have not overridden the client's checksum settings — the server already sets `WHEN_REQUIRED` on both sides, which is what older gateways need. |
| Downloads 404 in a browser but work in the app | The signed `S3_ENDPOINT` is an address only the server can reach (e.g. `http://minio:9000`). Use a client-reachable address, or set `S3_PROXY_DOWNLOADS=1`. |
| A blob answers **503 `storage_unavailable`** | The row says `s3` and this build has no bucket configured. Never a 404 on purpose: a 404 tells the desktop the file is gone and it re-uploads every byte. |
| Attachments upload but never appear for teammates | The upload finished but `complete` never ran, leaving the row `pending`. Pending rows are invisible by design and are swept after `BLOB_PENDING_TTL_MINUTES`. |

### Attachment garbage collection

Three sweeps run inside the server on one timer, each serialized across
instances by a Postgres advisory lock. Two are always on and need no
configuration:

- **Abandoned uploads.** A `blobs` row is created at `intent`, before any byte
  moves, and holds its content's dedupe slot. A client that quits mid-upload
  leaves it `pending`; after `BLOB_PENDING_TTL_MINUTES` the row and its object
  go.
- **The deletion queue.** Deleting a vault, deleting an organization, or calling
  `DELETE /api/blobs/:id` removes `blobs` rows — two of those through a database
  cascade that runs no application code at all. A trigger records the
  provider and key of every non-Postgres row as it goes, and the sweep removes
  the objects. Nothing is lost if the bucket is briefly unreachable: the queue
  retries with exponential backoff and keeps a `last_error` for anything it
  eventually gives up on.

The third, **orphan collection**, is off unless you set `BLOB_GC_ENABLED=true`.
It deletes an attachment that no note references any more — the only sweep that
removes something a user made. It decides from a table derived from note text,
so it is wrapped in guards: a vault with no indexed notes is skipped entirely, a
vault whose references have never been built is rebuilt and re-asked rather than
swept, nothing younger than `BLOB_GC_ORPHAN_DAYS` is eligible, and no run
deletes more than `BLOB_GC_MAX_DELETES_PER_RUN`. Every deletion is logged:

```
[blob-gc] orphan removed: blob=<id> vault=<id> path=attachments/… size=…
```

Turn it on after a full re-index has run, and read those lines before the next
sweep six hours later.

### Moving existing attachments to S3

Flipping `BLOB_STORAGE=s3` only changes where NEW attachments go. Everything
already uploaded keeps `storage_provider = 'postgres'` and keeps being served
from the database — correct (a blob is always read through the provider recorded
on its row) and also why the database stays large.

`pnpm run blobs:migrate` moves them. It is **never automatic** and is not part
of a deploy: two phases, with you in between. Run it with the server's own
environment (it needs `DATABASE_URL` and the same `BLOB_STORAGE=s3` bucket
configuration; inside the container it is `node dist/scripts/migrate-blobs.js`).

```bash
# 1. See what would move. Changes nothing.
pnpm run blobs:migrate -- --copy --dry-run

# 2. Write the objects. Re-hashes every blob's bytes and refuses to move any row
#    whose content disagrees with its recorded sha256; verifies each object with
#    a HEAD; records `storage_key` ONLY — the provider stays `postgres`, so this
#    phase does not change how a single byte is read and is undone by clearing
#    the column.
pnpm run blobs:migrate -- --copy

# 3. Confirm downloads still work (they are still coming from the database).

# 4. Flip the verified rows and release their bytes. Re-checks that each object
#    is still there at the right size first, because after this the database
#    copy is gone.
pnpm run blobs:migrate -- --cutover
```

Flags: `--dry-run`, `--vault <id>` (one note collection), `--batch <n>` (rows
per page, default 50), `--limit <n>`, `--sleep-ms <n>` (pause between rows, to
keep a live database responsive). Both phases are idempotent and re-runnable;
the process exits non-zero if any row failed or any hash mismatched, so you can
script them and stop on the first phase that did not go cleanly.

**Reclaiming the disk.** Nulling a `BYTEA` column does not shrink the database
file. Postgres marks the old row versions dead and reuses the space for future
inserts; to give it back to the filesystem you need either `VACUUM (FULL)
blobs` — which takes an `ACCESS EXCLUSIVE` lock, i.e. downtime proportional to
the table — or [`pg_repack`](https://reorg.github.io/pg_repack/), which does the
same online at the cost of an extension and roughly double the table's disk
while it runs. Neither is run for you.

### Rolling it out

Staging first, always. The check that matters is a real round trip: upload a
video larger than `MAX_BLOB_BYTES` (so it can only have gone direct to the
bucket) from a packaged app, confirm a second device downloads it, and watch the
server's RSS stay flat while it transfers.

## Sign in with Google or Microsoft

Both are optional and work the same way: set a provider's client id and secret
and the desktop shows **Continue with Google** / **Continue with Microsoft**
(on the sign-in card and on the `/oauth/login` page that AI tools use to
connect). Leave them unset and the buttons stay hidden. Email and password always
work.

**Google:** create an OAuth "Web application" client in the Google Cloud console
with the redirect URI `https://<your-server>/api/auth/callback/google`, then set
`GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.

**Microsoft (work or school, and personal accounts):**

1. In the Microsoft Entra admin center, go to **App registrations → New
   registration**. For "Supported account types", choose:
   - **This organizational directory only** to let only your own company's staff
     in. Then set `MICROSOFT_TENANT_ID` to your tenant id (the GUID on the app's
     Overview page).
   - **Any organizational directory and personal Microsoft accounts** to let
     anyone in. Leave `MICROSOFT_TENANT_ID` unset (`common`), or use
     `organizations` for work accounts only.
2. Add a **Web** platform with the redirect URI
   `https://<your-server>/api/auth/callback/microsoft` (and
   `http://localhost:3010/api/auth/callback/microsoft` for local development).
3. Under **Certificates & secrets**, create a client secret. Microsoft secrets
   expire (at most 24 months): put the date in your calendar, because sign-in
   stops working the day it lapses.
4. Under **Token configuration → Add optional claim → ID**, add `email`,
   `xms_edov` and `acct`.
5. Set `MICROSOFT_CLIENT_ID` (the "Application (client) ID") and
   `MICROSOFT_CLIENT_SECRET`, then restart the server.

Baalda asks Microsoft only for the person's name, email and profile photo
(`openid profile email User.Read`), which users can normally approve themselves.
If your company only lets admins approve apps, an admin grants it once for
everyone. An app open to other companies should complete Microsoft's
**publisher verification**: without it, many companies' users see "unverified"
or can't approve it at all.

**Joining an existing account.** Someone who already has a Baalda account (a
password or Google) and signs in with Microsoft under the same email lands in
that same account only when Microsoft vouches for the address: the `xms_edov`
claim from step 4, or, on a server limited to your company, any member of that
company. Otherwise sign-in is refused with "This email already has a Baalda
account". A Microsoft account in someone else's organization could carry any
address, so it must never be allowed to take over an account. New people simply
get an account.

**ChatGPT:** OpenAI gives sign-in clients to approved apps only. Ask for one on
their [client ID page](https://developers.openai.com/siwc/request-client-id), and
register the redirect URI `https://<your-server>/api/auth/callback/chatgpt`. Then
set `CHATGPT_CLIENT_ID`, and `CHATGPT_CLIENT_SECRET` if OpenAI gave you a secret.
Baalda asks only for the person's name and email, never their conversations.
Someone whose email OpenAI has not confirmed can't sign in this way; a confirmed
one lands in the Baalda account that already has that email, or gets a new one.

**Only Google or Microsoft for new people:** set `DISABLE_PASSWORD_SIGNUP=true`.
The app then hides **Sign up**, and invitations are accepted through the
buttons. Existing passwords keep working (sign-in, **Forgot password?**, and the
Baalda password that unlocks vaults on a new computer), and
`pnpm run set-password` still works for an administrator.
If the point is "only my company's people", also set `MICROSOFT_TENANT_ID` to
your tenant id. Left on `common`, a Microsoft account from any organization
can still create a NEW account (with an address Microsoft didn't vouch for), and
an invitation is accepted by whoever signs in with the invited address.

### Only your company's people

Set `SIGNUP_EMAIL_DOMAINS` to your email domains, comma-separated:

```
SIGNUP_EMAIL_DOMAINS=example.com,example.org
```

From then on only addresses at those domains can create an account, whichever
way they sign up: password, Google or Microsoft. The match is exact, so list
every domain your people use (`example.com` does not cover
`eu.example.com`). Accounts that already exist keep signing in, and the app
shows the allowed domains under **Sign up**. Someone you invite from another
domain can join only with an account they already have here. A value that is
not a list of domains stops the server at start, so a typo never opens or
closes sign-up by accident.

## Outbound email (password reset, invitations)

Email is opt-in, on the same pattern as Google sign-in: leave it unconfigured
and the server never tries to send anything — the desktop hides "Forgot
password?", `POST /api/auth/request-password-reset` answers 400, and Members
offers **Copy link** on each invitation so an admin can paste it into chat.
Configure `EMAIL_FROM` plus either `SMTP_URL` or `RESEND_API_KEY` and three
things switch on together:

- **Password reset** — "Forgot password?" in the app (and on `/oauth/login`)
  emails a single-use link, valid for one hour, to `<BETTER_AUTH_URL>/reset-password`,
  a page this server renders itself; setting the password there bounces back
  into the app's sign-in card. Setting a new password signs out every other
  session. The request reports what happened — sent, no account for that
  address on this server, or the provider's error — rather than a neutral
  "check your inbox" (sign-up already reveals whether an address is taken, so
  the neutral answer protected nothing and hid wrong-server mistakes).
  An account created through Google or Microsoft has no password; the same flow lets it set one.
- **Sign-up verification** — a confirmation email on sign-up, recorded when the
  link is clicked; the confirmation page bounces back into the app, which shows
  the verified state under Account settings → Email without a reload (and offers
  a resend). It does not gate sign-in yet (accounts created before this shipped
  were never verified, and locking them out would be worse than the problem it
  solves).
- **Invitation emails** — inviting a teammate emails them a link to
  `<BETTER_AUTH_URL>/invite/<id>`, which opens the desktop app on that
  invitation: sign in (or sign up) with the invited address and they land in the
  vault. Members says "Invitation emailed" only once the provider accepted the
  message; if it refused, the reason is shown with the link to share instead.
  Inviting an address that is already pending re-sends. A teammate who was
  invited by email but joins with the vault's **join code** ends up in the same
  state — the invited role, invitation marked accepted.
- **Bug reports** — set `BUG_REPORT_EMAIL` to the inbox that should receive
  them, and the desktop shows a bug icon beside the account name in the sidebar.
  Signed-in people describe the problem and, optionally, attach app details
  (version, OS, server, vault, sync status); the email's Reply-To is the
  reporter. Limited to 5 reports per account per hour. Unset, the icon is
  hidden — reports from your users never go anywhere you did not choose.

Links are built from `BETTER_AUTH_URL`, so it must be the address people can
reach from outside. A half-configured setup (a transport without `EMAIL_FROM`,
or the other way round) is a startup error on purpose: offering reset links
that never arrive is worse than offering none.

**No email and someone is locked out?** From the server's shell, with the
server's environment (`DATABASE_URL`):

```bash
cd app/apps/server
pnpm run set-password -- someone@example.com                # prints a generated password
pnpm run set-password -- someone@example.com --password '…'  # or set a chosen one
```

It writes a fresh argon2id hash (creating the credential for a Google-only
account) and revokes the account's live sessions. In Docker, run the compiled
copy inside the container: `docker exec -it <container> node dist/scripts/set-password.js someone@example.com`.

## Messages to users

Your server can show its users a popup, banner or toast in the desktop app, with no app release:
set `BAALDA_ADMIN_TOKEN` (at least 32 random characters) and create messages with
`pnpm messages` from `app/apps/server`. Unset, the feature is off. See
[MESSAGES.md](MESSAGES.md) for the message format and examples.

## Point the desktop app at your server

An account belongs to **one server**. A teammate who signs up on the managed
instance by mistake gets an account and a vault there, and nobody notices until
you cannot see them in Members — so the sign-in card always names the server it
is about to post to.

**On first run**, the sign-in card opens on the managed service, with **Use a
self-hosted server** at the bottom. That step asks for the address and checks
`GET <url>/health` before it goes any further, so a typo is one inline sentence
instead of a `Load failed` three screens later. The card then names your server,
with a **Change** link back.

**Later**, or on a device already signed in somewhere else: **Account settings →
Connection**. Same health check, same rules. Changing the server is a de-facto
sign-out — sessions are stored per server in the OS keychain — so the app lands
on that server's session, or signed out if it has none.

**Send one link instead of dictating a URL.** Your server serves

```
https://<your-server>/open/connect
```

which is clickable in chat (a bare `baalda://` scheme is not) and bounces into
the app, where it asks the person to confirm before connecting. Nothing is
applied without that click: the link decides where a password gets posted, so it
is treated as untrusted input. Behind a reverse proxy with a path prefix, send
`https://<your-server>/<prefix>/open/connect` and have the proxy set
`X-Forwarded-Prefix` — that header is the only way the server can learn the
prefix, since a prefix left on the forwarded path does not match the route.

The page derives the address from the incoming request, honouring
`X-Forwarded-Proto` and `X-Forwarded-Host`, and falls back to `BETTER_AUTH_URL`
— so set that correctly (see the table above) if your proxy does not forward a
usable `Host`.

> **URLs accepted:** a bare host gets `https://` (never http, which would send
> credentials in the clear); an explicit `http://` is honoured for a LAN or
> localhost server; a path prefix is kept. **Packaged builds can only reach
> plain `http://` on `localhost` / `127.0.0.1`** — the webview's
> `connect-src` allows all `https:` but only loopback for `http:`, so a LAN
> server at `http://192.168.x.x:3010` needs TLS or an SSH tunnel.

## Keep the server current

The desktop app updates itself; your server does not. When the app needs something your server
does not offer yet, it shows a persistent notice at the bottom of the sidebar saying your backend is
behind. Sync keeps working on the older path where one exists, but some features stay off.

To clear it, update the server: redeploy your Railway project from the latest release, or pull the
latest image (with the Compose bundle, `docker compose pull && docker compose up -d`; when you
build from source, `git pull` and add `-f docker-compose.build.yml ... --build`). Migrations run before the server starts. The notice disappears on the app's next check (within ten minutes, or at once after
a restart or reconnect).

The app decides from `GET /health`, which lists what the server supports:

```
curl https://<your-server>/health
{"ok":true,"version":"…","minDesktopVersion":null,"features":["notes-with-state","bootstrap-only","files-with-bytes"]}
```

A server that answers without `features` predates the list and counts as behind. A server the app
cannot reach is never reported as behind.

## Backups

Everyone's synced notes live in Postgres, and with `BLOB_STORAGE=s3` attachments live in the
bucket. Desktops keep their own copies, but the server is the only place a teammate's work meets
yours, so back up both.

**Postgres.** Take a logical dump at least daily and keep several days of them, stored somewhere
other than the database host:

```bash
# Custom format: compressed, and pg_restore can pick tables or run in parallel.
pg_dump --format=custom --no-owner --file "baalda-$(date +%F).dump" "$DATABASE_URL"
```

Run it from cron, a scheduled job on your platform, or your provider's managed backups if it has
them (point-in-time recovery is better still). Encrypt the dumps at rest; they hold every note.
Keep the dump tool's major version at or above the server's.

**Restore drill.** A backup you have never restored is a guess. At least once a quarter, restore
the latest dump into a scratch database and start a server against it:

```bash
createdb baalda_restore_test
pg_restore --no-owner --dbname baalda_restore_test baalda-2026-01-01.dump
DATABASE_URL=postgres://…/baalda_restore_test node dist/db/migrate.js   # should apply nothing new
```

Then open `GET /health` and sign in with a test account. Write down how long it took; that is your
recovery time.

**Bucket.** Turn on object versioning (or your provider's equivalent) for the attachments bucket,
with a lifecycle rule that expires old versions after a few weeks. Blob keys are content hashes,
so objects are never overwritten in place; versioning protects against an accidental delete or a
compromised key. Back up the bucket and the database close together in time, so a restore pairs
rows with the bytes they name.

**Secrets.** Store `JWT_SECRET` and any provider keys in a password manager or secret store
separate from the backups. A restored database is useless without the `JWT_SECRET` it was used with.

## Hardening

- **TLS is required.** Serve the server only over HTTPS (and `wss://` for sync). Put it behind a
  reverse proxy or platform edge that terminates TLS, and redirect or refuse plain HTTP. Session
  tokens and note content travel on every request.
- **The proxy names the caller.** The per-address limits on sign-in, sign-up and join codes read
  `X-Real-IP` (else the last `X-Forwarded-For` entry). Have your proxy SET `X-Real-IP` to the
  client's address, replacing any value the client sent (nginx: `proxy_set_header X-Real-IP
  $remote_addr;`, Caddy: `header_up X-Real-IP {remote_host}`), and never expose port 3010 directly:
  otherwise a caller can name any address, skip those limits, or lock out someone else's.
- **A strong `JWT_SECRET`.** At least 32 random bytes (`openssl rand -base64 48`), never the
  `.env.example` value, never committed. It signs sync tokens and Better Auth state. Rotating it
  signs everyone out and invalidates outstanding sync tokens, so rotate on a schedule you choose and
  at once if it may have leaked; desktops sign in again and resume.
- **Postgres is not public.** Bind it to a private network or `localhost` only. If you must reach
  it from outside, use an SSH tunnel or your provider's private networking, require TLS, and use a
  strong, unique password. Give one-off reporting tools a read-only role.
- **`CORS_ORIGINS`.** The desktop app needs no CORS entry. Set it only if a browser-based tool of
  your own calls the API, and list exact origins; never `*`.
- **Firewall.** Expose only the HTTP port (3010 by default, or 443 on your proxy). Keep 3011 private
  unless you deliberately publish it, and close everything else.
- **Accounts with access.** Turn on two-factor authentication for the hosting provider, DNS,
  source repository and email provider accounts that can change the server, and keep a list of
  who has access.
- **Optional:** set `SECURITY_CONTACT` (for example `mailto:security@example.com`) to publish
  `/.well-known/security.txt` for your instance.

## Upgrades and rollback

1. Read the release notes and check for new migrations in `app/apps/server/migrations/`.
2. Take a fresh backup (see above) right before upgrading.
3. Deploy. Migrations run before the new server starts, and a failing migration stops the start.
   On a platform with a pre-deploy step (Railway) the old server keeps serving meanwhile; with
   plain Docker, keep the previous image tag at hand (the Compose bundle's `BAALDA_VERSION`).
4. Check `GET /health` reports the new `version`, then open a vault on a desktop and make an edit.

Migrations only move forward; there are no down migrations. To roll back the code, redeploy the
previous image: it keeps working as long as the new migrations only added things, which is the
usual case. If a release changed data in a way the old code cannot read, restore the backup from
step 2 instead. Edits made since the backup survive on the desktops that made them and sync up
again when they reconnect.

Update promptly when a release fixes a security issue; see `SECURITY.md`.

## Log retention

The server logs to stdout. Note text is never logged, and the metrics lines (`[sync-metrics]`,
`[checkpoint]`) carry only ids and counts, but other lines can include user ids, emails, IP
addresses and paths, so treat logs as personal data:

- Keep them only as long as you need them to debug and investigate incidents; 14–30 days is a
  common choice. Set that as your log platform's retention, or rotate with Docker's `json-file`
  driver (`--log-opt max-size=50m --log-opt max-file=5`).
- Restrict who can read them, as you would the database.
- If you ship logs to a third-party service, list it wherever you tell your users who handles
  their data.

## Scaling & high availability (spec 05)

The default single-instance deploy scales to hundreds of concurrent users:
the cost of one edit is proportional to the number of people live in *that
vault* (a team), not your total user count, and the vault channel is a
stateless relay so server memory is bounded by docs being *edited*, not docs
that exist.

To go beyond one instance — for thousands of concurrent users, redundancy, or
zero-downtime **rolling deploys** — run several instances behind a load
balancer and set **`REDIS_URL`** on all of them:

- The **vault replication channel** fans out via Redis pub/sub, so a client can
  connect to any instance and still receive every authorized doc's updates.
- The **Hocuspocus editing path** uses the Redis extension, so the *same* doc
  edited live on two instances stays consistent.

No sticky sessions are required for the vault channel (it's a stateless relay);
the editing path is made instance-agnostic by the Redis extension. Clients
reconnect with jittered backoff, so a rolling deploy doesn't stampede.

A managed Redis (Railway Redis, Upstash, ElastiCache, …) works; point every
instance at the same `REDIS_URL`. For local multi-instance testing, the server
compose file ships an optional Redis under the `ha` profile:

```bash
cd app/apps/server
docker compose --profile ha up -d redis   # host port 6389
REDIS_URL=redis://localhost:6389 pnpm run dev
```

Self-hosters who run a single instance need none of this — leave `REDIS_URL`
unset and the server behaves exactly as before (Postgres only).

### Self-hosted plan limits

Set `BAALDA_DEPLOYMENT=self-hosted` (as in `.env.example`) so no plan limit applies, even
if you configure billing later. The setting defaults to `cloud` when omitted: with billing
on, Free vaults then have a 20,000-note sync cap on the per-vault model and the
`ABUSE_MAX_NOTES` ceiling on the Team model. MCP (AI access) is included on every plan.
