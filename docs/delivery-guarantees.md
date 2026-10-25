# Delivery guarantees

The detailed reference behind the [README's Project overview section](../README.md#project-overview): every state transition, failure case and recovery path, with the tests that prove them. Requirements: PERS-01 to PERS-04 in [assignment/requirements.md](assignment/requirements.md) (brief L19, L65–L66, L120–L124).

In short: a scheduled email is never lost and never sent twice automatically, and it is never sent before its scheduled time or before the send slot the rate limiter reserved for it. Emails over a limit are deferred, never dropped.

**Not promised: exactly-once delivery.** If the worker dies after the SMTP server received the message but before the server's reply was saved, nobody can know whether it was delivered. The scheduler then chooses **at-most-once**: the email becomes `UNKNOWN` and is never resent automatically. A user may retry it explicitly, accepting that this could deliver a duplicate. Every email carries a fixed `Message-ID: <email-id@sender-domain>`, so a duplicate can always be identified.

## Email lifecycle

```
SCHEDULED ──slot reserved for later──► DEFERRED (next_attempt_at = slot; same job re-delayed; no attempt counted)
SCHEDULED / DEFERRED ──slot now, claim──► PROCESSING ──250 OK──► SENT
    ▲                    │
    │                    ├── 4xx reply, or connection failed before the body was sent
    └── retry_scheduled ─┤      (attempts left: back to SCHEDULED with next_attempt_at)
                         ├── same, attempts exhausted ──────────────► FAILED
                         ├── 5xx reply / bad credentials / bad address ► FAILED
                         ├── body sent, no reply (timeout, dropped) ──► UNKNOWN
                         └── worker died (claim expired) ────────────► UNKNOWN
SCHEDULED / DEFERRED ──user cancel──► CANCELLED
FAILED / UNKNOWN ──user retry──► SCHEDULED (fresh attempt budget)
UNKNOWN ──late 250 OK from the original attempt──► SENT ("sent_late" event)
```

Every transition is a conditional update on the expected current status and attempt number, written together with an `email_events` row. Two actors can never both apply a transition.

## Why no email is sent twice

1. **One job per email.** The job id is `email-<emailId>`. The API, the outbox relay and the reconciler can all publish the same email; BullMQ keeps one job.
2. **Atomic claim.** Before sending, the worker runs `UPDATE … SET status = 'PROCESSING' WHERE status = <status it read> AND attempts = <attempts it read>`, after checking that the email is due and holds a send slot for now. Only one run can win. Any other run of the same email (duplicate job, stalled-job redelivery, second worker) does not send:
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

## Rate limits and pacing

Every send needs a **reserved slot**. One Redis Lua script finds and reserves it atomically, so all workers share the same limits; no counter lives in a worker's memory. The script uses Redis server time.

| Rule | Scope |
|---|---|
| `MIN_DELAY_BETWEEN_EMAILS_MS` between any two sends | Per sender, across all its batches |
| The batch's delay between its emails, which also keep their recipient order | Per batch; the effective gap is `max(MIN_DELAY_BETWEEN_EMAILS_MS, batch delay)` |
| `MAX_EMAILS_PER_HOUR_PER_SENDER` per window, lowered by the sender's own `hourly_limit` | Per sender |
| The batch's `hourlyLimit` per window (at most the sender's limit) | Per batch |
| `MAX_EMAILS_PER_HOUR` per window (0 = off) | All senders |

Windows are `RATE_LIMIT_WINDOW_MS` long (one hour by default) and start at multiples of that length since the Unix epoch, so the default gives UTC clock hours.

**How a send goes:**
1. When its job fires and the email is due, the worker asks for a slot. The script returns the earliest time that satisfies every rule above, skipping windows that are full, and reserves it. Asking again for the same email returns the same slot, so duplicates and repeated jobs never count twice.
2. **Slot later than now:** the email becomes `DEFERRED` with `next_attempt_at` = the slot, and the same BullMQ job is re-delayed to that time. A deferral is not a send attempt (`attempts` is unchanged) and does not use another place in a window. When the job fires again, the email gets its reserved slot back.
3. **Slot now:** the atomic claim and the send follow, as described above.

**Counting.** An attempt counts towards a window when its slot is reserved, even if SMTP then fails. After a **temporary** failure, the email's reservation and its spacing entry are released, and the retry must reserve a new slot, which counts again. Window counters are never decremented, so concurrent retries cannot overbook a window. After any other outcome (sent, failed, `UNKNOWN`) the reservation is used up.

**If Redis cannot be reached,** no slot is granted and nothing is sent. The email stays in PostgreSQL and its job tries again a few seconds later (or is re-created by the reconciler).

**Order within a batch** follows the recipient order. With several jobs running at once, emails released at the same moment can swap places, by at most the number of jobs that run in parallel (RATE-07, I-05). The gaps are never shortened.

**Sender limit reached (SLACK-03 trigger).** When a reservation fills a sender's limit for a window, a `rate_limit_events` row is inserted with `ON CONFLICT DO NOTHING`. Only the worker whose insert succeeds queues a notification job, with the id `ratelimit-<senderId>-<windowStart>`, so there is one notification per sender per window. Batch and global limits defer emails without this notification. A deferred email that fills a later window triggers that window's event when its slot is reserved.

| `notification_status` | Meaning |
|---|---|
| `PENDING` | Recorded; not handled yet |
| `SKIPPED` | The sender's user has no Slack connection (`notification_error` = "Slack not connected"); no error, no retry |
| `SENT` | The Slack message was delivered (`chat.postMessage`, or the install's incoming webhook if the bot is not in the channel); `notified_at` is set |
| `FAILED` | Delivery failed: the token was revoked (the connection is then removed), Slack rejected the message, or a temporary Slack error persisted through BullMQ's 3 attempts |

If queueing the notification fails, the event stays `PENDING` and the reconciler queues it, but only when its job is missing, and only for events from the last 24 hours.

**Recovery.** Deferred emails live in PostgreSQL (`DEFERRED`, `next_attempt_at`). After a worker crash or the loss of Redis jobs, the reconciler re-creates their jobs for their reserved times.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `WORKER_CONCURRENCY` | 5 | Jobs each worker process runs in parallel (1–50) |
| `MIN_DELAY_BETWEEN_EMAILS_MS` | 2000 | Minimum gap between any two sends of a sender (0–3,600,000) |
| `MAX_EMAILS_PER_HOUR_PER_SENDER` | 50 | Sends per sender per window (1–100,000) |
| `MAX_EMAILS_PER_HOUR` | 0 | Sends per window across all senders; 0 disables it (0–1,000,000) |
| `RATE_LIMIT_WINDOW_MS` | 3600000 | Window length (1,000–86,400,000); shorter values only for tests and demos |
| `SEND_MAX_ATTEMPTS` | 5 | Total attempts for temporary failures |
| `SEND_BACKOFF_MS` | 5000 | Base retry delay (minimum 500) |
| `PROCESSING_LEASE_MS` | 120000 | How long a worker's claim is valid |
| `OUTBOX_POLL_MS` | 2000 | Outbox relay interval |
| `RECONCILE_INTERVAL_MS` | 300000 | Reconciler interval (it also runs at worker start) |

The outbox relay and the reconciler are recovery loops, not schedulers. Send times are decided only by BullMQ delayed jobs (interpretation I-07; no cron).

## Known limits

- **Ambiguous outcomes need a human decision.** `UNKNOWN` is shown as "Unconfirmed" in the Sent view, with the reason. Retrying it may duplicate the email.
- **A worker that is hung (not dead) beyond the lease** may see its email marked `UNKNOWN` while its SMTP call is still running. If that call later succeeds, the email is corrected to `SENT` (`sent_late` event), so the record ends up accurate.
- **Recovery timing.** After a worker crash mid-send, the email becomes `UNKNOWN` once its claim expires (up to `PROCESSING_LEASE_MS` plus one reconciler interval). BullMQ hands the crashed job to another worker after its lock expires (about 30 s); that run skips the email.
- **A failed reservation release can let one send go uncounted.**
  - Normally: after every attempt the worker releases the email's reservation binding in Redis (the reconciler does the same for emails whose worker died).
  - If Redis is unavailable at exactly that moment, the release fails and the binding stays until it expires, 5 minutes after its slot.
  - If a user then manually retries that email within those 5 minutes, the retry can reuse the old, already-counted slot instead of reserving a new one, so that one send is not counted against the window.
  - Both conditions are needed (a Redis failure during the release *and* a manual retry within the grace period). At most one send per occurrence is affected; normal operation is not.
- **An identical replay with an explicit delay below the minimum can be rejected.**
  - A batch stores only its effective delay, `max(MIN_DELAY_BETWEEN_EMAILS_MS, requested delay)`. Neither the requested delay nor the minimum in effect at creation is stored.
  - Example: a request asks for `delayBetweenMs: 500` while the minimum is 2000, so the batch stores 2000. The minimum is then changed to 3000. Replaying the same request with the same `Idempotency-Key` compares 500 (now effectively 3000) with the stored 2000, and gets `409 IDEMPOTENCY_KEY_REUSED` instead of the original batch.
  - No duplicate batch is created. Without a schema change the system cannot always tell an identical request from a changed one. Replays that omit the delay, or that send a delay at or above the minimum, are not affected.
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
| R1 | Two workers × concurrency 5, 50 emails in two batches: no window over the limit, both gaps kept, deferred jobs queued, each sent once at its slot, one notification event per filled window | `rate-limits` |
| R2 | Retries after temporary failures: every attempt is a reservation and no window is overbooked | `rate-limits` |
| R3 | Deferred emails survive a worker crash and the loss of their Redis jobs, and send once at their slots | `rate-limits` |

The limiter itself is tested against Redis with a fixed clock (`test/integration/send-slot-limiter.test.ts`): window boundaries, both gaps, idempotency, each cap, ordering, no blocking between batches, 1000 emails over five windows of 200, concurrent callers on separate connections, and release semantics. Notification triggers are tested in `test/integration/rate-limit-notifications.test.ts`.

### Open issue: intermittent reliability-test failures (unresolved)

- **What happened:** scenarios 6 (SMTP 421, 421, 250 retry flow) and 8 (worker crash after the server received the message → `UNKNOWN`, no automatic resend) failed together in 1 of 9 full `npm test` runs (Phase 4 checkpoint review, 2026-10-24). Both then passed in 5 consecutive full runs, in 2 isolated runs of `smtp-failures.test.ts`, and in the latest full run.
- **Second occurrence, different scenario:** scenario 5 (two worker processes → each email sent exactly once) failed once in a full run on 2026-10-25, during the search-indexing stage. Only the test's name was captured, not its assertion. In that same run the test worker processes were (wrongly) indexing into the development search alias; that was fixed, but it is not proven to be the cause. Scenario 5 then passed in 3 isolated runs and in every later full run.
- **Root cause: not confirmed.** The failing run's assertion messages were not captured. Possible causes, none proven:
  - another process using the test database or Redis DB 15 at the same time;
  - for scenario 8, a roughly 20 s margin between the test's 75 s wait and BullMQ's stalled-job recovery (one queue-wide check per 30 s, and a job must be seen without a lock in two consecutive checks).
- **No application defect observed:** every observed behaviour matched the guarantees in this document.
- **Diagnostics:** both scenarios print a state snapshot on failure (`backend/test/helpers/reliability.ts`, `backend/test/reliability/smtp-failures.test.ts`): job state and counters, email row, event history, SMTP sink counts, and worker exit state with recent log lines. If either scenario fails again, keep the full test output and run the suite with no other test or worker processes using the test database or Redis DB 15.
- **Not related:** the later fix to the test helper's shutdown timer (`backend/test/helpers/processes.ts`) only stopped test-file processes from staying alive about 60 s after their tests. It does not explain or resolve this failure.

### Resolved: a timing assumption in one integration test (not an application defect)

This is separate from the two unresolved failures above, which remain unexplained.

- **What happened:** on 2026-10-25 the integration test "does not send a deferred email that was cancelled meanwhile" (`backend/test/integration/email-send-processor.test.ts`) failed once in a full run: it expected 1 email sent and saw 2. It passed in 10 isolated runs straight after.
- **Cause (confirmed):** the test used the current time as its clock without aligning it to a rate-limit window. The worker treats a send slot less than 250 ms away as due now (`DUE_TOLERANCE_MS`). When the clock fell in the last 250 ms of a minute, the second email's deferred slot (the start of the next minute) counted as due, so it was sent at once, in the next window. Estimated from that timing window (250 ms out of every 60 s), about 0.4 % of runs would be affected; this is an estimate, not a measured failure rate.
- **Reproduction:** a copy of the test with the clock pinned 100 ms before a window boundary reproduced the failure (2 sent); with the clock in the middle of a window it passed (1 sent).
- **Not an application defect:** the limit held, because the second email was counted in the next window. Only the test's expectation depended on the time of day the test ran.
- **Fix (test only):** the test clock is now aligned to 1 s after the start of a rate-limit window, like the neighbouring rate-limit tests (`clock = Math.floor(clock / WINDOW) * WINDOW + 1000`). This makes the test deterministic with respect to the window-boundary timing: its clock can no longer fall within 250 ms of a boundary. The test then passed 20 of 20 isolated runs; that confirms the fix in practice but is not on its own proof that no other cause could make the test fail.
