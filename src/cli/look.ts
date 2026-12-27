// One face for every screen of the command: the same few colours and marks on the terminal as on
// the pages, so a state reads the same wherever it is shown. A colour never carries a state alone:
// each has its mark and its word beside it.

import { printable, shownName, type Face, type OpenJob, type WorkerView } from '../bridge/index.ts';
import type { JobState } from '../protocol/index.ts';

/** The colours, as the pages have them in the dark: those of the bee. Honey is the accent, cyan what runs, pink what waits. */
export const PALETTE = { ink: '#ECEEF2', mute: '#8D94A1', accent: '#F2B33D', run: '#5CC8E0', wait: '#FF4FD8', bad: '#FF7A66', dark: '#3A3F4B' } as const;

export type Style = 'title' | 'bold' | 'brand' | 'section' | 'dim' | 'good' | 'bad' | 'run' | 'wait' | 'dark';
export type Mark = 'run' | 'wait' | 'good' | 'bad' | 'off';
/** `true`: the terminal shows any colour; `basic`: its own sixteen; `none`: text alone. */
export type Depth = 'true' | 'basic' | 'none';

export const MARKS: Record<Mark, string> = { run: '●', wait: '◌', good: '✓', bad: '✕', off: '·' };
const MARK_STYLE: Record<Mark, Style> = { run: 'run', wait: 'wait', good: 'good', bad: 'bad', off: 'dim' };

const BASIC: Record<Style, string> = { title: '1', bold: '1', brand: '1;33', section: '33', dim: '2', good: '33', bad: '31', run: '36', wait: '35', dark: '90' };
const COLOUR: Record<Exclude<Style, 'bold'>, keyof typeof PALETTE> = { title: 'ink', brand: 'accent', section: 'accent', dim: 'mute', good: 'accent', bad: 'bad', run: 'run', wait: 'wait', dark: 'dark' };
const BOLD: ReadonlySet<Style> = new Set(['title', 'brand']);

function code(style: Style, depth: Exclude<Depth, 'none'>): string {
  // In the terminal's own ink, whatever it is: most of a help would be lost on one with a light ground.
  if (depth === 'basic' || style === 'bold') return BASIC[style];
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

/** What a stream shows; null when no person reads it there: a pipe, a file, a program. Then what is written to it is bare text. */
export function depthOn(stream: { isTTY?: boolean }, env: Record<string, string | undefined> = process.env): Depth | null {
  return stream.isTTY === true ? depthOf(env) : null;
}

/** A line of what a command answers: that something is done, a command to run next, a word beside the point, or as it is. */
export type Said = string | { as: 'done' | 'next' | 'aside'; text: string };
export const done = (text: string): Said => ({ as: 'done', text });
export const next = (text: string): Said => ({ as: 'next', text });
export const aside = (text: string): Said => ({ as: 'aside', text });

export function worded(said: Said, depth: Depth | null): string {
  if (typeof said === 'string') return said;
  if (depth === null) return said.text;
  if (said.as === 'done') return `${paint(MARKS.good, 'good', depth)} ${said.text}`;
  return paint(said.text, said.as === 'next' ? 'section' : 'dim', depth);
}

/** What a command answers, on its output. */
export const tell = (...lines: Said[]): void => void process.stdout.write(`${lines.map((line) => worded(line, depthOn(process.stdout))).join('\n')}\n`);

/** Why a command did nothing: its first line says it, and any other what to do about it. */
export const refused = (message: string, depth: Depth | null): string => (depth === null ? message : `${paint(MARKS.bad, 'bad', depth)} ${message}`);

/** The help of a command: its titles, and what is typed apart from what it does. The words are the same. */
export function helpWords(text: string, depth: Depth | null): string {
  if (depth === null) return text;
  return text.split('\n').map((line) => helpLine(line, depth)).join('\n');
}

function helpLine(line: string, depth: Depth): string {
  if (/^[A-Z][A-Z ]+$/.test(line)) return paint(line, 'section', depth);
  const [, usage, rest] = /^(Usage: )(.+)$/.exec(line) ?? [];
  if (usage !== undefined) return paint(usage, 'dim', depth) + paint(rest!, 'bold', depth);
  // What is typed begins a line and has a gap after it, or the line to itself; what it does goes on under itself.
  const [, margin, typed, does] = /^( +)(\S+(?: \S+)*)( {2,}\S.*)?$/.exec(line) ?? [];
  if (margin === undefined || (does === undefined && margin.length > 2 && !typed!.startsWith('--'))) return line;
  return `${margin}${paint(typed!, 'bold', depth)}${does ?? ''}`;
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

/** Folds a text to the width, each line after a margin. */
export function folded(text: string, margin: string, width: number): string[] {
  const room = Math.max(20, width - margin.length);
  const lines: string[] = [];
  let line = '';
  for (const word of printable(text.replace(/\s+/g, ' ')).trim().split(' ')) {
    if (line !== '' && [...line].length + 1 + [...word].length > room) {
      lines.push(line);
      line = '';
    }
    line = line === '' ? word : `${line} ${word}`;
  }
  return [...lines, line].map((one) => margin + one);
}

/** A donor for a person: whether work can go there now, and under it all the bridge says of it, and the donor of itself. */
function workerRows(worker: WorkerView, depth: Depth, width: number): string {
  const mark: Mark = !worker.online ? 'off' : worker.free_slots > 0 ? 'good' : 'run';
  const state = !worker.online ? 'offline' : worker.free_slots > 0 ? 'ready' : 'busy';
  const rows = [
    `${paint(`${MARKS[mark]} ${state.padEnd(7)}`, MARK_STYLE[mark], depth)}  ${paint(cut(shownName(worker).replace(/,$/, ''), Math.max(10, width - 11)), 'bold', depth)}`,
    ...folded(worker.summary, '    ', width),
    ...(worker.donor_said === undefined ? [] : folded(`The worker says: ${worker.donor_said}`, '    ', width).map((line) => paint(line, 'dim', depth))),
  ];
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
    refused: (words) => {
      const [first = '', ...more] = words.split('\n');
      return [refused(first, depth), ...more.map((line) => paint(line, 'dim', depth))].join('\n');
    },
    worker: (worker) => workerRows(worker, depth, width()),
    dim: (text) => paint(text, 'dim', depth),
    head: (text) => paint(text, 'section', depth),
  };
}
