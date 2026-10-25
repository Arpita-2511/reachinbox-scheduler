# Database schema

PostgreSQL 17, managed by Prisma 7.10.1 (`backend/prisma/schema.prisma`, migrations in `backend/prisma/migrations/`).
PostgreSQL is the **source of truth**. Redis/BullMQ and Elasticsearch hold derived data that can be rebuilt from it.

## Entity overview

```mermaid
erDiagram
  users ||--o{ sender_accounts : owns
  users ||--o{ email_batches : creates
  users ||--o{ emails : owns
  users ||--o| slack_connections : has
  sender_accounts ||--o{ email_batches : sends
  sender_accounts ||--o{ emails : sends
  sender_accounts ||--o{ rate_limit_events : "limit reached"
  email_batches ||--|{ emails : contains
  emails ||--o{ email_events : "audit trail"
```

`outbox` and `sessions` have no foreign keys: outbox payloads reference rows by id, and sessions are owned by express-session.

## Tables

| Table | Purpose | Key constraints | Requirements |
|---|---|---|---|
| `users` | Signed-in users: Google accounts, plus the seeded development/test user (no `google_sub`) | `email` unique, `google_sub` unique (nullable) | UI-01, NFR-02 |
| `sender_accounts` | Ethereal SMTP identities owned by a user. SMTP password stored AES-256-GCM encrypted | unique (`user_id`, `from_email`) | CORE-06, NFR-03 |
| `email_batches` | One compose request: subject, body, start time, delay, hourly limit | unique (`user_id`, `idempotency_key`): repeating a request returns the same batch | CORE-01, PERS-03(a), RATE-03/04 |
| `emails` | One row per recipient. Carries status, planned time, retry/lease state and delivery result | unique (`batch_id`, `to_email`): no duplicate recipient per batch | CORE-02, CORE-04, PERS-02/03 |
| `email_events` | Append-only history of status changes per email | indexed by (`email_id`, `created_at`) | Auditability, debugging |
| `outbox` | Jobs that must reach BullMQ, written in the same transaction as the emails (`ENQUEUE_EMAIL`; `INDEX_EMAIL` is unused, search follows `emails.updated_at`) | indexed by (`published_at`, `available_at`) | PERS-04 |
| `slack_connections` | Per-user Slack OAuth result; bot token and webhook URL encrypted | `user_id` unique (one connection per user) | SLACK-02, NFR-03 |
| `rate_limit_events` | Records that a sender hit its limit in a rate-limit window, and the state of its notification | unique (`sender_id`, `window_start`): at most one notification per sender per window; index (`notification_status`, `created_at`) | SLACK-03, SLACK-04 |
| `sessions` | express-session storage (connect-pg-simple column layout) | `sid` primary key, `expire` indexed for pruning | UI-02 |

Conventions:
- UUIDv7 primary keys (time-ordered, good index locality). `BigInt` identity keys for append-only tables.
- All timestamps are `timestamptz`.
- `snake_case` table and column names, mapped to camelCase in the Prisma client.

## Email status lifecycle

The statuses and every transition between them are described in [delivery-guarantees.md](delivery-guarantees.md#email-lifecycle).

Rules enforced in code, backed by these columns:
- **Claiming:** a worker moves an email to `PROCESSING` only with a conditional update on the status **and attempt number** it just read (`WHERE id = … AND status = <read> AND attempts = <read>`). Only one worker can win, and a stale run cannot.
- **`lease_until`** bounds how long a claim is valid. An expired `PROCESSING` row means the worker died and the outcome is unknown, so it becomes `UNKNOWN` (interpretation I-04).
- **`attempts`** counts real send attempts only. Rate-limit deferrals don't increment it.
- **Sent view (I-06):** `SENT` "Sent", `FAILED` "Failed", `UNKNOWN` "Unconfirmed", with the error from `last_error`. `CANCELLED` emails appear in neither list.

`email_batches.delay_between_ms` and `hourly_limit` hold the batch's **effective** values: the delay is never below `MIN_DELAY_BETWEEN_EMAILS_MS`, and the limit is never above the sender's limit. Batches created by earlier versions of the app store `0` for both; the worker treats `0` as "not configured" and applies the sender-wide minimum gap and the sender's limit.

### Rate-limit notification state

Added by migration `20261024124500_rate_limit_notification_status` (additive; existing rows default to `PENDING`).

| Column | Type | Default | Meaning |
|---|---|---|---|
| `notification_status` | enum `NotificationStatus`, not null | `PENDING` | `PENDING`: recorded, not handled yet. `SKIPPED`: the sender's user has no Slack connection. `SENT`: the Slack message was delivered (`notified_at` set). `FAILED`: delivery failed (token revoked, message rejected, or a temporary error that outlasted BullMQ's retries) |
| `notification_error` | text, nullable | none | Why the notification was not sent, e.g. "Slack not connected" |

Index `rate_limit_events_notification_status_created_at_idx` on (`notification_status`, `created_at`) supports the reconciler's search for recent `PENDING` events. `notified_at` records when the Slack message was delivered. See [delivery-guarantees.md](delivery-guarantees.md) for how events are recorded and notified.

## Keeping the database and the queue consistent

A batch is saved and its jobs are published in two systems (PostgreSQL and Redis), which can't share one transaction. The tables above support these steps; [delivery-guarantees.md](delivery-guarantees.md) has the full failure analysis:

1. **One database transaction** inserts the batch, its emails and one `outbox` row (`ENQUEUE_EMAIL`) per email.
2. After commit, the API tries to add the BullMQ delayed jobs right away and marks those outbox rows `published_at`.
3. If the API crashes between steps 1 and 2, the worker's **outbox relay** finds unpublished rows and publishes them.
4. Job ids are derived from the email id, so publishing twice creates only one job. The worker re-checks the email's status in PostgreSQL before sending, so even a re-created job can't resend a `SENT` email.
5. At worker start and every `RECONCILE_INTERVAL_MS` (5 minutes by default), the **reconciler** re-creates missing jobs for `SCHEDULED`/`DEFERRED` emails (for example after Redis data loss) and re-queues `PENDING` Slack notifications from the last 24 hours whose job is missing.

## Ownership and access rules

- Every user-owned row carries `user_id`. `emails.user_id` is copied from the batch so per-user listing and filtering need no join.
- API handlers load records with the user's id, or check them with `assertOwned` (`backend/src/lib/ownership.ts`). Someone else's record answers **404**, never 403, so its existence isn't revealed (NFR-02).
- Deleting a user cascades to their senders, batches, emails, events and Slack connection. Deleting a sender is **blocked** while batches or emails reference it; senders are deactivated (`active = false`) instead.

## Schema decisions

| Decision | Reason |
|---|---|
| Email addresses normalised to lower case by the application, stored in plain `text` | Avoids the `citext` extension, keeping everything expressible in `schema.prisma` so Prisma's drift detection stays reliable |
| No partial indexes or check constraints | Prisma can't represent them in `schema.prisma`. Hand-written ones would show up as drift in later migrations |
| Sessions in PostgreSQL rather than Redis | Redis is reserved for BullMQ/limiter data and runs with `noeviction`. Sessions survive a Redis flush during testing |
| Session table defined in Prisma, `createTableIfMissing: false` | Prisma migrations stay the only thing that changes the schema |

## Working with migrations

Run from `backend/`:

| Command | Effect |
|---|---|
| `npm run db:migrate:dev` | Development: applies pending migrations and checks that `schema.prisma` and the migrations agree |
| `npm run db:migrate` | `prisma migrate deploy`: applies pending migrations only (used for the test database and clean installs) |
| `npm run db:status` | Shows applied and pending migrations |
| `npm run db:seed` | Creates the development user `dev@reachinbox.local` (idempotent) |

Integration tests apply migrations to `reachinbox_test` automatically and refuse to run against any database whose name doesn't end in `_test`.
