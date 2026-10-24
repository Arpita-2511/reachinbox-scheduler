import type { MailMessage, Mailer, SendResult, SmtpSettings } from '../../src/mail/mailer.js';
import type { EmailEnqueuer, EmailToEnqueue, EnqueueOptions } from '../../src/queue/email-queue.js';

/** Records enqueued jobs; set `failWith` to simulate Redis being unavailable. */
export class FakeEnqueuer implements EmailEnqueuer {
  calls: EmailToEnqueue[][] = [];
  options: (EnqueueOptions | undefined)[] = [];
  discarded: string[] = [];
  failWith: Error | null = null;
  /** Optional delay to widen race windows in concurrency tests. */
  delayMs = 0;

  get jobs(): EmailToEnqueue[] {
    return this.calls.flat();
  }

  async enqueue(emails: readonly EmailToEnqueue[], options?: EnqueueOptions): Promise<void> {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failWith) throw this.failWith;
    this.calls.push([...emails]);
    this.options.push(options);
  }

  async discard(emailIds: readonly string[]): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.discarded.push(...emailIds);
  }
}

/** Records sent messages instead of talking to SMTP; set `failWith` to simulate an SMTP error. */
export class FakeMailer implements Mailer {
  sent: { smtp: SmtpSettings; message: MailMessage }[] = [];
  failWith: Error | null = null;
  /** Optional delay to widen race windows in concurrency tests. */
  delayMs = 0;
  closed = false;

  async send(smtp: SmtpSettings, message: MailMessage): Promise<SendResult> {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failWith) throw this.failWith;
    this.sent.push({ smtp, message });
    return { messageId: message.messageId, previewUrl: `https://ethereal.email/message/fake-${this.sent.length}` };
  }

  close(): void {
    this.closed = true;
  }
}
