import { pino, type Logger } from 'pino';
import type { AppConfig } from '../config/env.js';

export type { Logger };

// Anything that can carry credentials is masked before it reaches the log output.
const REDACT_PATHS = [
  'req.headers.cookie',
  'req.headers.authorization',
  'res.headers["set-cookie"]',
  '*.password',
  '*.smtpPass',
  '*.token',
  '*.accessToken',
  '*.secret',
];

export function createLogger(config: Pick<AppConfig, 'logLevel'>, name = 'api'): Logger {
  return pino({
    name,
    level: config.logLevel,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
  });
}
