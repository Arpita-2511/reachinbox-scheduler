import type { Email, EmailStatus } from '../../api/types';
import { formatWeekdayTime } from '../../lib/format';
import { ClockIcon } from '../icons';

const PILL = 'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium';

const STYLES: Record<EmailStatus, { label: string; className: string }> = {
  SCHEDULED: { label: 'Scheduled', className: 'bg-schedule-50 text-schedule-600 ring-1 ring-inset ring-schedule-200' },
  PROCESSING: { label: 'Sending', className: 'bg-blue-50 text-blue-700 ring-1 ring-inset ring-blue-200' },
  DEFERRED: { label: 'Deferred', className: 'bg-schedule-50 text-schedule-600 ring-1 ring-inset ring-schedule-200' },
  SENT: { label: 'Sent', className: 'bg-surface text-gray-600 ring-1 ring-inset ring-line' },
  FAILED: { label: 'Failed', className: 'bg-red-50 text-red-700 ring-1 ring-inset ring-red-200' },
  UNKNOWN: { label: 'Unconfirmed', className: 'bg-gray-100 text-gray-700 ring-1 ring-inset ring-gray-300' },
  CANCELLED: { label: 'Cancelled', className: 'bg-gray-100 text-gray-500 ring-1 ring-inset ring-gray-300' },
};

export function StatusBadge({ status }: { status: EmailStatus }) {
  const { label, className } = STYLES[status];
  return <span className={`${PILL} ${className}`}>{label}</span>;
}

/** When a waiting email will go out: a deferred email shows its new slot. */
export function sendTimeOf(email: Email): string {
  return email.status === 'DEFERRED' && email.nextAttemptAt ? email.nextAttemptAt : email.scheduledAt;
}

/** The orange clock pill of the Scheduled list ("Tue 9:15:12 AM"). */
export function SchedulePill({ email }: { email: Email }) {
  const at = sendTimeOf(email);
  const deferred = email.status === 'DEFERRED';
  return (
    <time dateTime={at} title={deferred ? 'Deferred by the hourly limit; this is its new send time' : 'Scheduled send time'} className={`${PILL} ${STYLES.SCHEDULED.className}`}>
      <ClockIcon className="size-3" />
      {formatWeekdayTime(at)}
      {deferred && <span className="font-semibold">· deferred</span>}
    </time>
  );
}
