import { useEffect, useState, type MouseEvent } from 'react';

// A minimal History-API router: the app has five routes, so a routing dependency is not worth it.

export type Route =
  | { name: 'scheduled' }
  | { name: 'sent' }
  | { name: 'compose' }
  | { name: 'email'; id: string }
  | { name: 'login' };

export function parseRoute(pathname: string): Route {
  const email = /^\/emails\/([0-9a-f-]{36})\/?$/i.exec(pathname);
  if (email) return { name: 'email', id: email[1]! };
  if (pathname === '/sent') return { name: 'sent' };
  if (pathname === '/compose') return { name: 'compose' };
  if (pathname === '/login') return { name: 'login' };
  return { name: 'scheduled' }; // "/", and "/settings" where the Slack OAuth flow returns
}

const listeners = new Set<() => void>();

export function navigate(path: string, { replace = false } = {}) {
  if (replace) history.replaceState(null, '', path);
  else history.pushState(null, '', path);
  listeners.forEach((l) => l());
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(location.pathname));
  useEffect(() => {
    const update = () => setRoute(parseRoute(location.pathname));
    listeners.add(update);
    addEventListener('popstate', update);
    return () => {
      listeners.delete(update);
      removeEventListener('popstate', update);
    };
  }, []);
  return route;
}

/** onClick for <a href>: client-side navigation, while keeping ctrl/cmd-click "open in new tab". */
export function linkHandler(path: string) {
  return (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(path);
  };
}
