import type { Logger } from './logger.js';

/**
 * Runs `close` once when the process is asked to stop, then logs "Shutdown complete" and exits 0.
 *
 * Triggers: SIGINT (Ctrl+C), SIGTERM, SIGBREAK (Ctrl+Break on Windows), and an IPC message
 * `{ type: 'shutdown' }` from a parent process. The IPC trigger exists because on Windows a parent
 * cannot deliver a catchable signal: `child.kill()` terminates the child immediately.
 */
export function handleShutdown(logger: Logger, close: () => Promise<void>, timeoutMs: number): void {
  let started = false;

  const shutdown = (trigger: string) => {
    if (started) return;
    started = true;
    logger.info({ trigger }, 'Shutting down');
    setTimeout(() => {
      logger.error('Shutdown timed out; forcing exit');
      process.exit(1);
    }, timeoutMs).unref();

    close().then(
      () => {
        logger.info('Shutdown complete');
        logger.flush();
        process.exit(0);
      },
      (err: unknown) => {
        logger.error({ err }, 'Shutdown failed');
        logger.flush();
        process.exit(1);
      },
    );
  };

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.on(signal, () => shutdown(signal));
  if (process.send) {
    process.on('message', (message: unknown) => {
      if ((message as { type?: unknown } | null)?.type === 'shutdown') shutdown('ipc');
    });
  }
}
