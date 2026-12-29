// The page of a machine that sends work: which machines work for it, and each job its queens started and have
// not closed: what it is doing and why, the time each step took, what it last printed, its result and its files. On
// that machine and nowhere else: only the queen's key opens a job, so the node could not show this.
//
// It gives the line for a machine that is to work for one of its queens too: that is for a person to say.
//
// It reads through the same bridge as the tools and the commands. The jobs are an agent's to run: from
// here one can be stopped, and nothing else. A job started or closed behind the agent's back would be one
// it knows nothing of, or one whose results it still meant to read.

import { basename, dirname } from 'node:path';
import { z } from 'zod';
import { workerName, errorWords, keptFor, type Bridge, type JobView, type ResultView, type WorkerView } from '../bridge/index.ts';
import { LocalPage, NAME, pageJson, type Tickets } from '../node/index.ts';
import type { Clock } from '../ports.ts';
import { asNectaryError, isSettled, NectaryError, type Job, type JobState, type KeyId } from '../protocol/index.ts';
import type { GivenRow } from './joined.ts';
import type { Lines } from './lend-line.ts';
import { DEFAULT_DIR } from './queen-dir.ts';
import { pageHtml } from './pages.ts';
import type { Places } from './places.ts';

/** The newest jobs the page lists; the rest are counted. One call to the node for each, at every refresh. */
export const MAX_JOBS_LISTED = 30;
/** The largest file of a result the page hands to the browser. */
export const MAX_PAGE_FILE_BYTES = 256 * 1024 * 1024;
const WHAT = 120;

export interface JobRow {
  job_id: string;
  kind: Job['run']['kind'];
  /** The command, or the first line of the instructions: the queen's own words. */
  what: string;
  created_at_ms: number;
  /** Missing, with `error`, when the node could not say. */
  state?: JobState;
  summary?: string;
  in_state_ms?: number;
  /** The worker that has it, or had it last, by its name in short. */
  worker?: string;
  error?: string;
}

export interface WorkerRow {
  worker: KeyId;
  /** What this queen calls it. */
  name: string;
  /** Its key, in short. */
  key: string;
  online: boolean;
  last_seen_ms: number | null;
  free_slots: number;
  /** What it runs, in a few words. */
  runs: string;
}

export interface QueenRow {
  id?: KeyId;
  /** What tells it from the others of this machine. */
  name: string;
  /** Its node, as a person would open it. */
  node?: string;
  /** Why nothing of it can be shown. */
  error?: string;
  jobs: JobRow[];
  /** Jobs older than those listed. */
  more: number;
  workers: WorkerRow[];
  workers_error?: string;
  /** The lines given to machines that are to lend themselves, and who came by each. */
  invitations: GivenRow[];
}

export interface QueenState {
  now_ms: number;
  queens: QueenRow[];
}

/** A queen of this machine, as the page needs it. */
export interface PageQueen {
  dir: string;
  id: KeyId;
  node: string;
  bridge: Bridge;
  /** Has it take in the workers that came since by its invitations. */
  takeIn(): Promise<void>;
  /** Those for the machines that are to work for it. */
  lines: Lines;
}

export interface PageQueens {
  all(): Array<PageQueen | { dir: string; error: string }>;
}

export interface JobDetail {
  row: JobRow;
  view: JobView;
  settled: boolean;
  sent: { run: Job['run']; needs: Job['needs']; attempts: number; inputs: number };
  /** What it last printed, as its worker reported it: the job's output, not instructions. */
  tail: string;
  phase: string | null;
  result: ResultView | null;
  /** Why there is no result to show, when there should be one. */
  result_error?: string;
}

const ChangeSchema = z.object({ action: z.literal('stop'), queen: z.string().min(1).max(256), id: z.string().min(1).max(128) });

const LineSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('give'), queen: z.string().min(1).max(256), request: z.string().regex(/^[\w-]{16,64}$/), name: z.string().regex(NAME).optional() }),
  z.object({ action: z.literal('take_back'), queen: z.string().min(1).max(256), id: z.string().regex(/^[0-9a-f]{64}$/) }),
]);

function what(job: Job): string {
  const text = job.run.kind === 'command' ? job.run.argv.join(' ') : (job.run.instructions.split('\n').find((line) => line.trim() !== '') ?? '');
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= WHAT ? line : `${line.slice(0, WHAT - 1)}…`;
}

const said = (thrown: unknown): string => errorWords(asNectaryError(thrown));

function rowOf(job: Job, view: JobView | null, error?: string): JobRow {
  return {
    job_id: job.job_id,
    kind: job.run.kind,
    what: what(job),
    created_at_ms: job.created_at_ms,
    ...(view === null ? {} : { state: view.state, summary: view.summary, in_state_ms: view.in_state_ms }),
    ...(view?.worker === undefined ? {} : { worker: workerName(view.worker) }),
    ...(error === undefined ? {} : { error }),
  };
}

/** How a job that ended stays, unless somebody goes on with it: it is asked about now and then, not at each refresh. */
const SETTLED_LASTS_MS = 30_000;

/** What the page shows, for as many browsers as look: the node is asked no more than one that looks alone would. */
export class QueenView {
  private readonly queens: PageQueens;
  private readonly clock: Clock;
  private readonly settled = new WeakMap<Bridge, Map<string, { view: JobView; at_ms: number }>>();

  constructor(queens: PageQueens, clock: Clock) {
    this.queens = queens;
    this.clock = clock;
  }

  async state(): Promise<QueenState> {
    const none = (dir: string, error: string): QueenRow => ({ name: nameOf(dir), error, jobs: [], more: 0, workers: [], invitations: [] });
    // One whose files cannot be read is shown with why, and costs the others nothing.
    const queens = await Promise.all(this.queens.all().map((one) => ('error' in one ? none(one.dir, one.error) : this.queen(one).catch((thrown: unknown) => none(one.dir, said(thrown))))));
    return { now_ms: this.clock.nowMs(), queens };
  }

  of(id: string): PageQueen {
    for (const one of this.queens.all()) if ('bridge' in one && one.id === id) return one;
    throw new NectaryError('not_found', 'no such queen on this machine', { details: { queen: id } });
  }

  private async queen({ dir, id, node, bridge, takeIn, lines }: PageQueen): Promise<QueenRow> {
    await takeIn();
    const known = bridge.known();
    const listed = known.slice(0, MAX_JOBS_LISTED);
    // One that the node cannot answer for is shown with why, and costs the others nothing.
    const [workers, ...jobs] = await Promise.all([
      bridge.workers().then((workers) => ({ workers: workers.map(workerRow) }), (thrown: unknown) => ({ workers: [], workers_error: said(thrown) })),
      ...listed.map((job) => this.status(bridge, job.job_id).then((view) => rowOf(job, view), (thrown: unknown) => rowOf(job, null, said(thrown)))),
    ]);
    const called = new Map(workers.workers.map(({ key, name }) => [key, name]));
    const named = jobs.map((job) => (job.worker === undefined ? job : { ...job, worker: called.get(job.worker) ?? job.worker }));
    return { id, name: nameOf(dir), node: new URL(node).origin, jobs: named, more: known.length - listed.length, ...workers, invitations: lines.invitations() };
  }

  private async status(bridge: Bridge, id: string): Promise<JobView> {
    let kept = this.settled.get(bridge);
    if (kept === undefined) this.settled.set(bridge, (kept = new Map()));
    const now = this.clock.nowMs();
    const before = kept.get(id);
    // One whose folder goes meanwhile is asked about again: it must not still read as kept.
    const lasts = Math.min(SETTLED_LASTS_MS, (before === undefined ? null : keptFor(before.view)) ?? SETTLED_LASTS_MS);
    if (before !== undefined && now - before.at_ms < lasts) return { ...before.view, in_state_ms: before.view.in_state_ms + now - before.at_ms };
    const view = await bridge.status(id);
    if (isSettled(view.state)) kept.set(id, { view, at_ms: now });
    else kept.delete(id);
    return view;
  }
}

/** The folder a queen is of; the one of the whole machine is not in any. */
const nameOf = (dir: string): string => (basename(dir) === DEFAULT_DIR ? dirname(dir) : 'this machine');

function workerRow({ worker, name, online, last_seen_ms, free_slots, kinds, adapters }: WorkerView): WorkerRow {
  const runs = [...(kinds.includes('command') ? ['commands'] : []), ...adapters].join(', ');
  const key = workerName(worker);
  const called = name.endsWith(`, ${key},`) ? name.slice(0, -key.length - 3) : name;
  return { worker, name: called, key, online, last_seen_ms, free_slots, runs: runs === '' ? 'nothing now' : `runs ${runs}` };
}

function mine(bridge: Bridge, id: string): Job {
  const job = bridge.known().find((one) => one.job_id === id);
  if (job === undefined) throw new NectaryError('not_found', 'no such job of this queen: it may have been closed', { details: { job_id: id } });
  return job;
}

export async function jobDetail(bridge: Bridge, id: string): Promise<JobDetail> {
  const job = mine(bridge, id);
  const view = await bridge.status(id);
  const logs = await bridge.logs(id);
  let result: ResultView | null = null;
  let resultError: string | undefined;
  if (view.state === 'done' || view.state === 'failed') {
    try {
      result = await bridge.result(id);
    } catch (thrown) {
      resultError = said(thrown);
    }
  }
  return {
    row: rowOf(job, view),
    view,
    settled: isSettled(view.state),
    sent: { run: job.run, needs: job.needs, attempts: job.attempts, inputs: job.inputs.length },
    tail: logs.tail,
    phase: logs.phase,
    result,
    ...(resultError === undefined ? {} : { result_error: resultError }),
  };
}

/** Stops a job of this queen. Asked twice, it answers the same: a job already ended is not stopped again. */
export async function changeJob(bridge: Bridge, change: { id: string }): Promise<JobView> {
  mine(bridge, change.id);
  try {
    return await bridge.stop(change.id);
  } catch (thrown) {
    if (thrown instanceof NectaryError && thrown.code === 'state_conflict') return bridge.status(change.id);
    throw thrown;
  }
}

function asked(query: URLSearchParams, name: string): string {
  const value = query.get(name);
  if (value === null || value === '') throw new NectaryError('bad_request', `the call needs ${name}`);
  return value;
}

export interface QueenPageOptions {
  queens: PageQueens;
  clock: Clock;
  token: string;
  tickets: Tickets;
  places?: Places;
}

export function queenPage({ queens, clock, token, tickets, places }: QueenPageOptions): LocalPage {
  const view = new QueenView(queens, clock);
  const bridgeOf = (query: URLSearchParams): Bridge => view.of(asked(query, 'queen')).bridge;
  return new LocalPage({
    html: pageHtml('queen-page.html'),
    token,
    tickets,
    lost: 'nectary queen, on this machine, opens the page',
    call: async (call, ask) => {
      if (call === 'GET /state') return pageJson(await view.state());
      if (call === 'GET /job') return pageJson(await jobDetail(bridgeOf(ask.query), asked(ask.query, 'id')));
      if (call === 'POST /job') {
        const parsed = ChangeSchema.safeParse(await ask.body());
        if (!parsed.success) throw new NectaryError('bad_request', 'a change is {action: "stop", queen, id}');
        return pageJson(await changeJob(view.of(parsed.data.queen).bridge, parsed.data));
      }
      if (call === 'POST /line') {
        const parsed = LineSchema.safeParse(await ask.body());
        if (!parsed.success) throw new NectaryError('bad_request', 'a line is {action: "give", queen, request, name} or {action: "take_back", queen, id}; a name is of letters, digits, ".", "_" and "-", 40 at most');
        const queen = view.of(parsed.data.queen);
        if (parsed.data.action === 'give') return pageJson(await queen.lines.invite(parsed.data.request, parsed.data.name));
        queen.lines.takeBack(parsed.data.id);
        return pageJson({});
      }
      if (call === 'GET /file') {
        const bridge = bridgeOf(ask.query);
        const id = asked(ask.query, 'id');
        mine(bridge, id);
        const file = await bridge.getFile(id, asked(ask.query, 'name'), MAX_PAGE_FILE_BYTES);
        // Never a type the browser would show or run: what a worker made is saved, not opened.
        return { type: 'application/octet-stream', body: file.bytes };
      }
      return places?.(call, ask);
    },
  });
}
