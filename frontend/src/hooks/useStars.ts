import { useCallback, useEffect, useState } from 'react';

// The API has no "starred" field, so stars are a per-browser convenience kept in localStorage.
const KEY = 'reachinbox.starred';
const EVENT = 'reachinbox:stars';

function read(): Set<string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : []);
  } catch {
    return new Set();
  }
}

export function useStars() {
  const [stars, setStars] = useState(read);
  useEffect(() => {
    const sync = () => setStars(read());
    addEventListener(EVENT, sync);
    addEventListener('storage', sync);
    return () => {
      removeEventListener(EVENT, sync);
      removeEventListener('storage', sync);
    };
  }, []);

  const toggle = useCallback((id: string) => {
    const next = read();
    if (next.has(id)) next.delete(id);
    else next.add(id);
    try {
      localStorage.setItem(KEY, JSON.stringify([...next]));
    } catch {
      // storage unavailable (private mode): the star simply does not persist
    }
    setStars(next);
    dispatchEvent(new Event(EVENT));
  }, []);

  return { isStarred: (id: string) => stars.has(id), toggle };
}
