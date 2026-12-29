// What the node shows its operator: workers, jobs by state with why and since when, and the last
// events. Metadata only. The operator is not trusted with more than running the node needs, so no
// instructions, inputs, output lines or file names are ever read for it.

import { duration, explain } from '../bridge/index.ts';
import { UNFINISHED, type WorkerRecord, type JobRecord, type JobStatus, type Node, type NodeEvent, type Store } from '../node/index.ts';
import { fingerprint, isSettled, JOB_STATES, type JobState, type KeyId } from '../protocol/index.ts';
import { markOf } from './look.ts';
import { ago, short, type EventLog, type Line } from './screen.ts';

export interface NodeOverview {
  /** `offer`: what it said in its last claim; null for one never seen. */
  workers: Array<{ worker: KeyId; seen_ms: number | null; offer: WorkerRecord['offer'] | null; jobs: string[] }>;
  /** Jobs that wait or run, oldest first, in plain words. */
  open: Array<{ job_id: string; queen: KeyId; state: JobState; since_ms: number; summary: string; stalled: boolean }>;
  /** How many jobs are in each settled state. */
  settled: Partial<Record<JobState, number>>;
}

const SETTLED = JOB_STATES.filter((state) => isSettled(state));

export function nodeOverview(node: Node, store: Store, admitted: KeyId[]): NodeOverview {
  const overview: NodeOverview = { workers: [], open: [], settled: {} };
  const held = new Map<KeyId, string[]>();
  for (const queen of store.listQueens()) {
    for (const state of SETTLED) {
      const count = store.countJobs(queen, [state]);
      if (count > 0) overview.settled[state] = (overview.settled[state] ?? 0) + count;
    }
    for (const job of store.listJobs(queen, UNFINISHED)) {
      const status = withoutOutput(node.jobs.status(queen, job.job_id));
      if (status.worker !== undefined) held.set(status.worker.worker, [...(held.get(status.worker.worker) ?? []), job.job_id]);
      overview.open.push(openJob(job, status));
    }
  }
  const known = new Map<KeyId, WorkerRecord>(store.listWorkers().map((worker) => [worker.worker, worker]));
  for (const worker of admitted) {
    const record = known.get(worker);
    overview.workers.push({
      worker,
      seen_ms: record?.seen_ms ?? null,
      offer: record?.offer ?? null,
      jobs: held.get(worker) ?? [],
    });
  }
  return overview;
}

function openJob(job: JobRecord, status: JobStatus): NodeOverview['open'][number] {
  return {
    job_id: job.job_id,
    queen: job.queen,
    state: job.state,
    since_ms: status.since_ms,
    summary: explain(status, null, null).summary,
    stalled: status.worker?.stalled === true,
  };
}

/** How many of the jobs that ended are kept in sight. */
const LATELY = 30;

/** The last jobs that ended, the latest first: an operator looks for the one that just did. */
export class Lately {
  private readonly node: Node;
  private readonly store: Store;
  private readonly cursors = new Map<KeyId, number>();
  private ended: Array<{ queen: KeyId; job_id: string; at_ms: number }> = [];

  constructor(node: Node, store: Store) {
    this.node = node;
    this.store = store;
    for (const queen of store.listQueens()) this.hear(queen);
    store.onEvents((queen) => this.hear(queen));
  }

  jobs(): NodeOverview['open'] {
    return this.ended.flatMap(({ queen, job_id }) => {
      const job = this.store.getJob(queen, job_id);
      // One that was let go of, or that goes on with more instructions.
      return job === null || !isSettled(job.state) ? [] : [openJob(job, withoutOutput(this.node.jobs.status(queen, job_id)))];
    });
  }

  private hear(queen: KeyId): void {
    for (const event of this.store.listEvents(queen, this.cursors.get(queen) ?? 0)) {
      this.cursors.set(queen, event.cursor);
      if (event.kind !== 'state' || !isSettled(event.to)) continue;
      this.ended = [...this.ended.filter((one) => one.job_id !== event.job_id), { queen, job_id: event.job_id, at_ms: event.at_ms }];
    }
    this.ended = this.ended.sort((one, other) => other.at_ms - one.at_ms).slice(0, LATELY);
  }
}

/** The same status with nothing the work printed. */
function withoutOutput(status: JobStatus): JobStatus {
  return status.worker === undefined ? status : { ...status, worker: { ...status.worker, progress: null } };
}

export interface NodeScreen {
  url: string;
  /** What its owner needs to open its page, while the first visit is still to come. */
  door?: string[];
  overview: NodeOverview;
  log: EventLog;
  now_ms: number;
  /** A worker silent for longer reads as offline: the node's lease period. */
  online_ms: number;
  /** What a key is called at this node. Default its fingerprint. */
  nameOf?: (key: KeyId) => string;
}

export function nodeLines(view: NodeScreen, height: number): Line[] {
  const { overview, now_ms: now, nameOf = fingerprint } = view;
  const lines: Line[] = [{ text: `nectary node ${view.url}`, style: 'brand' }, ...(view.door ?? []).map((text) => ({ text, style: 'wait' as const })), { text: '' }, { text: 'Workers', style: 'section' }];
  if (overview.workers.length === 0) lines.push({ text: '  none admitted', style: 'dim' });
  for (const worker of overview.workers) {
    const name = `  ${nameOf(worker.worker)}`;
    if (worker.seen_ms === null || worker.offer === null) {
      lines.push({ text: `${name}  never seen`, style: 'dim', mark: 'off' });
      continue;
    }
    const seen = ago(now - worker.seen_ms);
    if (now - worker.seen_ms > view.online_ms) {
      lines.push({ text: `${name}  offline, last seen ${seen} ago`, style: 'bad', mark: 'bad' });
      continue;
    }
    const has = [...worker.offer.kinds, ...worker.offer.adapters].join(', ') || 'nothing';
    const jobs = worker.jobs.length === 0 ? 'no job' : `on ${worker.jobs.map(short).join(', ')}`;
    lines.push({ text: `${name}  online, seen ${seen} ago; ${worker.offer.free_slots} free slot(s); runs ${has}; ${jobs}`, mark: 'good' });
  }

  lines.push({ text: '' }, { text: 'Jobs', style: 'section' });
  if (overview.open.length === 0) lines.push({ text: '  none waiting or running', style: 'dim' });
  // The oldest come first and the rest are counted: the events below keep their place.
  const room = Math.max(3, height - lines.length - 8);
  for (const job of overview.open.slice(0, room)) {
    lines.push({ text: `  ${short(job.job_id)}  ${nameOf(job.queen)}  ${job.summary}`, ...(job.stalled ? { style: 'bad' as const, mark: 'bad' as const } : { mark: markOf(job.state) }) });
  }
  if (overview.open.length > room) lines.push({ text: `  … ${overview.open.length - room} more`, style: 'dim' });
  const settled = Object.entries(overview.settled).map(([state, count]) => `${count} ${state}`);
  if (settled.length > 0) lines.push({ text: `  ended: ${settled.join(', ')}`, style: 'dim' });

  lines.push({ text: '' }, { text: 'Lately', style: 'section' }, ...view.log.recent(now, Math.max(3, height - lines.length - 2)));
  return lines;
}

export function nodeEventText(queen: KeyId, event: NodeEvent, nameOf: (key: KeyId) => string = fingerprint): string {
  const job = `job ${short(event.job_id)} of ${nameOf(queen)}`;
  switch (event.kind) {
    case 'submitted':
      return `${job} submitted`;
    case 'state':
      return `${job} ${event.from} -> ${event.to}`;
    case 'stalled':
      return `${job} stalled on worker ${nameOf(event.worker)}: nothing printed for ${duration(event.quiet_ms)}`;
    case 'resumed':
      return `${job} prints again on worker ${nameOf(event.worker)}`;
  }
}

/** Logs every event committed from now on; those already in the store are history. */
export function logEvents(store: Store, log: EventLog, nameOf?: (key: KeyId) => string): void {
  const cursors = new Map<KeyId, number>();
  for (const queen of store.listQueens()) cursors.set(queen, store.listEvents(queen, 0).at(-1)?.cursor ?? 0);
  store.onEvents((queen) => {
    for (const event of store.listEvents(queen, cursors.get(queen) ?? 0)) {
      cursors.set(queen, event.cursor);
      log.add(event.at_ms, nodeEventText(queen, event, nameOf));
    }
  });
}
