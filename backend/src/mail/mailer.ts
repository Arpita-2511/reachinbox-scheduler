import { Transform } from 'node:stream';
import nodemailer, { type SentMessageInfo, type Transporter } from 'nodemailer';

export interface SmtpSettings {
  /** Identifies the sender; a transport is reused for the same sender and settings version. */
  senderId: string;
  version: number;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
}

export interface MailMessage {
  from: { name: string; address: string };
  to: string;
  subject: string;
  text: string;
  /** Fixed per email, so any duplicate delivery can be recognised by its Message-ID. */
  messageId: string;
}

export interface SendResult {
  messageId: string;
  /** Ethereal web preview link; null for other SMTP servers. */
  previewUrl: string | null;
}

/** Abstraction over SMTP so tests never send real email. */
export interface Mailer {
  send(smtp: SmtpSettings, message: MailMessage): Promise<SendResult>;
  close(): void;
}

/**
 * An SMTP send failure, annotated with how far the conversation got. `dataTransmitted` is true once
 * the whole message body was handed to the connection: from then on the server may have accepted
 * the message even if we never saw its reply, so a resend could duplicate it.
 */
export class MailSendError extends Error {
  readonly responseCode: number | undefined;
  readonly code: string | undefined;
  readonly dataTransmitted: boolean;

  constructor(cause: unknown, dataTransmitted: boolean) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'MailSendError';
    const details = cause as { responseCode?: unknown; code?: unknown };
    this.responseCode = typeof details?.responseCode === 'number' ? details.responseCode : undefined;
    this.code = typeof details?.code === 'string' ? details.code : undefined;
    this.dataTransmitted = dataTransmitted;
  }
}

export type SendFailureKind = 'transient' | 'permanent' | 'ambiguous';

// Errors nodemailer raises before talking to the server that retrying cannot fix.
const PERMANENT_LOCAL_CODES = new Set(['EAUTH', 'EENVELOPE', 'EMESSAGE', 'EREQUIRETLS']);

/**
 * - transient: the server certainly did not accept the message (4xx reply, or the connection failed
 *   before the body was sent). Safe to retry.
 * - permanent: 5xx reply or a problem retrying cannot fix (bad credentials, invalid address,
 *   undecryptable sender password).
 * - ambiguous: the body was sent but no reply arrived. Never retried automatically.
 */
export function classifySendFailure(err: unknown): SendFailureKind {
  if (!(err instanceof MailSendError)) return 'permanent';
  if (err.responseCode !== undefined && err.responseCode >= 500) return 'permanent';
  if (err.responseCode !== undefined && err.responseCode >= 400) return 'transient';
  if (err.dataTransmitted) return 'ambiguous';
  if (err.code && PERMANENT_LOCAL_CODES.has(err.code)) return 'permanent';
  return 'transient';
}

export type TransportFactory = (smtp: SmtpSettings) => Transporter<SentMessageInfo>;

const smtpTransport: TransportFactory = (smtp) =>
  nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: { user: smtp.user, pass: smtp.pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  });

const TRACKER_KEY = 'reachinboxDataTracker';
interface DataTracker {
  transmitted: boolean;
}

/** Marks the tracker once nodemailer has read the complete message body for sending. */
function trackDataTransmission(transport: Transporter<SentMessageInfo>): void {
  transport.use('stream', (mail, done) => {
    const tracker = (mail.data as Record<string, unknown>)[TRACKER_KEY] as DataTracker | undefined;
    if (tracker) {
      mail.message.transform(
        new Transform({
          transform: (chunk, _encoding, callback) => callback(null, chunk),
          flush: (callback) => {
            tracker.transmitted = true;
            callback();
          },
        }),
      );
    }
    done();
  });
}

export function createNodemailerMailer(createTransport: TransportFactory = smtpTransport): Mailer {
  const transports = new Map<string, { version: number; transport: Transporter<SentMessageInfo> }>();

  function transportFor(smtp: SmtpSettings): Transporter<SentMessageInfo> {
    const cached = transports.get(smtp.senderId);
    if (cached && cached.version === smtp.version) return cached.transport;
    cached?.transport.close(); // sender settings changed
    const transport = createTransport(smtp);
    trackDataTransmission(transport);
    transports.set(smtp.senderId, { version: smtp.version, transport });
    return transport;
  }

  return {
    async send(smtp, message) {
      const tracker: DataTracker = { transmitted: false };
      let info: SentMessageInfo;
      try {
        info = await transportFor(smtp).sendMail({
          from: message.from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          messageId: message.messageId,
          [TRACKER_KEY]: tracker,
        } as Parameters<Transporter['sendMail']>[0]);
      } catch (err) {
        throw new MailSendError(err, tracker.transmitted);
      }
      const preview = nodemailer.getTestMessageUrl(info);
      return {
        messageId: typeof info.messageId === 'string' ? info.messageId : message.messageId,
        previewUrl: typeof preview === 'string' ? preview : null,
      };
    },
    close() {
      for (const { transport } of transports.values()) transport.close();
      transports.clear();
    },
  };
}
