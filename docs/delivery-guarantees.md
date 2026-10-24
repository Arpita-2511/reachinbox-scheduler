# Delivery guarantees

What the scheduler promises about each email, what it does not promise, and why.
Requirements: PERS-01 to PERS-04 in [assignment/requirements.md](assignment/requirements.md) (brief L19, L65–L66, L120–L124).

## Summary

| Promise | How it is achieved |
|---|---|
| A scheduled email is never lost: not on API crashes, worker crashes, restarts, or Redis data loss | PostgreSQL is the source of truth. A transactional outbox and a reconciler re-create any missing BullMQ job from it |
| An email is never sent before its scheduled time | Each email is a BullMQ delayed job, and the worker's claim also checks `scheduled_at` / `next_attempt_at` |
| After a restart, future emails still go out at their original time | Delayed jobs live in Redis with AOF persistence. If Redis lost them, the reconciler re-creates them with the remaining delay |
| An email is **never sent twice automatically** | Atomic claim, at-most-once handling of uncertain outcomes, and stable job ids (details below) |
| Temporary SMTP problems are retried; permanent ones are not | Failures are classified per attempt, with exponential backoff |

**Not promised: exactly-once delivery.** If the worker dies after the SMTP server received the message but before the server's reply was saved, nobody can know whether it was delivered. The scheduler then chooses **at-most-once**: the email becomes `UNKNOWN` and is never resent automatically. A user may retry it explicitly, accepting that this could deliver a duplicate. Every email carries a fixed `Message-ID: <email-id@sender-domain>`, so a duplicate can always be identified.

## Email lifecycle

```
SCHEDULED ──claim──► PROCESSING ──250 OK──► SENT
    ▲                    │
    │                    ├── 4xx reply, or connection failed before the body was sent
    └── retry_scheduled ─┤      (attempts left: back to SCHEDULED with next_attempt_at)
                         ├── same, attempts exhausted ──────────────► FAILED
                         ├── 5xx reply / bad credentials / bad address ► FAILED
                         ├── body sent, no reply (timeout, dropped) ──► UNKNOWN
                         └── worker died (claim expired) ────────────► UNKNOWN
SCHEDULED ──user cancel──► CANCELLED
FAILED / UNKNOWN ──user retry──► SCHEDULED (fresh attempt budget)
UNKNOWN ──late 250 OK from the original attempt──► SENT ("sent_late" event)
```

Every transition is a conditional update on the expected current status and attempt number, written together with an `email_events` row. Two actors can never both apply a transition.

## Why no email is sent twice

1. **One job per email.** The job id is `email-<emailId>`. The API, the outbox relay and the reconciler can all publish the same email; BullMQ keeps one job.
2. **Atomic claim.** Before sending, the worker runs `UPDATE … SET status = 'PROCESSING' WHERE status = 'SCHEDULED' AND <due>`. Only one run can win. Any other run of the same email (duplicate job, stalled-job redelivery, second worker) does not send:
   - already `SENT`, `FAILED`, `UNKNOWN` or `CANCELLED`: skipped;
   - `PROCESSING` with a valid claim: the job waits until the claim expires and looks again;
   - `PROCESSING` with an expired claim: marked `UNKNOWN`, not sent.
3. **Claims expire (lease).** A claim lasts `PROCESSING_LEASE_MS` (default 2 minutes, well above the SMTP timeouts of 10 + 10 + 30 s). A worker that dies mid-send leaves an expired claim, which is resolved to `UNKNOWN` by the next run of that job or by the reconciler.
4. **Retries only when non-delivery is certain.** The mailer records whether the whole message body had been handed to the connection. A failure is only retried if the server explicitly refused (4xx), or if the connection failed before the body was sent. Once the body is out, a missing reply means `UNKNOWN`.
5. **Re-delays, not new jobs.** Retries and early firings move the *same* job back to BullMQ's delayed set (`moveToDelayed` + `DelayedError`). BullMQ's own retry mechanism is disabled (`attempts: 1`), and attempts are counted in PostgreSQL.

## Why no email is lost

| Failure | Recovery |
|---|---|
| API crashes (or Redis is down) after the batch was saved but before its jobs were queued | The batch, its emails and one `outbox` row per email are committed in one transaction. The worker's outbox relay publishes unpublished rows every `OUTBOX_POLL_MS`; a failed publish is retried after 10 s. Several relays can run safely (`FOR UPDATE SKIP LOCKED`) |
| Worker stopped or crashed before a job was due | The job stays delayed in Redis and the next worker runs it on time |
| Redis restarted | AOF persistence (`appendonly yes`) keeps delayed jobs. `noeviction` ensures Redis never drops job keys under memory pressure |
| Redis lost its data | The reconciler (at worker start and every `RECONCILE_INTERVAL_MS`) compares every `SCHEDULED` email with BullMQ and re-creates missing jobs with the remaining delay |
| Redis unreachable while the worker keeps running | The worker's Redis connections reconnect automatically. The relay and reconciler resume, and jobs that came due during the outage run as soon as Redis is back |
| Worker shut down with Ctrl+C / SIGTERM | Shutdown stops the relay and reconciler, lets the job in progress finish, then closes the queue, Redis and PostgreSQL connections and logs `Shutdown complete` |

## Failure classification

| SMTP outcome | Classification | Result |
|---|---|---|
| `250` | success | `SENT` |
| `4xx` reply at any stage (e.g. 421, 450, 451) | temporary | retried with backoff, up to `SEND_MAX_ATTEMPTS` |
| Connection refused / DNS / TLS / timeout **before** the body was sent | temporary | retried |
| `5xx` reply (e.g. 550, 535 authentication failed) | permanent | `FAILED` |
| Missing credentials, invalid address, message rejected locally | permanent | `FAILED` |
| Sender password cannot be decrypted (wrong `ENCRYPTION_KEY`) | permanent | `FAILED` |
| Timeout or dropped connection **after** the body was sent | ambiguous | `UNKNOWN` |

Backoff: `SEND_BACKOFF_MS × 2^(attempt − 1)`, ±20 % jitter, capped at 15 minutes (default 5 s, 10 s, 20 s, 40 s).

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `SEND_MAX_ATTEMPTS` | 5 | Total attempts for temporary failures |
| `SEND_BACKOFF_MS` | 5000 | Base retry delay (minimum 500) |
| `PROCESSING_LEASE_MS` | 120000 | How long a worker's claim is valid |
| `OUTBOX_POLL_MS` | 2000 | Outbox relay interval |
| `RECONCILE_INTERVAL_MS` | 300000 | Reconciler interval (it also runs at worker start) |

The outbox relay and the reconciler are recovery loops, not schedulers. Send times are decided only by BullMQ delayed jobs (interpretation I-07; no cron).

## Known limits

- **Ambiguous outcomes need a human decision.** `UNKNOWN` is shown as "failed" in the Sent tab, with the reason. Retrying it may duplicate the email.
- **A worker that is hung (not dead) beyond the lease** may see its email marked `UNKNOWN` while its SMTP call is still running. If that call later succeeds, the email is corrected to `SENT` (`sent_late` event), so the record ends up accurate.
- **Recovery timing.** After a worker crash mid-send, the email becomes `UNKNOWN` once its claim expires (up to `PROCESSING_LEASE_MS` plus one reconciler interval). BullMQ hands the crashed job to another worker after its lock expires (about 30 s); that run skips the email.
- **Graceful shutdown on Windows needs a real Ctrl+C.** When the process runs under `tsx watch` (`npm run dev:*`), Ctrl+C is relayed to the child with `child.kill()`, which on Windows terminates it without running the shutdown handler. Use the compiled build (`npm run build`, then `node dist/worker/index.js`) to observe a clean shutdown. A parent process can also request shutdown with the IPC message `{ "type": "shutdown" }`, which the automated tests use.

## Evidence

`npm run test:reliability` runs real API/worker processes against PostgreSQL, Redis (DB 15) and a local SMTP server (`test/reliability/`):

| # | Scenario | Test |
|---|---|---|
| 1 | Worker killed before the job is due → the next worker sends each email once, on time | `restart-recovery` |
| 2 | API crash between commit and enqueue → relay publishes | `restart-recovery` |
| 3 | Redis job data wiped → reconciler rebuilds with the original schedule | `restart-recovery` |
| 4 | Same job added repeatedly / re-added after delivery → one job, no resend | `duplicates` |
| 5 | Two worker processes → each email sent exactly once | `duplicates` |
| 6 | SMTP 421, 421, 250 → `SENT` after 3 attempts | `smtp-failures` |
| 7 | SMTP 550 → `FAILED` after 1 attempt, no retry | `smtp-failures` |
| 8 | Worker crash after the server received the message → `UNKNOWN`, never resent | `smtp-failures` |
| 9 | Cancelled email → never sent | `duplicates` |
| A | Redis outage while the worker keeps running → recovers without a restart | `restart-recovery` |
| B | Graceful shutdown of worker (with an active job) and API → `Shutdown complete`, exit 0 | `shutdown` |

### Open issue: intermittent reliability-test failure (unresolved)

- **What happened:** scenarios 6 (SMTP 421, 421, 250 retry flow) and 8 (worker crash after the server received the message → `UNKNOWN`, no automatic resend) failed together in 1 of 9 full `npm test` runs (Phase 4 checkpoint review, 2026-10-24). Both then passed in 5 consecutive full runs, in 2 isolated runs of `smtp-failures.test.ts`, and in the latest full run.
- **Root cause: not confirmed.** The failing run's assertion messages were not captured. Possible causes, none proven:
  - another process using the test database or Redis DB 15 at the same time;
  - for scenario 8, a roughly 20 s margin between the test's 75 s wait and BullMQ's stalled-job recovery (one queue-wide check per 30 s, and a job must be seen without a lock in two consecutive checks).
- **No application defect observed:** every observed behaviour matched the guarantees in this document.
- **Diagnostics:** both scenarios print a state snapshot on failure (`backend/test/helpers/reliability.ts`, `backend/test/reliability/smtp-failures.test.ts`): job state and counters, email row, event history, SMTP sink counts, and worker exit state with recent log lines. If either scenario fails again, keep the full test output and run the suite with no other test or worker processes using the test database or Redis DB 15.
- **Not related:** the later fix to the test helper's shutdown timer (`backend/test/helpers/processes.ts`) only stopped test-file processes from staying alive about 60 s after their tests. It does not explain or resolve this failure.
