import type { ReactNode, SVGProps } from 'react';

// Outline icons (24x24, 1.75 stroke) matching the thin line icons of the design.
type IconProps = SVGProps<SVGSVGElement> & { className?: string };

function icon(paths: string[], extra?: () => ReactNode) {
  return function Icon({ className = 'size-4', ...rest }: IconProps) {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden className={className} {...rest}>
        {paths.map((d) => <path key={d} d={d} />)}
        {extra?.()}
      </svg>
    );
  };
}

export const ClockIcon = icon(['M12 7v5l3 2'], () => <circle cx="12" cy="12" r="9" />);
export const SendIcon = icon(['M21 3 10 14', 'M21 3l-6.5 18-4.5-7-7-4.5L21 3Z']);
export const SearchIcon = icon(['m21 21-4.3-4.3'], () => <circle cx="11" cy="11" r="7" />);
export const FilterIcon = icon(['M3 5h18l-7 8.5V19l-4 2v-7.5L3 5Z']);
export const RefreshIcon = icon(['M20 12a8 8 0 1 1-2.34-5.66', 'M20 4v4h-4']);
export const StarIcon = icon(['m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3Z']);
export const ChevronDownIcon = icon(['m6 9 6 6 6-6']);
export const ChevronUpDownIcon = icon(['m8 9 4-4 4 4', 'm8 15 4 4 4-4']);
export const ArrowLeftIcon = icon(['M19 12H5', 'm12 19-7-7 7-7']);
export const PaperclipIcon = icon(['m21 11-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9']);
export const UploadIcon = icon(['M12 15V3', 'm7 8 5-5 5 5', 'M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4']);
export const TrashIcon = icon(['M3 6h18', 'M8 6V4h8v2', 'M19 6l-1 14H6L5 6', 'M10 11v6', 'M14 11v6']);
export const ArchiveIcon = icon(['M3 4h18v4H3z', 'M5 8v12h14V8', 'M10 12h4']);
export const CalendarIcon = icon(['M3 9h18', 'M8 3v4', 'M16 3v4'], () => <rect x="3" y="5" width="18" height="16" rx="2" />);
export const XIcon = icon(['M18 6 6 18', 'm6 6 12 12']);
export const ExternalIcon = icon(['M14 4h6v6', 'M20 4 10 14', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5']);
export const SlackIcon = icon(['M14.5 3a1.5 1.5 0 0 0 0 3H16V4.5A1.5 1.5 0 0 0 14.5 3Z', 'M9.5 21a1.5 1.5 0 0 0 0-3H8v1.5A1.5 1.5 0 0 0 9.5 21Z', 'M3 9.5A1.5 1.5 0 0 0 6 9.5V8H4.5A1.5 1.5 0 0 0 3 9.5Z', 'M21 14.5a1.5 1.5 0 0 0-3 0V16h1.5a1.5 1.5 0 0 0 1.5-1.5Z', 'M9.5 3A1.5 1.5 0 0 0 8 4.5v5a1.5 1.5 0 0 0 3 0v-5A1.5 1.5 0 0 0 9.5 3Z', 'M14.5 13a1.5 1.5 0 0 0-1.5 1.5v5a1.5 1.5 0 0 0 3 0v-5a1.5 1.5 0 0 0-1.5-1.5Z', 'M4.5 13a1.5 1.5 0 0 0 0 3h5a1.5 1.5 0 0 0 0-3h-5Z', 'M14.5 8a1.5 1.5 0 0 0 0 3h5a1.5 1.5 0 0 0 0-3h-5Z']);
export const LogoutIcon = icon(['M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3', 'M10 17l-5-5 5-5', 'M5 12h11']);

// Editor toolbar glyphs.
export const UndoIcon = icon(['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11']);
export const RedoIcon = icon(['m15 14 5-5-5-5', 'M20 9H9.5a5.5 5.5 0 0 0 0 11H13']);
export const TextSizeIcon = icon(['M4 7V5h9v2', 'M8.5 5v14', 'M13 12v-1h7v1', 'M16.5 11v8']);
export const BoldIcon = icon(['M7 5h6a3.5 3.5 0 0 1 0 7H7V5Z', 'M7 12h7a3.5 3.5 0 0 1 0 7H7v-7Z']);
export const ItalicIcon = icon(['M19 4h-9', 'M14 20H5', 'M15 4 9 20']);
export const UnderlineIcon = icon(['M6 4v6a6 6 0 0 0 12 0V4', 'M4 21h16']);
export const AlignCenterIcon = icon(['M4 6h16', 'M7 12h10', 'M5 18h14']);
export const ListOrderedIcon = icon(['M10 6h11', 'M10 12h11', 'M10 18h11', 'M4 6h1v4', 'M4 10h2', 'M6 18H4c0-1 2-2 2-3s-1-1.5-2-1']);
export const ListBulletIcon = icon(['M9 6h12', 'M9 12h12', 'M9 18h12', 'M4.5 6h.01', 'M4.5 12h.01', 'M4.5 18h.01']);
export const IndentIcon = icon(['M3 8l4 4-4 4', 'M21 12H11', 'M21 6H11', 'M21 18H11']);
export const OutdentIcon = icon(['M7 8l-4 4 4 4', 'M21 12H11', 'M21 6H11', 'M21 18H11']);
export const QuoteIcon = icon(['M4 21c3 0 6-1 6-8V5H4v7h4', 'M14 21c3 0 6-1 6-8V5h-6v7h4']);
export const AlignLeftIcon = icon(['M4 4v16', 'M8 8h12v3H8z', 'M8 14h7v3H8z']);
export const StrikeIcon = icon(['M16 4H9a3 3 0 0 0-2.83 4', 'M14 12a4 4 0 0 1 0 8H6', 'M4 12h16']);
