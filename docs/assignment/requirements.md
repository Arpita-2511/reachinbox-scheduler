# Requirements and Acceptance Criteria

> **Planning document.** Written before implementation to map the brief to acceptance criteria and record interpretations; the Status column was not maintained during development. For what was built, how it was verified and the known limitations, see the [README](../../README.md).

Source of truth: [`brief.md`](./brief.md). Each requirement cites the brief line(s) it comes from (`Lnn`).
Where the brief is ambiguous, the interpretation used is recorded under **Interpretations** and is referenced by ID.

**Verification codes:** `AUTO` = automated test, `MAN` = manual check with recorded evidence, `DEMO` = shown in the demo video, `DOC` = documented in the README.

**Status values:** `Planned` → `Implemented` → `Verified` (only after the evidence has actually been observed).

---

## 1. Core scheduling (CORE)

| ID | Requirement | Source | Acceptance criteria | Verify | Phase | Status |
|---|---|---|---|---|---|---|
| CORE-01 | Accept email scheduling requests via an HTTP API | L15, L59, L198 | An authenticated `POST` with recipients, subject, body, start time, delay and hourly limit returns `201` with the created batch and one record per recipient. Invalid input returns `400` with field-level errors and creates nothing. The request can be sent from Postman as well as the frontend | AUTO, MAN | 3 | Planned |
| CORE-02 | Store requests in a relational database | L37, L60 | Every scheduled email is a PostgreSQL row with recipient, subject, sender, scheduled time and status. Rows exist before any queue job is created and remain after all processes restart | AUTO | 2–3 | Planned |
| CORE-03 | Schedule with BullMQ delayed jobs, no cron | L17, L61, L115–L119 | Each email has a BullMQ job whose delay equals `scheduled_at − now`. The codebase contains no `node-cron`, `agenda`, `crontab` or other cron-style scheduler, and no polling loop decides *when emails send* (I-07) | AUTO, MAN (dependency + code search) | 3 | Planned |
| CORE-04 | Send at the specific scheduled time | L16, L65, L122 | Each email gets a reserved send slot: its scheduled time T, or later when a rate limit or the minimum gap applies (equal to T when none does). The SMTP send begins no earlier than the slot and within 5 s of it. How long delivery to the recipient's inbox takes is not covered | AUTO, MAN | 3 | Planned |
| CORE-05 | Send through Ethereal SMTP | L18, L38, L62 | A sent email appears in the sender's Ethereal inbox, and its preview URL is stored and shown | MAN, DEMO | 3 | Planned |
| CORE-06 | Support multiple senders | L62, L88 | At least two Ethereal sender identities exist. Each batch is sent by a chosen sender (I-03). Rate limits are tracked separately per sender | AUTO, MAN | 3, 5 | Planned |

## 2. Persistence, restart and idempotency (PERS)

| ID | Requirement | Source | Acceptance criteria | Verify | Phase | Status |
|---|---|---|---|---|---|---|
| PERS-01 | Future emails still send at the correct time after a restart | L19, L65, L120–L122, L200 | Schedule emails for T+2 min. Stop the API and the worker (and restart Redis). Start them again. Every email sends at T+2 min, ±5 s | AUTO, MAN, DEMO | 4 | Planned |
| PERS-02 | No restart from scratch | L19, L66, L123 | After a restart, emails already `SENT` are never processed again, and the remaining emails keep their original times | AUTO | 4 | Planned |
| PERS-03 | No duplicate sends; idempotency | L66, L123, L124 | (a) Submitting the same request twice with the same idempotency key creates one batch. (b) Queuing the same email twice results in one job. (c) Two workers claiming one email: exactly one wins. (d) A crash after SMTP accepted the email but before the result was saved is **not** resent automatically (I-04). Each scenario has a passing test | AUTO | 4 | Planned |
| PERS-04 | Recover jobs if Redis is lost or a database write isn't followed by its queue job | L19, L120 | A job missing from Redis for a `SCHEDULED`/`DEFERRED` email is re-created from PostgreSQL when the worker starts. A committed email whose queue job was never created gets one from the outbox relay | AUTO | 4 | Planned |

## 3. Throughput, rate limiting and concurrency (RATE)

| ID | Requirement | Source | Acceptance criteria | Verify | Phase | Status |
|---|---|---|---|---|---|---|
| RATE-01 | Configurable worker concurrency | L76 | Concurrency comes from `WORKER_CONCURRENCY`. Changing it requires only a restart, not a code change | AUTO, DOC | 5 | Planned |
| RATE-02 | Safe parallel processing | L77 | With concurrency > 1 and two or more worker processes, no email is sent twice and no limit is exceeded (see RATE-04) | AUTO | 5 | Planned |
| RATE-03 | Minimum delay between individual sends; value documented | L81–L84 | Any two sends from the same sender are at least `MIN_DELAY_BETWEEN_EMAILS_MS` apart, across all batches and all workers. Consecutive emails of the same batch are also at least that batch's delay apart, so their gap is `max(MIN_DELAY_BETWEEN_EMAILS_MS, batch delay)` (decision D3). Measured from the reserved send slots. The README states the chosen default (2 s) | AUTO, DOC | 5 | Planned |
| RATE-04 | Hourly limit, per sender, configurable by env | L86–L89 | `MAX_EMAILS_PER_HOUR_PER_SENDER` caps sends per sender per clock-hour window. The compose form's hourly limit caps a batch, never above the env value (I-02). No limit is hard-coded | AUTO, DOC | 5 | Planned |
| RATE-05 | Limit safe across workers/instances | L90–L92 | Counters live in Redis, keyed by sender + hour window, and are updated atomically (Lua). Test: 50+ jobs across 4 workers in two OS processes never exceed the limit in any window. No counter exists only in memory | AUTO | 5 | Planned |
| RATE-06 | Do not drop or permanently fail jobs at the limit | L94 | An email over the limit becomes `DEFERRED` with a future `next_attempt_at`. Its BullMQ job stays in the delayed set and later sends. Rate limiting never produces `FAILED` | AUTO, MAN | 5 | Planned |
| RATE-07 | Reschedule into the next available hour window, preserving order as far as possible | L95 | Deferred emails are given slots in the next window(s) in their original scheduled order. Any reordering is limited to jobs released in the same instant under concurrency > 1, and is documented (I-05) | AUTO, DOC | 5 | Planned |
| RATE-08 | README explains how limits are enforced and the trade-offs | L96–L97 | The README covers the Lua slot reservation, fixed hour windows vs sliding windows, why BullMQ's built-in limiter isn't used alone, and ordering limits | DOC | 10 | Planned |
| RATE-09 | Defined behaviour with 1000+ emails due at once | L104–L109 | A test with 1000 emails, a limit of 200/h and a fake clock produces: 200 sent in the current window, the rest spread over the next 4 windows, each email re-timed at most once, zero duplicates, zero dropped. The README describes this behaviour | AUTO, DOC, DEMO (bonus) | 5 | Planned |

## 4. Slack notification (SLACK)

| ID | Requirement | Source | Acceptance criteria | Verify | Phase | Status |
|---|---|---|---|---|---|---|
| SLACK-01 | "Connect Slack" runs the real OAuth authorize flow | L98 | Clicking "Connect Slack" opens Slack's authorize page. After approval, the callback swaps the code for a token. Tampered or reused `state` values are rejected | AUTO (state handling), MAN | 6 | Planned |
| SLACK-02 | Store the token/webhook per user | L98 | One Slack connection per user, with the token and webhook encrypted at rest. The settings page shows the connected workspace and channel | AUTO, MAN | 6 | Planned |
| SLACK-03 | Send a real Slack message the moment a sender's hourly limit is reached | L99 | When a sender's limit for the current window is first reached, a message names the sender, the window and the next send time, and appears in the connected channel within seconds. Exactly one message per sender per window | AUTO (de-duplication), MAN, DEMO | 5–6 | Planned |
| SLACK-04 | Not connected → no notification, no crash | L100 | With no connection (or a revoked token), hitting the limit still defers emails correctly, logs a warning and raises no errors | AUTO | 6 | Planned |
| SLACK-05 | Connect later → works without a redeploy | L100 | Connect Slack while the worker is running. The next limit hit sends a message with no restart | AUTO, MAN | 6 | Planned |
| SLACK-06 | Disconnect / reconnect | L100 | Disconnect revokes and removes the stored token, so later limit hits send nothing. Reconnecting restores notifications | AUTO, MAN | 6 | Planned |

## 5. Search and monitoring (OBS)

| ID | Requirement | Source | Acceptance criteria | Verify | Phase | Status |
|---|---|---|---|---|---|---|
| OBS-01 | Sent and scheduled emails searchable through Elasticsearch | L63 | Every email (any status) is indexed and re-indexed when its status changes. Searching a subject or body word or a recipient returns only the current user's matching emails, matching PostgreSQL. A reindex command rebuilds the index | AUTO, MAN | 7 | Planned |
| OBS-02 | Indexing recovers when Elasticsearch is unavailable | L63 (reliability) | Stop Elasticsearch, schedule/send emails, start it again: the index catches up without manual steps | AUTO, MAN | 7 | Planned |
| OBS-03 | Live BullMQ dashboard for real-time queue visibility | L63 | Bull Board shows the waiting, delayed, active, completed and failed jobs for every queue, updating live. Only signed-in admins can open it, and in read-only mode | MAN, DEMO | 7 | Planned |

## 6. Authentication and dashboard (UI)

| ID | Requirement | Source | Acceptance criteria | Verify | Phase | Status |
|---|---|---|---|---|---|---|
| UI-01 | Real Google OAuth login | L129–L130 | Signing in goes through Google's consent screen. No mocked login exists in the demo configuration (the development login is disabled) | AUTO (callback paths), MAN, DEMO | 6 | Planned |
| UI-02 | Redirect to the dashboard after login | L131 | A successful login lands on the dashboard. Visiting protected pages or APIs without logging in redirects to login or returns `401` | AUTO, MAN | 6, 8 | Planned |
| UI-03 | Header shows name, email, avatar, plus Logout | L132–L135, L138 | The header shows the Google display name, email and avatar image. Logout destroys the session and returns to login | MAN, DEMO | 8 | Planned |
| UI-04 | Dashboard with Scheduled and Sent tabs and a "Compose New Email" button | L19–L22, L139–L142 | Both tabs and the button are visible and work | MAN, DEMO | 8 | Planned |
| UI-05 | Layout follows the Figma design | L127, L143 | Each screen is compared with the exported Figma frames, and differences are recorded. **No visual sign-off until the exports have been reviewed** | MAN | 8 | Planned (blocked on Figma exports) |
| UI-06 | Compose: subject and body | L146–L148 | Both required, validated on the client and the server | AUTO, MAN | 8 | Planned |
| UI-07 | Compose: upload a CSV/text file of leads and show how many emails were detected | L149–L150 | Uploading `.csv` or `.txt` shows the count of valid, de-duplicated addresses, plus how many were invalid or duplicates. The server re-validates and its count matches | AUTO, MAN, DEMO | 8 | Planned |
| UI-08 | Compose: start time, delay between emails, hourly limit, Schedule | L151–L154 | All three fields are validated (start time not in the past; delay ≥ the configured minimum; hourly limit ≥ 1 and ≤ the env limit). Schedule calls the real backend API and shows success or error | AUTO, MAN, DEMO | 8 | Planned |
| UI-09 | Compose as a modal or page, per Figma | L155 | Matches whatever the Figma design shows | MAN | 8 | Planned |
| UI-10 | Scheduled table: email, subject, scheduled time, status, plus loading and empty states | L156–L164 | Shows `SCHEDULED`, `DEFERRED` and `PROCESSING` emails with those four columns. A loading indicator shows while fetching. A clear empty state shows when there are none | MAN, DEMO | 8 | Planned |
| UI-11 | Sent table: email, subject, sent time, status `sent`/`failed`, plus loading and empty states | L165–L172 | Shows completed emails with those columns. Status is shown as `sent` or `failed` (I-06). Loading and empty states as in UI-10 | MAN, DEMO | 8 | Planned |
| UI-12 | Frontend code quality | L173–L183 | Clear folder layout. Reusable Button/Input/Table/Modal/Badge/Toast components. Shared types for API responses and component props. No duplicated table logic between tabs. Error toasts on failed requests | MAN (code review) | 8 | Planned |
| UI-13 | Frontend talks to the real backend | L127, L154 | The browser Network tab shows only real `/api` calls, with no fixture or mock data in production code | MAN | 8 | Planned |

## 7. Technology constraints (TECH)

| ID | Requirement | Source | Acceptance criteria | Verify | Phase | Status |
|---|---|---|---|---|---|---|
| TECH-01 | Backend in TypeScript + Express | L34–L35 | Backend source is TypeScript (strict) on Express 5. `npm run typecheck` passes | AUTO | 1+ | **Implemented** (tooling in place; no API yet) |
| TECH-02 | BullMQ backed by Redis | L36 | All scheduling and processing jobs use BullMQ queues on the Docker Redis | AUTO | 3 | Planned |
| TECH-03 | PostgreSQL (or MySQL) | L37 | PostgreSQL 17 through Prisma 7.10.1 with versioned migrations | AUTO | 2 | Planned (server verified in Phase 1) |
| TECH-04 | React or Next.js + Tailwind; TypeScript | L42–L43 | Vite + React + TypeScript + Tailwind (I-08) | MAN | 8 | Planned |
| TECH-05 | Redis and database via Docker (recommended) | L47 | `docker compose up -d` starts PostgreSQL, Redis and Elasticsearch, all healthy | MAN | 1 | **Verified** (developer-run, see Phase 1 evidence) |

## 8. Submission (SUB)

| ID | Requirement | Source | Acceptance criteria | Verify | Phase | Status |
|---|---|---|---|---|---|---|
| SUB-01 | Private GitHub repository (monorepo allowed) | L184 | The repository's visibility shows "Private" | MAN | 10 | Planned |
| SUB-02 | Access granted to `Mitrajit` and `Yadav036` | L185 | Both appear under Collaborators with accepted invitations | MAN | 10 | Planned |
| SUB-03 | README: run backend (Express, Redis, DB, BullMQ worker) and frontend | L187–L188 | A fresh clone following the README alone reaches a working app | MAN (fresh-clone test) | 10 | Planned |
| SUB-04 | README: Ethereal setup and env variables | L189 | Every variable in `.env.example` is explained. Ethereal sender creation is described | DOC | 10 | Planned |
| SUB-05 | README: architecture: scheduling, restart persistence, rate limiting and concurrency | L190–L193 | Each of the three topics has its own section, with a diagram | DOC | 10 | Planned |
| SUB-06 | README: features mapped to backend and frontend areas | L194–L196 | A table links each feature to the IDs in this document | DOC | 10 | Planned |
| SUB-07 | Demo video of 5 minutes or less | L197 | Final video length is 5:00 or less | MAN | 10 | Planned |
| SUB-08 | Demo: create scheduled emails (frontend or Postman) | L198 | Shown in the video | DEMO | 10 | Planned |
| SUB-09 | Demo: dashboard with Scheduled and Sent emails | L199 | Shown in the video | DEMO | 10 | Planned |
| SUB-10 | Demo: restart scenario (stop → start → future emails still send) | L200 | Shown in the video | DEMO | 10 | Planned |
| SUB-11 | Demo (bonus): rate limiting / delay under load | L201 | Shown in the video, including the live Slack message (SLACK-03) | DEMO | 10 | Planned |
| SUB-12 | Assumptions, shortcuts and trade-offs noted | L202 | The README has a section listing every interpretation below plus known limitations | DOC | 10 | Planned |

## 9. Non-functional requirements we've added (NFR)

The brief doesn't state these explicitly, but they're needed to meet "production-grade" (L13) and to protect credentials.

| ID | Requirement | Acceptance criteria | Phase |
|---|---|---|---|
| NFR-01 | No secrets committed | `.env` is git-ignored. A secret scan of the full history finds nothing before pushing | 1, 10 |
| NFR-02 | User isolation | User A can never read or change user B's emails, senders, Slack connection or search results (`404` on another user's records) | 2, 6, 7 |
| NFR-03 | Secrets encrypted at rest | SMTP passwords and Slack tokens are stored AES-256-GCM encrypted, and never logged | 2, 6 |
| NFR-04 | Validated config, fail fast | Missing or invalid environment variables stop startup with a clear message | 2 |
| NFR-05 | Structured errors and logs | Consistent error format (with request ID), structured logs, no stack traces sent to clients | 2 |
| NFR-06 | Reproducible setup | Fresh clone + documented commands → working stack, migrations apply to an empty database | 1, 9 |

---

## Interpretations of ambiguous points

| ID | Ambiguity | Interpretation | Reason |
|---|---|---|---|
| I-01 | Global or per-sender limit (L87–L88) | **Per sender** (`MAX_EMAILS_PER_HOUR_PER_SENDER`) is the main limit. An optional global `MAX_EMAILS_PER_HOUR` exists, off by default (`0`) | L88 says multiple senders must be supported, and L99 refers to "a sender's hourly limit" |
| I-02 | How the compose form's "Hourly limit" (L153) relates to the env limit | The compose value caps that batch and can never exceed the env sender limit. Both checks apply | Keeps env as the operator ceiling (L89) while honouring the form field |
| I-03 | How a sender is chosen; the compose fields (L146–L153) list no sender | Each user owns one or more Ethereal senders. Compose has a sender picker ("From", as in the Figma design); the first active sender is preselected | L62 requires multiple senders. Per-user ownership makes "notify their Slack" (L99) clear |
| I-04 | "Not duplicated" (L66, L123, L124) vs crashes during SMTP sending | **At-most-once automatic sending.** An email whose outcome is unknown (crash after SMTP accepted it, before the result was saved) is marked `UNKNOWN` rather than resent, and the user can retry it manually. Each email carries a fixed `Message-ID` so any duplicate can be spotted | Exactly-once SMTP delivery is impossible. The brief puts not re-sending first |
| I-05 | "Preserving order as much as possible" (L95) | Slots are handed out in the order jobs are released. With concurrency > 1, jobs released in the same instant may swap places by at most one slot | Strict ordering would require concurrency 1, which conflicts with L76 |
| I-06 | Sent table status only `sent`/`failed` (L169) | The Sent view shows `SENT` ("Sent"), `FAILED` ("Failed") and `UNKNOWN` ("Unconfirmed": delivery could not be confirmed, never retried automatically), with the error under the status. `CANCELLED` emails appear in neither list | Keeps the brief's sent/failed split without hiding the backend's real state |
| I-07 | "No cron" (L115–L119) vs background maintenance loops | Email send times are decided only by BullMQ delayed jobs. The outbox relay and the startup reconciler are recovery mechanisms, not schedulers, and use no cron library | L117 bans cron libraries and OS cron. It doesn't ban recovery |
| I-08 | React or Next.js (L42) | Vite + React SPA with the Vite dev proxy to Express | The backend must be Express (L35), so Next.js server features would duplicate it |
| I-09 | Who sees the BullMQ dashboard (L63) | Signed-in users listed in `ADMIN_EMAILS`, read-only | Prevents exposing job data or admin controls |
| I-10 | Reviewer access to a running instance | None. The demo video is the primary submission (decision D7) | Developer decision. No deployment required by the brief |
| I-11 | Minimum delay value (L84) | Default 2000 ms (`MIN_DELAY_BETWEEN_EMAILS_MS`), documented in the README | Matches the brief's example |

## Open items

| ID | Item | Blocks |
|---|---|---|
| O-01 | ~~Export the Figma frames to `docs/assignment/figma/`~~ **Closed:** the design screenshots were supplied during development and the UI follows them (differences are listed in the README); the frames were not added to the repository | UI-05, UI-09, I-03 |
