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

## Prisma is pinned to exactly 7.10.1

`prisma`, `@prisma/client` and `@prisma/adapter-pg` are pinned to `7.10.1` (no `^` range). On npm, the `latest` tag for the `prisma` CLI pointed to a release candidate of the next major version (8.0.0-rc), so an unpinned install mixed a pre-release CLI with the 7.x client; the CLI generates the client's code, so the two must match. Prisma 7 talks to PostgreSQL through the `@prisma/adapter-pg` driver adapter, which uses the `pg` package.

`npm audit` reports 0 vulnerabilities for both `backend/` and `frontend/`. `npm audit fix --force` is not used: it can change major versions without review.

## TypeScript

The project uses TypeScript 7.0.2 (the native compiler). `backend/tsconfig.json` uses `module`/`moduleResolution: nodenext` with `"type": "module"` in `package.json`, so relative imports in source files must end in `.js`. Development scripts run through `tsx`.

## Queue dashboard

| Package | Version | Why |
|---|---|---|
| `@bull-board/api` | 9.10.4 (exact) | Bull Board core; its `BullMQAdapter` reads the existing BullMQ 6 queues and has a read-only mode. Its `bull` peer is optional and not installed |
| `@bull-board/express` | 9.10.4 (exact) | Mounts the dashboard as an Express 5 router behind the API's session and admin checks. Brings `@bull-board/ui` (prebuilt UI) and `ejs` (page template) |

9.10.5 was published three days before installation, so the previous release (20 days old) was pinned. `npm audit` after installing: 0 vulnerabilities. The UI page uses only external scripts plus a JSON config block, so the API's default Helmet CSP did not need to be relaxed.

**Dashboard:** `/api/admin/queues` on the API (also through the frontend dev proxy: `http://localhost:5173/api/admin/queues`). Signed-in users listed in `ADMIN_EMAILS` only (others get 403; signed-out browsers are redirected to the login page), read-only: every method other than GET/HEAD is refused with 405 before Bull Board sees it, and the queues are also registered in Bull Board's own read-only mode.
