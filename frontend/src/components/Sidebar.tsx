import type { SlackStatus, User } from '../api/types';
import { linkHandler } from '../router';
import { ClockIcon, SendIcon } from './icons';
import { UserMenu } from './UserMenu';

export type ListTab = 'scheduled' | 'sent';

interface SidebarProps {
  user: User;
  onLogout: () => Promise<void>;
  slack: SlackStatus | null | undefined;
  onSlackChange: () => void;
  active: ListTab;
  counts: Record<ListTab, number> | undefined;
}

const NAV: { tab: ListTab; label: string; path: string; Icon: typeof ClockIcon }[] = [
  { tab: 'scheduled', label: 'Scheduled', path: '/', Icon: ClockIcon },
  { tab: 'sent', label: 'Sent', path: '/sent', Icon: SendIcon },
];

export function Logo() {
  return <span className="font-logo text-[28px] leading-none tracking-tight text-[#1f1f1f]" aria-label="ONB">ONB</span>;
}

export function Sidebar({ user, onLogout, slack, onSlackChange, active, counts }: SidebarProps) {
  return (
    <aside className="flex flex-col gap-3 border-b border-line px-4 pb-3 pt-4 lg:w-56 lg:shrink-0 lg:border-b-0 lg:pb-6">
      <div className="px-1 pb-1"><Logo /></div>
      <UserMenu user={user} onLogout={onLogout} slack={slack} onSlackChange={onSlackChange} />
      <a href="/compose" onClick={linkHandler('/compose')} className="rounded-full border border-brand-600 py-1.5 text-center text-sm font-medium text-brand-600 transition hover:bg-brand-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600">
        Compose
      </a>
      <nav aria-label="Folders" className="lg:mt-2">
        <p className="hidden px-2.5 pb-1.5 text-[10px] font-medium uppercase tracking-wide text-gray-400 lg:block">Core</p>
        <ul className="flex gap-1 lg:flex-col">
          {NAV.map(({ tab, label, path, Icon }) => (
            <li key={tab} className="flex-1">
              <a
                href={path}
                onClick={linkHandler(path)}
                aria-current={active === tab ? 'page' : undefined}
                className={`flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] transition ${active === tab ? 'bg-brand-50 font-semibold text-[#1f1f1f]' : 'text-gray-700 hover:bg-surface'}`}
              >
                <Icon className="size-4" />
                <span className="flex-1">{label}</span>
                <span className="text-[11px] font-normal text-gray-500">{counts?.[tab] ?? ''}</span>
              </a>
            </li>
          ))}
        </ul>
      </nav>
    </aside>
  );
}
