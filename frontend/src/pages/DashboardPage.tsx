import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import type { EmailStatus, SlackStatus, User } from '../api/types';
import { EmailList } from '../components/EmailList';
import { FilterIcon, RefreshIcon, SearchIcon } from '../components/icons';
import { Sidebar, type ListTab } from '../components/Sidebar';
import { StatusBadge } from '../components/ui/StatusBadge';
import { useBatches } from '../hooks/useBatches';
import { usePolling } from '../hooks/usePolling';
import { useStars } from '../hooks/useStars';
import { navigate } from '../router';

const REFRESH_MS = 5000;
const PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 300;

const TABS: Record<ListTab, { label: string; statuses: EmailStatus[]; order: 'asc' | 'desc'; empty: { title: string; description: string } }> = {
  scheduled: {
    label: 'Scheduled',
    statuses: ['SCHEDULED', 'PROCESSING', 'DEFERRED'],
    order: 'asc', // next to go out first
    empty: { title: 'No scheduled emails', description: 'Emails waiting to be sent appear here. Use Compose to schedule a batch.' },
  },
  sent: {
    label: 'Sent',
    statuses: ['SENT', 'FAILED', 'UNKNOWN'],
    order: 'desc', // most recent first
    empty: { title: 'No sent emails yet', description: 'Sent and failed emails appear here once the worker has processed them.' },
  },
};

interface DashboardPageProps {
  tab: ListTab;
  user: User;
  onLogout: () => Promise<void>;
  slack: SlackStatus | null | undefined;
  onSlackChange: () => void;
}

export function DashboardPage({ tab, user, onLogout, slack, onSlackChange }: DashboardPageProps) {
  const config = TABS[tab];
  const [filter, setFilter] = useState<EmailStatus[]>(config.statuses);
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState('');
  const [spinning, setSpinning] = useState(false);
  const stars = useStars();

  // Rendered with key={tab}: a new tab starts unfiltered, on page 1, with an empty search.
  const statuses = filter.length ? filter : config.statuses;
  // The search runs once typing pauses, within this tab's statuses (Elasticsearch, via the API).
  const [search, setSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(query.trim());
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);
  const list = usePolling(
    useCallback(
      () => (search ? api.searchEmails(search, statuses, page, PAGE_SIZE) : api.emails(statuses, config.order, page, PAGE_SIZE)),
      [search, statuses, config.order, page],
    ),
    `${tab}:${statuses.join(',')}:${page}:${search}`,
    REFRESH_MS,
  );
  const counts = usePolling(
    useCallback(async () => {
      const [scheduled, sent] = await Promise.all([api.emails(TABS.scheduled.statuses, 'asc', 1, 1), api.emails(TABS.sent.statuses, 'desc', 1, 1)]);
      return { scheduled: scheduled.total, sent: sent.total };
    }, []),
    'counts',
    REFRESH_MS,
  );

  const items = list.data?.items;
  const batches = useBatches(items?.map((e) => e.batchId) ?? []);

  function refresh() {
    list.refresh();
    counts.refresh();
    setSpinning(true);
    setTimeout(() => setSpinning(false), 600);
  }

  const total = list.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="min-h-screen lg:flex">
      <Sidebar user={user} onLogout={onLogout} slack={slack} onSlackChange={onSlackChange} active={tab} counts={counts.data} />
      <main className="min-w-0 flex-1 px-4 pb-8 pt-4 lg:pr-6" aria-label={`${config.label} emails`}>
        <div className="flex items-center gap-3">
          <label className="relative flex-1 lg:max-w-[720px]">
            <span className="sr-only">Search {config.label.toLowerCase()} emails by recipient, subject or message</span>
            <SearchIcon className="pointer-events-none absolute left-3.5 top-1/2 size-3.5 -translate-y-1/2 text-gray-400" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search"
              className="h-9 w-full rounded-full bg-surface pl-9 pr-4 text-[13px] placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-brand-100"
            />
          </label>
          <StatusFilter options={config.statuses} value={filter} onChange={(v) => { setFilter(v); setPage(1); }} />
          <button type="button" onClick={refresh} aria-label="Refresh" title="Refresh" className="rounded-md p-1.5 text-gray-400 hover:bg-surface hover:text-gray-700">
            <RefreshIcon className={`size-4 ${spinning ? 'animate-spin' : ''}`} />
          </button>
        </div>

        <div className="mt-3">
          <EmailList
            emails={items}
            batches={batches}
            variant={tab}
            loading={list.loading}
            error={list.error}
            errorTitle={search ? 'Search failed' : undefined}
            onRetry={list.refresh}
            isStarred={stars.isStarred}
            onToggleStar={stars.toggle}
            empty={search ? { title: 'No matches', description: `No ${config.label.toLowerCase()} email matches “${search}”.` } : {
              ...config.empty,
              ...(tab === 'scheduled' ? { action: <button className="rounded-full border border-brand-600 px-4 py-1.5 text-sm font-medium text-brand-600 hover:bg-brand-50" onClick={() => navigate('/compose')}>Compose</button> } : {}),
            }}
          />
          {total > 0 && (
            <div className="flex items-center justify-between px-4 py-3 text-xs text-gray-500">
              <span>
                {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, total)} of {total}
                {list.error && <span className="ml-2 text-red-600">· Refresh failed: {list.error.message}</span>}
              </span>
              {pages > 1 && (
                <span className="flex gap-1">
                  <button className="rounded-md px-2 py-1 hover:bg-surface disabled:opacity-40" disabled={page === 1} onClick={() => setPage((p) => p - 1)}>Previous</button>
                  <button className="rounded-md px-2 py-1 hover:bg-surface disabled:opacity-40" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Next</button>
                </span>
              )}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}

/** The funnel icon: narrows the current tab to some of its statuses (server-side filter). */
function StatusFilter({ options, value, onChange }: { options: EmailStatus[]; value: EmailStatus[]; onChange: (v: EmailStatus[]) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  const narrowed = value.length > 0 && value.length < options.length;

  return (
    <div ref={ref} className="relative">
      <button type="button" aria-label="Filter by status" aria-expanded={open} title="Filter" onClick={() => setOpen((o) => !o)}
        className={`rounded-md p-1.5 hover:bg-surface hover:text-gray-700 ${narrowed ? 'text-brand-600' : 'text-gray-400'}`}>
        <FilterIcon className="size-4" />
      </button>
      {open && (
        <fieldset className="absolute right-0 top-full z-20 mt-1 w-48 rounded-xl border border-line bg-white p-2 shadow-lg">
          <legend className="sr-only">Statuses</legend>
          {options.map((s) => (
            <label key={s} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-surface">
              <input
                type="checkbox"
                className="accent-brand-600"
                checked={value.includes(s)}
                onChange={(e) => onChange(e.target.checked ? [...value, s] : value.filter((v) => v !== s))}
              />
              <StatusBadge status={s} />
            </label>
          ))}
        </fieldset>
      )}
    </div>
  );
}
