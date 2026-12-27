// What the keys do on the queen's screen, as a pure function: from where it is and what is known, to where it goes and
// what is to be asked of the queen.

import { isSettled } from '../../protocol/index.ts';
import type { Style } from '../look.ts';
import { short } from '../screen.ts';
import type { KeyWords } from './lines.ts';
import type { JobRow, QueenNow } from './queen-state.ts';
import type { Key } from './screen.ts';

export interface JobRef {
  dir: string;
  id: string;
}

export interface Ui {
  view: 'jobs' | 'job' | 'whom' | 'line';
  /** By name and not by place: the list moves under whoever reads it. */
  picked: JobRef | null;
  /** The job that is to be stopped if the next key says yes. */
  asking: JobRef | null;
  /** How many lines from the end, in what a job printed. */
  back: number;
  /** The project a worker is invited for. */
  whom: number;
  said: { text: string; style?: Style } | null;
}

export const START: Ui = { view: 'jobs', picked: null, asking: null, back: 0, whom: 0, said: null };

export type Act = { do: 'quit' } | { do: 'open'; job: JobRef } | { do: 'stop'; job: JobRef } | { do: 'invite'; dir: string };

export const sameJob = (one: JobRef | null, other: JobRef | null): boolean => one !== null && other !== null && one.dir === other.dir && one.id === other.id;

/** The jobs as they are listed: those that wait or run of every project, and then those that ended. */
export const rowsOf = ({ projects }: QueenNow): Array<{ ref: JobRef; row: JobRow; project: string }> =>
  (['open', 'ended'] as const).flatMap((which) => projects.flatMap(({ dir, name, [which]: rows }) => rows.map((row) => ({ ref: { dir, id: row.id }, row, project: name }))));

/** Where the choice is now: the first, until somebody chose, or when the one chosen is no more. */
export function pickedAt(ui: Ui, now: QueenNow): number {
  const at = rowsOf(now).findIndex(({ ref }) => sameJob(ref, ui.picked));
  return Math.max(0, at);
}

export const invitable = ({ projects }: QueenNow): QueenNow['projects'] => projects.filter(({ node }) => node !== undefined);

const PAGE = 10;

/** `opened`: the job that is open, as last read, which may be on no list any more. */
export function pressed(ui: Ui, key: Key, now: QueenNow, opened: JobRow | null): { ui: Ui; act?: Act } {
  if (ui.asking !== null) {
    const { asking } = ui;
    const rest: Ui = { ...ui, asking: null };
    return key === 'y' ? { ui: rest, act: { do: 'stop', job: asking } } : { ui: { ...rest, said: { text: `job ${short(asking.id)} goes on`, style: 'dim' } } };
  }
  const calm: Ui = { ...ui, said: null };
  if (key === 'q') return { ui: calm, act: { do: 'quit' } };

  const rows = rowsOf(now);
  const at = pickedAt(ui, now);
  const chosen = rows[at];
  if (key === 's' && (ui.view === 'jobs' || ui.view === 'job')) {
    const ref = ui.view === 'job' ? ui.picked : (chosen?.ref ?? null);
    const row = ui.view === 'job' ? opened : (chosen?.row ?? null);
    if (ref === null || row === null) return { ui: calm };
    if (isSettled(row.state)) return { ui: { ...calm, said: { text: `job ${short(ref.id)} is ${row.state} already`, style: 'dim' } } };
    return { ui: { ...calm, picked: ref, asking: ref } };
  }
  if (key === 'i' && (ui.view === 'jobs' || ui.view === 'job')) {
    const whom = invitable(now);
    if (whom.length === 0) return { ui: { ...calm, said: { text: 'there is no queen to invite a worker for', style: 'dim' } } };
    if (whom.length === 1) return { ui: { ...calm, view: 'line' }, act: { do: 'invite', dir: whom[0]!.dir } };
    // The one of the job that is chosen is likely meant.
    return { ui: { ...calm, view: 'whom', whom: Math.max(0, whom.findIndex(({ dir }) => dir === chosen?.ref.dir)) } };
  }
  switch (ui.view) {
    case 'jobs': {
      const step = { up: -1, down: 1, 'page-up': -PAGE, 'page-down': PAGE, home: -rows.length, end: rows.length }[key as string];
      if (step !== undefined && rows.length > 0) return { ui: { ...calm, picked: rows[Math.min(rows.length - 1, Math.max(0, at + step))]!.ref } };
      if (key === 'enter' && chosen !== undefined) return { ui: { ...calm, view: 'job', picked: chosen.ref, back: 0 }, act: { do: 'open', job: chosen.ref } };
      return { ui: calm };
    }
    case 'job': {
      if (key === 'esc') return { ui: { ...calm, view: 'jobs' } };
      // How far there is to go depends on the terminal: whoever draws it holds it to that.
      const to = { up: ui.back + 1, down: ui.back - 1, 'page-up': ui.back + PAGE, 'page-down': ui.back - PAGE, home: Infinity, end: 0 }[key as string];
      return { ui: to === undefined ? calm : { ...calm, back: Math.max(0, to) } };
    }
    case 'whom': {
      const whom = invitable(now);
      if (key === 'esc') return { ui: { ...calm, view: 'jobs' } };
      if (key === 'up' || key === 'down') return { ui: { ...calm, whom: Math.min(whom.length - 1, Math.max(0, ui.whom + (key === 'up' ? -1 : 1))) } };
      const one = whom[Math.min(ui.whom, whom.length - 1)];
      return key === 'enter' && one !== undefined ? { ui: { ...calm, view: 'line' }, act: { do: 'invite', dir: one.dir } } : { ui: calm };
    }
    case 'line':
      return { ui: key === 'esc' ? { ...calm, view: 'jobs' } : calm };
  }
}

/** The keys that do something at this moment, and no other. */
export function keysOf(ui: Ui, now: QueenNow, opened: JobRow | null): KeyWords[] {
  if (ui.asking !== null) return [['y', 'stops it', 'stop'], ['any other', 'leaves it be', 'no']];
  const leave: KeyWords = ['q', 'leave'];
  const invite: KeyWords[] = invitable(now).length === 0 ? [] : [['i', 'invite a worker', 'invite']];
  const stop = (row: JobRow | null | undefined): KeyWords[] => (row == null || isSettled(row.state) ? [] : [['s', 'stop it', 'stop']]);
  switch (ui.view) {
    case 'jobs': {
      const rows = rowsOf(now);
      const chosen = rows[pickedAt(ui, now)]?.row;
      return [...(rows.length === 0 ? [] : [['↑↓', 'choose a job', 'job'], ['enter', 'what it prints', 'open']] satisfies KeyWords[]), ...stop(chosen), ...invite, leave];
    }
    case 'job':
      return [['↑↓', 'earlier and later lines', 'lines'], ['esc', 'back'], ...stop(opened), ...invite, leave];
    case 'whom':
      return [['↑↓', 'choose a queen', 'queen'], ['enter', 'make the line', 'make'], ['esc', 'back'], leave];
    case 'line':
      return [['esc', 'back'], leave];
  }
}
