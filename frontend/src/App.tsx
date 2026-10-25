import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api/client';
import type { User } from './api/types';
import { Spinner } from './components/ui/Spinner';
import { useToast } from './components/ui/Toast';
import { usePolling } from './hooks/usePolling';
import { ComposePage } from './pages/ComposePage';
import { DashboardPage } from './pages/DashboardPage';
import { EmailDetailPage } from './pages/EmailDetailPage';
import { LoginPage } from './pages/LoginPage';
import { navigate, useRoute } from './router';

const SLACK_OUTCOMES: Record<string, { message: string; tone: 'success' | 'error' | 'info' }> = {
  connected: { message: 'Slack connected. Rate-limit alerts will be posted to your channel.', tone: 'success' },
  denied: { message: 'Slack connection was cancelled.', tone: 'info' },
  error: { message: 'Slack connection failed. Please try again.', tone: 'error' },
};

/**
 * Routes: "/" Scheduled, "/sent", "/compose", "/emails/:id", "/login". The backend redirects to
 * /login?error=… after a failed Google login and to /settings?slack=… after the Slack OAuth flow.
 */
export function App() {
  const toast = useToast();
  const route = useRoute();
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loginError] = useState(() => new URLSearchParams(location.search).get('error'));
  const [slackOutcome] = useState(() => SLACK_OUTCOMES[new URLSearchParams(location.search).get('slack') ?? '']);
  const announced = useRef(false);

  useEffect(() => {
    if (slackOutcome && !announced.current) toast(slackOutcome.message, slackOutcome.tone);
    announced.current = true; // StrictMode runs effects twice in development
  }, [slackOutcome, toast]);

  useEffect(() => {
    api.me().then(
      (me) => {
        setUser(me);
        if (!me) navigate(`/login${loginError ? `?error=${encodeURIComponent(loginError)}` : ''}`, { replace: true });
        else if (location.pathname === '/login' || location.pathname === '/settings' || location.search) navigate('/', { replace: true });
      },
      () => setLoadError('The server is not reachable. Is the API running on port 4000?'),
    );
  }, [loginError]);

  // Slack status is shared by the sidebar menu on both list pages.
  const signedIn = Boolean(user);
  const slack = usePolling(useCallback(() => (signedIn ? api.slack() : Promise.resolve(undefined)), [signedIn]), signedIn ? 'slack' : 'signed-out', 30_000);

  async function logout() {
    await api.logout().catch(() => undefined);
    setUser(null);
    navigate('/login', { replace: true });
  }

  if (loadError) {
    return (
      <main className="grid min-h-screen place-items-center px-4 text-center">
        <div>
          <p role="alert" className="font-medium text-red-700">{loadError}</p>
          <button className="mt-3 text-sm font-medium text-brand-700 hover:underline" onClick={() => location.reload()}>Retry</button>
        </div>
      </main>
    );
  }
  if (user === undefined) {
    return <main className="grid min-h-screen place-items-center text-gray-500"><Spinner className="size-8" /></main>;
  }
  if (!user) return <LoginPage error={loginError} />;

  switch (route.name) {
    case 'compose':
      return <ComposePage />;
    case 'email':
      return <EmailDetailPage key={route.id} id={route.id} user={user} />;
    case 'scheduled':
    case 'sent':
    case 'login':
      return (
        <DashboardPage
          key={route.name === 'sent' ? 'sent' : 'scheduled'}
          tab={route.name === 'sent' ? 'sent' : 'scheduled'}
          user={user}
          onLogout={logout}
          slack={slack.data}
          onSlackChange={slack.refresh}
        />
      );
  }
}
