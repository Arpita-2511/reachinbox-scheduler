import { useRef, useState, type KeyboardEvent } from 'react';
import { parseRecipients } from '../../lib/recipients';
import { UploadIcon, XIcon } from '../icons';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const VISIBLE_CHIPS = 3;

export interface UploadSummary {
  name: string;
  detected: number;
  duplicates: number;
  invalid: string[];
}

interface RecipientFieldProps {
  id: string;
  recipients: string[];
  onChange: (recipients: string[]) => void;
  upload: UploadSummary | null;
  onUpload: (summary: UploadSummary | null) => void;
  error: string | undefined;
  onError: (message: string | undefined) => void;
}

/** The "To" row: typed addresses become green chips; "Upload List" adds every address in a CSV/text file. */
export function RecipientField({ id, recipients, onChange, upload, onUpload, error, onError }: RecipientFieldProps) {
  const [draft, setDraft] = useState('');
  const [expanded, setExpanded] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  function add(text: string): boolean {
    const parsed = parseRecipients(text);
    if (parsed.invalid.length) {
      onError(`Not a valid email address: ${parsed.invalid[0]}`);
      return false;
    }
    const known = new Set(recipients);
    const fresh = parsed.emails.filter((e) => !known.has(e));
    if (fresh.length) onChange([...recipients, ...fresh]);
    onError(undefined);
    return true;
  }

  function commitDraft() {
    if (draft.trim() && add(draft)) setDraft('');
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (['Enter', ',', ';', ' ', 'Tab'].includes(e.key) && draft.trim()) {
      if (e.key !== 'Tab') e.preventDefault();
      commitDraft();
    } else if (e.key === 'Backspace' && !draft && recipients.length) {
      onChange(recipients.slice(0, -1));
    }
  }

  async function onFile(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = ''; // choosing the same file again re-reads it
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      onError('File is larger than 2 MB');
      return;
    }
    const parsed = parseRecipients(await file.text());
    if (!parsed.emails.length) {
      onUpload(null);
      onError(`No email addresses found in ${file.name}`);
      return;
    }
    const known = new Set(recipients);
    onChange([...recipients, ...parsed.emails.filter((e) => !known.has(e))]);
    onUpload({ name: file.name, detected: parsed.emails.length, duplicates: parsed.duplicates, invalid: parsed.invalid });
    onError(undefined);
  }

  const shown = expanded ? recipients : recipients.slice(0, VISIBLE_CHIPS);
  const hidden = recipients.length - shown.length;

  return (
    <div>
      <div className="flex items-start gap-3 border-b border-line py-2.5">
        <label htmlFor={id} className="w-14 shrink-0 pt-1 text-xs text-gray-600">To</label>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5" onClick={() => document.getElementById(id)?.focus()}>
          {shown.map((email) => (
            <span key={email} className="inline-flex items-center gap-1 rounded-full border border-brand-600 bg-brand-50 py-0.5 pl-2.5 pr-1 text-[11px] text-gray-800">
              {email}
              <button type="button" onClick={(e) => { e.stopPropagation(); onChange(recipients.filter((r) => r !== email)); }}
                aria-label={`Remove ${email}`} className="rounded-full p-0.5 text-gray-500 hover:bg-brand-100 hover:text-gray-800">
                <XIcon className="size-2.5" />
              </button>
            </span>
          ))}
          {hidden > 0 && (
            <button type="button" onClick={(e) => { e.stopPropagation(); setExpanded(true); }} aria-label={`Show ${hidden} more recipients`}
              className="rounded-full border border-brand-600 bg-brand-50 px-2 py-0.5 text-[11px] font-medium text-gray-800 hover:bg-brand-100">
              +{hidden}
            </button>
          )}
          {expanded && recipients.length > VISIBLE_CHIPS && (
            <button type="button" onClick={() => setExpanded(false)} className="text-[11px] text-gray-500 hover:underline">Show less</button>
          )}
          <input
            id={id}
            type="email"
            multiple
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            onBlur={commitDraft}
            onPaste={(e) => {
              const text = e.clipboardData.getData('text');
              if (/[\s,;]/.test(text.trim())) {
                e.preventDefault();
                add(text);
              }
            }}
            placeholder={recipients.length ? '' : 'recipient@example.com'}
            aria-invalid={Boolean(error)}
            aria-describedby={`${id}-status`}
            className="min-w-40 flex-1 bg-transparent py-1 text-[13px] placeholder:text-gray-400 focus:outline-none"
          />
        </div>
        <button type="button" onClick={() => fileRef.current?.click()} className="flex shrink-0 items-center gap-1.5 pt-1 text-xs font-medium text-brand-600 hover:text-brand-700">
          <UploadIcon className="size-3.5" /> Upload List
        </button>
        <input ref={fileRef} type="file" accept=".csv,.txt,text/csv,text/plain" className="hidden" aria-label="Upload a CSV or text file of email addresses" onChange={(e) => void onFile(e.currentTarget)} />
      </div>
      <p id={`${id}-status`} className={`pl-[68px] pt-1 text-[11px] ${error ? 'text-red-600' : 'text-gray-500'}`} aria-live="polite">
        {error ?? (upload
          ? `${upload.detected} email address${upload.detected === 1 ? '' : 'es'} detected in ${upload.name}${upload.duplicates ? ` · ${upload.duplicates} duplicate${upload.duplicates === 1 ? '' : 's'} removed` : ''}${upload.invalid.length ? ` · ${upload.invalid.length} invalid skipped (${upload.invalid.slice(0, 3).join(', ')})` : ''} · ${recipients.length} recipient${recipients.length === 1 ? '' : 's'} in total`
          : recipients.length ? `${recipients.length} recipient${recipients.length === 1 ? '' : 's'}` : '')}
      </p>
    </div>
  );
}
