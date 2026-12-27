// What the queen of this machine knows now, gathered from the same calls that `nectary jobs` makes: for each of her
// projects, whether the node answers, her workers, the jobs that wait or run and those that ended lately.
//
// Each project is read by itself, so that one whose node is slow keeps nobody waiting; and what was known of one that
// does not answer stays, with since when. All that somebody else wrote is cleaned here, before anything is made of it.

import { type BridgeCalls, type JobView, type LogsAnswer, type OpenJob, type OpenMark, type WorkerView } from '../../bridge/index.ts';
import type { Clock } from '../../ports.ts';
import { fingerprint, isSettled, NectaryError, type Job, type JobState, type KeyId } from '../../protocol/index.ts';
import type { LendLine } from '../lend-line.ts';
import { clean, printed, why } from './text.ts';

/** Asked of the node one by one, at every look. */
export const MAX_OPEN_SHOWN = 30;
export const MAX_ENDED_SHOWN = 8;
/** A job that ended stays as it is, unless somebody goes on with it, and that makes it one that runs. */
const ENDED_LASTS_MS = 30_000;
/** Read from the start now and then, so that a node made anew is not misread for ever. */
const MARK_LASTS_MS = 10 * 60_000;
/** A question that has had no answer for this long is said to have none yet. */
export const SLOW_MS = 5_000;

export interface JobRow {
  id: string;
  /** The command, or the first line of the instructions; missing when another bridge of the project started it. */
  what?: string;
  kind?: Job['run']['kind'];
  state: JobState;
  /** The state and why, in the bridge's words. */
  summary: string;
  reason: string | null;
  /** In its state for so long at `at_ms`. */
  in_state_ms: number;
  at_ms: number;
  /** The worker that has it, or had it last, as this project calls it. */
  worker?: string;
  worker_key?: string;
  step?: string;
  last_line?: string;
  worker_said?: string;
  node_said?: string;
}

export interface WorkerRow {
  key: string;
  name: string;
  online: boolean;
  last_seen_ms: number | null;
  free_slots: number;
  runs: string[];
  /** What else it has for a job, in a few words each. */
  offers: string[];
  /** What it leaves out for now. */
  paused: string[];
  /** The jobs of this project that it has. */
  busy_with: string[];
}

export interface ProjectRow {
  dir: string;
  name: string;
  node?: string;
  /** Null until it has said anything. */
  answers: boolean | null;
  /** Since when it answers, or does not. */
  since_ms: number;
  /** Why it does not answer, or why the project cannot be read at all. */
  why?: string;
  /** Of when what follows is, once it cannot be known any more how it is now. */
  as_of_ms?: number;
  workers: WorkerRow[];
  open: JobRow[];
  ended: JobRow[];
  /** Why the list of those that wait or run is not all of it. */
  cut?: string;
}

export interface QueenNow {
  now_ms: number;
  /** Why nothing new can be known: her service does not answer. */
  problem?: string;
  /** Whether it was asked at all yet. */
  read: boolean;
  projects: ProjectRow[];
}

export interface JobNow {
  project: string;
  row: JobRow;
  attempts: number;
  timeline: Array<{ ago_ms: number; event: string; to: JobState }>;
  /** What it printed last. */
  lines: string[];
}

/** One project, as whoever holds it gives it. */
export interface Held {
  dir: string;
  name: string;
  node: string;
  calls: Pick<BridgeCalls, 'open' | 'status' | 'logs' | 'workers' | 'stop' | 'meet'>;
  /** The jobs this machine started and has not closed, the newest first. */
  known: () => Job[];
  /** The same request again gives the same line. */
  invite: (request: string) => Promise<LendLine>;
}

export interface QueenSource {
  /** Every project of this machine; one that cannot be read says why. */
  projects(): Promise<Array<Held | { dir: string; name: string; error: string }>>;
}

const WHAT = 200;

function whatOf(job: Job): string {
  const text = job.run.kind === 'command' ? job.run.argv.join(' ') : (job.run.instructions.split('\n').find((line) => line.trim() !== '') ?? '');
  return clean(text).replace(/ +/g, ' ').trim().slice(0, WHAT);
}

/** The bridge gives a name with the key after it, as it goes in a sentence. */
function nameOf({ donor, name }: Pick<WorkerView, 'donor' | 'name'>): string {
  const key = fingerprint(donor);
  const called = clean(name).replace(/,$/, '').replace(new RegExp(`(, )?(?:donor|worker) ${key}$`), '').trim();
  return called === '' ? key : called;
}

function workerRow(view: WorkerView, nowMs: number, jobs: JobRow[]): WorkerRow {
  const { resources: has } = view;
  const key = fingerprint(view.donor);
  const models = (adapter: string): string => (view.models?.[adapter] === undefined ? '' : ` (${view.models[adapter].join(', ')})`);
  const setup = view.setup === undefined ? [] : [view.setup === 'any' ? 'any job setup' : 'job setups its owner says yes to'];
  return {
    key,
    name: nameOf(view),
    online: view.online,
    last_seen_ms: view.last_seen_ms,
    free_slots: view.free_slots,
    runs: [...(view.kinds.includes('command') ? ['commands'] : []), ...view.adapters.map((adapter) => clean(`${adapter}${models(adapter)}`))],
    offers: [
      ...(has?.cpu === undefined ? [] : [`${has.cpu} CPU`]),
      ...(has?.memory_mb === undefined ? [] : [`${Math.round(has.memory_mb / 102.4) / 10} GB`]),
      ...(has?.gpus ?? []).map((gpu) => clean(gpu.model)),
      ...(view.docker === true ? ['a Docker of its own'] : []),
      ...(view.any_image === true ? ['any image'] : []),
      ...setup,
      ...(view.egress === 'any' ? ['any host'] : (view.egress ?? []).map((host) => clean(host))),
    ],
    paused: view.paused.map(({ adapter, why: reason, until_ms, models: only }) =>
      clean(`${adapter}${only === undefined ? '' : ` (${only.join(', ')})`} ${reason === 'not_logged_in' ? 'is not logged in' : 'is rate limited'}${until_ms === null ? '' : ` for ${Math.max(1, Math.ceil((until_ms - nowMs) / 60_000))}m more`}`),
    ),
    busy_with: jobs.filter((job) => job.worker_key === key).map((job) => job.id),
  };
}

interface Kept {
  row: ProjectRow;
  mark?: { mark: OpenMark; from_ms: number };
  ended: Map<string, { view: JobView; at_ms: number }>;
  names: Map<KeyId, string>;
  /** Since when the node has a question it has not answered; null when it has none. */
  asked_ms: number | null;
  /** When it was last read whole; null when it never was. */
  read_ms: number | null;
  reading: Promise<void> | null;
}

export class QueenReader {
  private readonly source: QueenSource;
  private readonly clock: Clock;
  private readonly kept = new Map<string, Kept>();
  private held: Awaited<ReturnType<QueenSource['projects']>> = [];
  private problem: string | undefined;
  private read = false;
  private listing: Promise<void> | null = null;

  constructor(source: QueenSource, clock: Clock) {
    this.source = source;
    this.clock = clock;
  }

  /** As far as it is known: asks nobody. */
  now(): QueenNow {
    const now = this.clock.nowMs();
    const projects = this.held.map((one): ProjectRow => {
      if ('error' in one) return { dir: one.dir, name: clean(one.name), answers: null, since_ms: now, why: clean(one.error), workers: [], open: [], ended: [] };
      const { row, asked_ms, read_ms } = this.keep(one);
      const slow = asked_ms !== null && now - asked_ms >= SLOW_MS && row.answers !== false;
      const shown = slow ? { ...row, answers: false, since_ms: asked_ms, why: 'no answer yet' } : row;
      return read_ms === null || (shown.answers === true && this.problem === undefined) ? shown : { ...shown, as_of_ms: read_ms };
    });
    return { now_ms: now, ...(this.problem === undefined ? {} : { problem: this.problem }), read: this.read, projects };
  }

  /** Looks again at everything. `changed` is told as each project is read; one still being read is left to it. */
  async refresh(changed: () => void = () => undefined): Promise<void> {
    this.listing ??= this.list().finally(() => (this.listing = null));
    await this.listing;
    changed();
    if (this.problem !== undefined) return;
    await Promise.all(
      this.held.map(async (one) => {
        if ('error' in one) return;
        const kept = this.keep(one);
        kept.reading ??= this.look(one, kept).finally(() => (kept.reading = null));
        await kept.reading;
        changed();
      }),
    );
  }

  private async list(): Promise<void> {
    try {
      this.held = await this.source.projects();
      this.problem = undefined;
    } catch (thrown) {
      this.problem = why(thrown);
    }
    this.read = true;
  }

  of(dir: string): Held {
    const found = this.held.find((one) => one.dir === dir);
    if (found === undefined || 'error' in found) throw new NectaryError('not_found', 'no such queen on this machine', { details: { dir } });
    return found;
  }

  /** One job whole, with what it printed. */
  async job(dir: string, id: string): Promise<JobNow> {
    const one = this.of(dir);
    const [view, logs] = await Promise.all([one.calls.status(id), one.calls.logs(id)]);
    const row = this.jobRow(this.keep(one), one.known().find((job) => job.job_id === id), view, logs);
    // Both by the node's clock, which may not be this machine's.
    const nodeNow = view.since_ms + view.in_state_ms;
    return {
      project: dir,
      row,
      attempts: view.attempts_used,
      timeline: view.timeline.map(({ at_ms, event, to }) => ({ ago_ms: Math.max(0, nodeNow - at_ms), event: clean(event).replaceAll('_', ' '), to })),
      lines: printed(logs.tail),
    };
  }

  /** Asked twice, it answers the same: a job that ended already is not stopped again. */
  async stop(dir: string, id: string): Promise<JobState> {
    const { calls } = this.of(dir);
    const view = await calls.stop(id).catch((thrown: unknown) => {
      if (thrown instanceof NectaryError && thrown.code === 'state_conflict') return calls.status(id);
      throw thrown;
    });
    return view.state;
  }

  private keep({ dir, name, node }: Held): Kept {
    const before = this.kept.get(dir);
    if (before !== undefined && before.row.node === new URL(node).origin) return before;
    const kept: Kept = {
      row: { dir, name: clean(name), node: new URL(node).origin, answers: null, since_ms: this.clock.nowMs(), workers: [], open: [], ended: [] },
      ended: new Map(),
      names: new Map(),
      asked_ms: null,
      read_ms: null,
      reading: null,
    };
    this.kept.set(dir, kept);
    return kept;
  }

  /** One look at a project: what it finds is put in place whole. */
  private async look(one: Held, kept: Kept): Promise<void> {
    const { calls } = one;
    const now = this.clock.nowMs();
    kept.asked_ms = now;
    try {
      const mark = kept.mark !== undefined && now - kept.mark.from_ms < MARK_LASTS_MS ? kept.mark : undefined;
      // First and alone, since it is the one question that is not asked again and again of a node that is away.
      const { jobs, mark: next, cut } = await calls.open(mark?.mark);
      kept.mark = { mark: next, from_ms: mark?.from_ms ?? now };
      const workers = await calls.workers();
      for (const worker of workers) kept.names.set(worker.donor, nameOf(worker));
      let known: Job[] = [];
      let unread = '';
      try {
        known = one.known();
      } catch (thrown) {
        // The node answers all the same: only what each job is, and those that ended, cannot be said.
        unread = `the journal of the queen cannot be read: ${why(thrown)}`;
      }
      const open = await Promise.all(jobs.slice(0, MAX_OPEN_SHOWN).map((job) => this.openRow(calls, kept, known, job)));
      const waiting = open.filter(({ state }) => !isSettled(state));
      const over = known.filter((job) => !jobs.some(({ job_id }) => job_id === job.job_id));
      const ended = [...open.filter(({ state }) => isSettled(state)), ...(await Promise.all(over.slice(0, MAX_OPEN_SHOWN).map((job) => this.endedRow(calls, kept, job)))).flat()];
      const more = jobs.length - MAX_OPEN_SHOWN;
      const words = [...(more > 0 ? [`${more} more wait or run`] : []), ...(cut === undefined ? [] : [clean(cut)]), ...(unread === '' ? [] : [unread])].join('; ');
      kept.read_ms = this.clock.nowMs();
      kept.row = {
        dir: kept.row.dir,
        name: kept.row.name,
        node: kept.row.node!,
        answers: true,
        since_ms: kept.row.answers === true ? kept.row.since_ms : this.clock.nowMs(),
        workers: workers.map((worker) => workerRow(worker, this.clock.nowMs(), waiting)),
        open: waiting,
        ended: ended.filter(({ state }) => state !== 'closed').sort((a, b) => a.in_state_ms - b.in_state_ms).slice(0, MAX_ENDED_SHOWN),
        ...(words === '' ? {} : { cut: words }),
      };
    } catch (thrown) {
      kept.row = { ...kept.row, answers: false, since_ms: kept.row.answers === false ? kept.row.since_ms : now, why: why(thrown) };
    } finally {
      kept.asked_ms = null;
    }
  }

  private async openRow(calls: Held['calls'], kept: Kept, known: Job[], open: OpenJob): Promise<JobRow> {
    const [view, logs] = await Promise.all([calls.status(open.job_id), open.state === 'queued' ? null : calls.logs(open.job_id)]);
    return this.jobRow(kept, known.find((job) => job.job_id === open.job_id), view, logs, open.last_line);
  }

  /** None when the node has let go of it: there is nothing to say of it any more. */
  private async endedRow(calls: Held['calls'], kept: Kept, job: Job): Promise<JobRow[]> {
    const now = this.clock.nowMs();
    const before = kept.ended.get(job.job_id);
    if (before !== undefined && now - before.at_ms < ENDED_LASTS_MS) return [{ ...this.jobRow(kept, job, before.view, null), in_state_ms: before.view.in_state_ms + now - before.at_ms }];
    try {
      const view = await calls.status(job.job_id);
      if (isSettled(view.state)) kept.ended.set(job.job_id, { view, at_ms: now });
      // One that somebody goes on with is among the open ones at the next look.
      return isSettled(view.state) ? [this.jobRow(kept, job, view, null)] : [];
    } catch (thrown) {
      if (thrown instanceof NectaryError && thrown.code === 'not_found') return [];
      throw thrown;
    }
  }

  private jobRow(kept: Kept, job: Job | undefined, view: JobView, logs: LogsAnswer | null, lastLine?: string): JobRow {
    const last = logs === null ? clean(lastLine ?? '').trim() : (printed(logs.tail).findLast((line) => line.trim() !== '') ?? '').trim();
    return {
      id: view.job_id,
      ...(job === undefined ? {} : { what: whatOf(job), kind: job.run.kind }),
      state: view.state,
      summary: clean(view.summary),
      reason: view.reason,
      in_state_ms: view.in_state_ms,
      at_ms: this.clock.nowMs(),
      ...(view.donor === undefined ? {} : { worker: kept.names.get(view.donor) ?? fingerprint(view.donor), worker_key: fingerprint(view.donor) }),
      ...(logs?.phase == null || isSettled(view.state) ? {} : { step: logs.phase }),
      ...(last === '' ? {} : { last_line: last }),
      ...(view.donor_said === undefined ? {} : { worker_said: clean(view.donor_said) }),
      ...(view.node_said === undefined ? {} : { node_said: clean(view.node_said) }),
    };
  }
}
