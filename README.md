# ReachInbox Scheduler

A full-stack email scheduler: schedule batches of emails for a future time, send them through Ethereal SMTP with per-sender pacing and hourly limits, survive restarts without losing or duplicating emails, alert Slack when a sender hits its limit, search everything through Elasticsearch, and watch the queues live in Bull Board.

| Area | Stack |
|---|---|
| Backend | TypeScript, Express 5, BullMQ 6 on Redis 7.4, PostgreSQL 17 via Prisma 7, Nodemailer (Ethereal SMTP) |
| Frontend | React 19, TypeScript, Tailwind CSS 4, Vite 8 |
| Integrations | Google OAuth (Passport), Slack OAuth v2 (`chat.postMessage` + incoming webhook), Elasticsearch 9.5, Bull Board 9 |
| Infrastructure | Docker Compose (PostgreSQL, Redis with AOF, Elasticsearch), ngrok for the Slack HTTPS callback |

Contents: [Quick start](#quick-start-windows) · [Configuration](#configuration) · [Architecture](#architecture) · [Features](#features) · [Assumptions and limitations](#assumptions-trade-offs-and-known-limitations) · [Tests](#tests) · [Demo](#demo-plan-5-minutes)

More detail: [docs/delivery-guarantees.md](docs/delivery-guarantees.md) (lifecycle, recovery, rate limiting), [docs/schema.md](docs/schema.md) (database), [docs/dependencies.md](docs/dependencies.md) (versions), [docs/assignment/requirements.md](docs/assignment/requirements.md) (requirement IDs).

---

## Quick start (Windows)

Commands are for **PowerShell** on Windows 11. On macOS/Linux use `cp` instead of `Copy-Item`; everything else is the same.

### 1. Prerequisites

| Tool | Version | Notes |
|---|---|---|
| Node.js | 22.12 or newer (developed on 22.18) | `node --version` |
| npm | 10 | Comes with Node |
| Docker Desktop | Recent, with Compose v2 | Give Docker **at least 4 GB** of memory (Elasticsearch) |
| ngrok | v3, free account with a static domain | Only for Slack, which requires an HTTPS redirect URL |
| Accounts | Google Cloud project, Slack workspace + Slack app | Ethereal needs no sign-up |

### 2. Environment file

```powershell
Copy-Item .env.example .env
```

Edit `.env` (it is git-ignored; never commit it):

1. Set `POSTGRES_PASSWORD`, and the same password inside `DATABASE_URL` and `TEST_DATABASE_URL`.
2. Generate `SESSION_SECRET` and `ENCRYPTION_KEY` (run twice, one value each):
   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```
3. Put your Google login email in `ADMIN_EMAILS` (gives you the queue dashboard).
4. Google and Slack values: see steps 6 and 8. Every variable is listed under [Configuration](#configuration).

### 3. Start PostgreSQL, Redis and Elasticsearch

```powershell
docker compose up -d
docker compose ps        # wait until all three are "healthy" (Elasticsearch takes about a minute)
```

Ports are bound to `127.0.0.1` only: PostgreSQL **5433**, Redis **6380**, Elasticsearch **9200** (5433 avoids a local PostgreSQL on 5432). The first start also creates the `reachinbox_test` database used by the automated tests.

### 4. Backend

```powershell
cd backend
npm install              # also generates the Prisma client
npm run db:migrate       # applies the migrations
npm run check:infra      # optional: confirms PostgreSQL, Redis and Elasticsearch are reachable
```

### 5. Run the API and the worker (two terminals)

```powershell
cd backend; npm run dev:api       # http://localhost:4000  (GET /api/health)
cd backend; npm run dev:worker    # sends emails, Slack alerts, search indexing, recovery loops
```

The API only accepts requests and stores them; the **worker** does all sending. Both must run. Production-style: `npm run build`, then `npm run start:api` and `npm run start:worker`.

### 6. Google OAuth

In Google Cloud Console → *APIs & Services* → *Credentials* → *Create OAuth client ID* (type **Web application**):

- **Authorized redirect URI:** `http://localhost:5173/api/auth/google/callback` (through the frontend's dev proxy). To test the API alone you may add `http://localhost:4000/api/auth/google/callback` instead.
- Copy the client ID and secret into `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`; set `GOOGLE_CALLBACK_URL` to the exact redirect URI you registered.
- While the consent screen is in *Testing* mode, add your Google account as a test user.

Only Google accounts with a verified email can sign in. Restart the API after changing these values.

### 7. Frontend

```powershell
cd frontend
npm install
npm run dev              # http://localhost:5173
```

Vite proxies `/api` to the API on port 4000, so the browser uses one origin (`APP_ORIGIN=http://localhost:5173`) and the session cookie and CSRF origin check work unchanged. Open http://localhost:5173 and **Login with Google**.

### 8. Ethereal sender(s)

Sign in once with Google (this creates your user), then create a sender for that account:

```powershell
cd backend
npm run sender:ethereal -- --email you@gmail.com --name "Sales Sender"
```

- With `ETHEREAL_USER`/`ETHEREAL_PASS` empty, the script creates a throwaway Ethereal account; run it again with another `--name` for **multiple senders** (each gets its own address, limits and pacing).
- The SMTP password is verified, then stored **encrypted** (AES-256-GCM with `ENCRYPTION_KEY`) and never printed.
- Ethereal never delivers mail: every sent email gets a preview link, shown in the Sent view and on the email's detail page.

### 9. Slack (optional, but needed for rate-limit alerts)

1. Start a tunnel to the API with your ngrok static domain:
   ```powershell
   ngrok http --url=https://<your-domain>.ngrok-free.app 4000
   ```
2. At [api.slack.com/apps](https://api.slack.com/apps) → your app:
   - *OAuth & Permissions* → **Redirect URL**: `https://<your-domain>.ngrok-free.app/api/slack/callback`
   - *OAuth & Permissions* → **Bot Token Scopes**: `chat:write`, `incoming-webhook`
   - *Incoming Webhooks*: **On**
3. In `.env`: `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` (from *Basic Information*) and `SLACK_REDIRECT_URL` = the redirect URL above, exactly. `SLACK_SIGNING_SECRET` is not used.
4. Restart the API, then in the app open the user menu (top of the sidebar) → **Connect Slack**, approve, and pick a channel. ngrok's free plan may show a "Visit Site" page on the way back; continue.
5. User menu → **Send test message** checks the connection.

If the ngrok domain changes, update both the Slack app and `SLACK_REDIRECT_URL`.

### 10. Queue dashboard

Bull Board: **http://localhost:5173/api/admin/queues** (or http://localhost:4000/api/admin/queues). Only signed-in users listed in `ADMIN_EMAILS` can open it (others get 403; signed-out browsers go to the login page), and it is **read-only**.

### 11. Search index

The worker creates and maintains the Elasticsearch index automatically. To rebuild it from PostgreSQL at any time (safe while everything runs):

```powershell
cd backend; npm run search:reindex
```

---

## Configuration

All configuration comes from the root `.env` (template: [`.env.example`](.env.example)), validated at startup; an invalid value stops the process with a message naming the variable. Never commit real values.

| Group | Variables | Notes |
|---|---|---|
| Runtime | `NODE_ENV`, `LOG_LEVEL`, `API_PORT` (4000), `APP_ORIGIN` (http://localhost:5173) | `APP_ORIGIN` is used for CORS, the CSRF origin check and post-login redirects |
| Docker | `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_HOST_PORT`, `REDIS_HOST_PORT`, `ELASTICSEARCH_HOST_PORT` | Read by `docker-compose.yml` |
| Connections | `DATABASE_URL`, `REDIS_URL` (DB 0), `ELASTICSEARCH_URL`, `ELASTICSEARCH_INDEX` (alias, default `emails`), `SEARCH_SYNC_INTERVAL_MS` (2000) | |
| Tests only | `TEST_DATABASE_URL` (must end in `_test`), `TEST_REDIS_URL` (DB 15) | Tests refuse any other database |
| Security | `SESSION_SECRET`, `ENCRYPTION_KEY`, `ADMIN_EMAILS`, `DEV_LOGIN_ENABLED` | Keep `DEV_LOGIN_ENABLED=false` (a development-only shortcut; ignored in production) |
| Scheduling | `WORKER_CONCURRENCY` (5), `MIN_DELAY_BETWEEN_EMAILS_MS` (**2000**), `MAX_EMAILS_PER_HOUR_PER_SENDER` (50), `MAX_EMAILS_PER_HOUR` (0 = off), `RATE_LIMIT_WINDOW_MS` (3600000) | See [Rate limiting](#rate-limiting-and-pacing) |
| Delivery | `SEND_MAX_ATTEMPTS` (5), `SEND_BACKOFF_MS` (5000), `PROCESSING_LEASE_MS` (120000), `OUTBOX_POLL_MS` (2000), `RECONCILE_INTERVAL_MS` (300000) | See [docs/delivery-guarantees.md](docs/delivery-guarantees.md) |
| Ethereal | `ETHEREAL_USER`, `ETHEREAL_PASS` | Optional; empty = throwaway accounts |
| Google | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL` | All three or none |
| Slack | `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_REDIRECT_URL`, `PUBLIC_URL` (optional), `SLACK_SIGNING_SECRET` (unused) | All three required ones or none; redirect must be https and end in `/api/slack/callback` |

---

## Architecture

```mermaid
flowchart LR
  B["Browser<br/>React + Vite :5173"] -- "/api (proxy)" --> API["Express API :4000"]
  API -- "batch + emails + outbox<br/>(one transaction)" --> PG[(PostgreSQL<br/>source of truth)]
  API -- "delayed jobs" --> R[(Redis / BullMQ<br/>AOF persistence)]
  API -- "search" --> ES[(Elasticsearch)]
  API -- "Bull Board (admin, read-only)" --> R
  R -- "jobs due" --> W["Worker"]
  W -- "claim / status" --> PG
  W -- "slot reservation (Lua)" --> R
  W -- "SMTP" --> E["Ethereal"]
  W -- "rate-limit alert" --> S["Slack"]
  W -- "sync changed emails" --> ES
  G["Google OAuth"] -. login .- API
  S -. "OAuth via ngrok" .- API
```

**PostgreSQL is the source of truth** for users, senders, batches, emails, their event history, Slack connections and rate-limit events. **Redis** holds the BullMQ jobs and the rate-limit counters; everything in it can be rebuilt from PostgreSQL. **Elasticsearch** is a derived search index.

### How scheduling works

1. `POST /api/batches` validates the request (recipients, subject, body, start time, optional delay and hourly limit, optional `Idempotency-Key`).
2. One transaction stores the batch, one row per recipient (`SCHEDULED`, `scheduled_at = start + position × delay`), an audit event per email and one **outbox** row per email.
3. The API then adds one **BullMQ delayed job per email** (job id `email-<emailId>`, delay = time until `scheduled_at`). If Redis is unavailable, the worker's outbox relay publishes the jobs later.
4. When a job fires, the worker re-reads the email, reserves a **send slot** (rate limits and pacing), atomically claims the email (`PROCESSING`), sends through the sender's SMTP account and records `SENT` with the Message-ID and Ethereal preview URL.

There is **no cron**: send times come only from BullMQ job delays. The outbox relay and the reconciler are recovery loops that re-create missing jobs; they never decide when an email is sent.

### Persistence and restart recovery

| Situation | What happens |
|---|---|
| API or worker stopped and started again | Delayed jobs stay in Redis (AOF on, `noeviction`), so future emails still send at their time |
| API crashed after saving but before queueing | The outbox relay publishes the saved emails |
| Redis lost its data | The reconciler (at worker start and every 5 minutes) re-creates jobs for every `SCHEDULED`/`DEFERRED` email with its remaining delay |
| Worker died mid-send | Its claim expires; the email becomes `UNKNOWN` and is **not** resent automatically (at-most-once) |

### Idempotency: no email is sent twice

- **One job per email** (stable job id), however many times the API, relay or reconciler publish it.
- **Atomic claim**: a conditional `UPDATE … WHERE status = <expected> AND attempts = <expected>` lets only one run send; duplicates, stalled-job redeliveries and second workers skip the email.
- **Retries only when non-delivery is certain** (4xx reply, or connection failed before the body was sent). If the body was sent and no reply came, the email is `UNKNOWN`, never retried automatically.
- **Idempotent batch creation**: repeating `POST /api/batches` with the same `Idempotency-Key` returns the original batch; the frontend sends one key per compose session.
- Each email has a fixed `Message-ID` (`<email-id@sender-domain>`), so a duplicate could always be identified.

### Concurrency

Each worker processes `WORKER_CONCURRENCY` jobs in parallel (default 5), and any number of worker processes can share the queue. Correctness never depends on running one worker: claims are conditional database updates and every limit lives in Redis.

### Rate limiting and pacing

Every send needs a **reserved slot**. One Redis Lua script computes and reserves the earliest slot that satisfies all rules atomically, so the limits hold across all workers and processes (no in-memory counters):

| Rule | Default | Scope |
|---|---|---|
| Minimum delay between any two sends | **2 seconds** (`MIN_DELAY_BETWEEN_EMAILS_MS=2000`) | Per sender, across all its batches |
| Batch delay (from the compose form) | none | Between emails of one batch; effective gap = max(minimum, batch delay) |
| Emails per hour per sender | 50 (`MAX_EMAILS_PER_HOUR_PER_SENDER`) | Per sender, per clock-hour window (UTC) |
| Batch hourly limit (from the compose form) | sender limit | Per batch; cannot exceed the sender limit |
| Emails per hour across all senders | off (`MAX_EMAILS_PER_HOUR=0`) | Global |

When a limit is reached, the email is **deferred, never dropped**: it becomes `DEFERRED` with `next_attempt_at` = its reserved slot in the next available window, and its existing job is re-delayed to that time. Emails keep their recipient order (jobs running at the same moment may swap by at most the concurrency). Slot reservation is idempotent per email, so a retried or duplicated job never consumes a second place.

**Why not BullMQ's built-in limiter alone:** it limits a whole queue, not per sender or per batch, and it cannot express a sliding minimum gap plus fixed hourly windows plus per-batch ordering at the same time.

**Trade-offs:** fixed clock-hour windows (simple, predictable "next hour" deferral) instead of a sliding window, so up to 2× the limit can be sent across a window boundary within one hour; an attempt that fails temporarily still counts towards the window (it can never be overbooked).

**1000+ emails at once:** all are stored and queued immediately; the limiter hands out slots window by window. With a limit of 200/hour, 200 go out in the current window and the rest are deferred across the next four windows, each re-timed at most once, none dropped or duplicated (covered by an automated test with 1000 emails).

### Slack notifications

- **Connect:** OAuth v2 with a 256-bit, single-use, 10-minute state stored in Redis. The bot token and webhook URL are stored **encrypted** per user; one connection per user. Disconnect revokes the token at Slack.
- **Trigger:** the first time a sender fills its hourly window, a `rate_limit_events` row is inserted (`ON CONFLICT DO NOTHING`); only the inserter queues one `notifications` job (`ratelimit-<sender>-<window>`), so there is exactly one alert per sender per window.
- **Delivery:** the worker posts with `chat.postMessage` to the chosen channel (falling back to the incoming webhook if the bot is not in the channel). The message names the sender, its limit, the window and when sending resumes.
- **Not connected:** the event is recorded as `SKIPPED`, nothing crashes. A connection made later is used immediately, without a restart. A revoked token marks the event `FAILED` and removes the dead connection; temporary Slack errors are retried by BullMQ.

### Search (Elasticsearch)

- A sync loop in the worker copies emails whose `updated_at` changed (status, times, recipient, plus the batch subject and body) into the index every `SEARCH_SYNC_INTERVAL_MS`. Documents are versioned by `updated_at`, so stale or repeated writes never overwrite newer ones.
- **Scheduling and sending never wait for Elasticsearch.** If it is down, the sync position does not move and the index catches up when it returns; the search endpoint answers `503 SEARCH_UNAVAILABLE`.
- `GET /api/search/emails?q=…&status=…` searches recipient (any part of the address), subject and body (all words, last word may be partial), filtered by the signed-in user in Elasticsearch **and** again in PostgreSQL, which also returns the current status.
- `npm run search:reindex` builds a new index from PostgreSQL and swaps the alias atomically.

### Queue dashboard

Bull Board at `/api/admin/queues` shows the existing `email-send` and `notifications` queues live: waiting, delayed, active, completed and failed jobs with their details. Access: signed-in users in `ADMIN_EMAILS` only. Read-only twice over: every method other than GET/HEAD is refused before Bull Board, and the queues are registered in Bull Board's read-only mode.

### Security

Sessions in PostgreSQL (`HttpOnly`, `SameSite=Lax`, `Secure` in production; new session id on login). State-changing requests from other origins are rejected (CSRF origin check). Helmet security headers. Every user-specific route requires a session and only touches the user's own records. SMTP passwords and Slack tokens are encrypted at rest. Request logs drop query strings, so OAuth codes are never logged.

---

## Features

Requirement IDs refer to [docs/assignment/requirements.md](docs/assignment/requirements.md).

| Feature | Where | IDs |
|---|---|---|
| Schedule API, PostgreSQL storage, BullMQ delayed jobs (no cron) | `backend/src/domain/batch-service.ts`, `src/queue/` | CORE-01…06, TECH |
| Multiple Ethereal senders, encrypted credentials | `src/domain/senders.ts`, `src/scripts/create-ethereal-sender.ts` | CORE-05 |
| Restart persistence: outbox relay, reconciler, AOF | `src/queue/outbox-relay.ts`, `src/queue/reconciler.ts`, `docker-compose.yml` | PERS-01…04 |
| Idempotency: stable job ids, atomic claim, at-most-once, Idempotency-Key | `src/worker/email-send-processor.ts`, `src/domain/email-lifecycle.ts` | PERS, CORE |
| Configurable concurrency, minimum delay, hourly limits, deferral | `src/rate-limit/send-slot-limiter.ts`, `src/worker/` | RATE-01…09 |
| Slack OAuth, encrypted connection, live rate-limit alert | `src/api/routes/slack.ts`, `src/integrations/`, `src/worker/notification-processor.ts` | SLACK-01…06 |
| Elasticsearch indexing, search, reindex | `src/search/`, `src/api/routes/search.ts` | OBS-01, OBS-02 |
| Live BullMQ dashboard (admin, read-only) | `src/api/routes/queue-dashboard.ts` | OBS-03 |
| Google login, session, logout | `src/auth/google.ts`, `src/api/routes/auth.ts` | UI-01, UI-02 |
| Login page, header/user menu (name, email, avatar, logout) | `frontend/src/pages/LoginPage.tsx`, `src/components/UserMenu.tsx` | UI-01, UI-03 |
| Dashboard: Scheduled and Sent views, counts, search, filter, refresh, loading/empty/error states | `frontend/src/pages/DashboardPage.tsx`, `src/components/EmailList.tsx` | UI-04, UI-10, UI-11 |
| Compose: sender, recipients (typed or CSV/text upload with detected count), subject, body, delay, hourly limit, Send Later | `frontend/src/pages/ComposePage.tsx`, `src/components/compose/` | UI-06…09 |
| Email detail view, cancel a scheduled email | `frontend/src/pages/EmailDetailPage.tsx` | — |

---

## Assumptions, trade-offs and known limitations

**Interpretations** (full list: section I in [requirements.md](docs/assignment/requirements.md)):

- Each user owns one or more Ethereal senders; compose picks one. Senders are created with `npm run sender:ethereal` (there is no sender-management screen).
- "Hourly limit" uses fixed clock-hour windows. The Slack alert fires for the **sender** limit; batch and global limits defer emails without an alert.
- The Sent view shows `SENT`, `FAILED` and `UNKNOWN` (labelled "Unconfirmed": delivery could not be confirmed and is never retried automatically).
- The demo video is the primary submission; there is no hosted deployment.

**Known limitations:**

- **Delivery is at-most-once for SMTP** (an ambiguous outcome becomes `UNKNOWN`) and **at-least-once for Slack alerts** (a worker crash after Slack accepted a message but before it was recorded could repeat one alert).
- **Slack OAuth across hosts:** Slack returns to the ngrok host, where the localhost session cookie is not sent, so the callback is bound to the user by the single-use state. A signed-out victim tricked into completing an attacker's install link could attach their workspace to the attacker's account (the attacker cannot read the token; only alerts could be posted). Running the app on one host closes this.
- **Frontend vs. design:** attachments and rich-text formatting from the Figma are not supported (emails are plain text; the controls are shown disabled with an explanation); stars are stored per browser; the email/password form on the login page explains that only Google sign-in exists; recipient names are not stored, so rows show addresses.
- **Search** results appear 2–3 s after a change; at most the first 10,000 hits are pageable; the sync scans `emails.updated_at`, which has no index yet (fine at this scale; an index would need a migration).
- **Dashboard** admins come from `ADMIN_EMAILS` (restart to change); read-only means failed emails are retried from the app/API (`POST /api/emails/:id/retry`), not from Bull Board.
- **Windows:** under `npm run dev:*` (tsx watch), Ctrl+C terminates the process without the graceful-shutdown handler. Recovery does not depend on graceful shutdown; to observe a clean shutdown use the built files (`npm run start:worker`).
- **Intermittent reliability-test failures (unresolved):** reliability scenarios 6 and 8 failed together once in 9 full runs (2026-10-24), and scenario 5 ("two worker processes … send each email exactly once") failed once in a full run on 2026-10-25. All passed in every run since, in isolation and in full runs. The root causes are **not confirmed** (the failing runs' assertion details were not captured); no application defect has been observed. Details and diagnostics: [docs/delivery-guarantees.md](docs/delivery-guarantees.md#open-issue-intermittent-reliability-test-failures-unresolved).

---

## Tests

Requires the Docker services (the tests use the `reachinbox_test` database, Redis DB 15 and their own Elasticsearch index; development data is never touched).

```powershell
cd backend
npm run typecheck
npm test                 # unit + integration + reliability (about 5 minutes)
npm run build

cd ..\frontend
npm run typecheck
npm test
npm run build
```

| Suite | What it covers |
|---|---|
| Backend unit | Configuration validation, request validation, app wiring and health, encryption, queue publishing, mailer error classification, ownership checks, Google profile mapping, Slack error handling, search query building |
| Backend integration | API routes with sessions, validation and user isolation; Google OAuth and Slack OAuth against local fakes; the Lua limiter against real Redis (incl. 1000 emails over five windows); rate-limit notifications; Elasticsearch indexing, isolation, re-indexing, reindex and outage behaviour; Bull Board access control and read-only enforcement |
| Backend reliability | Real API and worker processes with a local SMTP server: worker/API crashes, Redis data loss and outage, duplicate jobs, two workers, SMTP 4xx/5xx/ambiguous outcomes, cancellation, graceful shutdown, rate limits across two workers |
| Frontend | CSV/text recipient parsing, routing, previews |

---

## Demo plan (5 minutes)

One batch demonstrates scheduling, restart recovery **and** the rate limit with a live Slack alert. The worker runs with demo limits of **2 emails per sender per 1-minute window**, set only for that process (never in `.env`):

```powershell
cd backend
$env:MAX_EMAILS_PER_HOUR_PER_SENDER = '2'; $env:RATE_LIMIT_WINDOW_MS = '60000'
npm run dev:worker
```

**Before recording:** Docker up; `DEV_LOGIN_ENABLED=false`; Slack connected (user menu shows the channel); one Ethereal sender; frontend, API, ngrok and the worker (with the demo limits) running. Have a CSV with 5 `@example.com` addresses, and the Slack channel open in another window.

| Time | Show |
|---|---|
| 0:00–0:30 | Login with Google; the user menu shows name, email, avatar |
| 0:30–1:30 | **Compose**: sender, *Upload List* (5 addresses detected), subject, body, delay 2 s → *Send Later* → *Pick date & time* about **2 minutes ahead** → Done. The **Scheduled** view lists 5 emails; Bull Board (`/api/admin/queues`) shows 5 **Delayed** jobs |
| 1:30–2:15 | **Restart scenario**: stop the worker and the API (Ctrl+C in both terminals). The emails are still listed (stored in PostgreSQL, jobs in Redis). Start the API and the worker again (same demo-limit command) |
| 2:15–3:45 | At the scheduled time **2 emails send** and the other 3 move to **deferred** with their new times (rate limit: deferred, not dropped). The **Slack alert appears live** in the channel, naming the sender, the limit and when sending resumes. In the next window 2 more send (one alert per window), then the last |
| 3:45–4:30 | **Sent** view: open an email → Ethereal preview. **Search** for a recipient or subject word. Bull Board: completed jobs |
| 4:30–5:00 | Recap: persistence, idempotency, pacing, hourly limits, Slack, search |

After recording, restart the worker without the two variables to return to the normal limits.
