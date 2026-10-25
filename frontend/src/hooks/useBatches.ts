import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { Batch } from '../api/types';

export type BatchInfo = Pick<Batch, 'id' | 'body' | 'sender' | 'subject'>;

// Body and sender never change after a batch is created, so one fetch per batch is enough.
const cache = new Map<string, Promise<BatchInfo>>();

function load(id: string): Promise<BatchInfo> {
  let pending = cache.get(id);
  if (!pending) {
    pending = api.batch(id).then(({ id, body, sender, subject }) => ({ id, body, sender, subject }));
    pending.catch(() => cache.delete(id)); // retry on the next render after a failure
    cache.set(id, pending);
  }
  return pending;
}

/** Body and sender for each batch id (missing until loaded). The email list API does not include them. */
export function useBatches(ids: string[]): Map<string, BatchInfo> {
  const [loaded, setLoaded] = useState(() => new Map<string, BatchInfo>());
  const key = [...new Set(ids)].sort().join(',');

  useEffect(() => {
    let cancelled = false;
    for (const id of key ? key.split(',') : []) {
      load(id).then(
        (info) => !cancelled && setLoaded((m) => (m.get(id) === info ? m : new Map(m).set(id, info))),
        () => undefined, // a preview is optional; the row still renders
      );
    }
    return () => {
      cancelled = true;
    };
  }, [key]);

  return loaded;
}

export function useBatch(id: string | undefined): BatchInfo | undefined {
  return useBatches(id ? [id] : []).get(id ?? '');
}
