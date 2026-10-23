import type { RequestHandler } from 'express';
import { AppError } from '../../lib/errors.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CSRF defence for cookie-authenticated requests: browsers always send an Origin header on
 * cross-site POST/PUT/PATCH/DELETE, so a state-changing request from any other site is rejected.
 * Requests without an Origin (curl, Postman) are allowed; they cannot ride on a victim's browser cookies.
 */
export function originCheck(allowedOrigins: readonly string[]): RequestHandler {
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    const origin = req.get('origin');
    if (origin && !allowedOrigins.includes(origin)) {
      return next(new AppError(403, 'ORIGIN_NOT_ALLOWED', 'Cross-origin request blocked'));
    }
    next();
  };
}
