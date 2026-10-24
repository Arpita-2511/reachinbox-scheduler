// Mailer tests use nodemailer's in-memory stream transport: real message building, no network.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import nodemailer from 'nodemailer';
import { classifySendFailure, createNodemailerMailer, MailSendError, type SmtpSettings } from '../../src/mail/mailer.js';
import { describeSendError } from '../../src/worker/email-send-processor.js';

const smtp: SmtpSettings = {
  senderId: 'sender-1',
  version: 1,
  host: 'smtp.ethereal.email',
  port: 587,
  secure: false,
  user: 'sender@ethereal.email',
  pass: 'secret',
};
const message = {
  from: { name: 'Alice Sender', address: 'alice@ethereal.email' },
  to: 'lead@example.com',
  subject: 'Quick question',
  text: 'Hello from the scheduler',
  messageId: '<email-1@ethereal.email>',
};

function streamTransportFactory() {
  const created: SmtpSettings[] = [];
  const raw: string[] = [];
  const factory = (settings: SmtpSettings) => {
    created.push(settings);
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
    const sendMail = transport.sendMail.bind(transport);
    transport.sendMail = (async (mail: Parameters<typeof sendMail>[0]) => {
      const info = await sendMail(mail);
      raw.push(String(info.message));
      return info;
    }) as typeof transport.sendMail;
    return transport;
  };
  return { factory, created, raw };
}

describe('createNodemailerMailer', () => {
  it('builds the message with sender, recipient, subject, body and the fixed Message-ID', async () => {
    const { factory, raw } = streamTransportFactory();
    const mailer = createNodemailerMailer(factory);
    const result = await mailer.send(smtp, message);

    assert.equal(result.messageId, '<email-1@ethereal.email>');
    assert.equal(result.previewUrl, null, 'no preview link outside Ethereal');
    const sent = raw[0]!;
    assert.match(sent, /^From: Alice Sender <alice@ethereal\.email>$/m);
    assert.match(sent, /^To: lead@example\.com$/m);
    assert.match(sent, /^Subject: Quick question$/m);
    assert.match(sent, /^Message-ID: <email-1@ethereal\.email>$/m);
    assert.match(sent, /Hello from the scheduler/);
    assert.ok(!sent.includes('secret'), 'credentials never appear in the message');
    mailer.close();
  });

  it('reuses a transport per sender and recreates it when the sender settings change', async () => {
    const { factory, created } = streamTransportFactory();
    const mailer = createNodemailerMailer(factory);
    await mailer.send(smtp, message);
    await mailer.send(smtp, message);
    assert.equal(created.length, 1);
    await mailer.send({ ...smtp, version: 2 }, message);
    await mailer.send({ ...smtp, senderId: 'sender-2' }, message);
    assert.equal(created.length, 3);
    mailer.close();
  });
});

describe('describeSendError', () => {
  it('includes the SMTP response code and stays short', () => {
    const err = Object.assign(new Error('Invalid login: Authentication failed'), { responseCode: 535 });
    assert.equal(describeSendError(err), '535 Invalid login: Authentication failed');
    assert.equal(describeSendError(new Error('x'.repeat(2000))).length, 500);
    assert.equal(describeSendError('weird'), 'Unknown error');
  });
});

describe('classifySendFailure', () => {
  const err = (responseCode: number | undefined, dataTransmitted: boolean, code?: string) =>
    new MailSendError(Object.assign(new Error('x'), { responseCode, code }), dataTransmitted);

  it('treats 4xx replies and pre-data connection failures as temporary', () => {
    assert.equal(classifySendFailure(err(421, false)), 'transient');
    assert.equal(classifySendFailure(err(451, true)), 'transient', 'an explicit 4xx after the body is still a rejection');
    assert.equal(classifySendFailure(err(undefined, false, 'ECONNECTION')), 'transient');
    assert.equal(classifySendFailure(err(undefined, false, 'ETIMEDOUT')), 'transient');
  });

  it('treats 5xx replies, bad credentials/addresses and non-SMTP errors as permanent', () => {
    assert.equal(classifySendFailure(err(550, true)), 'permanent');
    assert.equal(classifySendFailure(err(535, false, 'EAUTH')), 'permanent');
    assert.equal(classifySendFailure(err(undefined, false, 'EAUTH')), 'permanent');
    assert.equal(classifySendFailure(err(undefined, false, 'EENVELOPE')), 'permanent');
    assert.equal(classifySendFailure(new Error('Unable to decrypt secret')), 'permanent');
  });

  it('treats a missing reply after the body was sent as ambiguous', () => {
    assert.equal(classifySendFailure(err(undefined, true, 'ECONNECTION')), 'ambiguous');
    assert.equal(classifySendFailure(err(undefined, true, 'ETIMEDOUT')), 'ambiguous');
  });
});

describe('data transmission tracking', () => {
  it('reports whether the message body had been sent when the transport failed', async () => {
    const failing = (afterBody: boolean) => () => {
      const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
      const sendMail = transport.sendMail.bind(transport);
      transport.sendMail = (async (mail: Parameters<typeof sendMail>[0]) => {
        if (!afterBody) throw new Error('connect ECONNREFUSED');
        await sendMail(mail); // consumes the whole body, like SMTP does after "354"
        throw new Error('Connection closed unexpectedly');
      }) as typeof transport.sendMail;
      return transport;
    };
    for (const afterBody of [false, true]) {
      const mailer = createNodemailerMailer(failing(afterBody));
      await assert.rejects(mailer.send(smtp, message), (e: unknown) => e instanceof MailSendError && e.dataTransmitted === afterBody);
      mailer.close();
    }
  });
});
