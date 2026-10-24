// Runs the real API / worker entry points as child processes (via tsx) for reliability tests.
import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEST_RATE_LIMIT_ENV, testDatabaseUrl, testRedisUrl } from './integration.js';
import { TEST_ENCRYPTION_KEY, TEST_SESSION_SECRET } from './test-env.js';

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ENTRY = { worker: 'src/worker/index.ts', api: 'src/api/server.ts' } as const;

export type LogLine = Record<string, unknown> & { msg?: string };

export interface ManagedProcess {
  child: ChildProcess;
  logs: LogLine[];
  waitForLog(match: string | ((line: LogLine) => boolean), timeoutMs?: number): Promise<LogLine>;
  /** Graceful stop via the IPC trigger; resolves with the exit code. */
  shutdown(timeoutMs?: number): Promise<number | null>;
  /** Hard kill, like a crash or power loss (no shutdown handlers run). */
  kill(): Promise<void>;
  exited: Promise<number | null>;
}

/** Environment for child processes: test database, Redis DB 15, fast timings, test secrets. */
export function childEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    DATABASE_URL: testDatabaseUrl(),
    REDIS_URL: testRedisUrl(),
    SESSION_SECRET: TEST_SESSION_SECRET,
    ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    OUTBOX_POLL_MS: '200',
    RECONCILE_INTERVAL_MS: '2000',
    SEND_BACKOFF_MS: '500',
    PROCESSING_LEASE_MS: '10000',
    ...TEST_RATE_LIMIT_ENV,
    ...overrides,
  };
}

export function startProcess(kind: keyof typeof ENTRY, env: NodeJS.ProcessEnv = childEnv()): ManagedProcess {
  const child = fork(ENTRY[kind], [], {
    cwd: backendDir,
    env,
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const logs: LogLine[] = [];
  const waiters = new Set<() => void>();
  let buffer = '';
  child.stdout!.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        logs.push(JSON.parse(line) as LogLine);
      } catch {
        logs.push({ msg: line });
      }
    }
    for (const notify of waiters) notify();
  });
  child.stderr!.on('data', (chunk: Buffer) => logs.push({ msg: `[stderr] ${chunk.toString('utf8').trim()}` }));

  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));

  function waitForLog(match: string | ((line: LogLine) => boolean), timeoutMs = 20_000): Promise<LogLine> {
    const test = typeof match === 'string' ? (l: LogLine) => l.msg === match : match;
    return new Promise((resolve, reject) => {
      const check = () => {
        const found = logs.find(test);
        if (found) {
          cleanup();
          resolve(found);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out waiting for log ${String(match)}. Last lines:\n${logs.slice(-15).map((l) => JSON.stringify(l)).join('\n')}`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        waiters.delete(check);
      };
      waiters.add(check);
      check();
    });
  }

  return {
    child,
    logs,
    waitForLog,
    exited,
    async shutdown(timeoutMs = 60_000) {
      if (child.exitCode !== null) return child.exitCode;
      child.send({ type: 'shutdown' });
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Process did not exit after shutdown request')), timeoutMs);
      });
      try {
        return await Promise.race([exited, timeout]);
      } finally {
        clearTimeout(timer); // otherwise the pending timer keeps the test-file process alive
      }
    },
    async kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    },
  };
}
