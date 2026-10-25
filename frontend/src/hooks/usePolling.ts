import { useCallback, useEffect, useRef, useState } from 'react';

export interface PollState<T> {
  data: T | undefined;
  /** True only until the first response arrives (later refreshes keep showing the data). */
  loading: boolean;
  error: Error | undefined;
  refresh: () => void;
}

/** Calls `load` now, whenever `key` changes, and every `intervalMs` while the tab is visible. */
export function usePolling<T>(load: () => Promise<T>, key: string, intervalMs: number): PollState<T> {
  const [state, setState] = useState<{ key: string; data?: T; error?: Error }>({ key });
  const loadRef = useRef(load);
  loadRef.current = load;
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let cancelled = false;
    const run = () =>
      loadRef.current().then(
        (data) => !cancelled && setState({ key, data }),
        (error: unknown) => !cancelled && setState((s) => ({ ...s, key, error: error instanceof Error ? error : new Error(String(error)) })),
      );
    void run();
    const timer = setInterval(() => document.visibilityState === 'visible' && void run(), intervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [key, intervalMs, tick]);

  const current = state.key === key;
  return {
    data: current ? state.data : undefined,
    loading: !current || (state.data === undefined && state.error === undefined),
    error: current ? state.error : undefined,
    refresh,
  };
}
