// What the keys do on the worker's screen, as a pure function: from where it is and what is known, to where it goes and
// what its owner says yes to.
//
// A yes is only ever said to a job that is open, and once all it asks has been on the screen: a list moves under whoever
// reads it, and a key pressed for one job must not be taken for the next.

import type { Leave } from '../approvals.ts';
import type { Style } from '../look.ts';
import { short } from '../screen.ts';
import type { KeyWords } from './lines.ts';
import type { Key } from './screen.ts';
import type { AskRow, JobRow, WorkerNow } from './worker-state.ts';

/** A job that waits by the mark of what it asks, so that one that asks for something else since is another. */
export interface Pick {
  what: 'ask' | 'job';
  id: string;
  job_id: string;
}

export interface Ui {
  view: 'all' | 'ask' | 'job' | 'lends';
  picked: Pick | null;
  /** The one that is let for always if the next key says yes: its mark. */
  asking: string | null;
  /** How many lines from the end, in what a job printed. */
  back: number;
  /** How many lines from the start, in what is read from the top. */
  down: number;
  said: { text: string; style?: Style } | null;
}

export const START: Ui = { view: 'all', picked: null, asking: null, back: 0, down: 0, said: null };

export type Act = { do: 'quit' } | { do: 'allow'; ask: AskRow; how: Leave };

export const samePick = (one: Pick | null, other: Pick | null): boolean => one !== null && other !== null && one.what === other.what && one.id === other.id;

const ORDER: Array<JobRow['phase']> = ['running', 'waiting', 'sending', 'idle'];

/** As they are listed: those that wait for a yes, and then what is here, what runs first. */
export function rowsOf({ worker }: WorkerNow): Array<{ pick: Pick; ask?: AskRow; job?: JobRow }> {
  if (worker === null) return [];
  const jobs = [...worker.jobs].sort((a, b) => ORDER.indexOf(a.phase) - ORDER.indexOf(b.phase));
  return [
    ...worker.asks.map((ask) => ({ pick: { what: 'ask' as const, id: ask.mark, job_id: ask.job_id }, ask })),
    ...jobs.map((job) => ({ pick: { what: 'job' as const, id: job.job_id, job_id: job.job_id }, job })),
  ];
}

/** Where the choice is now: the first, until somebody chose, or when the one chosen is no more. */
export const pickedAt = (ui: Ui, now: WorkerNow): number => Math.max(0, rowsOf(now).findIndex(({ pick }) => samePick(pick, ui.picked)));

/** The one that is open; null once it waits no more, or asks for something else. */
export const openAsk = (ui: Ui, { worker }: WorkerNow): AskRow | null => (ui.picked?.what === 'ask' ? (worker?.asks.find(({ mark }) => mark === ui.picked!.id) ?? null) : null);
export const openJob = (ui: Ui, { worker }: WorkerNow): JobRow | null => (ui.picked?.what === 'job' ? (worker?.jobs.find(({ job_id }) => job_id === ui.picked!.id) ?? null) : null);

const PAGE = 10;

/** What the terminal has shown of what is open. */
export interface Read {
  /** The end of all that the open one asks has been on the screen. */
  whole: boolean;
  /** How many lines of it there is room for: a page is no more than that, or some would go by unseen. */
  page: number;
}

export function pressed(ui: Ui, key: Key, now: WorkerNow, { whole, page }: Read): { ui: Ui; act?: Act } {
  const calm: Ui = { ...ui, asking: null, said: null };
  const ask = ui.view === 'ask' ? openAsk(ui, now) : null;
  if (ui.asking !== null) {
    if (key === 'y' && ask !== null && ask.mark === ui.asking) return { ui: calm, act: { do: 'allow', ask, how: 'always' } };
    return { ui: { ...calm, said: { text: key === 'y' ? 'that job asks for it no more: nothing was let' : 'nothing was let: the job goes on waiting', style: 'dim' } } };
  }
  if (key === 'q') return { ui: calm, act: { do: 'quit' } };
  if (key === 'l' && ui.view !== 'lends' && now.worker !== null) return { ui: { ...calm, view: 'lends', down: 0 } };
  if ((key === 'o' || key === 'a') && ask !== null) {
    if (!whole) return { ui: { ...calm, said: { text: 'there is more of it below: read it to its end first', style: 'wait' } } };
    return key === 'o' ? { ui: calm, act: { do: 'allow', ask, how: 'once' } } : { ui: { ...calm, asking: ask.mark } };
  }
  if (ui.view === 'all') {
    const rows = rowsOf(now);
    const at = pickedAt(ui, now);
    const step = { up: -1, down: 1, 'page-up': -PAGE, 'page-down': PAGE, home: -rows.length, end: rows.length }[key as string];
    if (step !== undefined && rows.length > 0) return { ui: { ...calm, picked: rows[Math.min(rows.length - 1, Math.max(0, at + step))]!.pick } };
    const chosen = rows[at];
    if ((key === 'o' || key === 'a') && chosen?.ask !== undefined) return { ui: { ...calm, said: { text: `enter opens job ${short(chosen.ask.job_id)}: yes is said there, where all it asks is read`, style: 'wait' } } };
    if (key !== 'enter' || chosen === undefined) return { ui: calm };
    return { ui: { ...calm, view: chosen.pick.what, picked: chosen.pick, back: 0, down: 0 } };
  }
  if (key === 'esc') return { ui: { ...calm, view: 'all' } };
  // How far there is to go depends on the terminal: whoever draws it holds it to that.
  const most = Math.max(1, Math.min(PAGE, page));
  const by = { up: -1, down: 1, 'page-up': -most, 'page-down': most, home: -Infinity, end: Infinity }[key as string];
  if (by === undefined) return { ui: calm };
  return { ui: ui.view === 'job' ? { ...calm, back: Math.max(0, ui.back - by) } : { ...calm, down: Math.max(0, ui.down + by) } };
}

/** The keys that do something at this moment, and no other. */
export function keysOf(ui: Ui, now: WorkerNow, whole: boolean): KeyWords[] {
  if (ui.asking !== null) return [['y', 'always, from now on', 'always'], ['any other', 'leaves it waiting', 'no']];
  const leave: KeyWords = ['q', 'leave'];
  const lends: KeyWords[] = now.worker === null ? [] : [['l', 'all it lends', 'lends']];
  switch (ui.view) {
    case 'all': {
      const rows = rowsOf(now);
      const chosen = rows[pickedAt(ui, now)];
      return [...(chosen === undefined ? [] : [['↑↓', 'choose a job', 'job'], ['enter', chosen.ask === undefined ? 'what it prints' : 'read what it asks', chosen.ask === undefined ? 'open' : 'read']] satisfies KeyWords[]), ...lends, leave];
    }
    case 'ask':
      if (openAsk(ui, now) === null) return [['esc', 'back'], ...lends, leave];
      return [
        ...((whole ? [['o', 'yes, once', 'once'], ['a', 'yes, always', 'always'], ['↑↓', 'read again', 'read']] : [['↑↓', 'read it to its end, to say yes', 'read on']]) satisfies KeyWords[]),
        ['esc', 'back'],
        ...lends,
        leave,
      ];
    case 'job':
      return [...(openJob(ui, now) === null ? [] : [['↑↓', 'earlier and later lines', 'lines']] satisfies KeyWords[]), ['esc', 'back'], ...lends, leave];
    case 'lends':
      return [['↑↓', 'move'], ['esc', 'back'], leave];
  }
}
