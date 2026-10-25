import type { RefObject } from 'react';
import {
  AlignCenterIcon, AlignLeftIcon, BoldIcon, ChevronUpDownIcon, IndentIcon, ItalicIcon, ListBulletIcon, ListOrderedIcon,
  OutdentIcon, QuoteIcon, RedoIcon, StrikeIcon, TextSizeIcon, UnderlineIcon, UndoIcon,
} from '../icons';

const PLAIN_TEXT = 'Formatting is not available: emails are sent as plain text';

type Tool = { label: string; Icon: typeof UndoIcon; run?: 'undo' | 'redo'; withChevron?: boolean };
const GROUPS: Tool[][] = [
  [{ label: 'Undo', Icon: UndoIcon, run: 'undo' }, { label: 'Redo', Icon: RedoIcon, run: 'redo' }],
  [{ label: 'Text size', Icon: TextSizeIcon, withChevron: true }],
  [{ label: 'Bold', Icon: BoldIcon }, { label: 'Italic', Icon: ItalicIcon }, { label: 'Underline', Icon: UnderlineIcon }],
  [{ label: 'Align', Icon: AlignCenterIcon, withChevron: true }],
  [{ label: 'Numbered list', Icon: ListOrderedIcon }, { label: 'Bulleted list', Icon: ListBulletIcon }, { label: 'Indent', Icon: IndentIcon },
    { label: 'Outdent', Icon: OutdentIcon }, { label: 'Quote', Icon: QuoteIcon }, { label: 'Block', Icon: AlignLeftIcon }],
  [{ label: 'Strikethrough', Icon: StrikeIcon }],
];

/** The design's editor toolbar. Undo/redo act on the body; formatting is shown but disabled (plain-text email). */
export function EditorToolbar({ target }: { target: RefObject<HTMLTextAreaElement | null> }) {
  function run(command: 'undo' | 'redo') {
    target.current?.focus();
    // execCommand is deprecated but remains the only way to drive a textarea's native undo stack.
    document.execCommand(command);
  }

  return (
    <div role="toolbar" aria-label="Formatting" className="flex flex-wrap items-center gap-0.5 rounded-full bg-white px-2 py-1">
      {GROUPS.map((group, i) => (
        <div key={i} className={`flex items-center gap-0.5 ${i ? 'border-l border-line pl-1.5 ml-1' : ''}`}>
          {group.map(({ label, Icon, run: command, withChevron }) => (
            <button
              key={label}
              type="button"
              aria-label={label}
              title={command ? label : `${label} — ${PLAIN_TEXT}`}
              disabled={!command}
              onMouseDown={(e) => e.preventDefault()} // keep the caret in the body
              onClick={() => command && run(command)}
              className="flex items-center rounded-md p-1.5 text-gray-600 hover:bg-surface hover:text-gray-900 disabled:cursor-not-allowed disabled:text-gray-400 disabled:hover:bg-transparent"
            >
              <Icon className="size-4" />
              {withChevron && <ChevronUpDownIcon className="size-2.5" />}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
