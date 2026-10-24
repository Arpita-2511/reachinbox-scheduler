import { z } from 'zod';

/** Email addresses are stored lower-cased and trimmed, so uniqueness checks are case-insensitive. */
export const emailAddress = z.string().trim().toLowerCase().pipe(z.email({ error: 'Invalid email address' }));

export function emailDomain(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1);
}
