import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ApiError, api } from '../api/client';
import { ArrowLeftIcon, ChevronDownIcon, ClockIcon, PaperclipIcon } from '../components/icons';
import { EditorToolbar } from '../components/compose/EditorToolbar';
import { RecipientField, type UploadSummary } from '../components/compose/RecipientField';
import { SendLaterPopover } from '../components/compose/SendLaterPopover';
import { Spinner } from '../components/ui/Spinner';
import { useToast } from '../components/ui/Toast';
import { usePolling } from '../hooks/usePolling';
import { formatDateTime } from '../lib/format';
import { linkHandler, navigate } from '../router';

const MAX_RECIPIENTS = 5000; // backend MAX_RECIPIENTS_PER_BATCH

type ErrorKey = 'senderId' | 'recipients' | 'subject' | 'body' | 'scheduledAt' | 'delayBetweenMs' | 'hourlyLimit' | 'form';
type Errors = Partial<Record<ErrorKey, string>>;
/** Request fields the API reports validation errors for; anything else is shown above the form. */
const SERVER_FIELDS = new Set<ErrorKey>(['senderId', 'recipients', 'subject', 'body', 'scheduledAt', 'delayBetweenMs', 'hourlyLimit']);

const ICON_BUTTON = 'rounded-md p-1.5 text-brand-600 hover:bg-brand-50 disabled:cursor-not-allowed disabled:text-gray-300 disabled:hover:bg-transparent';
const SMALL_INPUT = 'h-8 w-12 rounded-md border border-line px-2 text-center text-xs placeholder:text-gray-400 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-100 aria-invalid:border-red-400';

export function ComposePage() {
  const toast = useToast();
  const ids = { from: useId(), to: useId(), subject: useId(), delay: useId(), limit: useId(), body: useId() };
  const senders = usePolling(api.senders, 'senders', 60_000);
  const [senderId, setSenderId] = useState('');
  const [recipients, setRecipients] = useState<string[]>([]);
  const [upload, setUpload] = useState<UploadSummary | null>(null);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [delaySeconds, setDelaySeconds] = useState('');
  const [hourlyLimit, setHourlyLimit] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [popover, setPopover] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [lastPicked, setLastPicked] = useState<Date | null>(null);
  // One key per compose session: a retried or double-clicked submit returns the same batch.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  const active = senders.data?.filter((s) => s.active) ?? [];
  const firstSenderId = active[0]?.id;
  useEffect(() => {
    if (!senderId && firstSenderId) setSenderId(firstSenderId);
  }, [firstSenderId, senderId]);
  const noSender = senders.data !== undefined && active.length === 0;

  const clear = (key: ErrorKey) => setErrors((e) => (e[key] ? { ...e, [key]: undefined } : e));

  /** Everything except the start time, which the Send Later popover supplies. */
  function validateFields(): Errors {
    const errs: Errors = {};
    if (!senderId) errs.senderId = 'Choose a sender';
    if (recipients.length === 0) errs.recipients = 'Add at least one recipient, or upload a CSV/text list';
    else if (recipients.length > MAX_RECIPIENTS) errs.recipients = `At most ${MAX_RECIPIENTS} recipients per batch (you have ${recipients.length})`;
    if (!subject.trim()) errs.subject = 'Subject is required';
    else if (/[\r\n]/.test(subject)) errs.subject = 'Subject must be a single line';
    if (!body.trim()) errs.body = 'Body is required';
    const delay = Number(delaySeconds || '0');
    if (!Number.isFinite(delay) || delay < 0 || delay > 3600) errs.delayBetweenMs = 'Delay must be 0–3600 seconds';
    if (hourlyLimit !== '' && !(Number.isInteger(Number(hourlyLimit)) && Number(hourlyLimit) >= 1)) errs.hourlyLimit = 'Hourly limit must be a whole number of at least 1';
    return errs;
  }

  function openSendLater() {
    const errs = validateFields();
    setErrors(errs);
    if (Object.keys(errs).length === 0) setPopover(true);
  }

  const closePopover = useCallback(() => setPopover(false), []);

  async function schedule(at: Date) {
    setLastPicked(at);
    if (at.getTime() < Date.now() - 60_000) {
      setErrors({ scheduledAt: 'The start time must not be in the past' });
      return;
    }
    setSubmitting(true);
    setErrors({});
    try {
      const batch = await api.createBatch({
        senderId,
        recipients,
        subject: subject.trim(),
        body,
        scheduledAt: at.toISOString(),
        ...(delaySeconds !== '' ? { delayBetweenMs: Math.round(Number(delaySeconds) * 1000) } : {}),
        ...(hourlyLimit !== '' ? { hourlyLimit: Number(hourlyLimit) } : {}),
      }, idempotencyKey);
      toast(`Scheduled ${batch.recipientCount} email${batch.recipientCount === 1 ? '' : 's'} starting ${formatDateTime(batch.scheduledAt)}`, 'success');
      navigate('/');
    } catch (err) {
      if (err instanceof ApiError && err.details.length) {
        const fromServer: Errors = {};
        for (const d of err.details) {
          const field = d.path.split('.')[0] as ErrorKey;
          fromServer[SERVER_FIELDS.has(field) ? field : 'form'] ??= d.message;
        }
        setErrors(fromServer);
        if (!fromServer.scheduledAt) setPopover(false);
      } else {
        setErrors({ form: err instanceof Error ? err.message : 'Scheduling failed' });
        setPopover(false);
      }
    } finally {
      setSubmitting(false);
    }
  }

  const rowError = (key: ErrorKey) => errors[key] && <p className="pl-[68px] pt-1 text-[11px] text-red-600">{errors[key]}</p>;

  return (
    <div className="min-h-screen">
      <header className="flex items-center gap-3 px-4 py-4 sm:px-6">
        <a href="/" onClick={linkHandler('/')} aria-label="Back to dashboard" className="rounded-md p-1 text-gray-700 hover:bg-surface">
          <ArrowLeftIcon className="size-5" />
        </a>
        <h1 className="flex-1 text-lg font-medium sm:text-xl">Compose New Email</h1>
        <div className="relative flex items-center gap-1.5">
          <button type="button" disabled aria-label="Attach files" title="Attachments are not supported: the scheduling API sends text-only emails" className={ICON_BUTTON}>
            <PaperclipIcon className="size-4" />
          </button>
          <button type="button" onClick={openSendLater} aria-label="Choose send time" title="Choose send time" disabled={noSender} className={ICON_BUTTON}>
            <ClockIcon className="size-4" />
          </button>
          <button type="button" onClick={openSendLater} disabled={noSender || submitting} aria-haspopup="dialog" aria-expanded={popover}
            className="ml-1 inline-flex items-center gap-2 rounded-full border border-brand-600 px-4 py-1.5 text-xs font-medium text-brand-600 hover:bg-brand-50 disabled:opacity-50">
            {submitting && <Spinner className="size-3" />} Send Later
          </button>
          {popover && <SendLaterPopover initial={lastPicked} submitting={submitting} error={errors.scheduledAt} onCancel={closePopover} onDone={(at) => void schedule(at)} />}
        </div>
      </header>

      <main className="mx-auto max-w-[680px] px-4 pb-12">
        {errors.form && <p role="alert" className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{errors.form}</p>}
        {noSender && (
          <p role="alert" className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
            No active sender is configured for your account. Create one with <code>npm run sender:ethereal</code> in <code>backend/</code>.
          </p>
        )}
        {senders.error && !senders.data && <p role="alert" className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">Could not load your senders: {senders.error.message}</p>}

        <div className="flex items-center gap-3 py-2">
          <label htmlFor={ids.from} className="w-14 shrink-0 text-xs text-gray-600">From</label>
          <div className="relative">
            <select id={ids.from} value={senderId} onChange={(e) => { setSenderId(e.target.value); clear('senderId'); }} disabled={!active.length}
              className="appearance-none rounded-md bg-surface py-1.5 pl-3 pr-8 text-[13px] focus:outline-none focus:ring-2 focus:ring-brand-100">
              {senders.data === undefined && <option value="">Loading senders…</option>}
              {active.map((s) => <option key={s.id} value={s.id}>{s.fromEmail}</option>)}
            </select>
            <ChevronDownIcon className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-gray-500" />
          </div>
        </div>
        {rowError('senderId')}

        <RecipientField id={ids.to} recipients={recipients} onChange={(r) => { setRecipients(r); if (!r.length) setUpload(null); }}
          upload={upload} onUpload={setUpload} error={errors.recipients} onError={(m) => setErrors((e) => ({ ...e, recipients: m }))} />

        <div className="flex items-center gap-3 border-b border-line py-2.5">
          <label htmlFor={ids.subject} className="w-14 shrink-0 text-xs text-gray-600">Subject</label>
          <input id={ids.subject} value={subject} onChange={(e) => { setSubject(e.target.value); clear('subject'); }} placeholder="Subject" maxLength={998}
            aria-invalid={Boolean(errors.subject)} className="flex-1 bg-transparent py-1 text-[13px] placeholder:text-gray-400 focus:outline-none" />
        </div>
        {rowError('subject')}

        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 py-3">
          <div className="flex items-center gap-2">
            <label htmlFor={ids.delay} className="text-xs text-gray-600">Delay between 2 emails</label>
            <input id={ids.delay} type="number" inputMode="decimal" min={0} max={3600} step="any" value={delaySeconds} placeholder="00"
              onChange={(e) => { setDelaySeconds(e.target.value); clear('delayBetweenMs'); }} aria-invalid={Boolean(errors.delayBetweenMs)}
              aria-describedby={`${ids.delay}-unit`} title="Seconds between two emails of this batch (never below the server minimum)" className={SMALL_INPUT} />
            <span id={`${ids.delay}-unit`} className="text-[11px] text-gray-400">sec</span>
          </div>
          <div className="flex items-center gap-2">
            <label htmlFor={ids.limit} className="text-xs text-gray-600">Hourly Limit</label>
            <input id={ids.limit} type="number" inputMode="numeric" min={1} step={1} value={hourlyLimit} placeholder="00"
              onChange={(e) => { setHourlyLimit(e.target.value); clear('hourlyLimit'); }} aria-invalid={Boolean(errors.hourlyLimit)}
              title="Emails per hour for this batch; empty uses the sender's limit" className={SMALL_INPUT} />
          </div>
        </div>
        {(errors.delayBetweenMs || errors.hourlyLimit) && <p className="pb-2 text-[11px] text-red-600">{errors.delayBetweenMs ?? errors.hourlyLimit}</p>}

        <div className={`rounded-xl bg-[#f7f7f7] p-3 ${errors.body ? 'ring-1 ring-red-300' : ''}`}>
          <EditorToolbar target={bodyRef} />
          <label htmlFor={ids.body} className="sr-only">Body</label>
          <textarea ref={bodyRef} id={ids.body} value={body} onChange={(e) => { setBody(e.target.value); clear('body'); }} placeholder="Type Your Reply..."
            aria-invalid={Boolean(errors.body)} className="mt-2 block h-72 w-full resize-y bg-transparent px-2 py-1 text-[13px] leading-relaxed placeholder:text-gray-400 focus:outline-none sm:h-80" />
        </div>
        {errors.body && <p className="pt-1 text-[11px] text-red-600">{errors.body}</p>}
      </main>
    </div>
  );
}
