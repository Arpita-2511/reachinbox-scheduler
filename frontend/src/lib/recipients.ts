// Extracts email addresses from an uploaded CSV or plain-text lead list.
// Any column, separator (comma, semicolon, tab, whitespace, newline) and quoting is accepted; a header row
// is simply ignored because it contains no address. Addresses are lower-cased and de-duplicated, keeping
// the first occurrence, so the count shown is exactly what will be scheduled.

/** A deliberately simple check for the detected count (one @, a dotted domain, no spaces); the API validates every address again. */
const EMAIL = /^[^\s@"'<>(),;:]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

export interface ParsedRecipients {
  /** Valid, unique addresses in file order. */
  emails: string[];
  /** Repeated addresses that were dropped. */
  duplicates: number;
  /** Cells that contain an "@" but are not a valid address (likely typos), first 5 shown to the user. */
  invalid: string[];
}

export function parseRecipients(text: string): ParsedRecipients {
  const seen = new Set<string>();
  const emails: string[] = [];
  const invalid: string[] = [];
  let duplicates = 0;

  for (const raw of text.split(/[\s,;]+/)) {
    const cell = raw.trim().replace(/^["'<]+|["'>]+$/g, '').replace(/^mailto:/i, '').toLowerCase();
    if (!cell.includes('@')) continue;
    if (!EMAIL.test(cell) || cell.length > 254) {
      invalid.push(cell);
      continue;
    }
    if (seen.has(cell)) {
      duplicates += 1;
      continue;
    }
    seen.add(cell);
    emails.push(cell);
  }
  return { emails, duplicates, invalid };
}
