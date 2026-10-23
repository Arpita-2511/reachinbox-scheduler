import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { AppError, type ErrorBody } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';

// Errors raised by Express's body parser carry these fields.
interface HttpParserError {
  status: number;
  type?: string;
  expose?: boolean;
  message: string;
}

const PARSER_ERROR_CODES: Record<string, string> = {
  'entity.parse.failed': 'INVALID_JSON',
  'entity.too.large': 'PAYLOAD_TOO_LARGE',
  'encoding.unsupported': 'UNSUPPORTED_ENCODING',
};

function isHttpParserError(err: unknown): err is HttpParserError {
  return typeof err === 'object' && err !== null && typeof (err as { status?: unknown }).status === 'number';
}

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new AppError(404, 'ROUTE_NOT_FOUND', `Route ${req.method} ${req.path} not found`));
};

/** Converts every error into the standard `{ error: { code, message, details?, requestId } }` body. */
export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (err, req, res, next) => {
    if (res.headersSent) return next(err);

    let status = 500;
    let code = 'INTERNAL_ERROR';
    let message = 'An unexpected error occurred';
    let details: unknown;

    if (err instanceof AppError) {
      ({ status, code, message, details } = err);
    } else if (err instanceof ZodError) {
      status = 400;
      code = 'VALIDATION_ERROR';
      message = 'Request validation failed';
      details = err.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
    } else if (isHttpParserError(err) && err.status >= 400 && err.status < 500 && err.expose !== false) {
      status = err.status;
      code = PARSER_ERROR_CODES[err.type ?? ''] ?? 'BAD_REQUEST';
      message = err.message;
    }

    const log = req.log ?? logger;
    if (status >= 500) log.error({ err }, 'Unhandled error');
    else log.debug({ code, status }, 'Request rejected');

    const body: ErrorBody = {
      error: { code, message, ...(details === undefined ? {} : { details }), requestId: String(req.id ?? '') },
    };
    res.status(status).json(body);
  };
}
