import { useState } from 'react';
import { initials } from '../../lib/format';

/** A photo when one loads, otherwise the initials on a green circle (as in the design's detail view). */
export function Avatar({ name, src, className = 'size-8 text-sm' }: { name: string; src?: string | null | undefined; className?: string }) {
  const [failed, setFailed] = useState(false);
  if (src && !failed) {
    return <img src={src} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} className={`shrink-0 rounded-full object-cover ${className}`} />;
  }
  return <span aria-hidden className={`grid shrink-0 place-items-center rounded-full bg-brand-500 font-semibold text-white ${className}`}>{initials(name)}</span>;
}
