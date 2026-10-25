import { useCallback, useState } from 'react';
import { ApiError, api } from '../api/client';
import type { User } from '../api/types';
import { ArrowLeftIcon, ChevronDownIcon, ExternalIcon, StarIcon, TrashIcon } from '../components/icons';
import { Avatar } from '../components/ui/Avatar';
import { Button } from '../components/ui/Button';
import { Spinner } from '../components/ui/Spinner';
import { StatusBadge, sendTimeOf } from '../components/ui/StatusBadge';
import { useToast } from '../components/ui/Toast';
import { useBatch } from '../hooks/useBatches';
import { usePolling } from '../hooks/usePolling';
import { useStars } from '../hooks/useStars';
import { formatDateTime, formatMonthDayTime } from '../lib/format';
import { linkHandler } from '../router';

const ICON_BUTTON = 'rounded-md p-1.5 text-gray-400 hover:bg-surface hover:text-gray-700 disabled:opacity-40';
const WAITING = new Set(['SCHEDULED', 'PROCESSING', 'DEFERRED']);

export function EmailDetailPage({ id, user }: { id: string; user: User }) {
  const toast = useToast();
  const stars = useStars();
  const email = usePolling(useCallback(() => api.email(id), [id]), id, 5000);
  const batch = useBatch(email.data?.batchId);
  const [details, setDetails] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  const data = email.data;
  const back = data && !WAITING.has(data.status) ? '/sent' : '/';
  const starred = stars.isStarred(id);
  const cancellable = data?.status === 'SCHEDULED' || data?.status === 'DEFERRED';

  async function cancel() {
    if (!confirm('Cancel this scheduled email? It will not be sent.')) return;
    setCancelling(true);
    try {
      await api.cancelEmail(id);
      toast('Scheduled email cancelled', 'info');
      email.refresh();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not cancel the email', 'error');
    } finally {
      setCancelling(false);
    }
  }

  return (
    <div className="min-h-screen">
      <header className="flex items-center gap-3 px-4 py-4 sm:px-6">
        <a href={back} onClick={linkHandler(back)} aria-label="Back to list" className="rounded-md p-1 text-gray-700 hover:bg-surface">
          <ArrowLeftIcon className="size-5" />
        </a>
        <h1 className="min-w-0 flex-1 truncate text-lg font-medium sm:text-xl">{data?.subject ?? (email.error ? 'Email' : 'Loading…')}</h1>
        <div className="flex items-center gap-1">
          <button type="button" onClick={() => stars.toggle(id)} aria-pressed={starred} aria-label={starred ? 'Unstar' : 'Star'} title="Star (saved in this browser only)"
            className={`${ICON_BUTTON} aria-pressed:text-amber-400`}>
            <StarIcon className="size-4" fill={starred ? 'currentColor' : 'none'} />
          </button>
          {cancellable && (
            <button type="button" onClick={() => void cancel()} disabled={cancelling} aria-label="Cancel scheduled send" title="Cancel scheduled send" className={ICON_BUTTON}>
              {cancelling ? <Spinner className="size-4" /> : <TrashIcon className="size-4" />}
            </button>
          )}
          <span className="mx-2 h-5 border-l border-line" aria-hidden />
          <Avatar name={user.name} src={user.avatarUrl} className="size-7 text-[11px]" />
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-4 pb-12 sm:px-6">
        {!data && email.loading && <div className="flex justify-center py-16 text-gray-500"><Spinner /></div>}
        {!data && email.error && (
          <div role="alert" className="flex flex-col items-center gap-3 py-16 text-center">
            <p className="font-medium text-red-700">{email.error instanceof ApiError && email.error.status === 404 ? 'This email does not exist.' : 'Could not load this email'}</p>
            <Button variant="secondary" onClick={email.refresh}>Try again</Button>
          </div>
        )}
        {data && (
          <article className="flex gap-3 pt-2">
            <Avatar name={batch?.sender.displayName ?? '?'} className="size-9 text-sm" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                <p className="text-sm">
                  <span className="font-semibold">{batch?.sender.displayName ?? '…'}</span>{' '}
                  {batch && <span className="text-xs text-gray-500">&lt;{batch.sender.fromEmail}&gt;</span>}
                </p>
                <p className="flex items-center gap-2 text-xs text-gray-500">
                  <StatusBadge status={data.status} />
                  <time dateTime={data.sentAt ?? sendTimeOf(data)}>{formatMonthDayTime(data.sentAt ?? sendTimeOf(data))}</time>
                </p>
              </div>
              <button type="button" onClick={() => setDetails((d) => !d)} aria-expanded={details} className="mt-0.5 flex items-center gap-1 text-xs text-gray-500 hover:text-gray-800">
                to {data.toEmail} <ChevronDownIcon className={`size-3 transition ${details ? 'rotate-180' : ''}`} />
              </button>
              {details && (
                <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-lg border border-line p-3 text-xs">
                  <dt className="text-gray-500">Scheduled</dt><dd>{formatDateTime(data.scheduledAt)}</dd>
                  {data.status === 'DEFERRED' && <><dt className="text-gray-500">Deferred to</dt><dd>{formatDateTime(data.nextAttemptAt)} (hourly limit reached)</dd></>}
                  <dt className="text-gray-500">Sent</dt><dd>{formatDateTime(data.sentAt)}</dd>
                  <dt className="text-gray-500">Attempts</dt><dd>{data.attempts}</dd>
                  {data.lastError && <><dt className="text-gray-500">Last error</dt><dd className="text-red-700">{data.lastError}</dd></>}
                  {data.messageId && <><dt className="text-gray-500">Message-ID</dt><dd className="break-all">{data.messageId}</dd></>}
                </dl>
              )}
              <div className="mt-6 whitespace-pre-wrap break-words text-sm leading-relaxed text-gray-800">
                {batch ? batch.body : <Spinner className="size-4 text-gray-400" />}
              </div>
              {data.previewUrl && (
                <a href={data.previewUrl} target="_blank" rel="noreferrer" className="mt-6 inline-flex items-center gap-1.5 rounded-lg bg-surface px-3 py-2 text-xs font-medium text-gray-700 hover:bg-[#ececec]">
                  <ExternalIcon className="size-3.5" /> View the delivered message on Ethereal
                </a>
              )}
            </div>
          </article>
        )}
      </main>
    </div>
  );
}
