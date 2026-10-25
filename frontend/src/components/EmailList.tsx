import type { ReactNode } from 'react';
import type { Email } from '../api/types';
import type { BatchInfo } from '../hooks/useBatches';
import { snippet } from '../lib/format';
import { linkHandler } from '../router';
import { StarIcon } from './icons';
import { Button } from './ui/Button';
import { EmptyState } from './ui/EmptyState';
import { Spinner } from './ui/Spinner';
import { SchedulePill, StatusBadge } from './ui/StatusBadge';

interface EmailListProps {
  emails: Email[] | undefined;
  batches: Map<string, BatchInfo>;
  variant: 'scheduled' | 'sent';
  loading: boolean;
  error: Error | undefined;
  errorTitle?: string | undefined;
  onRetry: () => void;
  isStarred: (id: string) => boolean;
  onToggleStar: (id: string) => void;
  empty: { title: string; description: string; action?: ReactNode };
}

/** The design's compact rows: "To: …", time or status pill, bold subject, gray preview, star. */
export function EmailList({ emails, batches, variant, loading, error, errorTitle = 'Could not load emails', onRetry, isStarred, onToggleStar, empty }: EmailListProps) {
  if (loading) {
    return <div className="flex items-center justify-center gap-3 py-16 text-sm text-gray-500"><Spinner /> Loading emails…</div>;
  }
  if (error && !emails) {
    return (
      <div role="alert" className="flex flex-col items-center gap-3 py-16 text-center">
        <p className="font-medium text-red-700">{errorTitle}</p>
        <p className="text-sm text-gray-500">{error.message}</p>
        <Button variant="secondary" onClick={onRetry}>Try again</Button>
      </div>
    );
  }
  if (!emails?.length) return <EmptyState {...empty} />;

  return (
    <ul className="divide-y divide-line border-b border-line">
      {emails.map((email) => {
        const body = batches.get(email.batchId)?.body;
        const starred = isStarred(email.id);
        return (
          <li key={email.id} className="group flex items-center gap-2 hover:bg-[#fafafa]">
            <a
              href={`/emails/${email.id}`}
              onClick={linkHandler(`/emails/${email.id}`)}
              className="flex min-w-0 flex-1 flex-col gap-1 py-3 pl-4 text-[13px] sm:flex-row sm:items-center sm:gap-4"
            >
              <span className="w-40 shrink-0 truncate font-medium">To: {email.toEmail}</span>
              <span className="flex min-w-0 flex-1 items-center gap-2">
                {variant === 'scheduled' && email.status !== 'PROCESSING' ? <SchedulePill email={email} /> : <StatusBadge status={email.status} />}
                <span className="truncate">
                  <span className="font-semibold">{email.subject}</span>
                  {body && <span className="text-gray-400"> - {snippet(body)}</span>}
                </span>
              </span>
            </a>
            <button
              type="button"
              onClick={() => onToggleStar(email.id)}
              aria-pressed={starred}
              aria-label={starred ? 'Unstar' : 'Star'}
              title="Star (saved in this browser only)"
              className="mr-3 rounded-md p-1.5 text-gray-300 hover:bg-surface hover:text-gray-500 aria-pressed:text-amber-400"
            >
              <StarIcon className="size-4" fill={starred ? 'currentColor' : 'none'} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
