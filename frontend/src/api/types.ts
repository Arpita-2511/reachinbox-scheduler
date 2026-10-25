// Response shapes of the backend API (backend/src/domain/*.ts DTOs). Dates arrive as ISO strings.

export type EmailStatus = 'SCHEDULED' | 'PROCESSING' | 'DEFERRED' | 'SENT' | 'FAILED' | 'UNKNOWN' | 'CANCELLED';

export interface User {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  isAdmin: boolean;
}

export interface Sender {
  id: string;
  displayName: string;
  fromEmail: string;
  smtpHost: string;
  smtpPort: number;
  active: boolean;
  createdAt: string;
}

export interface Email {
  id: string;
  batchId: string;
  toEmail: string;
  subject: string;
  status: EmailStatus;
  scheduledAt: string;
  nextAttemptAt: string | null;
  sentAt: string | null;
  attempts: number;
  messageId: string | null;
  previewUrl: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EmailEvent {
  type: string;
  fromStatus: EmailStatus | null;
  toStatus: EmailStatus | null;
  detail: unknown;
  createdAt: string;
}

export interface EmailWithEvents extends Email {
  events: EmailEvent[];
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

export interface Batch {
  id: string;
  subject: string;
  scheduledAt: string;
  recipientCount: number;
  delayBetweenMs: number;
  hourlyLimit: number;
  sender: Pick<Sender, 'id' | 'displayName' | 'fromEmail'>;
  body: string;
  emails: Email[];
}

export interface CreateBatchInput {
  senderId?: string;
  recipients: string[];
  subject: string;
  body: string;
  scheduledAt: string;
  delayBetweenMs?: number;
  hourlyLimit?: number;
}

export interface SlackStatus {
  connected: boolean;
  teamName: string | null;
  channelName: string | null;
  connectedAt: string | null;
}

/** `{ error: { code, message, details?, requestId } }` from backend/src/api/middleware/error-handler.ts */
export interface ApiErrorBody {
  error: { code: string; message: string; details?: { path: string; message: string }[]; requestId?: string };
}
