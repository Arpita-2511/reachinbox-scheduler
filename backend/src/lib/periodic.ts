import type { Logger } from './logger.js';

export interface PeriodicTask {
  start(intervalMs: number): void;
  /** Stops scheduling and waits for a run in progress to finish. */
  stop(): Promise<void>;
}

/**
 * Runs `run` now and then again `intervalMs` after each run finishes (runs never overlap).
 * Used for recovery loops only; email send times come from BullMQ delayed jobs, not from this.
 */
export function createPeriodicTask(name: string, run: () => Promise<void>, logger: Logger): PeriodicTask {
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> | undefined;
  let stopped = true;

  return {
    start(intervalMs) {
      stopped = false;
      const tick = () => {
        inFlight = run()
          .catch((err: unknown) => logger.error({ err, task: name }, 'Periodic task failed'))
          .finally(() => {
            if (!stopped) timer = setTimeout(tick, intervalMs);
          });
      };
      tick();
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await inFlight;
    },
  };
}
