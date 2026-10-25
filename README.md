# ReachInbox Scheduler

## Project overview

ReachInbox Scheduler lets a signed-in user schedule a batch of emails for a later time. The emails are sent through Ethereal (a fake SMTP service for testing), at a controlled pace and within an hourly limit per sender. Scheduled emails survive restarts, and the user gets a Slack message when a sender hits its limit.

How the parts fit together:

- **Frontend** (`frontend/`): a React app for logging in, composing batches and viewing scheduled and sent emails.
- **API** (`backend/src/api/`): an Express server. It validates requests, saves emails to PostgreSQL and queues one job per email. It never sends email itself.
- **Redis + BullMQ**: BullMQ is a job queue stored in Redis. Each email becomes a *delayed job* that BullMQ releases at the email's send time, so no cron is needed.
- **Worker** (`backend/src/worker/`): a separate process that runs the jobs. It sends the emails, applies the pacing and hourly limits, posts Slack alerts and keeps the search index up to date.
- **PostgreSQL**: the main database and the source of truth. If jobs in Redis are lost, the worker rebuilds them from here.
- **Elasticsearch**: a search index of the emails, kept in sync by the worker.

More detail: [docs/delivery-guarantees.md](docs/delivery-guarantees.md) (failure handling and recovery), [docs/schema.md](docs/schema.md) (database), [docs/dependencies.md](docs/dependencies.md) (dependency choices).

## Tech stack

| Area | Technologies |
|---|---|
| Backend | TypeScript, Node.js 22, Express 5, BullMQ 6, Prisma 7, Nodemailer |
| Frontend | React 19, TypeScript, Vite 8, Tailwind CSS 4 |
| Data | PostgreSQL 17, Redis 7.4, Elasticsearch 9.5 (all run with Docker Compose) |
| Services | Google OAuth, Ethereal SMTP, Slack OAuth, Bull Board (queue dashboard) |

## Features

- **Scheduled sending:** pick a start time; each email is sent at its planned time by the worker.
- **Restart recovery:** jobs are stored in Redis (saved to disk) and every email is stored in PostgreSQL. Restarting the API or worker loses nothing, and missing jobs are re-created from the database. If the worker is down when an email is due, the email is sent when the worker comes back.
- **No duplicate sends:** each email has exactly one job, and the worker claims an email in the database before sending it, so two workers can't send the same email. Repeating a schedule request with the same `Idempotency-Key` returns the original batch.
- **Retries:** temporary SMTP errors (for example `421`) are retried with growing delays (about 5, 10, 20 and 40 seconds, up to 5 attempts in total). Permanent errors (for example `550`) fail straight away. If the message was sent but no reply came back, the email is marked `UNKNOWN` and is not resent automatically, because it may already have been delivered.
- **Pacing and hourly limits:** at least 2 seconds between two emails from the same sender, and at most 50 emails per sender per hour (both configurable). The compose form can set a longer delay and a lower hourly limit for one batch. The limits are enforced in Redis, so they also hold with several workers.
- **Deferred emails:** emails over a limit are not dropped. They are moved to the next hour with room and keep their order.
- **Multiple senders:** each user can have several Ethereal sender accounts, each with its own limits.
- **CSV recipients:** upload a CSV or text file in the compose page; the page shows how many addresses it found and removes duplicates. Addresses can also be typed in.
- **Google login:** sign in with a Google account (verified email required). The header shows your name, email and avatar.
- **Scheduled and Sent views:** live lists that refresh every 5 seconds, with a status filter and an email detail page. A scheduled email can be cancelled.
- **Search:** search by recipient, subject or message text (Elasticsearch). Users only see their own emails.
- **Queue dashboard:** Bull Board at `/api/admin/queues` shows the queues and jobs live. Only users listed in `ADMIN_EMAILS` can open it, and it is read-only.
- **Slack alerts:** connect Slack from the user menu; when a sender reaches its hourly limit, a message is posted to the chosen channel, once per sender per hour.

## Setup and running locally

These steps use PowerShell on Windows. On macOS or Linux, use `cp` instead of `Copy-Item`; the other commands are the same.

**You need:** Node.js 22.12 or newer, Docker Desktop (with at least 4 GB of memory, for Elasticsearch), and a Google account for Google Cloud. For Slack alerts you also need a Slack workspace with your own Slack app, and an ngrok account with a static domain. Ethereal needs no account.

1. **Create the environment file** in the repository root:
   ```powershell
   Copy-Item .env.example .env
   ```
   Then edit `.env` (never commit it):
   - Set `POSTGRES_PASSWORD`, and use the same password in `DATABASE_URL` and `TEST_DATABASE_URL`.
   - Set `SESSION_SECRET` and `ENCRYPTION_KEY` to two different values generated with:
     ```powershell
     node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
     ```
   - Put your Google email in `ADMIN_EMAILS` to get access to the queue dashboard.
   - Add the Google and Slack values from steps 5 and 9.

2. **Start PostgreSQL, Redis and Elasticsearch:**
   ```powershell
   docker compose up -d
   docker compose ps
   ```
   Wait until all three show "healthy" (Elasticsearch takes about a minute). They listen on `127.0.0.1` ports 5433, 6380 and 9200. The first start also creates the `reachinbox_test` database used by the tests.

3. **Install the backend and create the tables:**
   ```powershell
   cd backend
   npm install
   npm run db:migrate
   npm run check:infra    # optional: checks that the three services are reachable
   ```

4. **Run the API and the worker**, each in its own terminal (both are needed; only the worker sends email):
   ```powershell
   cd backend; npm run dev:api       # http://localhost:4000
   cd backend; npm run dev:worker
   ```

5. **Set up Google login.** In Google Cloud Console, go to *APIs & Services → Credentials* and create an *OAuth client ID* of type *Web application*:
   - Authorized redirect URI: `http://localhost:5173/api/auth/google/callback`
   - Copy the client ID and secret into `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and set `GOOGLE_CALLBACK_URL` to the redirect URI above.
   - While the app is in *Testing* mode, add your Google account as a test user.

   Restart the API after editing `.env`.

6. **Start the frontend:**
   ```powershell
   cd frontend
   npm install
   npm run dev            # http://localhost:5173
   ```
   Open http://localhost:5173 and log in with Google. Vite forwards `/api` requests to the API on port 4000.

7. **Create an Ethereal sender** for your account (log in once first, so your user exists):
   ```powershell
   cd backend
   npm run sender:ethereal -- --email you@gmail.com --name "Sales Sender"
   ```
   Replace `you@gmail.com` with your Google email. With `ETHEREAL_USER` and `ETHEREAL_PASS` left empty, the script creates a throwaway Ethereal account; run it again with another `--name` to add more senders. Ethereal doesn't deliver mail: each sent email gets a preview link, shown in the app.

8. **Schedule some emails.** Click *Compose*, choose the sender, upload a CSV or type addresses, write a subject and body, then use *Send Later* to pick a time. The emails appear under *Scheduled* and move to *Sent* once the worker sends them. The queue dashboard is at http://localhost:5173/api/admin/queues.

9. **Connect Slack (optional, needed for limit alerts):**
   1. Start a tunnel to the API: `ngrok http --url=https://<your-domain>.ngrok-free.app 4000`
   2. In your Slack app ([api.slack.com/apps](https://api.slack.com/apps)), under *OAuth & Permissions*, add the redirect URL `https://<your-domain>.ngrok-free.app/api/slack/callback` and the bot scopes `chat:write` and `incoming-webhook`. Turn on *Incoming Webhooks*.
   3. Copy the app's client ID and secret (from *Basic Information*) into `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET`, and set `SLACK_REDIRECT_URL` to the redirect URL above.
   4. Restart the API, then use *Connect Slack* in the user menu and pick a channel. *Send test message* in the same menu checks that it works.

   If your ngrok domain changes, update both the Slack app and `SLACK_REDIRECT_URL`.

**Seeing the rate limit without waiting an hour.** Start the worker with a temporary limit of 2 emails per minute. These variables only apply to that PowerShell window; `.env` is not changed:
```powershell
cd backend
$env:MAX_EMAILS_PER_HOUR_PER_SENDER = '2'; $env:RATE_LIMIT_WINDOW_MS = '60000'
npm run dev:worker
```
A batch of 5 emails then sends 2 in the first minute and defers the other 3 to the next minutes. With Slack connected, an alert is posted for each full minute. Close that window to go back to the normal limits.

**Rebuilding the search index:** the worker builds the index by itself. To rebuild it from the database, run `npm run search:reindex` in `backend/`.

## Environment variables and external services

All settings live in the root `.env`; [`.env.example`](.env.example) lists every variable with a short explanation. The API and worker check the values at startup and stop with a clear message if one is wrong.

| What | Variables |
|---|---|
| Database, Redis, Elasticsearch | `DATABASE_URL`, `REDIS_URL`, `ELASTICSEARCH_URL`, `ELASTICSEARCH_INDEX`, plus `POSTGRES_*` and the `*_HOST_PORT` values used by Docker Compose |
| Tests | `TEST_DATABASE_URL` (its name must end in `_test`), `TEST_REDIS_URL` |
| Security | `SESSION_SECRET`, `ENCRYPTION_KEY` (encrypts SMTP passwords and Slack tokens), `ADMIN_EMAILS`, `DEV_LOGIN_ENABLED` (keep `false`; a test-only shortcut) |
| Sending and limits | `MIN_DELAY_BETWEEN_EMAILS_MS` (default 2000), `MAX_EMAILS_PER_HOUR_PER_SENDER` (50), `MAX_EMAILS_PER_HOUR` (0 = no global limit), `RATE_LIMIT_WINDOW_MS` (one hour), `WORKER_CONCURRENCY` (5 jobs at once per worker), `SEND_MAX_ATTEMPTS` (5), `SEND_BACKOFF_MS` (5000) |
| Google OAuth | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL` (set all three) |
| Ethereal SMTP | `ETHEREAL_USER`, `ETHEREAL_PASS` (optional; used only by `npm run sender:ethereal`) |
| Slack OAuth | `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_REDIRECT_URL` (set all three; the redirect must be an https URL ending in `/api/slack/callback`). `SLACK_SIGNING_SECRET` is not used |

## Testing

The tests need the Docker services from step 2. They use the separate `reachinbox_test` database, Redis database 15 and their own search index, so your development data is never touched.

```powershell
cd backend
npm run typecheck
npm test             # unit, integration and reliability tests (about 5 minutes)
npm run build

cd ..\frontend
npm run typecheck
npm test
npm run build
```

- **Unit tests:** configuration, validation, encryption, error handling.
- **Integration tests:** the API, rate limiter, Slack and Google login (against local fakes), search and the queue dashboard, using the real database, Redis and Elasticsearch.
- **Reliability tests:** start the real API and worker processes and test crashes, restarts, Redis data loss, duplicate jobs, two workers, SMTP errors and graceful shutdown, with a local SMTP server.

## Known limitations

- **No exactly-once SMTP delivery.** If the worker stops after the SMTP server received an email but before the reply was recorded, the email is marked `UNKNOWN` and not resent automatically. The user can retry it, which may send a duplicate.
- **Slack alerts can repeat.** A worker crash right after Slack accepted an alert, but before it was recorded, can post that alert twice.
- **Hourly limits use clock hours** (10:00–11:00, 11:00–12:00), not a sliding hour. Up to twice the limit can go out within 60 minutes around the turn of an hour (for example 50 at 10:59 and 50 at 11:00).
- **Slack connect goes through ngrok.** Slack sends the browser back to the ngrok address, where the app's login cookie isn't available, so the callback identifies the user by a one-time code instead. Someone who tricked a signed-out user into finishing their install link could connect that user's workspace to their own account (they could not read the token; at most they could post alerts). Running the app on a single host would remove this.
- **Not built:** attachments and text formatting in emails (emails are plain text, so these buttons are disabled), a screen for managing senders (use `npm run sender:ethereal`), and email/password login (the form on the login page only explains that Google login is required). Stars are saved in the browser only, and recipient names are not stored.
- **Search** results appear a few seconds after a change, only the first 10,000 results can be paged through, and the sync query has no database index on `updated_at` yet (fine at this size).
- **Queue dashboard:** admins are set through `ADMIN_EMAILS` (restart the API after changing it), and failed emails can't be retried from it because it is read-only.
- **Windows:** stopping `npm run dev:*` with Ctrl+C ends the process without the clean shutdown step. Recovery doesn't depend on it.
- **Unexplained test failures:** two reliability-test failures are still unexplained. Scenarios 6 and 8 failed together once on 2026-10-24, and scenario 5 failed once on 2026-10-25; all have passed in every run since. A separate one-off integration-test failure had a confirmed cause in the test's own timing and is fixed. Details: [docs/delivery-guarantees.md](docs/delivery-guarantees.md#open-issue-intermittent-reliability-test-failures-unresolved).
