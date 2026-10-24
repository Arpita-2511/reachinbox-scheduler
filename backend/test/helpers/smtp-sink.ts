import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';

/**
 * How the sink answers one received message:
 * - 'accept': 250 OK (counted as delivered)
 * - { code, message }: rejects with that SMTP reply
 * - 'hold': never replies, like a server that took the message and then went silent
 * - { acceptAfterMs }: 250 OK after a delay (a slow server)
 */
export type SinkReply = 'accept' | 'hold' | { code: number; message: string } | { acceptAfterMs: number };
export type SinkPolicy = (messageId: string, attempt: number) => SinkReply;

export interface SmtpSink {
  port: number;
  /** Message bodies fully received per Message-ID (whatever the reply was). */
  received: Map<string, number>;
  /** Messages answered with 250 per Message-ID. */
  accepted: Map<string, number>;
  setPolicy(policy: SinkPolicy): void;
  close(): Promise<void>;
}

/** A local SMTP server for tests. Nothing ever leaves the machine. */
export async function startSmtpSink(policy: SinkPolicy = () => 'accept'): Promise<SmtpSink> {
  const received = new Map<string, number>();
  const accepted = new Map<string, number>();
  let current = policy;

  const server = new SMTPServer({
    disabledCommands: ['STARTTLS'],
    allowInsecureAuth: true,
    authOptional: true,
    logger: false,
    closeTimeout: 500,
    disableReverseLookup: true, // no DNS lookup per connection: keeps local SMTP fast
    onAuth: (_auth, _session, callback) => callback(null, { user: 'test' }),
    onData(stream, _session, callback) {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const messageId = /^Message-ID:\s*(<[^>]+>)/im.exec(raw)?.[1] ?? '(none)';
        const attempt = (received.get(messageId) ?? 0) + 1;
        received.set(messageId, attempt);
        const reply = current(messageId, attempt);
        if (reply === 'hold') return; // never answer
        const accept = () => {
          accepted.set(messageId, (accepted.get(messageId) ?? 0) + 1);
          callback();
        };
        if (reply === 'accept') return accept();
        if ('acceptAfterMs' in reply) return void setTimeout(accept, reply.acceptAfterMs);
        callback(Object.assign(new Error(reply.message), { responseCode: reply.code }));
      });
    },
  });

  // Clients that crash mid-conversation reset the connection; that is expected in these tests.
  server.on('error', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.server.address() as AddressInfo;

  return {
    port,
    received,
    accepted,
    setPolicy: (next) => {
      current = next;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
