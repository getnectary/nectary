// One face for every screen of the command: the same few colours and marks on the terminal as on
// the pages, so a state reads the same wherever it is shown. A colour never carries a state alone:
// each has its mark and its word beside it.

import { printable, type Face, type OpenJob } from '../bridge/index.ts';
import type { JobState } from '../protocol/index.ts';

/** The colours, as the pages have them. */
export const PALETTE = { ink: '#E9EDDF', mute: '#A3AB93', accent: '#C8F23A', run: '#6FD3F2', wait: '#F0C24A', bad: '#FF7A66' } as const;

export type Style = 'title' | 'brand' | 'section' | 'dim' | 'good' | 'bad' | 'run' | 'wait';
export type Mark = 'run' | 'wait' | 'good' | 'bad' | 'off';
/** `true`: the terminal shows any colour; `basic`: its own sixteen; `none`: text alone. */
export type Depth = 'true' | 'basic' | 'none';

export const MARKS: Record<Mark, string> = { run: '●', wait: '◌', good: '✓', bad: '✕', off: '·' };
const MARK_STYLE: Record<Mark, Style> = { run: 'run', wait: 'wait', good: 'good', bad: 'bad', off: 'dim' };

const BASIC: Record<Style, string> = { title: '1', brand: '1;32', section: '32', dim: '2', good: '32', bad: '31', run: '36', wait: '33' };
const COLOUR: Record<Style, keyof typeof PALETTE> = { title: 'ink', brand: 'accent', section: 'accent', dim: 'mute', good: 'accent', bad: 'bad', run: 'run', wait: 'wait' };
const BOLD: ReadonlySet<Style> = new Set(['title', 'brand']);

function code(style: Style, depth: Exclude<Depth, 'none'>): string {
  if (depth === 'basic') return BASIC[style];
  const hex = PALETTE[COLOUR[style]];
  const rgb = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)).join(';');
  return `${BOLD.has(style) ? '1;' : ''}38;2;${rgb}`;
}

export function paint(text: string, style: Style | undefined, depth: Depth): string {
  return style === undefined || depth === 'none' || text === '' ? text : `\x1b[${code(style, depth)}m${text}\x1b[0m`;
}

/** A line with its mark in the margin: the mark takes the first of the two spaces a row starts with. */
export function paintLine(line: { text: string; style?: Style; mark?: Mark }, depth: Depth): string {
  if (line.mark === undefined || !line.text.startsWith('  ')) return paint(line.text, line.style, depth);
  return paint(MARKS[line.mark], MARK_STYLE[line.mark], depth) + paint(line.text.slice(1), line.style, depth);
}

/** What the terminal can show, as its environment says: NO_COLOR is honoured whatever else is set. */
export function depthOf(env: Record<string, string | undefined>): Depth {
  if ((env.NO_COLOR ?? '') !== '' || env.TERM === 'dumb') return 'none';
  return /^(truecolor|24bit)$/i.test(env.COLORTERM ?? '') ? 'true' : 'basic';
}

const STATE_MARK: Record<JobState, Mark> = {
  queued: 'wait',
  leased: 'wait',
  running: 'run',
  done: 'good',
  failed: 'bad',
  lost: 'bad',
  expired: 'bad',
  cancelled: 'off',
  closed: 'off',
};

export function markOf(state: JobState): Mark {
  return STATE_MARK[state];
}

/** Cut to the width, with an ellipsis; nothing in it can move the cursor. */
function cut(text: string, width: number): string {
  const chars = [...printable(text.replace(/[\n\t]+/g, ' '))];
  if (chars.length <= width) return chars.join('');
  return width < 1 ? '' : `${chars.slice(0, width - 1).join('')}…`;
}

/** The open jobs for a person: a mark and a state each, what the bridge says of it, and under it the last line it printed. */
export function openTable(jobs: OpenJob[], depth: Depth, width: number): string {
  const rows = [paint('nectary', 'brand', depth) + paint(` · ${jobs.length} open`, 'dim', depth), ''];
  for (const job of jobs) {
    const mark = markOf(job.state);
    const head = `${MARKS[mark]} ${job.state.padEnd(8)}`;
    rows.push(`${paint(head, MARK_STYLE[mark], depth)}  ${paint(job.job_id.slice(0, 8), 'dim', depth)}  ${cut(job.summary, Math.max(10, width - 22))}`);
    if (job.last_line.trim() !== '') rows.push(paint(`${' '.repeat(22)}${cut(job.last_line.trim(), Math.max(10, width - 22))}`, 'dim', depth));
  }
  return `${rows.join('\n')}\n`;
}

/** The words of the job commands for a person at a terminal `width()` wide. */
export function faceOf(depth: Depth, width: () => number): Face {
  return {
    open: (jobs) => openTable(jobs, depth, width()),
    state: (state, words) => {
      const mark = markOf(state);
      return `${paint(`${MARKS[mark]} ${state}`, MARK_STYLE[mark], depth)}  ${words}`;
    },
    ended: (done, words) => `${paint(MARKS[done ? 'good' : 'bad'], done ? 'good' : 'bad', depth)} ${words}`,
    dim: (text) => paint(text, 'dim', depth),
    head: (text) => paint(text, 'section', depth),
  };
}
