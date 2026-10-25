import { useEffect, useRef, useState } from 'react';
import { formatMonthDayTime, toLocalInputValue } from '../../lib/format';
import { CalendarIcon } from '../icons';

/** Suggested times: tomorrow at the given hour (local time). "Tomorrow" alone means 9:00 AM. */
const SUGGESTIONS: { label: string; hour: number }[] = [
  { label: 'Tomorrow', hour: 9 },
  { label: 'Tomorrow, 10:00 AM', hour: 10 },
  { label: 'Tomorrow, 11:00 AM', hour: 11 },
  { label: 'Tomorrow, 3:00 PM', hour: 15 },
];

function tomorrowAt(hour: number): Date {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(hour, 0, 0, 0);
  return d;
}

interface SendLaterPopoverProps {
  initial: Date | null;
  submitting: boolean;
  error: string | undefined;
  onCancel: () => void;
  /** Schedules the batch to start at `at`. */
  onDone: (at: Date) => void;
}

export function SendLaterPopover({ initial, submitting, error, onCancel, onDone }: SendLaterPopoverProps) {
  const [value, setValue] = useState(initial ? toLocalInputValue(initial) : '');
  const ref = useRef<HTMLDivElement>(null);
  const picked = value ? new Date(value) : null;
  const valid = picked !== null && !Number.isNaN(picked.getTime());

  useEffect(() => {
    ref.current?.querySelector('input')?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onCancel();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onCancel]);

  return (
    <div ref={ref} role="dialog" aria-label="Send later" className="absolute right-0 top-full z-30 mt-2 w-[min(18rem,calc(100vw-2rem))] rounded-lg border border-line bg-white p-4 shadow-lg">
      <p className="text-[13px] font-semibold">Send Later</p>
      <label className="relative mt-3 block border-b border-line">
        <span className="sr-only">Pick date and time</span>
        <input
          type="datetime-local"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="w-full bg-transparent py-1.5 pr-6 text-xs text-gray-700 focus:outline-none [&::-webkit-calendar-picker-indicator]:opacity-0"
        />
        <CalendarIcon className="pointer-events-none absolute right-0 top-1/2 size-3.5 -translate-y-1/2 text-gray-500" />
        {!value && <span className="pointer-events-none absolute left-0 top-1/2 -translate-y-1/2 bg-white pr-2 text-xs text-gray-400">Pick date &amp; time</span>}
      </label>
      <ul className="mt-2">
        {SUGGESTIONS.map(({ label, hour }) => {
          const at = tomorrowAt(hour);
          const selected = value === toLocalInputValue(at);
          return (
            <li key={label}>
              <button type="button" onClick={() => setValue(toLocalInputValue(at))} title={formatMonthDayTime(at)} aria-pressed={selected}
                className={`w-full rounded-md px-1 py-1.5 text-left text-xs ${selected ? 'bg-brand-50 font-medium text-gray-900' : 'text-gray-700 hover:bg-surface'}`}>
                {label}
              </button>
            </li>
          );
        })}
      </ul>
      {error && <p role="alert" className="mt-2 text-[11px] text-red-600">{error}</p>}
      <div className="mt-4 flex items-center justify-end gap-3">
        <button type="button" onClick={onCancel} className="px-2 py-1 text-xs font-medium text-gray-700 hover:text-gray-900">Cancel</button>
        <button type="button" disabled={!valid || submitting} onClick={() => valid && onDone(picked)}
          className="rounded-full border border-brand-600 px-4 py-1 text-xs font-medium text-brand-600 hover:bg-brand-50 disabled:opacity-50">
          {submitting ? 'Scheduling…' : 'Done'}
        </button>
      </div>
    </div>
  );
}
