import type { ApiErrorBody, Batch, CreateBatchInput, Email, EmailStatus, EmailWithEvents, Page, Sender, SlackStatus, User } from './types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: { path: string; message: string }[];

  constructor(status: number, body: Partial<ApiErrorBody> | null) {
    super(body?.error?.message ?? `Request failed (${status})`);
    this.name = 'ApiError';
    this.status = status;
    this.code = body?.error?.code ?? 'HTTP_ERROR';
    this.details = body?.error?.details ?? [];
  }
}

async function request<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'include',
    headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, json as Partial<ApiErrorBody> | null);
  return json as T;
}

export const api = {
  /** Resolves to null when nobody is signed in. */
  async me(): Promise<User | null> {
    try {
      return (await request<{ user: User }>('GET', '/me')).user;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return null;
      throw err;
    }
  },
  logout: () => request<void>('POST', '/auth/logout'),
  senders: async () => (await request<{ items: Sender[] }>('GET', '/senders')).items,
  emails: (statuses: EmailStatus[], order: 'asc' | 'desc', page = 1, pageSize = 50) =>
    request<Page<Email>>('GET', `/emails?status=${statuses.join(',')}&order=${order}&page=${page}&pageSize=${pageSize}`),
  /** Full-text search (Elasticsearch) over the user's emails; 503 SEARCH_UNAVAILABLE while it is down. */
  searchEmails: (query: string, statuses: EmailStatus[], page = 1, pageSize = 50) =>
    request<Page<Email>>('GET', `/search/emails?q=${encodeURIComponent(query)}&status=${statuses.join(',')}&page=${page}&pageSize=${pageSize}`),
  email: async (id: string) => (await request<{ email: EmailWithEvents }>('GET', `/emails/${encodeURIComponent(id)}`)).email,
  /** Only SCHEDULED or DEFERRED emails can be cancelled (409 otherwise). */
  cancelEmail: async (id: string) => (await request<{ email: Email }>('POST', `/emails/${encodeURIComponent(id)}/cancel`)).email,
  /** The batch carries the body and sender that the email list does not include. */
  batch: async (id: string) => (await request<{ batch: Batch }>('GET', `/batches/${encodeURIComponent(id)}`)).batch,
  /** The idempotency key makes a retried click return the same batch instead of scheduling twice. */
  createBatch: async (input: CreateBatchInput, idempotencyKey: string) =>
    (await request<{ batch: Batch }>('POST', '/batches', input, { 'Idempotency-Key': idempotencyKey })).batch,
  /** Null when Slack is not configured on the server (the routes do not exist). */
  async slack(): Promise<SlackStatus | null> {
    try {
      return (await request<{ slack: SlackStatus }>('GET', '/slack')).slack;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  },
  disconnectSlack: () => request<void>('DELETE', '/slack'),
  testSlack: () => request<{ sent: boolean; via: string }>('POST', '/slack/test'),
};

/** Full-page navigations (OAuth redirects), not fetch calls. */
export const links = {
  googleLogin: '/api/auth/google',
  slackInstall: '/api/slack/install',
};
