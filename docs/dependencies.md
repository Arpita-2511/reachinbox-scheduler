# Runtime and dependency notes

## Runtime requirements

| Tool | Version used | Notes |
|---|---|---|
| Node.js | 22.18.0 | Prisma 7.10.1 requires `^20.19 \|\| ^22.12 \|\| >=24.0` |
| npm | 10.9.3 | |
| Docker Desktop | 29.8.1 (Compose v5) | Give Docker at least 4 GB of memory (Elasticsearch heap is capped at 512 MB) |

## Infrastructure images (`docker-compose.yml`)

| Service | Image | Host port | Why this version |
|---|---|---|---|
| PostgreSQL | `postgres:17.11-alpine` | 5433 | Current 17.x patch. Port 5433 because a local PostgreSQL 18 service already uses 5432 |
| Redis | `redis:7.4.11-alpine` | 6380 | Stable line supported by BullMQ. Runs with `appendonly yes` and `maxmemory-policy noeviction` |
| Elasticsearch | `elasticsearch:9.5.5` | 9200 | Same major/minor as the installed `@elastic/elasticsearch` 9.5 client |

All images are pinned to exact tags so every machine runs the same versions.

## Prisma version mismatch (found in Phase 0)

**Observed:** `@prisma/client` 7.10.1 was installed together with the `prisma` CLI **8.0.0-rc.27**.

**Cause:** on the npm registry the `latest` tag for `prisma` points to the release candidate `8.0.0-rc.27`, while `7.10.1` is tagged `prev`. A plain `npm install -D prisma` therefore installed a pre-release on a different major version than the client.

**Why it matters:** the CLI generates code for the client, and the two must have the same version. A release candidate is not suitable for an assignment that must install reliably.

**Decision:** pin `prisma`, `@prisma/client` and `@prisma/adapter-pg` to exactly `7.10.1` (no `^` range). Prisma 7 talks to PostgreSQL through the `@prisma/adapter-pg` driver adapter, which uses the already-installed `pg` package.

## npm audit (before alignment)

13 vulnerabilities (8 high, 5 moderate). Every one is a transitive dependency of the `prisma@8.0.0-rc.27` CLI:

| Package | Severity | Pulled in by |
|---|---|---|
| `prisma` (8.0.0-rc.27) | high | direct dev dependency |
| `@prisma/composer`, `@prisma/composer-cli`, `alchemy`, `@prisma/dev` | high | prisma 8 RC tooling |
| `hono`, `@hono/node-server` | high | `@prisma/dev` |
| `lodash` | high | `chevrotain` → `@mrleebo/prisma-ast` |
| `chevrotain`, `@chevrotain/*`, `@mrleebo/prisma-ast` | moderate | `@prisma/dev` |
| `valibot` | moderate | prisma 8 RC tooling |

None of them come from runtime packages that the API or worker would load.

**Trial (scratch copy of `package.json`/`package-lock.json`, lockfile-only, no install scripts):** after pinning `prisma`, `@prisma/client` and `@prisma/adapter-pg` to 7.10.1, `npm audit` reported **0 vulnerabilities**. This must be confirmed on the real project after the alignment commands are run.

`npm audit fix --force` is intentionally **not** used: it can change major versions without review.

## TypeScript

The project uses TypeScript 7.0.2 (the native compiler). `backend/tsconfig.json` uses `module`/`moduleResolution: nodenext` with `"type": "module"` in `package.json`, so relative imports in source files must end in `.js`. Development scripts run through `tsx`.

## Queue dashboard (Phase 7)

| Package | Version | Why |
|---|---|---|
| `@bull-board/api` | 9.10.4 (exact) | Bull Board core; its `BullMQAdapter` reads the existing BullMQ 6 queues and has a read-only mode. Its `bull` peer is optional and not installed |
| `@bull-board/express` | 9.10.4 (exact) | Mounts the dashboard as an Express 5 router behind the API's session and admin checks. Brings `@bull-board/ui` (prebuilt UI) and `ejs` (page template) |

9.10.5 was published three days before installation, so the previous release (20 days old) was pinned. `npm audit` after installing: 0 vulnerabilities. The UI page uses only external scripts plus a JSON config block, so the API's default Helmet CSP did not need to be relaxed.

**Dashboard:** `/api/admin/queues` on the API (also through the frontend dev proxy: `http://localhost:5173/api/admin/queues`). Signed-in users listed in `ADMIN_EMAILS` only (others get 403; signed-out browsers are redirected to the login page), read-only: every method other than GET/HEAD is refused with 405 before Bull Board sees it, and the queues are also registered in Bull Board's own read-only mode.
