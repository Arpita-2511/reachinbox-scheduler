import { useEffect, useRef, useState } from 'react';
import { ApiError, api, links } from '../api/client';
import type { SlackStatus, User } from '../api/types';
import { ChevronDownIcon, LogoutIcon, SendIcon, SlackIcon, XIcon } from './icons';
import { Avatar } from './ui/Avatar';
import { Spinner } from './ui/Spinner';
import { useToast } from './ui/Toast';

interface UserMenuProps {
  user: User;
  onLogout: () => Promise<void>;
  /** undefined while loading, null when Slack is not configured on the server. */
  slack: SlackStatus | null | undefined;
  onSlackChange: () => void;
}

const ITEM = 'flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm text-gray-700 hover:bg-surface disabled:opacity-60';

/** The sidebar's user card (avatar, name, email, chevron) and its dropdown: Slack and logout. */
export function UserMenu({ user, onLogout, slack, onSlackChange }: UserMenuProps) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<'test' | 'disconnect' | 'logout' | null>(null);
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

  async function slackAction(kind: 'test' | 'disconnect') {
    setBusy(kind);
    try {
      if (kind === 'test') {
        await api.testSlack();
        toast(`Test message sent to ${slack?.channelName ?? 'Slack'}`, 'success');
      } else {
        await api.disconnectSlack();
        toast('Slack disconnected', 'info');
      }
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Slack request failed', 'error');
    } finally {
      setBusy(null);
      onSlackChange();
    }
  }

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2.5 rounded-xl bg-surface px-2.5 py-2 text-left hover:bg-[#ededed]"
      >
        <Avatar name={user.name} src={user.avatarUrl} className="size-7 text-[11px]" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium">{user.name}</span>
          <span className="block truncate text-[10px] text-gray-500">{user.email}</span>
        </span>
        <ChevronDownIcon className={`size-3.5 shrink-0 text-gray-400 transition ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div role="menu" className="absolute inset-x-0 top-full z-20 mt-1 rounded-xl border border-line bg-white p-1.5 shadow-lg lg:w-64">
          <div className="px-2.5 pb-2 pt-1.5 text-[11px] font-medium uppercase tracking-wide text-gray-400">Slack alerts</div>
          {slack === undefined ? (
            <div className="px-2.5 py-2"><Spinner className="size-4 text-gray-400" /></div>
          ) : slack === null ? (
            <p className="px-2.5 pb-2 text-xs text-gray-500">Slack is not configured on the server.</p>
          ) : slack.connected ? (
            <>
              <p className="px-2.5 pb-1.5 text-xs text-gray-600">
                <span className="mr-1.5 inline-block size-1.5 rounded-full bg-brand-500 align-middle" aria-hidden />
                {slack.channelName} · {slack.teamName}
              </p>
              <button role="menuitem" className={ITEM} disabled={busy !== null} onClick={() => void slackAction('test')}>
                {busy === 'test' ? <Spinner className="size-4" /> : <SendIcon />} Send test message
              </button>
              <button role="menuitem" className={`${ITEM} text-red-700`} disabled={busy !== null} onClick={() => void slackAction('disconnect')}>
                {busy === 'disconnect' ? <Spinner className="size-4" /> : <XIcon />} Disconnect Slack
              </button>
            </>
          ) : (
            <a role="menuitem" href={links.slackInstall} className={ITEM}><SlackIcon /> Connect Slack</a>
          )}
          <div className="my-1 border-t border-line" />
          <button role="menuitem" className={ITEM} disabled={busy !== null} onClick={() => { setBusy('logout'); void onLogout().finally(() => setBusy(null)); }}>
            {busy === 'logout' ? <Spinner className="size-4" /> : <LogoutIcon />} Logout
          </button>
        </div>
      )}
    </div>
  );
}
