// Scenario B: graceful shutdown of both processes, with explicit completion logs and exit code 0.
import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { waitFor } from '../helpers/integration.js';
import { childEnv, startProcess, type ManagedProcess } from '../helpers/processes.js';
import { createReliabilityContext, scheduleBatch, waitForStatus } from '../helpers/reliability.js';
import { startSmtpSink, type SmtpSink } from '../helpers/smtp-sink.js';

const ctx = createReliabilityContext();
let sink: SmtpSink;
const running: ManagedProcess[] = [];

function start(kind: 'worker' | 'api', env = childEnv()): ManagedProcess {
  const p = startProcess(kind, env);
  running.push(p);
  return p;
}

const messages = (p: ManagedProcess) => p.logs.map((l) => l.msg);

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function portIsClosed(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(true));
  });
}

before(async () => {
  sink = await startSmtpSink();
});
beforeEach(async () => {
  await Promise.all(running.splice(0).map((p) => p.kill()));
  await ctx.reset();
  sink.received.clear();
  sink.accepted.clear();
});
after(async () => {
  await Promise.all(running.splice(0).map((p) => p.kill()));
  await sink.close();
  await ctx.close();
});

describe('graceful shutdown', () => {
  it('worker: finishes the email being sent, closes everything, logs "Shutdown complete", exits 0', async () => {
    sink.setPolicy(() => ({ acceptAfterMs: 2500 })); // a slow SMTP server keeps the job active
    const w = start('worker');
    await w.waitForLog('Worker ready');
    const { emailIds, messageIds } = await scheduleBatch(ctx, { count: 1, sendInMs: 0, smtpPort: sink.port });
    await waitFor(async () => sink.received.get(messageIds[0]!) === 1, 15_000);

    const code = await w.shutdown();
    assert.equal(code, 0);
    const log = messages(w);
    const order = ['Shutting down', 'Waiting for active jobs to finish', 'Email sent', 'Shutdown complete'].map((m) => log.indexOf(m));
    assert.ok(order.every((i) => i >= 0), `all shutdown steps logged: ${JSON.stringify(log.slice(-8))}`);
    assert.deepEqual([...order].sort((a, b) => a - b), order, 'steps happen in this order');
    await waitForStatus(ctx, emailIds, 'SENT', 1000); // recorded before the process exited
    assert.equal(sink.accepted.get(messageIds[0]!), 1);
  });

  it('worker: idle shutdown completes promptly', async () => {
    const w = start('worker');
    await w.waitForLog('Worker ready');
    const started = Date.now();
    assert.equal(await w.shutdown(), 0);
    assert.ok(messages(w).includes('Shutdown complete'));
    assert.ok(Date.now() - started < 10_000);
  });

  it('API: stops accepting requests, closes connections, logs "Shutdown complete", exits 0, frees the port', async () => {
    const port = await freePort();
    const api = start('api', childEnv({ API_PORT: String(port) }));
    await api.waitForLog('API listening');
    const health = await fetch(`http://127.0.0.1:${port}/api/health`); // leaves a keep-alive connection open
    assert.equal(health.status, 200);

    assert.equal(await api.shutdown(15_000), 0);
    assert.ok(messages(api).includes('Shutdown complete'));
    assert.equal(await portIsClosed(port), true);
  });
});
